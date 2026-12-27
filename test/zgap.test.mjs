import assert from "node:assert/strict";
import { execFileSync, execSync, spawn } from "node:child_process";
import { once } from "node:events";
import { access, mkdir, mkdtemp, open, readFile, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { installFakeAgent, posixTest, test, windowsTest } from "./harness.mjs";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cliPath = path.join(repoDir, "bin", "zgap.mjs");
const nodePath = Bun.which("node");
function jwt(email, id, origin = "https://ai-proxy.zz.gg") {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return [
    encode({ alg: "EdDSA", typ: "JWT" }),
    encode({ iss: origin, aud: [origin], sub: "1", sid: "2", email, email_verified: true, iat: 1_700_000_000, exp: 1_800_000_000, proxy_products: [{ id, origin }] }),
    "sig",
  ].join(".");
}
const ACCESS_OLD = jwt("old@example.com", "codex");
const ACCESS_NEW = jwt("new@example.com", "claude");
const REFRESH_OLD = `zgap-rt-${"c".repeat(43)}`;
const REFRESH_NEW = `zgap-rt-${"d".repeat(43)}`;
function gitRepoRootOf(cwd) {
  try {
    const commonDir = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return { repo: path.normalize(path.dirname(commonDir)) };
  } catch {
    return {};
  }
}

test("request context는 허용 필드만 UTF-8 Base64URL로 인코딩한다", async () => {
  const { REQUEST_CONTEXT_HEADER, createRequestContext, decodeRequestContext, requestContextHeaders, resumeSessionId } = await import("../src/request-context.mjs");
  const context = createRequestContext({
    tool: "codex",
    cwd: "/repo/project",
    sessionId: resumeSessionId(["resume", "session-123"]),
    wrapperVersion: "0.1.0",
    systemInfo: {
      hostname: "workstation",
      os_name: "TestOS",
      os_version: "1.2.3",
      os_arch: "x64",
    },
    pid: 1234,
    launchId: "launch-123",
  });
  context.prompt = "never send this";
  const encoded = requestContextHeaders(context)[REQUEST_CONTEXT_HEADER];
  assert.match(encoded, /^[A-Za-z0-9_-]+$/);
  assert.deepEqual(decodeRequestContext(encoded), {
    v: 1,
    tool: "codex",
    wrapper_version: "0.1.0",
    hostname: "workstation",
    os_name: "TestOS",
    os_version: "1.2.3",
    os_arch: "x64",
    cwd: path.resolve("/repo/project"),
    project: "project",
    session_id: "session-123",
    launch_id: "launch-123",
    pid: 1234,
  });
  assert.equal(resumeSessionId(["--print", "prompt text"]), undefined);
  assert.equal(resumeSessionId(["--resume=session-456"]), "session-456");
  assert.equal(decodeRequestContext(Buffer.from("{}", "utf8").toString("base64url")), null);
});

test("request context repo는 같은 저장소의 모든 worktree에서 main worktree 루트를 가리킨다", async (t) => {
  const { REQUEST_CONTEXT_HEADER, createRequestContext, decodeRequestContext, requestContextHeaders } = await import("../src/request-context.mjs");
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "zgap-repo-context-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const main = path.join(root, "main");
  const linked = path.join(root, "linked");
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, stdio: "ignore" });
  await mkdir(main);
  git(main, "init", "-q");
  git(main, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "init");
  git(main, "worktree", "add", "-q", linked);
  await mkdir(path.join(linked, "nested"));
  const repoOf = (cwd) => createRequestContext({ tool: "codex", cwd }).repo;

  assert.equal(repoOf(main), main);
  assert.equal(repoOf(linked), main);
  assert.equal(repoOf(path.join(linked, "nested")), main);

  const plain = path.join(root, "plain");
  await mkdir(plain);
  const plainHeader = requestContextHeaders(createRequestContext({ tool: "codex", cwd: plain }))[REQUEST_CONTEXT_HEADER];
  assert.equal(Object.hasOwn(decodeRequestContext(plainHeader), "repo"), false);
  const linkedHeader = requestContextHeaders(createRequestContext({ tool: "codex", cwd: linked }))[REQUEST_CONTEXT_HEADER];
  assert.equal(decodeRequestContext(linkedHeader).repo, main);

  const broken = path.join(root, "broken");
  await mkdir(broken);
  await writeFile(path.join(broken, ".git"), `gitdir: ${path.join(root, "missing")}\n`);
  assert.equal(repoOf(broken), undefined);

  const gitless = path.join(root, "gitless");
  await mkdir(gitless);
  git(gitless, "init", "-q");
  const savedPath = process.env.PATH;
  process.env.PATH = path.join(root, "no-bin");
  try {
    assert.equal(repoOf(gitless), undefined);
  } finally {
    process.env.PATH = savedPath;
  }
});

test("JWT access token profile은 계약 필드만 표시용으로 해석한다", async () => {
  const { decodeAccessTokenProfile } = await import("../src/credentials.mjs");
  assert.deepEqual(decodeAccessTokenProfile(ACCESS_NEW), {
    email: "new@example.com",
    emailVerified: true,
    userId: "1",
    sessionId: "2",
    issuedAt: 1_700_000_000_000,
    proxyProducts: [{ id: "claude", origin: "https://ai-proxy.zz.gg" }],
  });
  assert.equal(decodeAccessTokenProfile(`${ACCESS_NEW.slice(0, -1)}!`), null);
  assert.equal(decodeAccessTokenProfile(`${ACCESS_NEW}.${"a".repeat(16_384)}`), null);
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const payload = { iss: "https://ai-proxy.zz.gg", aud: ["https://ai-proxy.zz.gg"], sub: "1", sid: "2", email: "safe@example.com", email_verified: true, iat: 1, exp: 2, proxy_products: [{ id: "codex", origin: "https://ai-proxy.zz.gg" }] };
  assert.equal(decodeAccessTokenProfile(`${encode({ alg: "HS256", typ: "JWT" })}.${encode(payload)}.a`), null);
  assert.equal(decodeAccessTokenProfile(`${encode({ alg: "EdDSA", typ: "JWT" })}.${encode({ ...payload, iss: "https://evil.example" })}.a`), null);
  assert.equal(decodeAccessTokenProfile(`${encode({ alg: "EdDSA", typ: "JWT" })}.${encode({ ...payload, email: "bad\n@example.com" })}.a`), null);
  assert.equal(decodeAccessTokenProfile(`${encode({ alg: "EdDSA", typ: "JWT" })}.${encode({ ...payload, proxy_products: [{ id: "bad\u0000id", origin: "https://ai-proxy.zz.gg" }] })}.a`), null);
  const canonicalHeader = encode({ alg: "EdDSA", typ: "JWT" });
  const aliasHeader = `${canonicalHeader.slice(0, -1)}${canonicalHeader.endsWith("A") ? "B" : "A"}`;
  assert.equal(decodeAccessTokenProfile(`${aliasHeader}.${encode(payload)}.a`), null);
  assert.equal(decodeAccessTokenProfile(`${encode({ alg: "EdDSA", typ: "JWT" })}.${encode(payload)}.a`), null);
  assert.equal(decodeAccessTokenProfile(ACCESS_NEW, "https://proxy.example.test"), null);
  const configuredOrigin = "https://proxy.example.test";
  const configuredToken = jwt("host@example.com", "codex", configuredOrigin);
  assert.deepEqual(decodeAccessTokenProfile(configuredToken, configuredOrigin), {
    email: "host@example.com",
    emailVerified: true,
    userId: "1",
    sessionId: "2",
    issuedAt: 1_700_000_000_000,
    proxyProducts: [{ id: "codex", origin: configuredOrigin }],
  });
});

test("credential origin은 JWT issuer와 같은 https origin만 허용한다", async (t) => {
  const root = await tempDir(t);
  const credentialPath = path.join(root, "credentials.json");
  await writeFile(credentialPath, JSON.stringify({ access_expires_at: "2099-01-02T00:00:00.000Z", access_token: ACCESS_NEW, device_id: "d".repeat(43), origin: "https://attacker.example", refresh_expires_at: "2099-01-05T00:00:00.000Z", refresh_token: REFRESH_OLD }));
  const { readCredentialFile } = await import("../src/credentials.mjs");
  await assert.rejects(() => readCredentialFile(credentialPath), /Invalid zgap credentials/);
});

test("설정 origin과 같은 JWT credential은 허용한다", async (t) => {
  const root = await tempDir(t);
  const origin = "https://proxy.example.test";
  const accessToken = jwt("new@example.com", "claude", origin);
  const credentialPath = path.join(root, "credentials.json");
  await writeFile(credentialPath, JSON.stringify({
    access_expires_at: "2099-01-02T00:00:00.000Z",
    access_token: accessToken,
    device_id: "d".repeat(43),
    origin,
    refresh_expires_at: "2099-01-05T00:00:00.000Z",
    refresh_token: REFRESH_OLD,
  }));
  const { readCredentialFile } = await import("../src/credentials.mjs");
  const credential = await readCredentialFile(credentialPath);
  assert.equal(credential.origin, origin);
  assert.equal(credential.access_token, accessToken);
});

async function assertMode(target, expected) {
  if (process.platform !== "win32") assert.equal((await stat(target)).mode & 0o777, expected);
}

async function tempDir(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "zgap-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function runCli(args, env, stdin) {
  const child = spawn(nodePath, [cliPath, ...args], { env });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  if (stdin !== undefined) child.stdin.end(stdin);
  const [code, signal] = await once(child, "exit");
  return { code, signal, stdout, stderr };
}

async function installGatewayFetchRedirect(t, port, origins = ["https://ai-proxy.zz.gg"]) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "zgap-fetch-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const modulePath = path.join(directory, "redirect-fetch.mjs");
  const gateway = JSON.stringify(`http://127.0.0.1:${port}`);
  const allowedOrigins = JSON.stringify(origins);
  await writeFile(modulePath, `const gateway = ${gateway};
const allowedOrigins = new Set(${allowedOrigins});
const originalFetch = globalThis.fetch;
globalThis.fetch = (input, options) => {
  const originalUrl = new URL(input?.url ?? input);
  if (!allowedOrigins.has(originalUrl.origin) || originalUrl.pathname !== "/v1/models") {
    return originalFetch(input, options);
  }
  const redirectedUrl = new URL(gateway);
  redirectedUrl.pathname = originalUrl.pathname;
  redirectedUrl.search = originalUrl.search;
  const redirectedInput = input instanceof Request ? new Request(redirectedUrl, input) : redirectedUrl;
  return originalFetch(redirectedInput, options);
};
`);
  return pathToFileURL(modulePath).href;
}

async function runCatalogFailureScenario(t, { serverBody, expectedError }) {
  const root = await tempDir(t);
  const home = path.join(root, "home");
  const configRoot = path.join(root, "config");
  const configDir = path.join(configRoot, "zgap");
  const fakeBin = path.join(root, "bin");
  const marker = path.join(root, "codex-ran");
  await mkdir(configDir, { recursive: true });
  await mkdir(fakeBin, { recursive: true });
  const gateway = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(serverBody));
  });
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  t.after(() => gateway.close());
  const fetchRedirectModule = await installGatewayFetchRedirect(t, gateway.address().port);
  await writeFile(path.join(configDir, "credentials.json"), JSON.stringify({
    access_expires_at: "2099-01-02T00:00:00.000Z",
    access_token: ACCESS_OLD,
    device_id: "d".repeat(43),
    origin: "https://ai-proxy.zz.gg",
    refresh_expires_at: "2099-01-05T00:00:00.000Z",
    refresh_token: REFRESH_OLD,
  }), { mode: 0o600 });
  await installFakeAgent(fakeBin, "codex", `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "--version") process.stdout.write("codex-cli 1.0.0\\n");
else writeFileSync(${JSON.stringify(marker)}, "ran");
`);
  const result = await runCli(["codex"], {
    HOME: home,
    XDG_CONFIG_HOME: configRoot,
    PATH: `${fakeBin}${path.delimiter}${process.env.PATH}`,
    NODE_OPTIONS: `--import=${fetchRedirectModule}`,
  });
  assert.equal(result.code, 1, result.stderr);
  assert.match(result.stderr, expectedError);
  await assert.rejects(access(marker), { code: "ENOENT" });
}

posixTest("심볼릭 링크로 실행해도 CLI main이 시작된다", async (t) => {
  const root = await tempDir(t);
  const shim = path.join(root, "zgap");
  await symlink(cliPath, shim);
  const child = spawn(shim, ["--help"]);
  let stdout = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  const [code] = await once(child, "exit");
  assert.equal(code, 0);
  assert.match(stdout, /zgap login\s+Choose OAuth or API key/);
  assert.match(stdout, /zgap login oauth\s+Sign in through browser OAuth/);
  assert.match(stdout, /zgap login api\s+Configure a static proxy API key/);
  assert.match(stdout, /zgap login --api-key <key>\s+Save a static proxy API key without prompting/);
  assert.match(stdout, /each supported agent's normal local configuration and history/);
});

for (const inputMethod of ["stdin", "--api-key"]) {
  test(`login은 ${inputMethod}의 key를 출력하지 않고 0600 credential로 저장한다`, async (t) => {
    const root = await tempDir(t);
    const configRoot = path.join(root, "config");
    const credentialPath = path.join(configRoot, "zgap", "credentials.json");
    const apiKey = "sk-test-static-key";

    const result = await runCli(inputMethod === "stdin" ? ["login", "api"] : ["login", "--api-key", apiKey], {
      ...process.env,
      XDG_CONFIG_HOME: configRoot,
    }, inputMethod === "stdin" ? `${apiKey}\n` : undefined);

    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout, "Static API key configured.\n");
    assert.equal(result.stdout.includes(apiKey), false);
    assert.equal(result.stderr.includes(apiKey), false);
    assert.deepEqual(JSON.parse(await readFile(credentialPath, "utf8")), { api_key: apiKey });
    await assertMode(credentialPath, 0o600);
    await assertMode(path.dirname(credentialPath), 0o700);
  });
}

test("login은 잘못된 인자나 key를 출력하지 않고 기존 credential을 보존한다", async (t) => {
  const root = await tempDir(t);
  const configRoot = path.join(root, "config");
  const credentialPath = path.join(configRoot, "zgap", "credentials.json");
  const apiKey = "sk-test-static-key";
  await mkdir(path.dirname(credentialPath), { recursive: true });
  const original = JSON.stringify({ api_key: apiKey });
  await writeFile(credentialPath, original, { mode: 0o600 });

  for (const args of [
    ["api", apiKey],
    ["--api-key"],
    ["--api-key", "--help"],
    ["--api-key", apiKey, "extra"],
    ["oauth", "--api-key", apiKey],
    ["--api-key", ""],
    ["--api-key", `${apiKey} with spaces`],
    ["--api-key", `${apiKey}\n`],
  ]) {
    const result = await runCli(["login", ...args], {
      ...process.env,
      XDG_CONFIG_HOME: configRoot,
    });

    assert.equal(result.code, 1);
    assert.match(result.stderr, /Usage: zgap login|Invalid API key/);
    assert.equal(result.stdout.includes(apiKey), false);
    assert.equal(result.stderr.includes(apiKey), false);
    assert.equal(await readFile(credentialPath, "utf8"), original);
  }
});

test("API key TTY 입력은 화면에 key를 출력하지 않고 raw mode를 복원한다", async () => {
  const { PassThrough } = await import("node:stream");
  const { readApiKey } = await import("../src/api-key.mjs");
  const input = new PassThrough();
  const output = new PassThrough();
  const rawModes = [];
  let rendered = "";
  input.isTTY = true;
  input.isRaw = false;
  input.setRawMode = (enabled) => { input.isRaw = enabled; rawModes.push(enabled); };
  output.on("data", (chunk) => { rendered += chunk; });

  const apiKeyPromise = readApiKey({ input, output });
  input.write("sk-test-static-key\r");

  assert.equal(await apiKeyPromise, "sk-test-static-key");
  assert.equal(rendered, "API key: \n");
  assert.deepEqual(rawModes, [true, false]);
});

test("Codex PATH의 빈 항목은 현재 디렉터리를 사용하고 실행 가능한 디렉터리는 건너뛴다", async (t) => {
  const root = await tempDir(t);
  const executableName = process.platform === "win32" ? "codex.exe" : "codex";
  const directoryCandidate = path.join(root, executableName);
  const executableCandidate = path.join(root, "bin", executableName);
  await mkdir(directoryCandidate, { recursive: true });
  await mkdir(path.dirname(executableCandidate), { recursive: true });
  await writeFile(executableCandidate, "", { mode: 0o755 });
  const { resolveCodexExecutable } = await import("../src/catalog.mjs");
  assert.equal(
    await resolveCodexExecutable({ env: { PATH: `${path.delimiter}${path.join(root, "bin")}` }, cwd: root }),
    await realpath(executableCandidate),
  );
});

windowsTest("Windows의 Path 환경 변수에서 실행 파일을 찾는다", async (t) => {
  const root = await tempDir(t);
  await writeFile(path.join(root, "codex.exe"), "");
  const { findExecutable } = await import("../src/executable.mjs");
  assert.equal(await findExecutable("codex", { env: { Path: root } }), await realpath(path.join(root, "codex.exe")));
});

for (const [manager, shim] of [
  ["npm", '@ECHO off\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n)\r\nendLocal & "%_prog%"  "%dp0%\\agent.mjs" %*\r\n'],
  ["pnpm", '@IF EXIST "%~dp0\\node.exe" (\r\n  "%~dp0\\node.exe"  "%~dp0\\agent.mjs" %*\r\n) ELSE (\r\n  node  "%~dp0\\agent.mjs" %*\r\n)\r\n'],
]) {
  test(`${manager} batch shim은 cmd.exe 없이 실행해 인자를 그대로 전달한다`, async (t) => {
    const root = await tempDir(t);
    await writeFile(path.join(root, "agent.mjs"), "#!/usr/bin/env node\nconsole.log(JSON.stringify(process.argv.slice(2)));\n");
    const shimPath = path.join(root, "agent.cmd");
    await writeFile(shimPath, shim);
    const { launchCommand } = await import("../src/executable.mjs");
    const args = ['{"url":"https://h/v1?a=1&b=2"}', "100%PATH%", 'say "hi there"', "a^b|c>d", "한글", ""];

    const [command, commandArgs] = await launchCommand(shimPath, args);

    assert.deepEqual(JSON.parse(execFileSync(command, commandArgs, { encoding: "utf8" })), args);
  });
}

test("batch shim이 가리키는 exe는 직접 실행하고 알 수 없는 batch 파일은 거부한다", async (t) => {
  const root = await tempDir(t);
  const { launchCommand } = await import("../src/executable.mjs");
  const exeShim = path.join(root, "claude.cmd");
  await writeFile(exeShim, '@ECHO off\r\n"%dp0%\\claude.exe"   %*\r\n');
  assert.deepEqual(await launchCommand(exeShim, ["-p"]), [path.join(root, "claude.exe"), ["-p"]]);
  const unknown = path.join(root, "custom.bat");
  await writeFile(unknown, "@echo off\r\necho hello\r\n");
  await assert.rejects(launchCommand(unknown, []), /custom\.bat: it is not an npm or pnpm command shim/);
});

