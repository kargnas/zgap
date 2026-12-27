import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { chmod, link, lstat, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  DEVICE_ID_RE,
  LOCK_STALE_MS,
  LOCK_TIMEOUT_MS,
  REFRESH_REQUIRED_MS,
  REFRESH_START_MS,
  REFRESH_TOKEN_RE,
  REQUEST_TIMEOUT_MS,
  CLIENT_ID,
  MAX_ACCESS_TOKEN_SIZE,
  ORIGIN,
} from "./constants.mjs";

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const AUTH_HISTORY_FILE = "auth-history.jsonl";
const AUTH_HISTORY_LIMIT_PER_EVENT = 100;
const REPLACE_TIMEOUT_MS = 2_000;

function decodeJsonSegment(segment) {
  if (!BASE64URL_RE.test(segment) || segment.length % 4 === 1) return null;
  try {
    const bytes = Buffer.from(segment, "base64url");
    if (bytes.toString("base64url") !== segment) return null;
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch { return null; }
}

function validEncodedSegment(segment) {
  if (!segment || !BASE64URL_RE.test(segment) || segment.length % 4 === 1) return false;
  try {
    const bytes = Buffer.from(segment, "base64url");
    return bytes.toString("base64url") === segment;
  } catch { return false; }
}

const SAFE_CLAIM_RE = /^(?!.*[\u0000-\u001F\u007F-\u009F])[\s\S]+$/;
function safeClaim(value, maxLength) { return typeof value === "string" && value.length > 0 && value.length <= maxLength && SAFE_CLAIM_RE.test(value); }

function validApiKey(value) {
  return typeof value === "string"
    && value.length > 0
    && value.length <= MAX_ACCESS_TOKEN_SIZE
    && /^[\x21-\x7E]+$/.test(value);
}

function validHttpsOrigin(value) {
  try {
    const parsed = new URL(value);
    return typeof value === "string" && parsed.protocol === "https:" && parsed.origin === value && !parsed.username && !parsed.password;
  } catch { return false; }
}

export function decodeAccessTokenProfile(token, expectedOrigin = ORIGIN) {
  if (typeof token !== "string" || token.length > MAX_ACCESS_TOKEN_SIZE) return null;
  const segments = token.split(".");
  if (segments.length !== 3 || segments.some((segment) => !validEncodedSegment(segment))) return null;
  const [header, payload] = segments.map(decodeJsonSegment);
  if (
    !header || typeof header !== "object" || Array.isArray(header) || header.alg !== "EdDSA" || header.typ !== "JWT"
    || !payload || typeof payload !== "object" || Array.isArray(payload)
    || payload.iss !== expectedOrigin
    || !Array.isArray(payload.aud) || !payload.aud.includes(expectedOrigin)
    || typeof payload.sub !== "string" || !/^\d+$/.test(payload.sub)
    || typeof payload.sid !== "string" || !/^\d+$/.test(payload.sid)
    || !safeClaim(payload.email, 320) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(payload.email)
    || typeof payload.email_verified !== "boolean"
    || !Number.isInteger(payload.iat) || !Number.isInteger(payload.exp) || payload.exp <= payload.iat
    || !Array.isArray(payload.proxy_products) || payload.proxy_products.length === 0
    || payload.proxy_products.some((product) => !product || typeof product !== "object" || Array.isArray(product)
      || !safeClaim(product.id, 64) || !validHttpsOrigin(product.origin))
  ) return null;
  return {
    email: payload.email,
    emailVerified: payload.email_verified,
    userId: payload.sub,
    sessionId: payload.sid,
    issuedAt: payload.iat * 1000,
    proxyProducts: payload.proxy_products.map(({ id, origin }) => ({ id, origin })),
  };
}

export function defaultConfigDir() {
  if (process.env.XDG_CONFIG_HOME) return path.join(process.env.XDG_CONFIG_HOME, "zgap");
  if (process.platform === "win32" && process.env.APPDATA) return path.join(process.env.APPDATA, "zgap");
  return path.join(os.homedir(), ".config", "zgap");
}

export function credentialsPath(configDir) {
  return path.join(configDir, "credentials.json");
}

export function authHistoryPath(configDir) {
  return path.join(configDir, AUTH_HISTORY_FILE);
}

async function replaceFile(source, target) {
  const deadline = Date.now() + REPLACE_TIMEOUT_MS;
  while (true) {
    try {
      return await rename(source, target);
    } catch (error) {
      // Windows refuses to replace a file while another process, such as a key helper, is reading it.
      const inUse = process.platform === "win32" && ["EPERM", "EACCES", "EBUSY"].includes(error?.code);
      if (!inUse || Date.now() >= deadline) throw error;
      await delay(10);
    }
  }
}

async function writePrivateFile(target, contents) {
  await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  const temporary = `${target}.${randomBytes(8).toString("hex")}.tmp`;
  await writeFile(temporary, contents, { mode: 0o600 });
  await replaceFile(temporary, target);
  if (process.platform !== "win32") {
    await chmod(path.dirname(target), 0o700);
    await chmod(target, 0o600);
  }
}

export async function writePrivateJson(target, value) {
  await writePrivateFile(target, `${JSON.stringify(value)}\n`);
}

function normalizeCredential(parsed) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const keys = Object.keys(parsed);
  if (keys.length === 1 && Object.hasOwn(parsed, "api_key")) {
    return validApiKey(parsed.api_key) ? { kind: "api-key", apiKey: parsed.api_key } : null;
  }
  if (Object.hasOwn(parsed, "api_key")) return null;

  const accessExpiresAt = Date.parse(parsed.access_expires_at);
  const refreshExpiresAt = Date.parse(parsed.refresh_expires_at);
  let origin;
  try {
    origin = new URL(parsed.origin).origin;
  } catch {
    origin = null;
  }
  if (
    !validHttpsOrigin(origin)
    || origin !== parsed.origin
    || !decodeAccessTokenProfile(parsed.access_token, origin)
    || typeof parsed.refresh_token !== "string"
    || !REFRESH_TOKEN_RE.test(parsed.refresh_token)
    || typeof parsed.device_id !== "string"
    || !DEVICE_ID_RE.test(parsed.device_id)
    || !Number.isFinite(accessExpiresAt)
    || !Number.isFinite(refreshExpiresAt)
  ) return null;
  return { ...parsed, kind: "oauth", accessExpiresAt, refreshExpiresAt };
}

