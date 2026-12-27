import { createHash, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import {
  CLIENT_ID,
  REFRESH_TOKEN_RE,
  LOGIN_TIMEOUT_MS,
  REQUEST_TIMEOUT_MS,
} from "./constants.mjs";
import { readProxyConfig } from "./config.mjs";
import {
  beginOAuthCredential,
  cancelOAuthCredential,
  commitOAuthCredential,
  credentialsPath,
  decodeAccessTokenProfile,
  defaultConfigDir,
  deviceIdFor,
} from "./credentials.mjs";
import { readSystemInfo } from "./system-info.mjs";

const BROWSER_COMMANDS = {
  darwin: ["open"],
  // cmd.exe `start` would cut the URL at its first `&`, so Windows opens it without a shell.
  win32: ["rundll32", "url.dll,FileProtocolHandler"],
};

function defaultOpenBrowser(url) {
  const [command, ...args] = BROWSER_COMMANDS[process.platform] ?? ["xdg-open"];
  const child = spawn(command, [...args, url], { detached: true, stdio: "ignore" });
  child.on("error", () => {});
  child.unref();
}

export async function login({
  configDir = defaultConfigDir(),
  origin,
  now = Date.now,
  requestTimeoutMs = REQUEST_TIMEOUT_MS,
  timeoutMs = LOGIN_TIMEOUT_MS,
  openBrowser = defaultOpenBrowser,
  fetchImpl = fetch,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  log = console.log,
} = {}) {
  // config.yml is the only host for OAuth, stored credentials, and later refresh.
  const resolvedOrigin = origin ?? (await readProxyConfig(configDir)).origin;
  const credentialFile = credentialsPath(configDir);
  const credentialAttempt = await beginOAuthCredential(credentialFile);
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const deadline = Date.now() + timeoutMs;
  const ensureWithinDeadline = () => {
    if (Date.now() >= deadline) throw new Error("Login timed out.");
  };
  const beforeDeadline = async (operation) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("Login timed out.");
    let timer;
    try {
      return await Promise.race([
        operation,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("Login timed out.")), remaining);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
  const request = async (path, body) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("Login timed out.");
    try {
      return await fetchImpl(new URL(path, resolvedOrigin), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(Math.min(requestTimeoutMs, remaining)),
      });
    } catch (error) {
      if (Date.now() >= deadline) throw new Error("Login timed out.");
      throw error;
    }
  };
  const flow = async () => {
    const deviceId = await deviceIdFor(configDir);
    const systemInfo = await readSystemInfo();
    const authorizationResponse = await request("/cli/oauth/device_authorization", {
      client_id: CLIENT_ID,
      code_challenge: challenge,
      code_challenge_method: "S256",
      device_id: deviceId,
      system_info: systemInfo,
    });
    const authorization = await authorizationResponse.json().catch(() => null);
    let verificationUrl;
    let completeUrl;
    try {
      verificationUrl = new URL(authorization?.verification_uri);
      completeUrl = new URL(authorization?.verification_uri_complete);
    } catch {
      // The response is rejected below with the same public error as other malformed fields.
    }
    if (
      !authorizationResponse.ok
      || typeof authorization?.device_code !== "string"
      || typeof authorization.user_code !== "string"
      || typeof authorization.verification_uri !== "string"
      || typeof authorization.verification_uri_complete !== "string"
      || !Number.isFinite(authorization.expires_in)
      || authorization.expires_in <= 0
      || (authorization.interval !== undefined
        && (!Number.isFinite(authorization.interval) || authorization.interval <= 0))
      || verificationUrl?.origin !== resolvedOrigin
      || verificationUrl.pathname !== "/console/cli-auth"
      || verificationUrl.search
      || verificationUrl.hash
      || completeUrl?.origin !== resolvedOrigin
      || completeUrl.pathname !== "/console/cli-auth"
      || completeUrl.searchParams.get("device_code") !== authorization.device_code
      || completeUrl.searchParams.get("user_code") !== authorization.user_code
      || completeUrl.hash
    ) throw new Error("Device authorization returned an invalid response.");

    log(`Open this URL to sign in:\n${authorization.verification_uri_complete}\nCode: ${authorization.user_code}`);
    await beforeDeadline(Promise.resolve().then(() => openBrowser(authorization.verification_uri_complete)));
    let interval = authorization.interval ?? 5;
    const expiresAt = now() + authorization.expires_in * 1000;
    let token;
    while (!token) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error("Login timed out.");
      await sleep(Math.min(interval * 1000, remaining));
      ensureWithinDeadline();
      if (now() >= expiresAt) throw new Error("Token authorization failed: expired_token");
      const tokenResponse = await request("/cli/oauth/token", {
        client_id: CLIENT_ID,
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: authorization.device_code,
        code_verifier: verifier,
      });
      const body = await tokenResponse.json().catch(() => null);
      ensureWithinDeadline();
      if (tokenResponse.ok) {
        if (
          body?.token_type !== "Bearer"
          || !decodeAccessTokenProfile(body.access_token, resolvedOrigin)
          || typeof body.refresh_token !== "string"
          || !REFRESH_TOKEN_RE.test(body.refresh_token)
          || !Number.isFinite(body.expires_in)
          || body.expires_in <= 0
          || !Number.isFinite(body.refresh_expires_in)
          || body.refresh_expires_in <= 0
        ) throw new Error("Token exchange returned an invalid response.");
        token = body;
        break;
      }
      if (body?.error === "authorization_pending") continue;
      if (body?.error === "slow_down") {
        interval += 5;
        continue;
      }
      throw new Error(`Token authorization failed: ${typeof body?.error === "string" ? body.error : "invalid response"}`);
    }

    ensureWithinDeadline();
    const current = now();
    await commitOAuthCredential(credentialFile, credentialAttempt, {
      access_expires_at: new Date(current + token.expires_in * 1000).toISOString(),
      access_token: token.access_token,
      device_id: deviceId,
      origin: resolvedOrigin,
      refresh_expires_at: new Date(current + token.refresh_expires_in * 1000).toISOString(),
      refresh_token: token.refresh_token,
    });
  };
  try {
    await flow();
  } catch (error) {
    await cancelOAuthCredential(credentialFile, credentialAttempt);
    throw error;
  }
  log("Logged in. Run `zgap codex`.");
}