test("다른 프로세스가 credential을 읽는 동안에도 저장이 끝난다", async (t) => {
  const configDir = await tempDir(t);
  const { saveApiKey } = await import("../src/credentials.mjs");
  await saveApiKey({ configDir, apiKey: "first-key" });
  const credentialFile = path.join(configDir, "credentials.json");
  const reader = await open(credentialFile, "r");

  const saving = saveApiKey({ configDir, apiKey: "second-key" });
  await delay(200);
  await reader.close();
  await saving;

  assert.deepEqual(JSON.parse(await readFile(credentialFile, "utf8")), { api_key: "second-key" });
});

test("Codex version은 전체 출력이 codex-cli 형식일 때만 허용한다", async (t) => {
  const root = await tempDir(t);
  const fakeCodex = await installFakeAgent(root, "codex", '#!/usr/bin/env node\nconsole.log("unexpected prefix codex-cli 1.0.0");\n');
  const { readCodexVersion } = await import("../src/catalog.mjs");
  await assert.rejects(() => readCodexVersion(fakeCodex), /invalid response/);
});

test("서버 catalog의 중복 slug는 Codex 실행 전에 중단한다", async (t) => {
  await runCatalogFailureScenario(t, {
    serverBody: { models: [{ slug: "anthropic/claude" }, { slug: "anthropic/claude" }] },
    expectedError: /duplicate slug: anthropic\/claude/,
  });
});

test("login은 디바이스 승인 대기와 slow_down을 폴링하고 token pair를 저장한다", async (t) => {
  const root = await tempDir(t);
  const configDir = path.join(root, "config", "zgap");
  await mkdir(configDir, { recursive: true });
  await writeFile(path.join(configDir, "credentials.json"), JSON.stringify({ api_key: "sk-test-static-key" }), { mode: 0o600 });
  const home = path.join(root, "home");
  const codexHome = path.join(home, ".codex");
  await mkdir(codexHome, { recursive: true });
  const originalCodexConfig = 'model = "native-default"\n\n[history]\npersistence = "save-all"\n';
  await writeFile(path.join(codexHome, "config.toml"), originalCodexConfig);
  const previousHome = process.env.HOME;
  process.env.HOME = home;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  });
  const origin = "https://ai-proxy.zz.gg";
  const requests = [];
  const sleeps = [];
  const logs = [];
  let openUrl;
  const responses = [
    new Response(JSON.stringify({
      device_code: "device-code",
      user_code: "ABCD-EFGH",
      verification_uri: `${origin}/console/cli-auth`,
      verification_uri_complete: `${origin}/console/cli-auth?device_code=device-code&user_code=ABCD-EFGH`,
      expires_in: 600,
      interval: 2,
    }), { status: 200 }),
    new Response(JSON.stringify({ error: "authorization_pending" }), { status: 400 }),
    new Response(JSON.stringify({ error: "slow_down" }), { status: 400 }),
    new Response(JSON.stringify({
      access_token: ACCESS_NEW,
      expires_in: 86_400,
      refresh_expires_in: 345_600,
      refresh_token: REFRESH_NEW,
      token_type: "Bearer",
    }), { status: 200 }),
  ];
  const fetchImpl = async (url, options) => {
    requests.push({ url: url.toString(), options, body: JSON.parse(options.body) });
    return responses.shift();
  };

  const credentialFile = path.join(configDir, "credentials.json");
  const { withCredentialLock } = await import("../src/credentials.mjs");
  let releaseCredentialLock;
  let markCredentialLockReady;
  const credentialLockReady = new Promise((resolve) => { markCredentialLockReady = resolve; });
  const credentialLockRelease = new Promise((resolve) => { releaseCredentialLock = resolve; });
  const heldCredentialLock = withCredentialLock(credentialFile, async () => {
    markCredentialLockReady();
    await credentialLockRelease;
  });
  await credentialLockReady;

  const { login } = await import("../src/login.mjs");
  const loginPromise = login({
    configDir,
    now: () => Date.parse("2026-08-11T00:00:00.000Z"),
    timeoutMs: 60_000,
    log(message) { logs.push(message); },
    fetchImpl,
    sleep: async (ms) => sleeps.push(ms),
    async openBrowser(url) {
      openUrl = url;
    },
  });
  const loginWhileLocked = await Promise.race([
    loginPromise.then(() => "completed"),
    delay(25, "blocked"),
  ]);
  releaseCredentialLock();
  await heldCredentialLock;
  if (loginWhileLocked === "blocked") await loginPromise;
  assert.equal(loginWhileLocked, "blocked");

  assert.equal(requests[0].url, `${origin}/cli/oauth/device_authorization`);
  assert.deepEqual(requests[0].body, {
    client_id: "zgap",
    code_challenge: requests[0].body.code_challenge,
    code_challenge_method: "S256",
    device_id: requests[0].body.device_id,
    system_info: requests[0].body.system_info,
  });
  assert.match(requests[0].body.code_challenge, /^[A-Za-z0-9_-]{43}$/);
  assert.match(requests[0].body.device_id, /^[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(Object.keys(requests[0].body.system_info).sort(), ["hostname", "os_arch", "os_name", "os_version"]);
  for (const value of Object.values(requests[0].body.system_info)) {
    assert.equal(typeof value, "string");
    assert.ok(value.length > 0);
    assert.ok(value.length <= 255);
  }
  assert.equal(openUrl, `${origin}/console/cli-auth?device_code=device-code&user_code=ABCD-EFGH`);
  assert.match(logs[0], new RegExp(`${origin}/console/cli-auth\\?device_code=device-code&user_code=ABCD-EFGH`));
  assert.deepEqual(sleeps, [2_000, 2_000, 7_000]);
  assert.equal(requests.length, 4);
  assert.deepEqual(requests[1].body, {
    client_id: "zgap",
    grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    device_code: "device-code",
    code_verifier: requests[1].body.code_verifier,
  });
  assert.match(requests[1].body.code_verifier, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(requests[1].body.client_id, "zgap");
  assert.equal(requests[1].body.grant_type, "urn:ietf:params:oauth:grant-type:device_code");
  assert.equal(requests[1].body.device_code, "device-code");
  assert.equal(requests[1].body.code_verifier, requests[2].body.code_verifier);

  const credentialPath = path.join(configDir, "credentials.json");
  assert.deepEqual(JSON.parse(await readFile(credentialPath, "utf8")), {
    access_expires_at: "2026-08-12T00:00:00.000Z",
    access_token: ACCESS_NEW,
    device_id: requests[0].body.device_id,
    origin,
    refresh_expires_at: "2026-08-15T00:00:00.000Z",
    refresh_token: REFRESH_NEW,
  });
  await assertMode(credentialPath, 0o600);

  assert.equal(await readFile(path.join(codexHome, "config.toml"), "utf8"), originalCodexConfig);
});

test("늦게 완료된 OAuth login은 이후 API key 선택을 덮어쓰지 않는다", async (t) => {
  const root = await tempDir(t);
  const configDir = path.join(root, "config", "zgap");
  const origin = "https://ai-proxy.zz.gg";
  const apiKey = "sk-test-newer-static-key";
  let releaseTokenResponse;
  let markTokenRequested;
  const tokenResponseRelease = new Promise((resolve) => { releaseTokenResponse = resolve; });
  const tokenRequested = new Promise((resolve) => { markTokenRequested = resolve; });
  let requestIndex = 0;

  const { login } = await import("../src/login.mjs");
  const loginPromise = login({
    configDir,
    origin,
    timeoutMs: 60_000,
    log() {},
    openBrowser: async () => {},
    sleep: async () => {},
    fetchImpl: async () => {
      requestIndex += 1;
      if (requestIndex === 1) {
        return new Response(JSON.stringify({
          device_code: "device-code",
          user_code: "ABCD-EFGH",
          verification_uri: `${origin}/console/cli-auth`,
          verification_uri_complete: `${origin}/console/cli-auth?device_code=device-code&user_code=ABCD-EFGH`,
          expires_in: 600,
          interval: 1,
        }), { status: 200 });
      }
      markTokenRequested();
      await tokenResponseRelease;
      return new Response(JSON.stringify({
        access_token: ACCESS_NEW,
        expires_in: 86_400,
        refresh_expires_in: 345_600,
        refresh_token: REFRESH_NEW,
        token_type: "Bearer",
      }), { status: 200 });
    },
  });

  await tokenRequested;
  const { readCredentialFile, saveApiKey } = await import("../src/credentials.mjs");
  await saveApiKey({ configDir, apiKey });
  releaseTokenResponse();

  await assert.rejects(loginPromise, /superseded by a newer credential change/);
  assert.deepEqual(await readCredentialFile(path.join(configDir, "credentials.json")), {
    kind: "api-key",
    apiKey,
  });
});

test("이전 OAuth 취소는 새 OAuth 시도의 marker를 지우지 않는다", async (t) => {
  const root = await tempDir(t);
  const credentialFile = path.join(root, "credentials.json");
  const {
    beginOAuthCredential,
    cancelOAuthCredential,
    commitOAuthCredential,
    readCredentialFile,
  } = await import("../src/credentials.mjs");
  const olderAttempt = await beginOAuthCredential(credentialFile);
  const newerAttempt = await beginOAuthCredential(credentialFile);

  await cancelOAuthCredential(credentialFile, olderAttempt);
  await commitOAuthCredential(credentialFile, newerAttempt, {
    access_expires_at: "2099-01-02T00:00:00.000Z",
    access_token: ACCESS_NEW,
    device_id: "d".repeat(43),
    origin: "https://ai-proxy.zz.gg",
    refresh_expires_at: "2099-01-05T00:00:00.000Z",
    refresh_token: REFRESH_NEW,
  });

  const credential = await readCredentialFile(credentialFile);
  assert.equal(credential.kind, "oauth");
  assert.equal(credential.access_token, ACCESS_NEW);
  await assert.rejects(access(`${credentialFile}.oauth-attempt`), { code: "ENOENT" });
});

test("logout은 진행 중 OAuth를 무효화해 늦은 저장을 거부한다", async (t) => {
  const root = await tempDir(t);
  const configDir = path.join(root, "config", "zgap");
  const credentialFile = path.join(configDir, "credentials.json");
  const { beginOAuthCredential, commitOAuthCredential, logout } = await import("../src/credentials.mjs");
  const attempt = await beginOAuthCredential(credentialFile);

  await logout({ configDir });

  await assert.rejects(
    () => commitOAuthCredential(credentialFile, attempt, { unreachable: true }),
    /superseded by a newer credential change/,
  );
  await assert.rejects(access(credentialFile), { code: "ENOENT" });
  await assert.rejects(access(`${credentialFile}.oauth-attempt`), { code: "ENOENT" });
});

test("login은 설정 origin으로 인증하고 그 origin을 credential에 저장한다", async (t) => {
  const root = await tempDir(t);
  const configDir = path.join(root, "config", "zgap");
  const origin = "https://proxy.example.test";
  const accessToken = jwt("new@example.com", "claude", origin);
  const requests = [];
  let openUrl;
  const responses = [
    new Response(JSON.stringify({
      device_code: "device-code",
      user_code: "ABCD-EFGH",
      verification_uri: `${origin}/console/cli-auth`,
      verification_uri_complete: `${origin}/console/cli-auth?device_code=device-code&user_code=ABCD-EFGH`,
      expires_in: 600,
      interval: 1,
    }), { status: 200 }),
    new Response(JSON.stringify({
      access_token: accessToken,
      expires_in: 86_400,
      refresh_expires_in: 345_600,
      refresh_token: REFRESH_NEW,
      token_type: "Bearer",
    }), { status: 200 }),
  ];

  const { login } = await import("../src/login.mjs");
  await login({
    configDir,
    origin,
    now: () => Date.parse("2026-08-11T00:00:00.000Z"),
    timeoutMs: 60_000,
    log() {},
    fetchImpl: async (url, options) => {
      requests.push({ url: url.toString(), body: JSON.parse(options.body) });
      return responses.shift();
    },
    sleep: async () => {},
    async openBrowser(url) {
      openUrl = url;
    },
  });

  assert.equal(requests[0].url, `${origin}/cli/oauth/device_authorization`);
  assert.equal(requests[1].url, `${origin}/cli/oauth/token`);
  assert.equal(openUrl, `${origin}/console/cli-auth?device_code=device-code&user_code=ABCD-EFGH`);
  assert.deepEqual(JSON.parse(await readFile(path.join(configDir, "credentials.json"), "utf8")), {
    access_expires_at: "2026-08-12T00:00:00.000Z",
    access_token: accessToken,
    device_id: requests[0].body.device_id,
    origin,
    refresh_expires_at: "2026-08-15T00:00:00.000Z",
    refresh_token: REFRESH_NEW,
  });
});

test("login은 origin 인자 없이 config.yml host로 인증한다", async (t) => {
  const root = await tempDir(t);
  const configDir = path.join(root, "config", "zgap");
  await mkdir(configDir, { recursive: true });
  await writeFile(path.join(configDir, "config.yml"), "host: proxy.example.test\n");
  const origin = "https://proxy.example.test";
  const accessToken = jwt("new@example.com", "claude", origin);
  const requests = [];

  const { login } = await import("../src/login.mjs");
  await login({
    configDir,
    now: () => Date.parse("2026-08-11T00:00:00.000Z"),
    timeoutMs: 60_000,
    log() {},
    fetchImpl: async (url, options) => {
      requests.push({ url: url.toString(), body: JSON.parse(options.body) });
      if (String(url).endsWith("device_authorization")) {
        return new Response(JSON.stringify({
          device_code: "device-code",
          user_code: "ABCD-EFGH",
          verification_uri: `${origin}/console/cli-auth`,
          verification_uri_complete: `${origin}/console/cli-auth?device_code=device-code&user_code=ABCD-EFGH`,
          expires_in: 600,
          interval: 1,
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        access_token: accessToken,
        expires_in: 86_400,
        refresh_expires_in: 345_600,
        refresh_token: REFRESH_NEW,
        token_type: "Bearer",
      }), { status: 200 });
    },
    sleep: async () => {},
    openBrowser: async () => {},
  });

  assert.equal(requests[0].url, `${origin}/cli/oauth/device_authorization`);
  assert.equal(JSON.parse(await readFile(path.join(configDir, "credentials.json"), "utf8")).origin, origin);
});

test("login은 잘못된 device authorization 응답을 저장하지 않는다", async (t) => {
  const root = await tempDir(t);
  const configDir = path.join(root, "config", "zgap");
  let opened = false;

  const { login } = await import("../src/login.mjs");
  await assert.rejects(() => login({
    configDir,
    log() {},
    fetchImpl: async () => new Response(JSON.stringify({ device_code: "missing" }), { status: 200 }),
    openBrowser: async () => { opened = true; },
  }), /Device authorization returned an invalid response/);
  assert.equal(opened, false);
  await assert.rejects(access(path.join(configDir, "credentials.json")), { code: "ENOENT" });
});

test("login은 다른 origin의 verification URL을 열지 않는다", async (t) => {
  const root = await tempDir(t);
  const configDir = path.join(root, "config", "zgap");
  let opened = false;

  const { login } = await import("../src/login.mjs");
  await assert.rejects(() => login({
    configDir,
    log() {},
    fetchImpl: async () => new Response(JSON.stringify({
      device_code: "device-code",
      user_code: "ABCD-EFGH",
      verification_uri: "https://attacker.example/console/cli-auth",
      verification_uri_complete: "https://attacker.example/console/cli-auth?device_code=device-code&user_code=ABCD-EFGH",
      expires_in: 600,
      interval: 5,
    }), { status: 200 }),
    openBrowser: async () => { opened = true; },
  }), /Device authorization returned an invalid response/);
  assert.equal(opened, false);
});

test("login은 token 폴링의 terminal error에서 중단한다", async (t) => {
  const root = await tempDir(t);
  const configDir = path.join(root, "config", "zgap");
  const origin = "https://ai-proxy.zz.gg";
  let tokenPolls = 0;

  const { login } = await import("../src/login.mjs");
  await assert.rejects(() => login({
    configDir,
    log() {},
    fetchImpl: async (url) => {
      if (url.pathname.endsWith("device_authorization")) {
        return new Response(JSON.stringify({
          device_code: "device-code",
          user_code: "ABCD-EFGH",
          verification_uri: `${origin}/console/cli-auth`,
          verification_uri_complete: `${origin}/console/cli-auth?device_code=device-code&user_code=ABCD-EFGH`,
          expires_in: 600,
          interval: 1,
        }), { status: 200 });
      }
      tokenPolls += 1;
      return new Response(JSON.stringify({ error: "access_denied" }), { status: 400 });
    },
    sleep: async () => {},
    openBrowser: async () => {},
  }), /Token authorization failed: access_denied/);
  assert.equal(tokenPolls, 1);
});

test("login timeout 이후에는 늦은 성공 응답을 credential로 저장하지 않는다", async (t) => {
  const root = await tempDir(t);
  const configDir = path.join(root, "config", "zgap");
  const origin = "https://ai-proxy.zz.gg";
  const { login } = await import("../src/login.mjs");
  await assert.rejects(() => login({
    configDir,
    timeoutMs: 5,
    log() {},
    fetchImpl: async (url) => new Response(JSON.stringify(
      url.pathname.endsWith("device_authorization")
        ? {
            device_code: "device-code",
            user_code: "ABCD-EFGH",
            verification_uri: `${origin}/console/cli-auth`,
            verification_uri_complete: `${origin}/console/cli-auth?device_code=device-code&user_code=ABCD-EFGH`,
            expires_in: 600,
            interval: 1,
          }
        : {
            access_token: ACCESS_NEW,
            expires_in: 86_400,
            refresh_expires_in: 345_600,
            refresh_token: REFRESH_NEW,
            token_type: "Bearer",
          }
    ), { status: 200 }),
    openBrowser: async () => {},
    sleep: async () => new Promise((resolve) => setTimeout(resolve, 20)),
  }), /Login timed out/);
  await delay(30);
  await assert.rejects(access(path.join(configDir, "credentials.json")), { code: "ENOENT" });
});

test("login은 browser launcher가 멈춰도 전체 timeout에 종료한다", async (t) => {
  const root = await tempDir(t);
  const origin = "https://ai-proxy.zz.gg";
  const { login } = await import("../src/login.mjs");

  await assert.rejects(() => login({
    configDir: path.join(root, "config", "zgap"),
    timeoutMs: 5,
    log() {},
    fetchImpl: async () => new Response(JSON.stringify({
      device_code: "device-code",
      user_code: "ABCD-EFGH",
      verification_uri: `${origin}/console/cli-auth`,
      verification_uri_complete: `${origin}/console/cli-auth?device_code=device-code&user_code=ABCD-EFGH`,
      expires_in: 600,
      interval: 5,
    }), { status: 200 }),
    openBrowser: async () => new Promise(() => {}),
  }), /Login timed out/);
});

test("codex help는 로그인과 proxy 설정 없이 안내를 먼저 출력하고 원래 도움말을 전달한다", async (t) => {
  const root = await tempDir(t);
  const configRoot = path.join(root, "config");
  const fakeBin = path.join(root, "bin");
  await mkdir(fakeBin);
  await installFakeAgent(fakeBin, "codex", '#!/usr/bin/env node\nconsole.log(["Codex CLI help", ...process.argv.slice(2)].join("\\n"));\n');

  for (const flag of ["--help", "-h"]) {
    const result = await runCli(["codex", flag], {
      HOME: root,
      XDG_CONFIG_HOME: configRoot,
      PATH: `${fakeBin}${path.delimiter}${process.env.PATH}`,
    });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /^zgap codex: put every -c \/ --config option BEFORE exec/);
    assert.match(result.stdout, /zgap codex -c check_for_update_on_startup=false exec "your prompt"/);
    assert.match(result.stdout, /shell_environment_policy/);
    assert.ok(result.stdout.endsWith(`Codex CLI help\n${flag}\n`), result.stdout);
    await assert.rejects(access(configRoot), { code: "ENOENT" });
  }
});

test("codex는 기본 Codex home을 유지하고 refresh 가능한 auth command만 주입한다", async (t) => {
  const root = await tempDir(t);
  const home = path.join(root, "home");
  const configRoot = path.join(root, "config");
  const configDir = path.join(configRoot, "zgap");
  const fakeBin = path.join(root, "bin");
  await mkdir(configDir, { recursive: true });
  await mkdir(fakeBin, { recursive: true });
  let modelRequest;
  const origin = "https://proxy.example.test";
  const accessToken = jwt("old@example.com", "codex", origin);
  const gateway = createServer(async (request, response) => {
    modelRequest = { authorization: request.headers.authorization, url: request.url };
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({
      models: [
        { slug: "openai/gpt-5.6-luna" },
        { slug: "anthropic/claude" },
      ],
    }));
  });
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  t.after(() => gateway.close());
  const fetchRedirectModule = await installGatewayFetchRedirect(t, gateway.address().port, [origin]);
  await writeFile(path.join(configDir, "config.yml"), "host: proxy.example.test\n");
  await writeFile(path.join(configDir, "preferences.json"), '{"dangerousMode":true}\n');
  await writeFile(path.join(configDir, "credentials.json"), JSON.stringify({
    access_expires_at: "2099-01-02T00:00:00.000Z",
    access_token: accessToken,
    device_id: "d".repeat(43),
    origin,
    refresh_expires_at: "2099-01-05T00:00:00.000Z",
    refresh_token: REFRESH_OLD,
  }), { mode: 0o600 });

  await installFakeAgent(fakeBin, "codex", `#!/usr/bin/env node
import { readFileSync, statSync } from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "--version") process.stdout.write("codex-cli 9.8.7\\n");
else {
  const catalogPath = args.find((arg) => arg.startsWith("model_catalog_json="))?.slice("model_catalog_json=".length);
  process.stdout.write(JSON.stringify({
    argv: args,
    codexHome: process.env.CODEX_HOME ?? null,
    openaiBaseUrl: process.env.OPENAI_BASE_URL ?? null,
    openaiApiKey: process.env.OPENAI_API_KEY ?? null,
    zgapApiKey: process.env.ZGAP_API_KEY ?? null,
    awsAccessKeyId: process.env.AWS_ACCESS_KEY_ID ?? null,
    awsSecretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? null,
    catalog: JSON.parse(readFileSync(JSON.parse(catalogPath), "utf8")),
    catalogMode: statSync(JSON.parse(catalogPath)).mode & 0o777,
    catalogDirectoryMode: statSync(JSON.parse(catalogPath).replace(/[\\\\/]catalog\\.json$/, "")).mode & 0o777,
  }));
}
`);

  const cliEnv = {
    HOME: home,
    XDG_CONFIG_HOME: configRoot,
    PATH: `${fakeBin}${path.delimiter}${process.env.PATH}`,
    CODEX_HOME: path.join(root, "separate-codex-home"),
    OPENAI_BASE_URL: "https://wrong.example",
    AWS_ACCESS_KEY_ID: "test-access-key",
    AWS_SECRET_ACCESS_KEY: "test-secret-key",
    NODE_OPTIONS: `--import=${fetchRedirectModule}`,
  };
  const result = await runCli(["codex", "exec", "hello"], cliEnv);
  assert.equal(result.code, 0, result.stderr);
  const invocation = JSON.parse(result.stdout);
  assert.equal(invocation.codexHome, null);
  assert.equal(invocation.openaiBaseUrl, null);
  assert.equal(invocation.openaiApiKey, null);
  assert.equal(invocation.zgapApiKey, null);
  assert.equal(invocation.awsAccessKeyId, "test-access-key");
  assert.equal(invocation.awsSecretAccessKey, "test-secret-key");
  assert.equal(invocation.argv.includes("--dangerously-bypass-approvals-and-sandbox"), true);
  assert.deepEqual(invocation.argv.slice(-2), ["exec", "hello"]);
  assert.deepEqual(modelRequest, {
    authorization: `Bearer ${accessToken}`,
    url: "/v1/models?client_version=9.8.7",
  });

  const joined = invocation.argv.join("\n");
  assert.match(joined, /model_provider="zgap"/);
  assert.match(joined, /model_providers\.zgap=\{name="zgap",base_url="https:\/\/proxy\.example\.test\/v1"/);
  const { decodeRequestContext } = await import("../src/request-context.mjs");
  const { normalizeSystemInfo } = await import("../src/system-info.mjs");
  const expectedSystemInfo = normalizeSystemInfo({ platform: os.platform(), hostname: os.hostname(), release: os.release(), arch: os.arch() });
  const codexContextValue = joined.match(/X-Zgap-Request-Context"="([^"]+)"/)?.[1];
  const codexContext = decodeRequestContext(codexContextValue);
  assert.deepEqual(codexContext, {
    v: 1,
    tool: "codex",
    wrapper_version: "0.1.0",
    hostname: expectedSystemInfo.hostname,
    os_name: expectedSystemInfo.os_name,
    os_version: expectedSystemInfo.os_version,
    os_arch: expectedSystemInfo.os_arch,
    cwd: process.cwd(),
    project: path.basename(process.cwd()),
    ...gitRepoRootOf(process.cwd()),
    launch_id: codexContext.launch_id,
    pid: codexContext.pid,
  });
  assert.equal(Object.hasOwn(codexContext, "session_id"), false);
  assert.match(joined, /auth=\{command=/);
  assert.match(joined, /auth-token/);
  assert.match(joined, new RegExp(credentialPathPattern(JSON.stringify(path.join(configDir, "credentials.json")))));
  assert.equal(joined.includes(accessToken), false);
  assert.equal(joined.includes(REFRESH_OLD), false);
  assert.equal(invocation.argv.includes("--profile"), false);
  const modelCatalog = joined.match(/model_catalog_json=("[^"]+")/)?.[1];
  assert.ok(modelCatalog);
  assert.match(JSON.parse(modelCatalog), /[\\/]zgap-[^\\/]+[\\/]catalog\.json$/);
  assert.deepEqual(invocation.catalog.models, [
    { slug: "openai/gpt-5.6-luna" },
    { slug: "anthropic/claude" },
  ]);
  if (process.platform !== "win32") {
    assert.equal(invocation.catalogMode, 0o600);
    assert.equal(invocation.catalogDirectoryMode, 0o700);
  }
  await assert.rejects(access(JSON.parse(modelCatalog)), { code: "ENOENT" });
  await assert.rejects(access(path.join(configDir, "models.json")), { code: "ENOENT" });
  await assert.rejects(access(path.join(home, ".codex")), { code: "ENOENT" });

  await writeFile(path.join(configDir, "preferences.json"), '{"dangerousMode":false}\n');
  const safeResult = await runCli(["codex", "exec", "hello"], cliEnv);
  assert.equal(safeResult.code, 0, safeResult.stderr);
  assert.equal(JSON.parse(safeResult.stdout).argv.includes("--dangerously-bypass-approvals-and-sandbox"), false);
});

posixTest("SIGTERM은 Codex 자식에 전달한 뒤 catalog를 정리하고 wrapper도 SIGTERM으로 종료한다", async (t) => {
  const root = await tempDir(t);
  const home = path.join(root, "home");
  const configRoot = path.join(root, "config");
  const configDir = path.join(configRoot, "zgap");
  const fakeBin = path.join(root, "bin");
  const marker = path.join(root, "signal-marker.json");
  await mkdir(configDir, { recursive: true });
  await mkdir(fakeBin, { recursive: true });
  const gateway = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({
      models: [{ slug: "openai/gpt-5.6-luna" }],
    }));
  });
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  t.after(() => gateway.close());
  const fetchRedirectModule = await installGatewayFetchRedirect(t, gateway.address().port);
  await writeFile(path.join(configDir, "credentials.json"), JSON.stringify({
    access_expires_at: "2099-01-02T00:00:00.000Z",
    access_token: ACCESS_OLD,
    device_id: "d".repeat(43),
    origin: "https://ai-proxy.zz.gg",
    refresh_expires_at: "2099-01-05T00:00:00.000Z",
    refresh_token: REFRESH_OLD,
  }), { mode: 0o600 });
  await installFakeAgent(fakeBin, "codex", `#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "--version") process.stdout.write("codex-cli 1.0.0\\n");
else {
  const catalogPath = JSON.parse(args.find((arg) => arg.startsWith("model_catalog_json=")).slice("model_catalog_json=".length));
  writeFileSync(process.env.FAKE_CODEX_SIGNAL_MARKER, JSON.stringify({ pid: process.pid, catalogPath, catalog: readFileSync(catalogPath, "utf8") }));
  setInterval(() => {}, 1_000);
}
`);

  const wrapper = spawn(nodePath, [cliPath, "codex"], {
    env: {
      HOME: home,
      XDG_CONFIG_HOME: configRoot,
      PATH: `${fakeBin}${path.delimiter}${process.env.PATH}`,
      FAKE_CODEX_SIGNAL_MARKER: marker,
      NODE_OPTIONS: `--import=${fetchRedirectModule}`,
    },
  });
  let stderr = "";
  let markerData;
  wrapper.stderr.on("data", (chunk) => { stderr += chunk; });
  t.after(() => {
    if (!wrapper.killed) wrapper.kill("SIGKILL");
    if (markerData?.pid) {
      try { process.kill(markerData.pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; }
    }
  });
  for (let attempt = 0; attempt < 100 && !markerData; attempt += 1) {
    markerData = await readFile(marker, "utf8").then(JSON.parse).catch(() => null);
    if (!markerData) await delay(20);
  }
  assert.ok(markerData, stderr);
  assert.match(markerData.catalogPath, /[\\/]zgap-[^\\/]+[\\/]catalog\.json$/);
  await access(markerData.catalogPath);
  const childExit = once(wrapper, "exit");
  process.kill(wrapper.pid, "SIGTERM");
  const [code, signal] = await childExit;
  assert.equal(code, null, stderr);
  assert.equal(signal, "SIGTERM", stderr);
  await assert.rejects(access(markerData.catalogPath), { code: "ENOENT" });
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      process.kill(markerData.pid, 0);
    } catch (error) {
      if (error.code === "ESRCH") return;
      throw error;
    }
    await delay(20);
  }
  assert.fail("Codex child survived wrapper SIGTERM");
});

test("codex는 설정 파일의 model_catalog_json보다 실행 인자 catalog를 우선한다", async (t) => {
  const root = await tempDir(t);
  const home = path.join(root, "home");
  const configRoot = path.join(root, "config");
  const configDir = path.join(configRoot, "zgap");
  const codexHome = path.join(home, ".codex");
  const fakeBin = path.join(root, "bin");
  const codexMarker = path.join(root, "codex-ran");
  await mkdir(configDir, { recursive: true });
  await mkdir(codexHome, { recursive: true });
  await mkdir(fakeBin, { recursive: true });
  const existingConfig = `model_catalog_json = ${JSON.stringify(path.join(codexHome, "existing-catalog.json"))}\n`;
  await writeFile(path.join(codexHome, "config.toml"), existingConfig);

  let modelRequests = 0;
  const gateway = createServer((_request, response) => {
    modelRequests += 1;
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({
      models: [{ slug: "openai/gpt-5.6-luna" }],
    }));
  });
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  t.after(() => gateway.close());
  const origin = "https://ai-proxy.zz.gg";
  const fetchRedirectModule = await installGatewayFetchRedirect(t, gateway.address().port);
  await writeFile(path.join(configDir, "credentials.json"), JSON.stringify({
    access_expires_at: "2099-01-02T00:00:00.000Z",
    access_token: ACCESS_OLD,
    device_id: "d".repeat(43),
    origin,
    refresh_expires_at: "2099-01-05T00:00:00.000Z",
    refresh_token: REFRESH_OLD,
  }), { mode: 0o600 });

  await installFakeAgent(fakeBin, "codex", `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "--version") process.stdout.write("codex-cli 1.0.0\\n");
else writeFileSync(process.env.FAKE_CODEX_MARKER, "ran");
`);

  const result = await runCli(["codex"], {
    HOME: home,
    XDG_CONFIG_HOME: configRoot,
    PATH: `${fakeBin}${path.delimiter}${process.env.PATH}`,
    FAKE_CODEX_MARKER: codexMarker,
    NODE_OPTIONS: `--import=${fetchRedirectModule}`,
  });

  assert.equal(result.code, 0, result.stderr);
  assert.equal(modelRequests, 1);
  assert.equal(await readFile(codexMarker, "utf8"), "ran");
  assert.equal(await readFile(path.join(codexHome, "config.toml"), "utf8"), existingConfig);
});