export async function readCredentialFile(target) {
  let parsed;
  try {
    parsed = JSON.parse(await readFile(target, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") throw new Error("No zgap credentials configured. Run `zgap login`.");
    throw new Error(`Cannot read zgap credentials: ${error.message}`);
  }
  const credential = normalizeCredential(parsed);
  if (!credential) throw new Error("Invalid zgap credentials. Run `zgap login` again.");
  return credential;
}

// Returns null when no credential file exists and `{ kind: "invalid" }` when it cannot be used.
export async function inspectCredential(credentialFile) {
  let source;
  try {
    source = await readFile(credentialFile, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw new Error(`Cannot read zgap credentials: ${error.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(source);
  } catch {
    return { kind: "invalid" };
  }
  return normalizeCredential(parsed) ?? { kind: "invalid" };
}

export async function readCredentialState({ credentialFile, now = Date.now } = {}) {
  const credential = await inspectCredential(credentialFile);
  if (!credential || credential.kind === "invalid") return "signed-out";
  if (credential.kind === "api-key") return "api-key";
  return credential.refreshExpiresAt <= now() ? "expired" : "signed-in";
}

export function maskApiKey(apiKey) {
  return apiKey.length >= 16 ? `****${apiKey.slice(-4)}` : "****";
}

function credentialIdentity(credential) {
  if (credential?.kind === "api-key") return { method: "api-key", account: maskApiKey(credential.apiKey) };
  if (credential?.kind !== "oauth") return null;
  const { email, sessionId } = decodeAccessTokenProfile(credential.access_token, credential.origin);
  return { method: "oauth", account: email, session: sessionId };
}

async function readStoredCredential(credentialFile) {
  try {
    const credential = await inspectCredential(credentialFile);
    return { found: credential !== null, identity: credentialIdentity(credential) };
  } catch {
    return { found: true, identity: null };
  }
}

function parseHistoryLine(line) {
  try {
    const value = JSON.parse(line);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function keepNewestPerEventKind(lines) {
  const kept = new Map();
  return lines.toReversed().filter((line) => {
    const kind = parseHistoryLine(line)?.event;
    kept.set(kind, (kept.get(kind) ?? 0) + 1);
    return kept.get(kind) <= AUTH_HISTORY_LIMIT_PER_EVENT;
  }).toReversed();
}

let historyErrorReported = false;
function reportHistoryErrorOnce(error) {
  if (historyErrorReported) return;
  historyErrorReported = true;
  process.stderr.write(`zgap: could not record auth history: ${error.message}\n`);
}

// Callers must hold the credential lock.
async function recordAuthEvent(credentialFile, event, at = Date.now()) {
  const target = authHistoryPath(path.dirname(credentialFile));
  try {
    let lines = [];
    try {
      lines = (await readFile(target, "utf8")).split("\n").filter(Boolean);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    const entry = { at: new Date(at).toISOString(), ...event };
    const last = parseHistoryLine(lines.at(-1));
    if (
      entry.event === "refresh_failed" && last?.event === "refresh_failed"
      && last.reason === entry.reason && last.kept_token === entry.kept_token
    ) {
      lines[lines.length - 1] = JSON.stringify({
        ...last,
        count: (Number.isSafeInteger(last.count) ? last.count : 1) + 1,
        last_at: entry.at,
      });
    } else {
      lines.push(JSON.stringify(entry));
    }
    await writePrivateFile(target, `${keepNewestPerEventKind(lines).join("\n")}\n`);
  } catch (error) {
    reportHistoryErrorOnce(error);
  }
}

export async function readAuthHistory(configDir) {
  let source;
  try {
    source = await readFile(authHistoryPath(configDir), "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return { events: [], skipped: 0 };
    throw new Error(`Cannot read zgap auth history: ${error.message}`);
  }
  const events = [];
  let skipped = 0;
  for (const line of source.split("\n").filter(Boolean)) {
    const event = parseHistoryLine(line);
    if (typeof event?.event === "string" && typeof event.at === "string" && Number.isFinite(Date.parse(event.at))) {
      events.push(event);
    } else {
      skipped += 1;
    }
  }
  return { events, skipped };
}

async function storeSignedInCredential(credentialFile, credential) {
  const { identity: replaced } = await readStoredCredential(credentialFile);
  await writePrivateJson(credentialFile, credential);
  await recordAuthEvent(credentialFile, {
    event: "login",
    ...credentialIdentity(normalizeCredential(credential)),
    ...(replaced && { replaced }),
  });
}

export async function deviceIdFor(configDir) {
  try {
    const parsed = JSON.parse(await readFile(credentialsPath(configDir), "utf8"));
    if (typeof parsed.device_id === "string" && DEVICE_ID_RE.test(parsed.device_id)) return parsed.device_id;
  } catch {
    // 첫 로그인이나 깨진 옛 credential은 새 device id로 완전히 교체한다.
  }
  return randomBytes(32).toString("base64url");
}

async function lockOwnerIsRunning(lockFile) {
  let ownerPid;
  try {
    ownerPid = Number((await readFile(lockFile, "utf8")).trim().split(":", 1)[0]);
  } catch (error) {
    return error?.code !== "ENOENT";
  }
  if (!Number.isSafeInteger(ownerPid) || ownerPid <= 0) return false;
  try {
    process.kill(ownerPid, 0);
    return true;
  } catch (error) {
    // A process hidden by OS permissions may still own the lock; only ESRCH proves it exited.
    return error?.code !== "ESRCH";
  }
}

export async function withCredentialLock(credentialFile, operation) {
  const lockFile = `${credentialFile}.lock`;
  const owner = `${process.pid}:${randomBytes(8).toString("hex")}\n`;
  const candidate = `${lockFile}.${randomBytes(8).toString("hex")}.tmp`;
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  let ownsLock = false;
  await writeFile(candidate, owner, { flag: "wx", mode: 0o600 });
  try {
    while (!ownsLock) {
      try {
        // link() publishes the prepared owner record atomically, so a paused owner is never mistaken for a crashed one.
        await link(candidate, lockFile);
        ownsLock = true;
      } catch (error) {
        if (error?.code !== "EEXIST") throw error;
        const lockStat = await lstat(lockFile).catch((statError) => {
          if (statError?.code === "ENOENT") return null;
          throw statError;
        });
        if (lockStat && !lockStat.isFile()) throw new Error("Invalid zgap credential lock.");
        if (
          lockStat
          && Date.now() - lockStat.mtimeMs > LOCK_STALE_MS
          && !await lockOwnerIsRunning(lockFile)
        ) {
          await rm(lockFile, { force: true });
          continue;
        }
        if (Date.now() >= deadline) throw new Error("Timed out waiting for zgap credential refresh.");
        await delay(25);
      }
    }
    return await operation();
  } finally {
    await rm(candidate, { force: true });
    if (ownsLock) {
      let currentOwner;
      try {
        currentOwner = await readFile(lockFile, "utf8");
      } catch (error) {
        if (error?.code !== "ENOENT") throw error;
      }
      if (currentOwner === owner) await rm(lockFile, { force: true });
    }
  }
}

function oauthAttemptFile(credentialFile) {
  return `${credentialFile}.oauth-attempt`;
}

function oauthAttemptContents(attemptId) {
  return `${JSON.stringify({ attempt_id: attemptId })}\n`;
}

async function readOAuthAttempt(credentialFile) {
  try {
    return await readFile(oauthAttemptFile(credentialFile), "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

export async function beginOAuthCredential(credentialFile) {
  const attemptId = randomBytes(16).toString("hex");
  await mkdir(path.dirname(credentialFile), { recursive: true, mode: 0o700 });
  await withCredentialLock(credentialFile, () => writePrivateJson(
    oauthAttemptFile(credentialFile),
    { attempt_id: attemptId },
  ));
  return attemptId;
}

export async function commitOAuthCredential(credentialFile, attemptId, credential) {
  await withCredentialLock(credentialFile, async () => {
    if (await readOAuthAttempt(credentialFile) !== oauthAttemptContents(attemptId)) {
      throw new Error("OAuth login was superseded by a newer credential change.");
    }
    // Claim the attempt before writing so a failed write cannot later revive this completed login.
    await rm(oauthAttemptFile(credentialFile), { force: true });
    await storeSignedInCredential(credentialFile, credential);
  });
}

export async function cancelOAuthCredential(credentialFile, attemptId) {
  await withCredentialLock(credentialFile, async () => {
    if (await readOAuthAttempt(credentialFile) === oauthAttemptContents(attemptId)) {
      await rm(oauthAttemptFile(credentialFile), { force: true });
    }
  });
}

export async function saveApiKey({ configDir = defaultConfigDir(), apiKey } = {}) {
  if (!validApiKey(apiKey)) throw new Error("Invalid API key.");
  const credentialFile = credentialsPath(configDir);
  await mkdir(configDir, { recursive: true, mode: 0o700 });
  await withCredentialLock(credentialFile, async () => {
    // A later explicit API-key choice owns the credential even if an earlier browser flow finishes afterward.
    await rm(oauthAttemptFile(credentialFile), { force: true });
    await storeSignedInCredential(credentialFile, { api_key: apiKey });
  });
}

export async function logout({ configDir = defaultConfigDir() } = {}) {
  const credentialFile = credentialsPath(configDir);
  try {
    await stat(configDir);
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }
  // Invalidate pending browser login before deleting so a late token response cannot sign the user back in.
  await withCredentialLock(credentialFile, async () => {
    await rm(oauthAttemptFile(credentialFile), { force: true });
    const { found, identity } = await readStoredCredential(credentialFile);
    await rm(credentialFile, { force: true });
    if (found) await recordAuthEvent(credentialFile, { event: "logout", ...identity });
  });
}

export async function resolveAccessToken({
  credentialFile,
  fetchImpl = fetch,
  now = Date.now,
  requestTimeoutMs = REQUEST_TIMEOUT_MS,
} = {}) {
  const current = await readCredentialFile(credentialFile);
  if (current.kind === "api-key") return current.apiKey;
  if (current.accessExpiresAt - now() > REFRESH_START_MS) return current.access_token;

  return withCredentialLock(credentialFile, async () => {
    // 다른 Codex process가 lock을 잡고 먼저 rotation했으면 새 파일을 그대로 쓴다.
    const credential = await readCredentialFile(credentialFile);
    if (credential.kind === "api-key") return credential.apiKey;
    const timestamp = now();
    const accessRemainingMs = credential.accessExpiresAt - timestamp;
    if (accessRemainingMs > REFRESH_START_MS) return credential.access_token;
    const tokenStillUsable = accessRemainingMs > REFRESH_REQUIRED_MS;
    const { sessionId } = decodeAccessTokenProfile(credential.access_token, credential.origin);
    const recordFailure = (reason, keptToken) => recordAuthEvent(credentialFile, {
      event: "refresh_failed",
      reason,
      kept_token: keptToken,
      session: sessionId,
      access_expires_at: credential.access_expires_at,
    }, timestamp);
    if (credential.refreshExpiresAt <= timestamp) {
      await recordFailure("session_expired", false);
      throw new Error("zgap session expired. Run `zgap login` again.");
    }

    let response;
    try {
      response = await fetchImpl(new URL("/cli/oauth/token", credential.origin), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_id: CLIENT_ID,
          grant_type: "refresh_token",
          refresh_token: credential.refresh_token,
        }),
        signal: AbortSignal.timeout(requestTimeoutMs),
      });
    } catch (error) {
      await recordFailure(error?.name === "TimeoutError" ? "timeout" : "network", tokenStillUsable);
      // The still-valid JWT keeps the CLI usable while a transient network failure clears.
      if (tokenStillUsable) return credential.access_token;
      throw error;
    }
    const body = await response.json().catch(() => null);
    if (!response.ok) {
      const keptToken = response.status >= 500 && tokenStillUsable;
      await recordFailure(`http_${response.status}`, keptToken);
      if (keptToken) return credential.access_token;
      const loginHint = response.status >= 400 && response.status < 500 ? " Run `zgap login` again." : "";
      throw new Error(`Token refresh failed (${response.status}).${loginHint}`);
    }
    const refreshedProfile = decodeAccessTokenProfile(body?.access_token, credential.origin);
    if (
      body?.token_type !== "Bearer"
      || !refreshedProfile
      || typeof body.refresh_token !== "string"
      || !REFRESH_TOKEN_RE.test(body.refresh_token)
      || !Number.isFinite(body.expires_in)
      || body.expires_in <= 0
      || !Number.isFinite(body.refresh_expires_in)
      || body.refresh_expires_in <= 0
    ) {
      await recordFailure("invalid_response", false);
      throw new Error("Token refresh returned an invalid response. Run `zgap login` again.");
    }
    const next = {
      access_expires_at: new Date(timestamp + body.expires_in * 1000).toISOString(),
      access_token: body.access_token,
      device_id: credential.device_id,
      origin: credential.origin,
      refresh_expires_at: new Date(timestamp + body.refresh_expires_in * 1000).toISOString(),
      refresh_token: body.refresh_token,
    };
    await writePrivateJson(credentialFile, next);
    await recordAuthEvent(credentialFile, {
      event: "refresh",
      session: refreshedProfile.sessionId,
      access_expires_at: next.access_expires_at,
    }, timestamp);
    return next.access_token;
  });
}