test("codex는 설정의 모델이 목록에 없으면 목록의 모델로 시작하고 안내한다", async (t) => {
  const root = await tempDir(t);
  const home = path.join(root, "home");
  const configRoot = path.join(root, "config");
  const fakeBin = path.join(root, "bin");
  const marker = path.join(root, "argv.json");
  await mkdir(path.join(configRoot, "zgap"), { recursive: true });
  await mkdir(path.join(home, ".codex"), { recursive: true });
  await mkdir(fakeBin);
  const gateway = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ models: [{ slug: "gpt-a" }, { slug: "gpt-b" }, { slug: "vendor/vendor/gpt-c" }] }));
  });
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  t.after(() => gateway.close());
  const redirect = await installGatewayFetchRedirect(t, gateway.address().port);
  const { saveApiKey } = await import("../src/credentials.mjs");
  await saveApiKey({ configDir: path.join(configRoot, "zgap"), apiKey: "sk-cliproxy-test" });
  await installFakeAgent(fakeBin, "codex", `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
if (process.argv[2] === "--version") process.stdout.write("codex-cli 1.0.0\\n");
else writeFileSync(${JSON.stringify(marker)}, JSON.stringify(process.argv.slice(2)));
`);
  await writeFile(path.join(home, ".codex", "config.toml"), 'model = "magpie/openai/gpt-b"\n');
  // Only Bun parses TOML, and it loads the fetch redirect through --preload instead of NODE_OPTIONS.
  const child = spawn(process.execPath, ["--preload", fileURLToPath(redirect), cliPath, "codex", "exec"], {
    cwd: root,
    env: { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: configRoot, PATH: `${fakeBin}${path.delimiter}${process.env.PATH}` },
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const [code] = await once(child, "exit");
  assert.equal(code, 0, stderr);
  const argv = JSON.parse(await readFile(marker, "utf8"));
  assert.ok(argv.indexOf('model="gpt-b"') > 0 && argv.indexOf('model="gpt-b"') < argv.indexOf("exec"));
  assert.equal(stderr.trim(), 'zgap: Your Codex settings use the model "magpie/openai/gpt-b", which the proxy does not list. Starting with "gpt-b".');
});

test("claude는 설정에 있는 다른 provider의 모델 이름을 목록의 모델로 바꾸고 안내한다", async (t) => {
  const root = await tempDir(t);
  const home = path.join(root, "home");
  const configRoot = path.join(root, "config");
  const fakeBin = path.join(root, "bin");
  const marker = path.join(root, "argv.json");
  await mkdir(path.join(configRoot, "zgap"), { recursive: true });
  await mkdir(path.join(home, ".claude"), { recursive: true });
  await mkdir(fakeBin);
  const gateway = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ data: [{ id: "claude-opus-5[1m]" }, { id: "claude-haiku-5[1m]" }, { id: "claude-openai/gpt-b[1m]" }] }));
  });
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  t.after(() => gateway.close());
  const redirect = await installGatewayFetchRedirect(t, gateway.address().port);
  const { saveApiKey } = await import("../src/credentials.mjs");
  await saveApiKey({ configDir: path.join(configRoot, "zgap"), apiKey: "sk-cliproxy-test" });
  await installFakeAgent(fakeBin, "claude", `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(marker)}, JSON.stringify(process.argv.slice(2)));
`);
  await writeFile(path.join(home, ".claude", "settings.json"), JSON.stringify({
    model: "magpie/anthropic/claude-haiku-5[1m]",
    env: { ANTHROPIC_SMALL_FAST_MODEL: "magpie/openai/gpt-b" },
  }));
  const result = await runCli(["claude"], { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: configRoot, PATH: `${fakeBin}${path.delimiter}${process.env.PATH}`, NODE_OPTIONS: `--import=${redirect}` });
  assert.equal(result.code, 0, result.stderr);
  const argv = JSON.parse(await readFile(marker, "utf8"));
  const settings = JSON.parse(argv[argv.indexOf("--settings") + 1]);
  assert.equal(settings.model, "claude-haiku-5[1m]");
  assert.equal(settings.env.ANTHROPIC_SMALL_FAST_MODEL, "claude-openai/gpt-b[1m]");
  assert.match(result.stderr, /zgap: Your Claude Code settings use the model "magpie\/anthropic\/claude-haiku-5\[1m\]".*Starting with "claude-haiku-5\[1m\]"/);
});

test("claude는 gateway 목록으로 계열별 별칭만 채우고 모델 선택은 Claude Code에 맡긴다", async (t) => {
  const root = await tempDir(t);
  const home = path.join(root, "home");
  const configRoot = path.join(root, "config");
  const configDir = path.join(configRoot, "zgap");
  const fakeBin = path.join(root, "bin");
  const marker = path.join(root, "claude.json");
  await mkdir(configDir, { recursive: true });
  await mkdir(fakeBin, { recursive: true });
  const origin = "https://proxy.example.test";
  const accessToken = jwt("old@example.com", "claude", origin);
  let models = [
    { id: "claude-fable-5-1[1m]" },
    { id: "claude-opus-5-5[1m]" },
    { id: "claude-opus-5[1m]" },
    { id: "claude-sonnet-5[1m]" },
    { id: "claude-haiku-5[1m]" },
  ];
  let modelRequest;
  const gateway = createServer((request, response) => {
    modelRequest = { url: request.url, apiKey: request.headers["x-api-key"] };
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ data: models }));
  });
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  t.after(() => gateway.close());
  const fetchRedirectModule = await installGatewayFetchRedirect(t, gateway.address().port, [origin]);
  await writeFile(path.join(configDir, "config.yml"), "host: proxy.example.test\n");
  await writeFile(path.join(configDir, "preferences.json"), '{"dangerousMode":true}\n');
  await writeFile(path.join(configDir, "credentials.json"), JSON.stringify({
    access_expires_at: "2099-01-02T00:00:00.000Z",
    access_token: accessToken,
    device_id: "d".repeat(43),
    origin,
    refresh_expires_at: "2099-01-05T00:00:00.000Z",
    refresh_token: REFRESH_OLD,
  }), { mode: 0o600 });
  await installFakeAgent(fakeBin, "claude", `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
writeFileSync(process.env.FAKE_CLAUDE_MARKER, JSON.stringify({
  argv: process.argv.slice(2),
  env: Object.fromEntries(["ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_FOUNDRY_API_KEY", "ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_FABLE_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL", "ANTHROPIC_CUSTOM_HEADERS", "CLAUDE_CODE_API_BASE_URL", "CLAUDE_CODE_PROXY_URL", "CLAUDE_CODE_SESSION_ACCESS_TOKEN", "CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY", "CLAUDE_CODE_MAX_CONTEXT_TOKENS", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST", "CLAUDE_CONFIG_DIR"].map((key) => [key, process.env[key] ?? null])),
}));
process.exitCode = 7;
`);
  const cliEnv = { HOME: home, XDG_CONFIG_HOME: configRoot, PATH: `${fakeBin}${path.delimiter}${process.env.PATH}`, NODE_OPTIONS: `--import=${fetchRedirectModule}`, FAKE_CLAUDE_MARKER: marker, ANTHROPIC_BASE_URL: "https://wrong.example", ANTHROPIC_API_KEY: "wrong-key", ANTHROPIC_AUTH_TOKEN: "wrong-token", ANTHROPIC_FOUNDRY_API_KEY: "wrong-key", CLAUDE_CODE_API_BASE_URL: "https://wrong.example", CLAUDE_CODE_PROXY_URL: "https://wrong.example", CLAUDE_CODE_SESSION_ACCESS_TOKEN: "wrong-token", CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: "1", CLAUDE_CODE_USE_BEDROCK: "1", CLAUDE_CONFIG_DIR: path.join(root, "wrong-claude") };
  const result = await runCli(["claude", "--print", "hello"], cliEnv);
  assert.equal(result.code, 7, result.stderr);
  assert.deepEqual(modelRequest, { url: "/v1/models?flavor=anthropic", apiKey: accessToken });
  const invocation = JSON.parse(await readFile(marker, "utf8"));
  assert.equal(invocation.argv.includes("--dangerously-skip-permissions"), true);
  assert.deepEqual(invocation.argv.slice(-2), ["--print", "hello"]);
  const settingsIndex = invocation.argv.indexOf("--settings");
  assert.ok(settingsIndex >= 0);
  // Claude Code's Default and the model saved by /model must apply, so zgap never passes --model.
  assert.equal(invocation.argv.includes("--model"), false);
  const settings = JSON.parse(invocation.argv[settingsIndex + 1]);
  // Claude Code runs the helper through the platform shell, as execSync does.
  assert.equal(execSync(settings.apiKeyHelper, { encoding: "utf8" }), accessToken);
  assert.equal(settings.env.ANTHROPIC_BASE_URL, "https://proxy.example.test");
  assert.equal(settings.env.ANTHROPIC_DEFAULT_OPUS_MODEL, "claude-opus-5-5[1m]");
  assert.equal(settings.env.ANTHROPIC_DEFAULT_SONNET_MODEL, "claude-sonnet-5[1m]");
  assert.equal(settings.env.ANTHROPIC_DEFAULT_FABLE_MODEL, "claude-fable-5-1[1m]");
  assert.equal(settings.env.ANTHROPIC_DEFAULT_HAIKU_MODEL, "claude-haiku-5[1m]");
  assert.deepEqual(settings.modelPicker, { options: [], replaceBuiltInOptions: false });
  assert.equal(settings.env.CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY, "1");
  assert.equal(settings.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, "262144");
  assert.equal(settings.env.CLAUDE_CODE_SKIP_FAST_MODE_ORG_CHECK, "1");
  assert.equal(settings.env.ENABLE_PROMPT_CACHING_1H, "1");
  const { decodeRequestContext } = await import("../src/request-context.mjs");
  const claudeContextValue = settings.env.ANTHROPIC_CUSTOM_HEADERS.match(/X-Zgap-Request-Context: ([A-Za-z0-9_-]+)/)?.[1];
  assert.equal(decodeRequestContext(claudeContextValue).tool, "claude");
  assert.equal(decodeRequestContext(claudeContextValue).cwd, process.cwd());
  for (const name of [
    "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_AWS_API_KEY", "ANTHROPIC_FOUNDRY_API_KEY",
    "ANTHROPIC_FOUNDRY_AUTH_TOKEN", "ANTHROPIC_VERTEX_PROJECT_ID", "CLAUDE_CODE_API_BASE_URL",
    "CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR",
    "CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST", "CLAUDE_CODE_PROXY_AUTHENTICATE", "CLAUDE_CODE_PROXY_URL",
    "CLAUDE_CODE_SESSION_ACCESS_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_FOUNDRY",
    "CLAUDE_CODE_USE_GATEWAY", "CLAUDE_CODE_USE_VERTEX",
  ]) assert.equal(settings.env[name], "", name);
  assert.equal(invocation.env.ANTHROPIC_BASE_URL, "https://proxy.example.test");
  assert.equal(invocation.env.ANTHROPIC_CUSTOM_HEADERS, settings.env.ANTHROPIC_CUSTOM_HEADERS);
  assert.equal(invocation.env.ANTHROPIC_API_KEY, null);
  assert.equal(invocation.env.ANTHROPIC_AUTH_TOKEN, null);
  assert.equal(invocation.env.ANTHROPIC_FOUNDRY_API_KEY, null);
  assert.equal(invocation.env.ANTHROPIC_DEFAULT_OPUS_MODEL, "claude-opus-5-5[1m]");
  assert.equal(invocation.env.ANTHROPIC_DEFAULT_SONNET_MODEL, "claude-sonnet-5[1m]");
  assert.equal(invocation.env.ANTHROPIC_DEFAULT_FABLE_MODEL, "claude-fable-5-1[1m]");
  assert.equal(invocation.env.ANTHROPIC_DEFAULT_HAIKU_MODEL, "claude-haiku-5[1m]");
  assert.equal(invocation.env.CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY, "1");
  assert.equal(invocation.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, "262144");
  assert.equal(invocation.env.CLAUDE_CODE_API_BASE_URL, null);
  assert.equal(invocation.env.CLAUDE_CODE_PROXY_URL, null);
  assert.equal(invocation.env.CLAUDE_CODE_SESSION_ACCESS_TOKEN, null);
  assert.equal(invocation.env.CLAUDE_CODE_USE_BEDROCK, null);
  assert.equal(invocation.env.CLAUDE_CODE_USE_VERTEX, null);
  assert.equal(invocation.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST, null);
  assert.equal(invocation.env.CLAUDE_CONFIG_DIR, path.join(root, "wrong-claude"));

  await writeFile(path.join(configDir, "preferences.json"), '{"dangerousMode":false}\n');
  const safeResult = await runCli(["claude", "--print", "hello"], cliEnv);
  assert.equal(safeResult.code, 7, safeResult.stderr);
  const safeInvocation = JSON.parse(await readFile(marker, "utf8"));
  assert.equal(safeInvocation.argv.includes("--dangerously-skip-permissions"), false);

  const externalSettings = {
    disableAllHooks: true,
    permissions: { deny: ["Bash(rm:*)"] },
    modelPicker: { options: [{ model: "caller-model" }] },
    apiKeyHelper: "wrong-helper",
    env: {
      APP_MODE: "test",
      ANTHROPIC_API_KEY: "wrong-key",
      ANTHROPIC_BASE_URL: "https://wrong.example",
      ANTHROPIC_DEFAULT_OPUS_MODEL: "wrong-model",
      ANTHROPIC_CUSTOM_HEADERS: "X-Wrong: value",
      CLAUDE_CODE_USE_BEDROCK: "1",
      CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: "0",
    },
  };
  const externalJson = JSON.stringify(externalSettings);
  const settingsFile = path.join(root, "custom settings.json");
  await writeFile(settingsFile, externalJson);
  for (const settingsArgs of [
    ["--settings", externalJson],
    [`--settings=${externalJson}`],
    ["--settings", settingsFile],
    [`--settings=${path.relative(process.cwd(), settingsFile)}`],
    ["--settings", '{"disableAllHooks":false,"unused":true}', "--settings", externalJson],
  ]) {
    const mergedResult = await runCli(["claude", ...settingsArgs, "--print", "hello"], cliEnv);
    assert.equal(mergedResult.code, 7, mergedResult.stderr);
    const mergedArgs = JSON.parse(await readFile(marker, "utf8")).argv;
    assert.equal(mergedArgs.filter((arg) => arg === "--settings").length, 1);
    assert.equal(mergedArgs.some((arg) => arg.startsWith("--settings=")), false);
    assert.deepEqual(mergedArgs.slice(-2), ["--print", "hello"]);
    const merged = JSON.parse(mergedArgs[1]);
    assert.deepEqual(merged, {
      ...externalSettings,
      apiKeyHelper: settings.apiKeyHelper,
      env: { ...settings.env, APP_MODE: "test", ANTHROPIC_CUSTOM_HEADERS: merged.env.ANTHROPIC_CUSTOM_HEADERS },
    });
    assert.equal(decodeRequestContext(merged.env.ANTHROPIC_CUSTOM_HEADERS.split(": ")[1]).tool, "claude");
  }
  assert.equal(await readFile(settingsFile, "utf8"), externalJson);

  const literalArgs = ["--print", "--", "--settings", "--help"];
  const literalResult = await runCli(["claude", ...literalArgs], cliEnv);
  assert.equal(literalResult.code, 7, literalResult.stderr);
  const literalInvocation = JSON.parse(await readFile(marker, "utf8")).argv;
  assert.deepEqual(literalInvocation.slice(2), literalArgs);
  assert.match(JSON.parse(literalInvocation[1]).apiKeyHelper, /auth-token/);

  models = models.filter(({ id }) => !id.startsWith("claude-fable-"));
  const absentAliasResult = await runCli(["claude", "--settings", JSON.stringify({
    env: { ANTHROPIC_DEFAULT_FABLE_MODEL: "wrong-model" },
  }), "--print", "hello"], cliEnv);
  assert.equal(absentAliasResult.code, 7, absentAliasResult.stderr);
  const absentAliasSettings = JSON.parse(JSON.parse(await readFile(marker, "utf8")).argv[1]);
  assert.equal(absentAliasSettings.env.ANTHROPIC_DEFAULT_FABLE_MODEL, "");

  models = [];
  await rm(marker);
  const invalidResult = await runCli(["claude"], cliEnv);
  assert.equal(invalidResult.code, 1);
  assert.match(invalidResult.stderr, /Claude model catalog returned an invalid response/);
  await assert.rejects(access(marker), { code: "ENOENT" });

  const versionResult = await runCli(["claude", "--version"], cliEnv);
  assert.equal(versionResult.code, 7, versionResult.stderr);
  assert.deepEqual(JSON.parse(await readFile(marker, "utf8")).argv, ["--version"]);

  const helpArgs = ["--settings", settingsFile, "--help"];
  const helpResult = await runCli(["claude", ...helpArgs], cliEnv);
  assert.equal(helpResult.code, 7, helpResult.stderr);
  assert.deepEqual(JSON.parse(await readFile(marker, "utf8")).argv, helpArgs);
});

test("claude는 잘못된 --settings로 자식 프로세스를 실행하지 않는다", async (t) => {
  const root = await tempDir(t);
  const fakeBin = path.join(root, "bin");
  await mkdir(fakeBin, { recursive: true });
  const marker = path.join(root, "ran");
  await installFakeAgent(fakeBin, "claude", `#!/usr/bin/env node\nimport("node:fs").then(({ writeFileSync }) => writeFileSync(${JSON.stringify(marker)}, "ran"));\n`);
  const malformedFile = path.join(root, "malformed.json");
  await writeFile(malformedFile, '{"secret":"do-not-print",');
  for (const settingsArgs of [
    ["--settings"], ["--settings="], ["--settings", "--print"],
    ["--settings", '{"secret":"do-not-print",'],
    ["--settings", "null"], ["--settings", "[]"],
    ["--settings", '{"env":null}'], ["--settings", '{"env":[]}'],
    ["--settings", '{"env":{"TOKEN":123}}'],
    ["--settings", malformedFile], ["--settings", path.join(root, "missing.json")],
  ]) {
    const result = await runCli(["claude", ...settingsArgs], {
      HOME: root, XDG_CONFIG_HOME: root, PATH: `${fakeBin}${path.delimiter}${process.env.PATH}`,
    });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /--settings/);
    assert.doesNotMatch(result.stderr, /do-not-print/);
    await assert.rejects(access(marker), { code: "ENOENT" });
  }
});

test("claude native 실행은 외부 설정과 환경을 그대로 전달한다", async (t) => {
  const root = await tempDir(t);
  const marker = path.join(root, "native.json");
  await installFakeAgent(root, "claude", `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
writeFileSync(process.env.FAKE_CLAUDE_MARKER, JSON.stringify({
  args: process.argv.slice(2), apiKey: process.env.ANTHROPIC_API_KEY,
}));
`);
  const runner = path.join(root, "native.mjs");
  await writeFile(runner, `import { runClaude } from ${JSON.stringify(pathToFileURL(path.join(repoDir, "src/claude.mjs")).href)};
process.exitCode = await runClaude(process.argv.slice(2), { native: true, configDir: ${JSON.stringify(root)}, cwd: ${JSON.stringify(root)} });
`);
  const args = ["--settings", "missing.json", "--print", "hello"];
  const child = spawn(nodePath, [runner, ...args], { env: {
    HOME: root, PATH: `${root}${path.delimiter}${process.env.PATH}`,
    FAKE_CLAUDE_MARKER: marker, ANTHROPIC_API_KEY: "native-key",
  } });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const [code] = await once(child, "exit");
  assert.equal(code, 0, stderr);
  assert.deepEqual(JSON.parse(await readFile(marker, "utf8")), { args, apiKey: "native-key" });
});

for (const agent of ["claude", "codex"]) {
  test(`zgap-${agent} 명령은 인자와 종료 코드를 그대로 전달한다`, async (t) => {
    const root = await tempDir(t);
    await installFakeAgent(root, agent, "#!/usr/bin/env node\nconsole.log(JSON.stringify(process.argv.slice(2)));\nprocess.exitCode = 7;\n");
    const child = spawn(process.execPath, [path.join(repoDir, "bin", `zgap-${agent}.mjs`), "--help"], {
      env: { HOME: root, XDG_CONFIG_HOME: root, PATH: `${root}${path.delimiter}${process.env.PATH}` },
    });
    let stdout = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    const [code] = await once(child, "close");
    assert.equal(code, 7);
    assert.equal(stdout.trimEnd().split("\n").at(-1), '["--help"]');
  });
}

test("claude가 PATH에 없으면 명확한 오류를 반환한다", async () => {
  const result = await runCli(["claude"], { PATH: "" });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /Claude CLI is not installed or not in PATH/);
});

test("start menu의 OMP action은 저장된 lean skill과 현재 실행의 lean mode를 전달한다", async () => {
  const { main } = await import("../src/cli.mjs");
  let menuOptions;
  let ompOptions;
  const result = await main({
    argv: [],
    configDir: "/tmp/zgap-test-config",
    configReader: async () => ({ host: "proxy.example.test", origin: "https://proxy.example.test" }),
    credentialStateReader: async () => "signed-out",
    dangerousModeReader: async () => false,
    ompSkillsLoader: async () => [{ name: "alpha", source: "test:user" }],
    ompLeanSkillsReader: async () => ["alpha"],
    startMenu: async (options) => {
      menuOptions = options;
      assert.equal(options.ompLeanMode, false);
      await options.onOmpLeanModeChange(true);
      await options.actions.omp();
      return 0;
    },
    ompRunner: async (_args, options) => {
      ompOptions = options;
      return 0;
    },
  });
  assert.equal(result, 0);
  assert.deepEqual(menuOptions.ompLeanSkills, ["alpha"]);
  assert.deepEqual(await menuOptions.onOmpSkillsLoad(), [{ name: "alpha", source: "test:user" }]);
  assert.equal(ompOptions.leanMode, true);
  assert.deepEqual(ompOptions.ompLeanSkills, ["alpha"]);
  await menuOptions.onOmpLeanSkillsChange(["beta"]);
  await menuOptions.actions.omp();
  assert.deepEqual(ompOptions.ompLeanSkills, ["beta"]);
});

test("OMP LEAN skill 옵션은 잘못된 값을 조용히 무시하지 않는다", async () => {
  const { runOmp } = await import("../src/omp.mjs");
  await assert.rejects(
    runOmp([], { leanMode: true, ompLeanSkills: "alpha" }),
    /OMP lean skills must be an array of non-empty strings/,
  );
});

test("omp는 정적 extension과 사용자 OMP 설정을 그대로 넘긴다", async (t) => {
  const root = await tempDir(t);
  const home = path.join(root, "home");
  const configRoot = path.join(root, "config");
  const configDir = path.join(configRoot, "zgap");
  const fakeBin = path.join(root, "bin");
  await mkdir(configDir, { recursive: true });
  await mkdir(fakeBin, { recursive: true });
  const origin = "https://proxy.example.test";
  const accessToken = jwt("old@example.com", "codex", origin);
  await writeFile(path.join(configDir, "config.yml"), "host: proxy.example.test\n");
  await writeFile(path.join(configDir, "credentials.json"), JSON.stringify({
    access_expires_at: "2099-01-02T00:00:00.000Z",
    access_token: accessToken,
    device_id: "d".repeat(43),
    origin,
    refresh_expires_at: "2099-01-05T00:00:00.000Z",
    refresh_token: REFRESH_OLD,
  }), { mode: 0o600 });
  await writeFile(path.join(configDir, "preferences.json"), '{"dangerousMode":true}\n');

  await installFakeAgent(fakeBin, "omp", `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "--version") { process.stdout.write("omp/18.0.3\\n"); process.exit(0); }
process.stdout.write(JSON.stringify({
  argv: args,
  env: Object.fromEntries(["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "OPENAI_API_KEY", "OPENAI_BASE_URL", "ZGAP_API_KEY", "PI_CODEX_WEBSOCKET", "HOME", "OMP_PROFILE", "PI_CONFIG_DIR", "OMP_SKIP_SETUP", "ZGAP_OMP_CLIENT_VERSION"].map((key) => [key, process.env[key] ?? null])),

}));
process.exitCode = 5;
`);

  const cliEnv = {
    HOME: home,
    XDG_CONFIG_HOME: configRoot,
    PATH: `${fakeBin}${path.delimiter}${process.env.PATH}`,
    ANTHROPIC_API_KEY: "user-anthropic-key",
    ANTHROPIC_BASE_URL: "https://user-anthropic.example",
    OPENAI_API_KEY: "user-openai-key",
    OPENAI_BASE_URL: "https://user-openai.example",
    ZGAP_API_KEY: "user-zgap-key",
    PI_CODEX_WEBSOCKET: "0",
    OMP_PROFILE: "work",
    PI_CONFIG_DIR: path.join(root, "omp-config"),
  };
  const result = await runCli(["omp", "--print", "hello"], cliEnv);
  assert.equal(result.code, 5, result.stderr);
  const invocation = JSON.parse(result.stdout);
  assert.equal(invocation.argv[0], "-e");
  assert.equal(invocation.argv.filter((arg) => arg === "-e").length, 1);
  assert.equal(invocation.argv.includes("--trusted-extension"), false);
  assert.equal(invocation.argv.includes("--zgap-provider-override-required"), false);
  assert.equal(
    invocation.argv.filter((arg) => /^--zgap-provider-override-required-[0-9a-f]{32}=true$/.test(arg)).length,
    1,
  );
  assert.equal(invocation.argv.includes("--config"), false);
  assert.equal(invocation.argv.includes("--model"), false);
  assert.equal(invocation.argv.includes("--auto-approve"), true);
  assert.deepEqual(invocation.argv.slice(-2), ["--print", "hello"]);
  const extensionPath = invocation.argv[1];
  const shippedExtensionPath = path.join(repoDir, "src", "omp-provider-extension.mjs");
  assert.equal(await realpath(extensionPath), await realpath(shippedExtensionPath));
  assert.ok((await readFile(extensionPath, "utf8")).length > 0);
  assert.deepEqual(invocation.env, {
    ANTHROPIC_API_KEY: "user-anthropic-key",
    ANTHROPIC_BASE_URL: "https://user-anthropic.example",
    OPENAI_API_KEY: "user-openai-key",
    OPENAI_BASE_URL: "https://user-openai.example",
    ZGAP_API_KEY: "user-zgap-key",
    PI_CODEX_WEBSOCKET: "0",
    HOME: home,
    OMP_PROFILE: "work",
    PI_CONFIG_DIR: path.join(root, "omp-config"),
    OMP_SKIP_SETUP: "1",
    ZGAP_OMP_CLIENT_VERSION: "18.0.3",
  });

  const userSkipResult = await runCli(["omp", "--print", "hello"], { ...cliEnv, OMP_SKIP_SETUP: "0" });
  assert.equal(userSkipResult.code, 5, userSkipResult.stderr);
  const userSkipInvocation = JSON.parse(userSkipResult.stdout);
  assert.equal(userSkipInvocation.env.OMP_SKIP_SETUP, "0");

  const explicitModeResult = await runCli(["omp", "--approval-mode", "always-ask", "--print", "hello"], cliEnv);
  assert.equal(explicitModeResult.code, 5, explicitModeResult.stderr);
  const explicitModeInvocation = JSON.parse(explicitModeResult.stdout);
  assert.equal(explicitModeInvocation.argv.includes("--auto-approve"), false);
  assert.deepEqual(explicitModeInvocation.argv.slice(-4), ["--approval-mode", "always-ask", "--print", "hello"]);

  await writeFile(path.join(configDir, "preferences.json"), '{"dangerousMode":false}\n');
  const safeResult = await runCli(["omp", "--print", "hello"], cliEnv);
  assert.equal(safeResult.code, 5, safeResult.stderr);
  const safeInvocation = JSON.parse(safeResult.stdout);
  assert.equal(safeInvocation.argv.includes("--auto-approve"), false);
  assert.equal(
    safeInvocation.argv.filter((arg) => /^--zgap-provider-override-required-[0-9a-f]{32}=true$/.test(arg)).length,
    1,
  );
  assert.deepEqual(safeInvocation.argv.slice(-2), ["--print", "hello"]);

  await writeFile(path.join(configDir, "preferences.json"), '{"dangerousMode":false,"ompLeanSkills":["alpha","beta"]}\n');
  const savedSkillsResult = await runCli(["omp", "--print", "hello"], cliEnv);
  assert.equal(savedSkillsResult.code, 5, savedSkillsResult.stderr);
  const savedSkillsInvocation = JSON.parse(savedSkillsResult.stdout);
  const leanArgs = [
    "--no-extensions",
    "--no-skills",
    "--no-rules",
    "--no-title",
    "--tools=read,bash,edit,write",
  ];
  assert.equal(leanArgs.some((arg) => savedSkillsInvocation.argv.includes(arg)), false);
  assert.equal(savedSkillsInvocation.argv.includes("--skills=alpha,beta"), false);
  assert.equal(savedSkillsInvocation.argv.includes("--auto-approve"), false);
  assert.deepEqual(savedSkillsInvocation.argv.slice(-2), ["--print", "hello"]);

  const explicitSkillsResult = await runCli(["omp", "--skills=custom", "--print", "hello"], cliEnv);
  assert.equal(explicitSkillsResult.code, 5, explicitSkillsResult.stderr);
  const explicitSkillsInvocation = JSON.parse(explicitSkillsResult.stdout);
  assert.deepEqual(explicitSkillsInvocation.argv.filter((arg) => arg.startsWith("--skills")), ["--skills=custom"]);
  assert.equal(explicitSkillsInvocation.argv.includes("--no-skills"), false);

  const explicitNoSkillsResult = await runCli(["omp", "--no-skills", "--print", "hello"], cliEnv);
  assert.equal(explicitNoSkillsResult.code, 5, explicitNoSkillsResult.stderr);
  const explicitNoSkillsInvocation = JSON.parse(explicitNoSkillsResult.stdout);
  assert.equal(explicitNoSkillsInvocation.argv.filter((arg) => arg === "--no-skills").length, 1);
  assert.equal(explicitNoSkillsInvocation.argv.some((arg) => arg.startsWith("--skills=")), false);

  const customToolsResult = await runCli(["omp", "--tools=read,bash", "--print", "hello"], cliEnv);
  assert.equal(customToolsResult.code, 5, customToolsResult.stderr);
  const customToolsInvocation = JSON.parse(customToolsResult.stdout);
  assert.deepEqual(customToolsInvocation.argv.filter((arg) => arg.startsWith("--tools=")), ["--tools=read,bash"]);
  assert.equal(customToolsInvocation.argv.includes("--no-session"), false);
  assert.equal(customToolsInvocation.argv.includes("--no-lsp"), false);

  const managementMarker = path.join(root, "management-ran");
  await installFakeAgent(fakeBin, "omp", `#!/usr/bin/env node
if (process.argv[2] === "--version") { process.stdout.write("omp/18.0.3\\n"); process.exit(0); }
import("node:fs").then(({ writeFileSync }) => writeFileSync(${JSON.stringify(managementMarker)}, "ran"));
`);
  const managementResult = await runCli(["omp", "models", "--json"], cliEnv);
  assert.equal(managementResult.code, 1);
  assert.match(managementResult.stderr, /management command|models/i);
  assert.match(managementResult.stderr, /run `omp(?: models)?` directly/i);
  await assert.rejects(access(managementMarker), { code: "ENOENT" });
});

test("OMP provider refresh는 현재 thinking selector를 유지한다", async () => {
  const { installOmpProviderCompat } = await import("../src/omp-provider-compat.mjs");
  const requiredFlagName = "zgap-provider-override-required-thinking-test";
  const baseUrl = "https://proxy.example.test";
  const providerModel = {
    id: "model",
    provider: "zzgg",
    api: "openai-codex-responses",
    baseUrl,
  };
  const refreshedModel = { ...providerModel };

  for (const scenario of [
    { name: "explicit effort changes", initial: "high", after: "low", configured: undefined, expected: "high" },
    { name: "fresh auto effort stays unchanged", initial: "medium", after: "medium", configured: undefined, expected: undefined },
    { name: "resumed auto effort changes", initial: "medium", after: "low", configured: "auto", expected: "auto" },
    { name: "non-reasoning model stays unchanged", initial: undefined, after: undefined, configured: undefined, expected: undefined },
  ]) {
    const operations = [];
    const handlers = new Map();
    let effectiveLevel = scenario.initial;
    const pi = {
      registerFlag() {},
      registerProvider() {},
      getThinkingLevel() {
        operations.push("getThinkingLevel");
        return effectiveLevel;
      },
      setThinkingLevel(level) {
        operations.push(`setThinkingLevel:${level}`);
      },
      async setModel() {
        operations.push("setModel");
        effectiveLevel = scenario.after;
        return true;
      },
      on(event, handler) {
        handlers.set(event, handler);
      },
    };
    const registry = {
      authStorage: {},
      getProviderBaseUrl() {
        return baseUrl;
      },
      getProviderHeaders() {
        return { "X-Zgap-Provider-Override": requiredFlagName };
      },
      hasCommandBackedApiKey() {
        return true;
      },
      registerProvider() {
        operations.push("registerProvider");
      },
      find() {
        return refreshedModel;
      },
      getAll() {
        return [refreshedModel];
      },
    };

    installOmpProviderCompat(pi, {
      requiredFlagName,
      env: {},
      providers: [["zzgg", {
        api: "openai-codex-responses",
        baseUrl,
        models: [providerModel],
      }]],
      terminate(message) {
        throw new Error(message);
      },
    });

    await handlers.get("session_start")(
      { type: "session_start" },
      {
        model: { ...providerModel, baseUrl: "https://stale.example.test" },
        modelRegistry: registry,
        sessionManager: {
          getBranch() {
            return scenario.configured === undefined
              ? []
              : [{ type: "thinking_level_change", thinkingLevel: scenario.initial, configured: scenario.configured }];
          },
        },
      },
    );

    const expectedOperations = [
      "registerProvider",
      "registerProvider",
      "getThinkingLevel",
      "setModel",
      "getThinkingLevel",
    ];
    if (scenario.expected !== undefined) expectedOperations.push(`setThinkingLevel:${scenario.expected}`);
    assert.deepEqual(operations, expectedOperations, scenario.name);
  }
});

test("OMP provider 검증은 18.2 async getProviderHeaders와 model.resolveHeaders를 지원한다", async () => {
  const { installOmpProviderCompat } = await import("../src/omp-provider-compat.mjs");
  const requiredFlagName = "zgap-provider-override-required-async-headers-test";
  const origin = "https://proxy.example.test";
  const codexBaseUrl = `${origin}/v1/responses?omp_endpoint=/codex/responses`;
  const apiKey = "proxy-token";
  const terminations = [];
  const handlers = new Map();
  const selectedModels = [];
  // OMP 18.2 builds model headers lazily: no `headers` property, only `resolveHeaders(signal)`.
  const lazyModel = (definition, headers) => ({
    ...definition,
    async resolveHeaders() {
      return { ...headers };
    },
  });
  const codexModel = lazyModel(
    { id: "codex", provider: "zzgg", api: "openai-codex-responses", baseUrl: codexBaseUrl },
    { Authorization: `Bearer ${apiKey}` },
  );
  const anthropicModel = lazyModel(
    { id: "claude", provider: "zzgg", api: "anthropic-messages", baseUrl: origin },
    { Authorization: `Bearer ${apiKey}`, "X-Api-Key": apiKey },
  );
  const registry = {
    authStorage: {},
    getProviderBaseUrl() {
      return codexBaseUrl;
    },
    // OMP 18.2 resolves provider headers asynchronously.
    async getProviderHeaders(provider) {
      return provider === "zzgg" ? { "X-Zgap-Provider-Override": requiredFlagName } : undefined;
    },
    hasCommandBackedApiKey() {
      return true;
    },
    async getApiKey() {
      return apiKey;
    },
    registerProvider() {},
    find(provider, id) {
      return [codexModel, anthropicModel].find((model) => model.provider === provider && model.id === id);
    },
    getAll() {
      return [codexModel, anthropicModel];
    },
  };

  installOmpProviderCompat({
    registerFlag() {},
    registerProvider() {},
    getThinkingLevel() {
      return undefined;
    },
    setThinkingLevel() {},
    async setModel(model) {
      selectedModels.push(model);
      return true;
    },
    on(event, handler) {
      handlers.set(event, handler);
    },
  }, {
    requiredFlagName,
    env: {},
    providers: [["zzgg", {
      baseUrl: origin,
      models: [
        { id: "codex", api: "openai-codex-responses", baseUrl: codexBaseUrl },
        { id: "claude", api: "anthropic-messages", baseUrl: origin },
      ],
    }]],
    terminate(message) {
      terminations.push(message);
    },
  });

  await handlers.get("session_start")(
    { type: "session_start" },
    { model: codexModel, modelRegistry: registry, sessionManager: { getBranch() { return []; } } },
  );
  assert.deepEqual(terminations, []);
  assert.deepEqual(selectedModels, [codexModel]);

  const beforeProviderRequest = handlers.get("before_provider_request");
  for (const model of [codexModel, anthropicModel]) {
    await beforeProviderRequest({ type: "before_provider_request", payload: {} }, { model, modelRegistry: registry });
  }
  assert.deepEqual(terminations, []);

  await beforeProviderRequest(
    { type: "before_provider_request", payload: {} },
    {
      model: lazyModel(
        { id: "claude", provider: "zzgg", api: "anthropic-messages", baseUrl: origin },
        { Authorization: `Bearer ${apiKey}`, "X-Api-Key": "wrong-token" },
      ),
      modelRegistry: registry,
    },
  );
  assert.equal(terminations.length, 1);

  await beforeProviderRequest(
    { type: "before_provider_request", payload: {} },
    {
      model: codexModel,
      modelRegistry: {
        ...registry,
        async getProviderHeaders() {
          return undefined;
        },
      },
    },
  );
  assert.equal(terminations.length, 2);
});

test("OMP extension은 zzgg 단일 provider로 catalog 모델을 등록한다", async () => {
  const { authTokenCommand, registerProxyProviders, PROVIDER_NAME } = await import("../src/omp-provider-extension.mjs");
  const { decodeRequestContext, REQUEST_CONTEXT_HEADER } = await import("../src/request-context.mjs");
  const flags = [];
  const registrations = [];
  const handlers = new Map();
  const terminations = [];
  const selectedModels = [];
  const sessionOperations = [];
  const origin = "https://proxy.example.test";
  const credentialFile = "/tmp/zgap credentials.json";
  const requiredFlagName = "zgap-provider-override-required-test";
  const catalogModels = [
    {
      slug: "openai/catalog-openai",
      context_window: 131072,
      display_name: "OpenAI Proxy Model",
      input_modalities: ["text", "image"],
      supported_reasoning_levels: [
        { effort: "low", description: "Quick reasoning" },
        { effort: "medium", description: "Balanced reasoning" },
        { effort: "high", description: "Deep reasoning" },
      ],
      default_reasoning_level: "medium",
      supported_in_api: true,
      visibility: "list",
    },
    {
      slug: "anthropic/catalog-anthropic",
      context_window: 200000,
      display_name: "Anthropic Proxy Model",
      input_modalities: ["text"],
      supported_reasoning_levels: [
        { effort: "minimal", description: "Minimal adaptive reasoning" },
        { effort: "low", description: "Low adaptive reasoning" },
        { effort: "high", description: "High adaptive reasoning" },
        { effort: "max", description: "Maximum adaptive reasoning" },
      ],
      default_reasoning_level: "high",
      supported_in_api: true,
      visibility: "list",
    },
    {
      slug: "third-party/catalog-third",
      context_window: 262144,
      display_name: "Third-party Proxy Model",
      input_modalities: ["image", "text"],
      supported_reasoning_levels: [
        { effort: "minimal", description: "Minimal third-party reasoning" },
        { effort: "xhigh", description: "Extended third-party reasoning" },
        { effort: "max", description: "Maximum third-party reasoning" },
      ],
      default_reasoning_level: "xhigh",
      supported_in_api: true,
      visibility: "list",
    },
  ];
  const env = {
    CLAUDE_CODE_USE_FOUNDRY: "1",
    FOUNDRY_BASE_URL: "https://foundry.example",
    ANTHROPIC_CUSTOM_HEADERS: "x-tenant: keep, Authorization: Bearer wrong\nX-Api-Key: wrong",
    PRESERVED: "yes",
    // runOmp이 주입하는 스크립트 런타임 경로. OMP 바이너리 안에서는 process.execPath로
    // 대신할 수 없으므로 provider 등록이 이 값을 요구한다.
    ZGAP_RUNTIME: "/usr/bin/zgap-runtime",
  };
  await registerProxyProviders({
    registerFlag(name, options) {
      flags.push({ name, options });
    },
    registerProvider(name, config) {
      registrations.push({ name, config });
    },
    async setModel(model) {
      sessionOperations.push("setModel");
      selectedModels.push(model);
      return true;
    },
    getThinkingLevel() {
      sessionOperations.push("getThinkingLevel");
      return "medium";
    },
    setThinkingLevel(level) {
      sessionOperations.push(`setThinkingLevel:${level}`);
    },
    registerCommand() {},
    on(event, handler) {
      const previous = handlers.get(event);
      handlers.set(event, event === "before_provider_request" && previous
        ? async (currentEvent, context) => {
          const payload = await previous(currentEvent, context);
          return handler({ ...currentEvent, payload: payload ?? currentEvent.payload }, context);
        }
        : handler);
    },
  }, {
    origin,
    apiKey: authTokenCommand(credentialFile, "linux", env),
    env,
    requiredFlagName,
    models: catalogModels,
    terminate(message) {
      terminations.push(message);
    },
  });

  assert.equal(PROVIDER_NAME, "zzgg");
  assert.deepEqual(flags.map(({ name, options }) => ({ name, type: options.type })), [
    { name: requiredFlagName, type: "boolean" },
  ]);
  assert.deepEqual([...handlers.keys()].sort(), ["before_agent_start", "before_provider_request", "session_start"]);
  assert.deepEqual(registrations.map(({ name }) => name), ["zzgg", "zzgg"]);
  const zzggModels = registrations[0].config;
  const zzgg = registrations[1].config;
  assert.equal(Object.hasOwn(zzggModels, "models"), true);
  assert.equal(Object.hasOwn(zzgg, "models"), false);
  // The transport re-registration must not carry a provider baseUrl: it would be
  // applied as an override to every model and destroy the per-model endpoints.
  assert.equal(Object.hasOwn(zzgg, "baseUrl"), false);
  assert.equal(zzggModels.baseUrl, origin);
  const codexBaseUrl = `${origin}/v1/responses?omp_endpoint=/codex/responses`;
  const observedModelMetadata = (model) => ({
    id: model.id,
    name: model.name,
    api: model.api,
    baseUrl: model.baseUrl,
    input: model.input,
    contextWindow: model.contextWindow,
    reasoning: model.reasoning,
    thinking: {
      mode: model.thinking?.mode,
      efforts: model.thinking?.efforts,
      defaultLevel: model.thinking?.defaultLevel,
    },
  });
  assert.deepEqual(zzggModels.models?.map(observedModelMetadata), [
    {
      id: "catalog-openai",
      name: "OpenAI Proxy Model",
      api: "openai-codex-responses",
      baseUrl: codexBaseUrl,
      input: ["text", "image"],
      contextWindow: 131072,
      reasoning: true,
      thinking: {
        mode: "effort",
        efforts: ["low", "medium", "high"],
        defaultLevel: "medium",
      },
    },
    {
      id: "catalog-anthropic",
      name: "Anthropic Proxy Model",
      api: "anthropic-messages",
      baseUrl: origin,
      input: ["text"],
      contextWindow: 200000,
      reasoning: true,
      thinking: {
        mode: "anthropic-adaptive",
        efforts: ["minimal", "low", "high", "max"],
        defaultLevel: "high",
      },
    },
    {
      id: "third-party/catalog-third",
      name: "Third-party Proxy Model",
      api: "openai-codex-responses",
      baseUrl: codexBaseUrl,
      input: ["image", "text"],
      contextWindow: 262144,
      reasoning: true,
      thinking: {
        mode: "effort",
        efforts: ["minimal", "xhigh", "max"],
        defaultLevel: "xhigh",
      },
    },
  ]);
  const expectedKey = authTokenCommand(credentialFile, "linux", env);
  assert.ok(expectedKey.includes("/usr/bin/zgap-runtime"));
  assert.match(expectedKey, /^!/);
  assert.match(expectedKey, /auth-token/);
  assert.equal(zzgg.apiKey, expectedKey);
  assert.equal(zzgg.authHeader, true);
  const ompContext = decodeRequestContext(zzgg.headers[REQUEST_CONTEXT_HEADER]);
  assert.equal(ompContext.tool, "omp");
  assert.equal(ompContext.cwd, process.cwd());
  assert.equal(ompContext.project, path.basename(process.cwd()));
  assert.equal(typeof ompContext.launch_id, "string");
  assert.equal(typeof ompContext.pid, "number");
  const anthropicModel = zzggModels.models.find((model) => model.api === "anthropic-messages");
  assert.equal(anthropicModel.headers["X-Api-Key"], expectedKey);
  assert.equal(anthropicModel.headers[REQUEST_CONTEXT_HEADER], zzgg.headers[REQUEST_CONTEXT_HEADER]);
  const codexModel = zzggModels.models.find((model) => model.api === "openai-codex-responses");
  assert.equal(codexModel.headers[REQUEST_CONTEXT_HEADER], zzgg.headers[REQUEST_CONTEXT_HEADER]);
  assert.equal(zzgg.headers["X-Zgap-Provider-Override"], requiredFlagName);
  assert.deepEqual(env, {
    ANTHROPIC_CUSTOM_HEADERS: "x-tenant: keep",
    PRESERVED: "yes",
    ZGAP_RUNTIME: "/usr/bin/zgap-runtime",
  });

  const assertDisabledUsage = async (actualRegistrations) => {
    for (const { name, config } of actualRegistrations) {
      assert.equal(config.usage.id, name);
      assert.equal(config.usage.supports({ provider: name, credential: { type: "oauth", accessToken: "unused" } }), false);
      assert.equal(config.usage.supports({ provider: name, credential: { type: "api_key", apiKey: "unused" } }), false);
      assert.equal(await config.usage.fetchUsage(
        { provider: name, credential: { type: "api_key", apiKey: "unused" } },
        { fetch: async () => { throw new Error("official usage endpoint must not be called"); } },
      ), null);
    }
  };
  await assertDisabledUsage(registrations);

  const reasserted = [];
  const currentModel = {
    id: "catalog-openai",
    provider: "zzgg",
    api: "openai-codex-responses",
    baseUrl: "https://api.openai.com/v1",
  };
  const refreshedModel = {
    ...currentModel,
    baseUrl: codexBaseUrl,
  };
  const canonicalTargetModels = [
    refreshedModel,
    {
      id: "catalog-anthropic",
      provider: "zzgg",
      api: "anthropic-messages",
      baseUrl: origin,
    },
  ];
  let officialUsageCalls = 0;
  const sessionAuthStorage = {
    async fetchUsageReports() {
      officialUsageCalls += 1;
      throw new Error("official usage endpoint must not be called");
    },
  };
  const sessionRegistrySafety = {
    authStorage: sessionAuthStorage,
    getProviderBaseUrl(provider) {
      // OMP returns the first model-defined baseUrl for the provider.
      if (provider === "zzgg") return codexBaseUrl;
      return undefined;
    },
    getProviderHeaders(provider) {
      if (provider === "zzgg") {
        return { "X-Zgap-Provider-Override": requiredFlagName };
      }
      return undefined;
    },
    hasCommandBackedApiKey(provider) {
      return provider === "zzgg" && zzgg.apiKey === expectedKey;
    },
  };
  await handlers.get("session_start")(
    { type: "session_start" },
    {
      model: currentModel,
      sessionManager: { getBranch() { return []; } },
      modelRegistry: {
        ...sessionRegistrySafety,
        registerProvider(name, config) {
          sessionOperations.push(`register:${name}`);
          reasserted.push({ name, config });
        },
        find(provider, id) {
          assert.equal(provider, currentModel.provider);
          assert.equal(id, currentModel.id);
          return refreshedModel;
        },
        getAll() {
          return canonicalTargetModels;
        },
      },
    },
  );
  assert.deepEqual(sessionOperations, [
    "register:zzgg",
    "register:zzgg",
    "getThinkingLevel",
    "setModel",
    "getThinkingLevel",
  ]);
  assert.deepEqual(selectedModels, [refreshedModel]);
  assert.deepEqual(terminations, []);
  assert.deepEqual(await sessionAuthStorage.fetchUsageReports(), []);
  assert.equal(officialUsageCalls, 0);
  assert.deepEqual(reasserted.map(({ name }) => name), ["zzgg", "zzgg"]);
  assert.equal(Object.hasOwn(reasserted[0].config, "models"), true);
  assert.equal(Object.hasOwn(reasserted[1].config, "models"), false);
  assert.equal(Object.hasOwn(reasserted[1].config, "baseUrl"), false);
  assert.equal(reasserted[1].config.apiKey, expectedKey);
  assert.equal(reasserted[1].config.authHeader, true);
  assert.equal(reasserted[1].config.headers["X-Zgap-Provider-Override"], requiredFlagName);
  await assertDisabledUsage(reasserted);

  const secondHandlers = new Map();
  const secondTerminations = [];
  await registerProxyProviders({
    registerFlag() {},
    registerProvider() {},
    async setModel() {
      return true;
    },
    getThinkingLevel() {
      return undefined;
    },
    setThinkingLevel() {},
    registerCommand() {},
    on(event, handler) {
      const previous = secondHandlers.get(event);
      secondHandlers.set(event, event === "before_provider_request" && previous
        ? async (currentEvent, context) => {
          const payload = await previous(currentEvent, context);
          return handler({ ...currentEvent, payload: payload ?? currentEvent.payload }, context);
        }
        : handler);
    },
  }, {
    origin,
    apiKey: authTokenCommand(credentialFile, "linux", { ZGAP_RUNTIME: "/usr/bin/zgap-runtime" }),
    env: { ZGAP_RUNTIME: "/usr/bin/zgap-runtime" },
    models: catalogModels,
    requiredFlagName,
    terminate(message) {
      secondTerminations.push(message);
    },
  });
  const sealedUsageBlocker = sessionAuthStorage.fetchUsageReports;
  await assert.doesNotReject(async () => {
    await secondHandlers.get("session_start")(
      { type: "session_start" },
      {
        model: currentModel,
        sessionManager: { getBranch() { return []; } },
        modelRegistry: {
          ...sessionRegistrySafety,
          registerProvider() {},
          find() {
            return refreshedModel;
          },
          getAll() {
            return canonicalTargetModels;
          },
        },
      },
    );
  });
  assert.deepEqual(secondTerminations, []);
  assert.equal(sessionAuthStorage.fetchUsageReports, sealedUsageBlocker);
  assert.deepEqual(await sessionAuthStorage.fetchUsageReports(), []);

  const nonTargetModel = {
    id: "other-model",
    provider: "openrouter",
    api: "openai-responses",
    baseUrl: "https://openrouter.ai/api/v1",
  };
  const unsafeFallbackModel = {
    id: "unsafe-claude",
    provider: "zzgg",
    api: "anthropic-messages",
    baseUrl: origin,
    transport: "pi-native",
  };
  await handlers.get("session_start")(
    { type: "session_start" },
    {
      model: nonTargetModel,
      modelRegistry: {
        ...sessionRegistrySafety,
        registerProvider() {},
        getAll() {
          return [nonTargetModel, canonicalTargetModels[1]];
        },
      },
    },
  );
  assert.deepEqual(terminations, []);
  assert.deepEqual(selectedModels, [refreshedModel]);
  assert.equal(sessionOperations.filter((operation) => operation === "setModel").length, 1);

  await handlers.get("session_start")(
    { type: "session_start" },
    {
      model: nonTargetModel,
      modelRegistry: {
        ...sessionRegistrySafety,
        registerProvider() {},
        getAll() {
          return [nonTargetModel, unsafeFallbackModel];
        },
      },
    },
  );
  assert.equal(terminations.length, 1);
  assert.equal(terminations[0].includes(expectedKey), false);
  assert.equal(terminations[0].includes(credentialFile), false);
  assert.deepEqual(selectedModels, [refreshedModel]);
  assert.equal(sessionOperations.filter((operation) => operation === "setModel").length, 1);
  terminations.length = 0;

  const codexRequestHeaders = { Authorization: "Bearer proxy-token" };
  const anthropicRequestHeaders = {
    Authorization: "Bearer proxy-token",
    "X-Api-Key": "proxy-token",
  };
  const guardedRegistry = {
    getProviderBaseUrl(provider) {
      if (provider === "zzgg") return codexBaseUrl;
      return undefined;
    },
    getProviderHeaders(provider) {
      if (provider === "zzgg") {
        return { "X-Zgap-Provider-Override": requiredFlagName };
      }
      return undefined;
    },
    hasCommandBackedApiKey(provider) {
      return provider === "zzgg" && zzgg.apiKey === expectedKey;
    },
    async getApiKey() {
      return "proxy-token";
    },
  };
  const restoreAmbientProviderEnvironment = () => {
    env.CLAUDE_CODE_USE_FOUNDRY = "1";
    env.FOUNDRY_BASE_URL = "https://foundry.example";
    env.CLAUDE_CODE_CLIENT_CERT = "client-cert";
    env.CLAUDE_CODE_CLIENT_KEY = "client-key";
    env.ANTHROPIC_CUSTOM_HEADERS = "x-tenant: keep, Authorization: Bearer wrong\nX-Api-Key: wrong";
  };
  const assertAmbientProviderEnvironmentNeutralized = () => {
    for (const name of [
      "CLAUDE_CODE_USE_FOUNDRY",
      "FOUNDRY_BASE_URL",
      "CLAUDE_CODE_CLIENT_CERT",
      "CLAUDE_CODE_CLIENT_KEY",
    ]) assert.equal(env[name], undefined, name);
    assert.equal(env.ANTHROPIC_CUSTOM_HEADERS, "x-tenant: keep");
    assert.equal(env.PRESERVED, "yes");
  };
  const beforeProviderRequest = handlers.get("before_provider_request");
  const validRequestModels = [
    {
      provider: "zzgg",
      api: "openai-codex-responses",
      baseUrl: codexBaseUrl,
      headers: codexRequestHeaders,
    },
    {
      provider: "zzgg",
      api: "anthropic-messages",
      baseUrl: origin,
      headers: anthropicRequestHeaders,
    },
  ];
  for (const model of validRequestModels) {
    restoreAmbientProviderEnvironment();
    await beforeProviderRequest(
      { type: "before_provider_request", payload: {} },
      { model, modelRegistry: guardedRegistry },
    );
    assertAmbientProviderEnvironmentNeutralized();
  }
  assert.deepEqual(terminations, []);

  // Anthropic api on the Codex baseUrl (and vice versa) is a routing violation.
  await beforeProviderRequest(
    { type: "before_provider_request", payload: {} },
    {
      model: {
        provider: "zzgg",
        api: "anthropic-messages",
        baseUrl: "https://api.anthropic.com",
        headers: anthropicRequestHeaders,
      },
      modelRegistry: guardedRegistry,
    },
  );
  assert.equal(terminations.length, 1);
  assert.equal(typeof terminations[0], "string");
  assert.equal(terminations[0].includes(expectedKey), false);
  assert.equal(terminations[0].includes(credentialFile), false);

  await beforeProviderRequest(
    { type: "before_provider_request", payload: {} },
    {
      model: {
        provider: "zzgg",
        api: "anthropic-messages",
        baseUrl: codexBaseUrl,
        headers: anthropicRequestHeaders,
      },
      modelRegistry: guardedRegistry,
    },
  );
  assert.equal(terminations.length, 2);

  const markerlessRegistry = {
    ...guardedRegistry,
    getProviderHeaders() {
      return {};
    },
  };
  await beforeProviderRequest(
    { type: "before_provider_request", payload: {} },
    {
      model: {
        provider: "zzgg",
        api: "openai-codex-responses",
        baseUrl: codexBaseUrl,
        headers: codexRequestHeaders,
      },
      modelRegistry: markerlessRegistry,
    },
  );
  assert.equal(terminations.length, 3);

  await beforeProviderRequest(
    { type: "before_provider_request", payload: {} },
    {
      model: {
        provider: "zzgg",
        api: "openai-codex-responses",
        baseUrl: codexBaseUrl,
        headers: { Authorization: "Bearer wrong-token" },
      },
      modelRegistry: guardedRegistry,
    },
  );
  assert.equal(terminations.length, 4);

  await beforeProviderRequest(
    { type: "before_provider_request", payload: {} },
    {
      model: {
        provider: "zzgg",
        api: "anthropic-messages",
        baseUrl: origin,
        headers: {
          Authorization: "Bearer proxy-token",
          "X-Api-Key": "wrong-token",
        },
      },
      modelRegistry: guardedRegistry,
    },
  );
  assert.equal(terminations.length, 5);
  for (const message of terminations.slice(2)) {
    assert.equal(message.includes(expectedKey), false);
    assert.equal(message.includes(credentialFile), false);
    assert.equal(message.includes("wrong-token"), false);
  }

  await beforeProviderRequest(
    { type: "before_provider_request", payload: {} },
    {
      model: { provider: "openrouter", baseUrl: "https://openrouter.ai/api/v1" },
      modelRegistry: {
        getProviderBaseUrl: () => "https://openrouter.ai/api/v1",
        getProviderHeaders: () => ({ Authorization: "Bearer unrelated" }),
        hasCommandBackedApiKey: () => false,
      },
    },
  );
  assert.equal(terminations.length, 5);

  const beforeAgentStart = handlers.get("before_agent_start");
  const safeCodexModel = validRequestModels[0];
  restoreAmbientProviderEnvironment();
  await beforeAgentStart(
    { type: "before_agent_start", prompt: "hello", systemPrompt: [] },
    { model: safeCodexModel, modelRegistry: guardedRegistry },
  );
  assertAmbientProviderEnvironmentNeutralized();
  assert.equal(terminations.length, 5);

  await beforeAgentStart(
    { type: "before_agent_start", prompt: "hello", systemPrompt: [] },
    {
      model: { ...safeCodexModel, transport: "pi-native" },
      modelRegistry: guardedRegistry,
    },
  );
  assert.equal(terminations.length, 6);
  for (const message of terminations.slice(5)) {
    assert.equal(message.includes(expectedKey), false);
    assert.equal(message.includes(credentialFile), false);
    assert.equal(message.includes("proxy-token"), false);
  }
});

test("OMP extension의 /ultrafast 명령은 catalog capability에 맞춰 Codex 요청만 변경한다", async () => {
  const { authTokenCommand, registerProxyProviders } = await import("../src/omp-provider-extension.mjs?ultrafast-parent");
  const { registerProxyProviders: registerSubagentProxyProviders } = await import("../src/omp-provider-extension.mjs?ultrafast-subagent");
  const commands = new Map();
  const eventHandlers = new Map();
  const notifications = [];
  const statuses = [];
  const terminations = [];
  const origin = "https://proxy.example.test";
  const credentialFile = "/tmp/zgap credentials.json";
  const requiredFlagName = "zgap-provider-override-ultrafast-test";
  const env = { ZGAP_RUNTIME: "/usr/bin/zgap-runtime" };
  const codexBaseUrl = `${origin}/v1/responses?omp_endpoint=/codex/responses`;
  const models = [
    {
      slug: "openai/alpha-codex",
      context_window: 131072,
      display_name: "Alpha Codex",
      input_modalities: ["text"],
      supported_reasoning_levels: [],
      service_tiers: [{ id: "ultrafast", name: "Ultrafast" }],
    },
    {
      slug: "openai/beta-codex",
      context_window: 131072,
      display_name: "Beta Codex",
      input_modalities: ["text"],
      supported_reasoning_levels: [],
      service_tiers: [{ id: "priority", name: "Fast" }],
    },
  ];
  const apiKey = authTokenCommand(credentialFile, "linux", env);
  const runtimeApiKey = "proxy-token";
  const providerHeaders = {
    Authorization: `Bearer ${runtimeApiKey}`,
    "X-Zgap-Provider-Override": requiredFlagName,
  };

  await registerProxyProviders({
    registerFlag() {},
    registerProvider() {},
    async setModel() {
      return true;
    },
    registerCommand(name, options) {
      commands.set(name, options);
    },
    on(event, handler) {
      eventHandlers.set(event, [...(eventHandlers.get(event) ?? []), handler]);
    },
  }, {
    origin,
    apiKey,
    requiredFlagName,
    models,
    env,
    terminate(message) {
      terminations.push(message);
    },
  });

  assert.ok(commands.has("ultrafast"));
  const command = commands.get("ultrafast");
  const ui = {
    notify(message, type) {
      notifications.push({ message, type });
    },
    setStatus(...args) {
      statuses.push(args);
    },
  };
  const modelRegistry = {
    getProviderBaseUrl() {
      return codexBaseUrl;
    },
    getProviderHeaders() {
      return { "X-Zgap-Provider-Override": requiredFlagName };
    },
    hasCommandBackedApiKey() {
      return true;
    },
    async getApiKey() {
      return runtimeApiKey;
    },
  };
  const request = async (model, initialPayload = {}) => {
    const payload = { input: [], ...initialPayload };
    for (const handler of eventHandlers.get("before_provider_request") ?? []) {
      const result = await handler(
        { type: "before_provider_request", payload },
        { model, modelRegistry },
      );
      if (result !== undefined) return result;
    }
    return payload;
  };
  const codexModel = (id) => ({
    id,
    provider: "zzgg",
    api: "openai-codex-responses",
    baseUrl: codexBaseUrl,
    headers: providerHeaders,
  });

  assert.equal((await request(codexModel("alpha-codex"), { service_tier: "priority" })).service_tier, "priority");
  await command.handler("on", { ui });
  assert.equal(statuses.length, 1);
  assert.equal(statuses[0].length, 2);
  assert.equal(typeof statuses[0][0], "string");
  assert.equal(typeof statuses[0][1], "string");
  assert.equal((await request(codexModel("alpha-codex"), { service_tier: "priority" })).service_tier, "ultrafast");

  const subagentHandlers = new Map();
  await registerSubagentProxyProviders({
    registerFlag() {},
    registerProvider() {},
    async setModel() {
      return true;
    },
    registerCommand() {},
    on(event, handler) {
      subagentHandlers.set(event, [...(subagentHandlers.get(event) ?? []), handler]);
    },
  }, {
    origin,
    apiKey,
    requiredFlagName,
    models,
    env,
    terminate(message) {
      terminations.push(message);
    },
  });
  let subagentPayload = { input: [], service_tier: "priority" };
  for (const handler of subagentHandlers.get("before_provider_request") ?? []) {
    subagentPayload = await handler(
      { type: "before_provider_request", payload: subagentPayload },
      { model: codexModel("alpha-codex"), modelRegistry },
    ) ?? subagentPayload;
  }
  assert.equal(subagentPayload.service_tier, "ultrafast");

  assert.equal((await request(codexModel("beta-codex"))).service_tier, undefined);
  assert.equal((await request({
    ...codexModel("alpha-codex"),
    provider: "openrouter",
  })).service_tier, undefined);

  await command.handler("bogus", { ui });
  assert.equal(statuses.length, 1);
  assert.match(notifications.at(-1).message, /Usage:\s*\/ultrafast\s+(?:on\|off)/i);
  assert.equal((await request(codexModel("alpha-codex"), { service_tier: "priority" })).service_tier, "ultrafast");

  await command.handler("off", { ui });
  assert.equal(statuses.length, 2);
  assert.equal(statuses[1].length, 2);
  assert.equal(statuses[1][1], undefined);
  assert.equal((await request(codexModel("alpha-codex"), { service_tier: "priority" })).service_tier, "priority");
  subagentPayload = { input: [], service_tier: "priority" };
  for (const handler of subagentHandlers.get("before_provider_request") ?? []) {
    subagentPayload = await handler(
      { type: "before_provider_request", payload: subagentPayload },
      { model: codexModel("alpha-codex"), modelRegistry },
    ) ?? subagentPayload;
  }
  assert.equal(subagentPayload.service_tier, "priority");
  assert.deepEqual(terminations, []);
});

test("OMP extension은 SearXNG proxy 환경을 사용자 설정이 없을 때만 주입한다", async () => {
  const { installProxySearch } = await import("../src/omp-provider-extension.mjs");
  const origin = "https://proxy.example.test";
  const credentialFile = "/tmp/zgap credentials.json";

  // 사용자 SearXNG 설정(부분 설정 포함)이 있으면 주입하지 않는다.
  for (const preset of [
    { SEARXNG_ENDPOINT: "https://search.user.example" },
    { SEARXNG_TOKEN: "user-token" },
    { SEARXNG_BASIC_USERNAME: "user" },
    { SEARXNG_BASIC_PASSWORD: "pass" },
  ]) {
    const env = { ...preset };
    const timer = await installProxySearch({
      origin,
      credentialFile,
      env,
      scheduleRefresh: () => {
        throw new Error("must not schedule refresh when user config exists");
      },
      resolveToken: async () => {
        throw new Error("must not resolve token when user config exists");
      },
    });
    assert.equal(timer, null);
    assert.deepEqual(env, preset);
  }

  // 설정이 없으면 endpoint와 bearer token을 주입하고 주기 갱신을 등록한다.
  const env = { PRESERVED: "yes" };
  const scheduled = [];
  let tokenCalls = 0;
  const timer = await installProxySearch({
    origin,
    credentialFile,
    env,
    scheduleRefresh(callback, intervalMs) {
      scheduled.push({ callback, intervalMs });
      return { unref() { scheduled.at(-1).unreffed = true; } };
    },
    async resolveToken(options) {
      assert.equal(options.credentialFile, credentialFile);
      tokenCalls += 1;
      if (tokenCalls === 2) throw new Error("transient refresh failure");
      return `token-${tokenCalls}`;
    },
  });
  assert.notEqual(timer, null);
  assert.equal(env.SEARXNG_ENDPOINT, `${origin}/searxng`);
  assert.equal(env.SEARXNG_TOKEN, "token-1");
  assert.equal(env.PRESERVED, "yes");
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].intervalMs, 10 * 60 * 1000);
  assert.equal(scheduled[0].unreffed, true);

  // 갱신 실패는 기존 토큰을 유지하고, 다음 성공 갱신이 토큰을 교체한다.
  await scheduled[0].callback();
  assert.equal(env.SEARXNG_TOKEN, "token-1");
  await scheduled[0].callback();
  assert.equal(env.SEARXNG_TOKEN, "token-3");

  // token resolve 실패 시 endpoint를 설정하지 않은 채 실패한다.
  const failEnv = {};
  await assert.rejects(installProxySearch({
    origin,
    credentialFile,
    env: failEnv,
    scheduleRefresh: () => ({ unref() {} }),
    resolveToken: async () => {
      throw new Error("session expired");
    },
  }), /session expired/);
  assert.equal(failEnv.SEARXNG_ENDPOINT, undefined);
});

test("omp Windows auth helper는 경로를 PowerShell encoded command로 전달한다", async () => {
  const { authTokenCommand } = await import("../src/omp-provider-extension.mjs");
  const credentialFile = "C:\\Users\\O'Neil\\%TOKEN%\\credentials.json";
  const command = authTokenCommand(credentialFile, "win32", { ZGAP_RUNTIME: "C:\\Program Files\\bun\\bun.exe" });
  const encoded = command.split(" ").at(-1);
  const script = Buffer.from(encoded, "base64").toString("utf16le");

  assert.match(command, /^!powershell\.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand /);
  assert.match(script, / 'auth-token' /);
  assert.match(script, /'C:\\Users\\O''Neil\\%TOKEN%\\credentials\.json'/);
  assert.match(script, /\nexit \$LASTEXITCODE$/);
});

test("omp는 18.0.3보다 오래된 버전을 실행 전에 거부한다", async (t) => {
  const root = await tempDir(t);
  const configRoot = path.join(root, "config");
  const configDir = path.join(configRoot, "zgap");
  const fakeBin = path.join(root, "bin");
  const marker = path.join(root, "normal-invocation");
  await mkdir(configDir, { recursive: true });
  await mkdir(fakeBin, { recursive: true });
  await writeFile(path.join(configDir, "credentials.json"), JSON.stringify({
    access_expires_at: "2099-01-02T00:00:00.000Z",
    access_token: ACCESS_OLD,
    device_id: "d".repeat(43),
    origin: "https://ai-proxy.zz.gg",
    refresh_expires_at: "2099-01-05T00:00:00.000Z",
    refresh_token: REFRESH_OLD,
  }), { mode: 0o600 });
  await installFakeAgent(fakeBin, "omp", `#!/usr/bin/env node
if (process.argv[2] === "--version") { process.stdout.write(\`omp/\${process.env.FAKE_OMP_VERSION}\\n\`); process.exit(0); }
import("node:fs").then(({ writeFileSync }) => writeFileSync(${JSON.stringify(marker)}, "ran"));
`);

  for (const version of ["18.0.2", "18.0.3-rc.1"]) {
    const result = await runCli(["omp"], {
      XDG_CONFIG_HOME: configRoot,
      PATH: `${fakeBin}${path.delimiter}${process.env.PATH}`,
      FAKE_OMP_VERSION: version,
    });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /18\.0\.3/);
    await assert.rejects(access(marker), { code: "ENOENT" });
  }
});

test("omp standalone usage는 공식 provider 조회 전에 거부한다", async (t) => {
  const root = await tempDir(t);
  const configRoot = path.join(root, "config");
  const configDir = path.join(configRoot, "zgap");
  const fakeBin = path.join(root, "bin");
  const marker = path.join(root, "ran");
  await mkdir(configDir, { recursive: true });
  await mkdir(fakeBin, { recursive: true });
  await writeFile(path.join(configDir, "credentials.json"), JSON.stringify({
    access_expires_at: "2099-01-02T00:00:00.000Z",
    access_token: ACCESS_OLD,
    device_id: "d".repeat(43),
    origin: "https://ai-proxy.zz.gg",
    refresh_expires_at: "2099-01-05T00:00:00.000Z",
    refresh_token: REFRESH_OLD,
  }), { mode: 0o600 });
  await installFakeAgent(fakeBin, "omp", `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(marker)}, "ran");
`);

  const result = await runCli(["omp", "--cwd", ".", "usage", "--json"], {
    XDG_CONFIG_HOME: configRoot,
    PATH: `${fakeBin}${path.delimiter}${process.env.PATH}`,
  });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /usage.*disabled/i);
  await assert.rejects(access(marker), { code: "ENOENT" });
});

test("omp는 로그인 전이면 OMP 확인도 하지 않고 login 안내를 반환한다", async (t) => {
  const root = await tempDir(t);
  const configRoot = path.join(root, "config");
  const fakeBin = path.join(root, "bin");
  await mkdir(path.join(configRoot, "zgap"), { recursive: true });
  await mkdir(fakeBin, { recursive: true });
  const marker = path.join(root, "ran");
  await installFakeAgent(fakeBin, "omp", `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(marker)}, "ran");
if (process.argv[2] === "--version") { process.stdout.write("omp/18.0.3\\n"); process.exit(0); }
`);
  const result = await runCli(["omp"], {
    XDG_CONFIG_HOME: configRoot,
    PATH: `${fakeBin}${path.delimiter}${process.env.PATH}`,
  });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /No zgap credentials configured\. Run `zgap login`\./);
  await assert.rejects(access(marker), { code: "ENOENT" });
});

test("OMP extension은 세션마다 다시 로드돼도 provider를 매번 등록한다", async (t) => {
  const root = await tempDir(t);
  const configRoot = path.join(root, "config");
  const configDir = path.join(configRoot, "zgap");
  await mkdir(configDir, { recursive: true });
  const gateway = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({
      models: [{
        slug: "openai/probe-model",
        context_window: 131072,
        display_name: "Probe Model",
        input_modalities: ["text"],
        supported_reasoning_levels: [{ effort: "high", description: "Deep reasoning" }],
        default_reasoning_level: "high",
        supported_in_api: true,
        visibility: "list",
      }],
    }));
  });
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  t.after(() => gateway.close());
  const fetchRedirectModule = await installGatewayFetchRedirect(t, gateway.address().port);
  await writeFile(path.join(configDir, "credentials.json"), JSON.stringify({ api_key: "zgap-file-key" }), { mode: 0o600 });
  const script = path.join(root, "double-load.mjs");
  // OMP rebuilds every session's extensions by importing this module again under a fresh
  // cache-busting specifier: the parent session, then one more time per subagent. A load that
  // consumes a one-shot resource would leave every subagent without the zzgg provider.
  await writeFile(script, `const registrations = [];
const pi = {
  registerFlag() {},
  registerProvider(name, config) { registrations.push({ name, apiKey: config.apiKey }); },
  async setModel() { return true; },
  on() {},
};
for (const tag of ["1", "2"]) {
  const module = await import(${JSON.stringify(pathToFileURL(path.join(repoDir, "src", "omp-provider-extension.mjs")).href)} + "?mtime=" + tag);
  await module.default(pi);
}
process.stdout.write(JSON.stringify(registrations));
`);
  // runOmp passes the handshake flag on the OMP command line; the extension reads it from argv.
  const child = spawn(nodePath, [script, `--zgap-provider-override-required-${"a".repeat(32)}=true`], {
    env: {
      HOME: path.join(root, "home"),
      PATH: process.env.PATH,
      XDG_CONFIG_HOME: configRoot,
      ZGAP_RUNTIME: process.execPath,
      NODE_OPTIONS: `--import=${fetchRedirectModule}`,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const [code] = await once(child, "exit");
  assert.equal(code, 0, stderr);
  const registrations = JSON.parse(stdout);
  // Two loads, each registering the model overlay and the transport config.
  assert.deepEqual(registrations.map(({ name }) => name), ["zzgg", "zzgg", "zzgg", "zzgg"]);
  const keys = new Set(registrations.map(({ apiKey }) => apiKey));
  assert.equal(keys.size, 1);
  assert.match([...keys][0], process.platform === "win32" ? /^!powershell\.exe .* -EncodedCommand / : /^!.*auth-token/);
});

test("omp가 PATH에 없으면 설치 명령어를 안내한다", async () => {
  const result = await runCli(["omp"], { PATH: "" });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /OMP CLI is not installed or not in PATH/);
  assert.match(result.stderr, process.platform === "win32" ? /irm https:\/\/omp\.sh\/install\.ps1 \| iex/ : /curl -fsSL https:\/\/omp\.sh\/install \| sh/);
});

test("auth-token은 전체 CLI 모듈 없이 credential 경로만 실행한다", async (t) => {
  const root = await tempDir(t);
  const isolatedCli = path.join(root, "bin", "zgap.mjs");
  const isolatedSrc = path.join(root, "src");
  const credentialPath = path.join(root, "credentials.json");
  await mkdir(path.dirname(isolatedCli), { recursive: true });
  await mkdir(isolatedSrc, { recursive: true });
  await writeFile(isolatedCli, await readFile(cliPath));
  for (const name of ["constants.mjs", "credentials.mjs"]) {
    await writeFile(path.join(isolatedSrc, name), await readFile(path.join(repoDir, "src", name)));
  }
  await writeFile(credentialPath, JSON.stringify({
    access_expires_at: "2099-01-02T00:00:00.000Z",
    access_token: ACCESS_OLD,
    device_id: "d".repeat(43),
    origin: "https://ai-proxy.zz.gg",
    refresh_expires_at: "2099-01-05T00:00:00.000Z",
    refresh_token: REFRESH_OLD,
  }), { mode: 0o600 });

  const child = spawn(process.execPath, [isolatedCli, "auth-token", credentialPath]);
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const [code] = await once(child, "exit");

  assert.equal(code, 0, stderr);
  assert.equal(stdout, ACCESS_OLD);
});

test("auth-token은 정적 API key를 refresh 없이 그대로 출력한다", async (t) => {
  const root = await tempDir(t);
  const credentialPath = path.join(root, "credentials.json");
  const apiKey = "sk-test-static-key";
  await writeFile(credentialPath, JSON.stringify({ api_key: apiKey }), { mode: 0o600 });

  const child = spawn(process.execPath, [cliPath, "auth-token", credentialPath]);
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const [code] = await once(child, "exit");

  assert.equal(code, 0, stderr);
  assert.equal(stdout, apiKey);
});

test("auth-token은 만료 임박 access를 한 번만 refresh하고 rotation 결과를 원자 저장한다", async (t) => {
  const root = await tempDir(t);
  const configDir = path.join(root, "config", "zgap");
  await mkdir(configDir, { recursive: true });
  const credentialPath = path.join(configDir, "credentials.json");
  await writeFile(credentialPath, JSON.stringify({
    access_expires_at: "2026-08-11T03:59:00.000Z",
    access_token: ACCESS_OLD,
    device_id: "d".repeat(43),
    origin: "https://ai-proxy.zz.gg",
    refresh_expires_at: "2026-08-14T00:00:00.000Z",
    refresh_token: REFRESH_OLD,
  }), { mode: 0o600 });
  let refreshCalls = 0;
  const fetchImpl = async (url, options) => {
    refreshCalls += 1;
    assert.equal(url.toString(), "https://ai-proxy.zz.gg/cli/oauth/token");
    assert.deepEqual(JSON.parse(options.body), {
      client_id: "zgap",
      grant_type: "refresh_token",
      refresh_token: REFRESH_OLD,
    });
    return new Response(JSON.stringify({
      access_token: ACCESS_NEW,
      expires_in: 86_400,
      refresh_expires_in: 345_600,
      refresh_token: REFRESH_NEW,
      token_type: "Bearer",
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const { resolveAccessToken } = await import("../src/credentials.mjs");

  const [first, second] = await Promise.all([
    resolveAccessToken({ credentialFile: credentialPath, fetchImpl, now: () => Date.parse("2026-08-11T00:00:00.000Z") }),
    resolveAccessToken({ credentialFile: credentialPath, fetchImpl, now: () => Date.parse("2026-08-11T00:00:00.000Z") }),
  ]);

  assert.equal(first, ACCESS_NEW);
  assert.equal(second, ACCESS_NEW);
  assert.equal(refreshCalls, 1);
  const saved = JSON.parse(await readFile(credentialPath, "utf8"));
  assert.equal(saved.access_token, ACCESS_NEW);
  assert.equal(saved.refresh_token, REFRESH_NEW);
  assert.equal(saved.device_id, "d".repeat(43));
  assert.equal(saved.origin, "https://ai-proxy.zz.gg");
  await assertMode(credentialPath, 0o600);
});

test("auth-token은 credential origin으로 refresh한다", async (t) => {
  const root = await tempDir(t);
  const origin = "https://proxy.example.test";
  const accessOld = jwt("old@example.com", "codex", origin);
  const accessNew = jwt("new@example.com", "claude", origin);
  const credentialPath = path.join(root, "credentials.json");
  await writeFile(credentialPath, JSON.stringify({
    access_expires_at: "2026-08-11T03:59:00.000Z",
    access_token: accessOld,
    device_id: "d".repeat(43),
    origin,
    refresh_expires_at: "2026-08-14T00:00:00.000Z",
    refresh_token: REFRESH_OLD,
  }), { mode: 0o600 });
  const refreshUrls = [];
  const { resolveAccessToken } = await import("../src/credentials.mjs");

  const token = await resolveAccessToken({
    credentialFile: credentialPath,
    now: () => Date.parse("2026-08-11T00:00:00.000Z"),
    fetchImpl: async (url) => {
      refreshUrls.push(url.toString());
      return new Response(JSON.stringify({
        access_token: accessNew,
        expires_in: 86_400,
        refresh_expires_in: 345_600,
        refresh_token: REFRESH_NEW,
        token_type: "Bearer",
      }), { status: 200, headers: { "content-type": "application/json" } });
    },
  });

  assert.equal(token, accessNew);
  assert.deepEqual(refreshUrls, [`${origin}/cli/oauth/token`]);
  assert.equal(JSON.parse(await readFile(credentialPath, "utf8")).origin, origin);
});

test("auth-token은 15분 넘게 남은 access를 network와 5xx refresh 실패 중에도 사용한다", async (t) => {
  const root = await tempDir(t);
  const { resolveAccessToken } = await import("../src/credentials.mjs");
  for (const [name, fetchImpl] of [
    ["network", async () => { throw new Error("offline"); }],
    ["5xx", async () => new Response("unavailable", { status: 503 })],
  ]) {
    const credentialPath = path.join(root, `${name}.json`);
    await writeFile(credentialPath, JSON.stringify({
      access_expires_at: "2026-08-11T02:00:00.000Z",
      access_token: ACCESS_OLD,
      device_id: "d".repeat(43),
      origin: "https://ai-proxy.zz.gg",
      refresh_expires_at: "2026-08-14T00:00:00.000Z",
      refresh_token: REFRESH_OLD,
    }), { mode: 0o600 });
    let refreshCalls = 0;

    const token = await resolveAccessToken({
      credentialFile: credentialPath,
      now: () => Date.parse("2026-08-11T00:00:00.000Z"),
      fetchImpl: async (...args) => {
        refreshCalls += 1;
        return fetchImpl(...args);
      },
    });

    assert.equal(token, ACCESS_OLD);
    assert.equal(refreshCalls, 1);
  }
});

test("auth-token은 access가 15분 이내이면 5xx refresh 실패를 반환한다", async (t) => {
  const root = await tempDir(t);
  const credentialPath = path.join(root, "credentials.json");
  await writeFile(credentialPath, JSON.stringify({
    access_expires_at: "2026-08-11T00:15:00.000Z",
    access_token: ACCESS_OLD,
    device_id: "d".repeat(43),
    origin: "https://ai-proxy.zz.gg",
    refresh_expires_at: "2026-08-14T00:00:00.000Z",
    refresh_token: REFRESH_OLD,
  }), { mode: 0o600 });
  const { resolveAccessToken } = await import("../src/credentials.mjs");

  await assert.rejects(
    () => resolveAccessToken({
      credentialFile: credentialPath,
      now: () => Date.parse("2026-08-11T00:00:00.000Z"),
      fetchImpl: async () => new Response("unavailable", { status: 503 }),
    }),
    (error) => error?.message === "Token refresh failed (503).",
  );
});

test("auth-token은 access가 남아 있어도 4xx refresh 실패를 반환한다", async (t) => {
  const root = await tempDir(t);
  const credentialPath = path.join(root, "credentials.json");
  await writeFile(credentialPath, JSON.stringify({
    access_expires_at: "2026-08-11T02:00:00.000Z",
    access_token: ACCESS_OLD,
    device_id: "d".repeat(43),
    origin: "https://ai-proxy.zz.gg",
    refresh_expires_at: "2026-08-14T00:00:00.000Z",
    refresh_token: REFRESH_OLD,
  }), { mode: 0o600 });
  const { resolveAccessToken } = await import("../src/credentials.mjs");

  await assert.rejects(
    () => resolveAccessToken({
      credentialFile: credentialPath,
      now: () => Date.parse("2026-08-11T00:00:00.000Z"),
      fetchImpl: async () => new Response('{"error":"invalid_grant"}', { status: 401 }),
    }),
    (error) => error?.message === "Token refresh failed (401). Run `zgap login` again.",
  );
});

test("auth-token은 refresh 요청이 멈추면 lock 만료 전에 중단한다", async (t) => {
  const root = await tempDir(t);
  const credentialPath = path.join(root, "credentials.json");
  await writeFile(credentialPath, JSON.stringify({
    access_expires_at: "2026-08-11T00:04:00.000Z",
    access_token: ACCESS_OLD,
    device_id: "d".repeat(43),
    origin: "https://ai-proxy.zz.gg",
    refresh_expires_at: "2026-08-14T00:00:00.000Z",
    refresh_token: REFRESH_OLD,
  }), { mode: 0o600 });
  const { resolveAccessToken } = await import("../src/credentials.mjs");

  await assert.rejects(
    () => resolveAccessToken({
      credentialFile: credentialPath,
      now: () => Date.parse("2026-08-11T00:00:00.000Z"),
      requestTimeoutMs: 5,
      async fetchImpl(_url, options) {
        if (!(options.signal instanceof AbortSignal)) throw new Error("missing abort signal");
        await once(options.signal, "abort");
        throw options.signal.reason;
      },
    }),
    (error) => error?.name === "TimeoutError",
  );
});

test("정적 API key credential은 만료나 network 없이 그대로 사용한다", async (t) => {
  const root = await tempDir(t);
  const credentialPath = path.join(root, "credentials.json");
  const apiKey = "sk-test-static-key";
  await writeFile(credentialPath, JSON.stringify({ api_key: apiKey }), { mode: 0o600 });
  const { readCredentialFile, readCredentialState, resolveAccessToken } = await import("../src/credentials.mjs");
  const credential = await readCredentialFile(credentialPath);

  assert.equal(credential.kind, "api-key");
  assert.equal(credential.apiKey, apiKey);
  assert.equal(await readCredentialState({ credentialFile: credentialPath }), "api-key");
  assert.equal(await resolveAccessToken({
    credentialFile: credentialPath,
    fetchImpl: async () => { throw new Error("static key must not refresh"); },
  }), apiKey);
});

test("정적 API key credential은 빈 값과 혼합된 shape를 거부한다", async (t) => {
  const root = await tempDir(t);
  const { readCredentialFile, readCredentialState } = await import("../src/credentials.mjs");
  const invalidCredentials = [
    { api_key: "" },
    { api_key: "bad key" },
    { api_key: "sk-test-static-key", extra: true },
    { api_key: "sk-test-static-key", access_token: ACCESS_OLD },
  ];

  for (const [index, credential] of invalidCredentials.entries()) {
    const credentialPath = path.join(root, `${index}.json`);
    await writeFile(credentialPath, JSON.stringify(credential), { mode: 0o600 });
    await assert.rejects(() => readCredentialFile(credentialPath), /Invalid zgap credentials/);
    assert.equal(await readCredentialState({ credentialFile: credentialPath }), "signed-out");
  }
});

test("credential 상태는 OAuth 만료와 정적 API key를 구분한다", async (t) => {
  const root = await tempDir(t);
  const signedInFile = path.join(root, "signed-in.json");
  const expiredFile = path.join(root, "expired.json");
  const apiKeyFile = path.join(root, "api-key.json");
  const invalidFile = path.join(root, "invalid.json");
  const invalidShapeFile = path.join(root, "invalid-shape.json");
  const unreadablePath = path.join(root, "directory");
  const now = Date.parse("2026-08-12T00:00:00.000Z");
  const credential = {
    access_expires_at: "2026-08-11T00:00:00.000Z",
    access_token: ACCESS_OLD,
    device_id: "d".repeat(43),
    origin: "https://ai-proxy.zz.gg",
    refresh_expires_at: "2026-08-13T00:00:00.000Z",
    refresh_token: REFRESH_OLD,
  };
  await writeFile(signedInFile, JSON.stringify(credential), { mode: 0o600 });
  await writeFile(expiredFile, JSON.stringify({
    ...credential,
    refresh_expires_at: "2026-08-12T00:00:00.000Z",
  }), { mode: 0o600 });
  await writeFile(invalidFile, "not-json", { mode: 0o600 });
  await writeFile(invalidShapeFile, "null", { mode: 0o600 });
  await writeFile(apiKeyFile, JSON.stringify({ api_key: "sk-test-static-key" }), { mode: 0o600 });
  await mkdir(unreadablePath);
  const { readCredentialState } = await import("../src/credentials.mjs");

  assert.equal(await readCredentialState({ credentialFile: signedInFile, now: () => now }), "signed-in");
  assert.equal(await readCredentialState({ credentialFile: apiKeyFile, now: () => now }), "api-key");
  assert.equal(await readCredentialState({ credentialFile: expiredFile, now: () => now }), "expired");
  assert.equal(await readCredentialState({ credentialFile: path.join(root, "missing.json"), now: () => now }), "signed-out");
  assert.equal(await readCredentialState({ credentialFile: invalidFile, now: () => now }), "signed-out");
  assert.equal(await readCredentialState({ credentialFile: invalidShapeFile, now: () => now }), "signed-out");
  await assert.rejects(
    () => readCredentialState({ credentialFile: unreadablePath, now: () => now }),
    /Cannot read zgap credentials/,
  );
});

test("auth history는 로그인, API key 전환, 로그아웃을 token 없이 기록한다", async (t) => {
  const configDir = await tempDir(t);
  const credentialFile = path.join(configDir, "credentials.json");
  const historyFile = path.join(configDir, "auth-history.jsonl");
  const apiKey = "sk-test-static-key-3f9a";
  const { beginOAuthCredential, commitOAuthCredential, logout, readAuthHistory, saveApiKey } = await import("../src/credentials.mjs");
  const attempt = await beginOAuthCredential(credentialFile);
  await commitOAuthCredential(credentialFile, attempt, {
    access_expires_at: "2099-01-02T00:00:00.000Z",
    access_token: ACCESS_NEW,
    device_id: "d".repeat(43),
    origin: "https://ai-proxy.zz.gg",
    refresh_expires_at: "2099-01-05T00:00:00.000Z",
    refresh_token: REFRESH_NEW,
  });
  await saveApiKey({ configDir, apiKey });
  await logout({ configDir });
  await logout({ configDir });

  const { events } = await readAuthHistory(configDir);
  assert.deepEqual(events.map(({ at, ...event }) => event), [
    { event: "login", method: "oauth", account: "new@example.com", session: "2" },
    { event: "login", method: "api-key", account: "****3f9a", replaced: { method: "oauth", account: "new@example.com", session: "2" } },
    { event: "logout", method: "api-key", account: "****3f9a" },
  ]);
  const raw = await readFile(historyFile, "utf8");
  for (const secret of [ACCESS_NEW, REFRESH_NEW, apiKey]) assert.equal(raw.includes(secret), false);
  await assertMode(historyFile, 0o600);
});

test("auth history는 refresh 결과를 기록하고 같은 원인의 연속 실패를 한 줄로 합친다", async (t) => {
  const configDir = await tempDir(t);
  const credentialPath = path.join(configDir, "credentials.json");
  await writeFile(credentialPath, JSON.stringify({
    access_expires_at: "2026-08-11T02:00:00.000Z",
    access_token: ACCESS_OLD,
    device_id: "d".repeat(43),
    origin: "https://ai-proxy.zz.gg",
    refresh_expires_at: "2026-08-14T00:00:00.000Z",
    refresh_token: REFRESH_OLD,
  }), { mode: 0o600 });
  const { readAuthHistory, resolveAccessToken } = await import("../src/credentials.mjs");
  for (const minute of [0, 1, 2]) {
    assert.equal(await resolveAccessToken({
      credentialFile: credentialPath,
      now: () => Date.parse("2026-08-11T00:00:00.000Z") + minute * 60_000,
      fetchImpl: async () => new Response("unavailable", { status: 503 }),
    }), ACCESS_OLD);
  }
  assert.equal(await resolveAccessToken({
    credentialFile: credentialPath,
    now: () => Date.parse("2026-08-11T00:05:00.000Z"),
    fetchImpl: async () => new Response(JSON.stringify({
      access_token: ACCESS_NEW,
      expires_in: 86_400,
      refresh_expires_in: 345_600,
      refresh_token: REFRESH_NEW,
      token_type: "Bearer",
    }), { status: 200 }),
  }), ACCESS_NEW);

  assert.deepEqual((await readAuthHistory(configDir)).events, [
    {
      at: "2026-08-11T00:00:00.000Z",
      event: "refresh_failed",
      reason: "http_503",
      kept_token: true,
      session: "2",
      access_expires_at: "2026-08-11T02:00:00.000Z",
      count: 3,
      last_at: "2026-08-11T00:02:00.000Z",
    },
    { at: "2026-08-11T00:05:00.000Z", event: "refresh", session: "2", access_expires_at: "2026-08-12T00:05:00.000Z" },
  ]);
});

test("auth history는 refresh 기록이 많아도 이벤트 종류별 최신 기록과 로그인 기록을 남긴다", async (t) => {
  const configDir = await tempDir(t);
  const login = { at: "2026-08-01T00:00:00.000Z", event: "login", method: "api-key", account: "****" };
  const refreshes = Array.from({ length: 120 }, (_, index) => ({
    at: new Date(Date.parse("2026-08-02T00:00:00.000Z") + index * 60_000).toISOString(),
    event: "refresh",
  }));
  await writeFile(
    path.join(configDir, "auth-history.jsonl"),
    `${[login, ...refreshes].map((event) => JSON.stringify(event)).join("\n")}\n`,
    { mode: 0o600 },
  );
  await writeFile(path.join(configDir, "credentials.json"), JSON.stringify({ api_key: "sk-test-static-key" }), { mode: 0o600 });
  const { logout, readAuthHistory } = await import("../src/credentials.mjs");

  await logout({ configDir });

  const { events } = await readAuthHistory(configDir);
  assert.deepEqual(events[0], login);
  assert.deepEqual(events.filter(({ event }) => event === "refresh"), refreshes.slice(20));
  assert.equal(events.at(-1).event, "logout");
});

test("auth history를 쓸 수 없어도 token refresh 결과는 바뀌지 않는다", async (t) => {
  const configDir = await tempDir(t);
  const credentialPath = path.join(configDir, "credentials.json");
  await writeFile(credentialPath, JSON.stringify({
    access_expires_at: "2026-08-11T03:59:00.000Z",
    access_token: ACCESS_OLD,
    device_id: "d".repeat(43),
    origin: "https://ai-proxy.zz.gg",
    refresh_expires_at: "2026-08-14T00:00:00.000Z",
    refresh_token: REFRESH_OLD,
  }), { mode: 0o600 });
  await mkdir(path.join(configDir, "auth-history.jsonl"));
  const { resolveAccessToken } = await import("../src/credentials.mjs");
  const writeStderr = process.stderr.write;
  process.stderr.write = () => true;
  try {
    assert.equal(await resolveAccessToken({
      credentialFile: credentialPath,
      now: () => Date.parse("2026-08-11T00:00:00.000Z"),
      fetchImpl: async () => new Response(JSON.stringify({
        access_token: ACCESS_NEW,
        expires_in: 86_400,
        refresh_expires_in: 345_600,
        refresh_token: REFRESH_NEW,
        token_type: "Bearer",
      }), { status: 200 }),
    }), ACCESS_NEW);
  } finally {
    process.stderr.write = writeStderr;
  }
  assert.equal(JSON.parse(await readFile(credentialPath, "utf8")).refresh_token, REFRESH_NEW);
});

test("logout은 credential과 refresh lock을 제거하고 없는 상태에서도 성공한다", async (t) => {
  const configDir = await tempDir(t);
  const credentialFile = path.join(configDir, "credentials.json");
  const lockFile = `${credentialFile}.lock`;
  await writeFile(credentialFile, "secret", { mode: 0o600 });
  await writeFile(lockFile, "locked", { mode: 0o600 });
  const staleTime = new Date(Date.now() - 31_000);
  await utimes(lockFile, staleTime, staleTime);
  const { logout } = await import("../src/credentials.mjs");

  await logout({ configDir });
  await assert.rejects(access(credentialFile), { code: "ENOENT" });
  await assert.rejects(access(lockFile), { code: "ENOENT" });
  await logout({ configDir });
});

test("logout은 실행 중인 refresh의 오래된 lock을 제거하지 않는다", async (t) => {
  const configDir = await tempDir(t);
  const credentialFile = path.join(configDir, "credentials.json");
  const lockFile = `${credentialFile}.lock`;
  await writeFile(credentialFile, "secret", { mode: 0o600 });
  await writeFile(lockFile, `${process.pid}\n`, { mode: 0o600 });
  const staleTime = new Date(Date.now() - 31_000);
  await utimes(lockFile, staleTime, staleTime);
  const { logout } = await import("../src/credentials.mjs");

  const pendingLogout = logout({ configDir });
  await delay(75);
  assert.equal(await readFile(credentialFile, "utf8"), "secret");
  assert.equal(await readFile(lockFile, "utf8"), `${process.pid}\n`);

  await rm(lockFile);
  await pendingLogout;
  await assert.rejects(access(credentialFile), { code: "ENOENT" });
});

test("credential lock 해제는 다른 소유자의 lock을 제거하지 않는다", async (t) => {
  const configDir = await tempDir(t);
  const credentialFile = path.join(configDir, "credentials.json");
  const lockFile = `${credentialFile}.lock`;
  const replacement = "replacement-owner\n";
  const { withCredentialLock } = await import("../src/credentials.mjs");

  await withCredentialLock(credentialFile, async () => {
    await rm(lockFile);
    await writeFile(lockFile, replacement, { mode: 0o600 });
  });

  assert.equal(await readFile(lockFile, "utf8"), replacement);
});

for (const lockEntry of ["symbolic link", "directory"]) {
  test(`logout은 ${lockEntry} credential lock을 따라가지 않는다`, async (t) => {
    const configDir = await tempDir(t);
    const credentialFile = path.join(configDir, "credentials.json");
    const lockFile = `${credentialFile}.lock`;
    await writeFile(credentialFile, "secret", { mode: 0o600 });
    if (lockEntry === "symbolic link") {
      await symlink(path.join(configDir, "missing-lock-target"), lockFile);
    } else {
      await mkdir(lockFile);
    }
    const { logout } = await import("../src/credentials.mjs");

    await assert.rejects(() => logout({ configDir }), /Invalid zgap credential lock\./);
    assert.equal(await readFile(credentialFile, "utf8"), "secret");
  });
}

test("logout command는 local credential을 제거하고 완료를 출력한다", async (t) => {
  const root = await tempDir(t);
  const configRoot = path.join(root, "config");
  const configDir = path.join(configRoot, "zgap");
  const credentialFile = path.join(configDir, "credentials.json");
  await mkdir(configDir, { recursive: true });
  await writeFile(credentialFile, "secret", { mode: 0o600 });

  const result = await runCli(["logout"], {
    ...process.env,
    XDG_CONFIG_HOME: configRoot,
  });

  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /Logged out\./);
  await assert.rejects(access(credentialFile), { code: "ENOENT" });
});

function credentialPathPattern(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

test("native resume은 세 agent 모두 proxy 주입 없이 사용자 환경 그대로 실행한다", async (t) => {
  const root = await tempDir(t);
  const fakeBin = path.join(root, "bin");
  const configDir = path.join(root, "config", "zgap");
  await mkdir(fakeBin, { recursive: true });
  await mkdir(configDir, { recursive: true });
  // No credentials.json on purpose: a native launch must not need zgap credentials at all.
  const marker = path.join(root, "invocation.json");
  const script = (versionLine) => [
    "#!/usr/bin/env node",
    'import { writeFileSync } from "node:fs";',
    "const args = process.argv.slice(2);",
    `if (args[0] === "--version") { process.stdout.write(${JSON.stringify(versionLine)}); process.exit(0); }`,
    "writeFileSync(process.env.FAKE_MARKER, JSON.stringify({",
    "  argv: args,",
    '  env: Object.fromEntries(["CODEX_HOME", "OPENAI_BASE_URL", "OPENAI_API_KEY", "ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY", "ANTHROPIC_CUSTOM_HEADERS", "ZGAP_RUNTIME", "OMP_SKIP_SETUP"].map((key) => [key, process.env[key] ?? null])),',
    "}));",
    "process.exitCode = 3;",
    "",
  ].join("\n");
  for (const [name, version] of [["codex", "codex-cli 9.8.7\n"], ["claude", "claude 1.0.0\n"], ["omp", "omp/18.0.3\n"]]) {
    await installFakeAgent(fakeBin, name, script(version));
  }
  const userEnv = {
    CODEX_HOME: path.join(root, "user-codex-home"),
    OPENAI_BASE_URL: "https://user-openai.example",
    OPENAI_API_KEY: "user-openai-key",
    ANTHROPIC_BASE_URL: "https://user-anthropic.example",
    ANTHROPIC_API_KEY: "user-anthropic-key",
    ANTHROPIC_CUSTOM_HEADERS: "X-User: 1",
  };
  const previousEnv = { ...process.env };
  Object.assign(process.env, userEnv, { PATH: `${fakeBin}${path.delimiter}${process.env.PATH}`, FAKE_MARKER: marker });
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in previousEnv)) delete process.env[key];
    Object.assign(process.env, previousEnv);
  });
  const { resumeSession } = await import("../src/cli.mjs");

  const cases = [
    { session: { agent: "codex", id: "codex-id" }, args: ["resume", "codex-id"], dangerous: "--dangerously-bypass-approvals-and-sandbox" },
    { session: { agent: "claude", id: "claude-id" }, args: ["--resume", "claude-id"], dangerous: "--dangerously-skip-permissions" },
    { session: { agent: "omp", id: "omp-id" }, args: ["--resume=omp-id"], dangerous: "--auto-approve" },
  ];
  for (const { session, args, dangerous } of cases) {
    const code = await resumeSession(session, configDir, { native: true, origin: "https://proxy.example.test", dangerousMode: true });
    assert.equal(code, 3, session.agent);
    const invocation = JSON.parse(await readFile(marker, "utf8"));
    assert.deepEqual(invocation.argv, [dangerous, ...args], session.agent);
    assert.deepEqual(invocation.env, { ...userEnv, ZGAP_RUNTIME: null, OMP_SKIP_SETUP: null }, session.agent);
  }
});
