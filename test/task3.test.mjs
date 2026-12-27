import assert from "node:assert/strict";
import { chmod, copyFile, mkdtemp, readFile, rm, writeFile, mkdir, readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { posixTest, test, untilMounted, windowsTest } from "./harness.mjs";
import { fileURLToPath } from "node:url";

const repoDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function tempDir(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "zgap-task3-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function flushMenu(setup) {
  await untilMounted(setup);
  await new Promise((resolve) => setTimeout(resolve, 25));
  await setup.renderOnce();
}

function findText(root, content) {
  if (root.plainText === content) return root;
  for (const child of root.getChildren?.() ?? []) {
    const match = findText(child, content);
    if (match) return match;
  }
  return null;
}

test("proxy health는 전체 응답 시간을 반올림한다", async () => {
  const { checkProxyHealth } = await import("../src/tui/menu.mjs");
  const times = [1_000, 1_084.6];
  let request;

  const health = await checkProxyHealth({
    fetchImpl: async (url, options) => {
      request = { url: url.toString(), options };
      return new Response("ok", { status: 200 });
    },
    now: () => times.shift(),
  });

  assert.deepEqual(health, { state: "online", latencyMs: 85 });
  assert.equal(request.url, "https://ai-proxy.zz.gg/health");
  assert.equal(request.options.method, "GET");
  assert.ok(request.options.signal instanceof AbortSignal);
});

test("proxy health는 설정한 origin을 사용한다", async () => {
  const { checkProxyHealth } = await import("../src/tui/menu.mjs");
  let requestedUrl;

  await checkProxyHealth({
    origin: "https://proxy.example.test",
    fetchImpl: async (url) => {
      requestedUrl = url.toString();
      return new Response("ok", { status: 200 });
    },
  });

  assert.equal(requestedUrl, "https://proxy.example.test/health");
});

test("TUI는 설정한 host를 표시하고 health 확인에 origin을 전달한다", async (t) => {
  const { createTestRenderer } = await import("@opentui/core/testing");
  const { runStartMenu } = await import("../src/tui/menu.mjs");
  const setup = await createTestRenderer({ width: 100, height: 24 });
  t.after(() => setup.renderer.destroy());
  let healthOptions;
  const resultPromise = runStartMenu({
    rendererFactory: async () => setup,
    credentialState: "signed-in",
    host: "proxy.example.test",
    origin: "https://proxy.example.test",
    proxyHealthCheck: async (options) => {
      healthOptions = options;
      return { state: "online", latencyMs: 12 };
    },
    actions: { codex: async () => 0, claude: async () => 0 },
  });

  await flushMenu(setup);
  const frame = setup.captureCharFrame();
  assert.match(frame, /Agents through proxy\.example\.test/);
  assert.match(frame, /Launch through proxy\.example\.test/);
  assert.equal(healthOptions.origin, "https://proxy.example.test");
  await setup.mockInput.pressCtrlC();
  await setup.mockInput.pressCtrlC();
  assert.equal(await resultPromise, 130);
});

test("인자 없는 진입점은 CLI 모듈 import가 끝나기 전에 alternate screen을 연다", async (t) => {
  const root = await tempDir(t);
  const delayedCli = path.join(root, "delayed-cli.mjs");
  const entrypoint = path.join(root, "zgap.mjs");
  await writeFile(delayedCli, 'process.stdout.write("CLI_IMPORT_STARTED\\n"); await new Promise(() => {}); export function main() {}\n');
  const source = (await readFile(path.join(repoDir, "bin", "zgap.mjs"), "utf8"))
    .replace('import("../src/cli.mjs")', `import(${JSON.stringify(delayedCli)})`);
  await writeFile(entrypoint, source, { mode: 0o755 });

  const child = spawn(process.execPath, [entrypoint], { stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  t.after(() => child.kill("SIGTERM"));
  await new Promise((resolve, reject) => {
    const onData = () => {
      if (stdout.includes("CLI_IMPORT_STARTED")) {
        child.stdout.off("data", onData);
        resolve();
      }
    };
    child.stdout.on("data", onData);
    child.once("error", reject);
  });

  assert.ok(
    stdout.includes("\x1b[?1049h"),
    "alternate-screen escape must be emitted before the delayed CLI import starts",
  );
  child.kill("SIGTERM");
  await once(child, "exit");
});

test("인자 없는 진입점은 초기화 실패 시 원래 screen으로 돌아온다", async (t) => {
  const root = await tempDir(t);
  const failedCli = path.join(root, "failed-cli.mjs");
  const entrypoint = path.join(root, "zgap.mjs");
  await writeFile(failedCli, 'throw new Error("initialization failed");\n');
  const source = (await readFile(path.join(repoDir, "bin", "zgap.mjs"), "utf8"))
    .replace('import("../src/cli.mjs")', `import(${JSON.stringify(failedCli)})`);
  await writeFile(entrypoint, source, { mode: 0o755 });

  const child = spawn(process.execPath, [entrypoint], { stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const [code] = await once(child, "exit");

  assert.equal(code, 1);
  assert.ok(stdout.includes("\x1b[?1049h"));
  assert.ok(stdout.includes("\x1b[?1049l"), "failed initialization must restore the original screen");
  assert.match(stderr, /zgap: initialization failed/);
});

test("proxy health는 non-2xx와 network failure를 unreachable로 반환한다", async () => {
  const { checkProxyHealth } = await import("../src/tui/menu.mjs");

  assert.deepEqual(
    await checkProxyHealth({ fetchImpl: async () => new Response("down", { status: 503 }) }),
    { state: "unreachable" },
  );
  assert.deepEqual(
    await checkProxyHealth({ fetchImpl: async () => { throw new TypeError("offline"); } }),
    { state: "unreachable" },
  );
});

test("TUI는 proxy 확인 중 상태를 먼저 그리고 응답속도로 갱신한다", async (t) => {
  const { createTestRenderer } = await import("@opentui/core/testing");
  const { runStartMenu } = await import("../src/tui/menu.mjs");
  const setup = await createTestRenderer({ width: 72, height: 12 });
  t.after(() => setup.renderer.destroy());
  let resolveHealth;
  const health = new Promise((resolve) => { resolveHealth = resolve; });
  const resultPromise = runStartMenu({
    rendererFactory: async () => setup,
    credentialState: "signed-in",
    proxyHealthCheck: () => health,
    actions: { login: async () => 0, codex: async () => 0 },
  });

  await flushMenu(setup);
  assert.match(setup.captureCharFrame(), /Proxy checking/);
  resolveHealth({ state: "online", latencyMs: 85 });
  await flushMenu(setup);
  assert.match(setup.captureCharFrame().replaceAll(/\s+/g, " "), /Proxy online · 85 ms/);
  await setup.mockInput.pressCtrlC();
  await setup.mockInput.pressCtrlC();
  assert.equal(await resultPromise, 130);
});

test("TUI는 proxy ms를 계속 갱신하되 측정을 초당 네 번으로 제한한다", async (t) => {
  const { createTestRenderer } = await import("@opentui/core/testing");
  const { runStartMenu } = await import("../src/tui/menu.mjs");
  const setup = await createTestRenderer({ width: 72, height: 12 });
  t.after(() => setup.renderer.destroy());
  const requests = [];
  const resultPromise = runStartMenu({
    rendererFactory: async () => setup,
    credentialState: "signed-in",
    proxyHealthCheck: ({ signal }) => new Promise((resolve) => requests.push({ resolve, signal })),
    actions: { codex: async () => 0, claude: async () => 0 },
  });

  await flushMenu(setup);
  assert.equal(requests.length, 1);
  requests[0].resolve({ state: "online", latencyMs: 85 });
  await flushMenu(setup);
  assert.match(setup.captureCharFrame(), /Proxy online · 85 ms/);
  assert.equal(requests.length, 1);
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal(requests.length, 2);
  requests[1].resolve({ state: "online", latencyMs: 23 });
  await flushMenu(setup);
  assert.match(setup.captureCharFrame(), /Proxy online · 23 ms/);
  assert.equal(requests.length, 2);
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal(requests.length, 3);

  await setup.mockInput.pressCtrlC();
  await setup.mockInput.pressCtrlC();
  assert.equal(await resultPromise, 130);
  assert.equal(requests[2].signal.aborted, true);
});

test("TUI는 proxy 검사 예외와 잘못된 응답을 unreachable로 표시하고 측정을 계속한다", async (t) => {
  const { createTestRenderer } = await import("@opentui/core/testing");
  const { runStartMenu } = await import("../src/tui/menu.mjs");
  const setup = await createTestRenderer({ width: 72, height: 12 });
  t.after(() => setup.renderer.destroy());
  let calls = 0;
  let pendingSignal;
  const resultPromise = runStartMenu({
    rendererFactory: async () => setup,
    proxyHealthCheck: ({ signal }) => {
      calls += 1;
      if (calls === 1) return Promise.reject(new Error("probe failed"));
      if (calls === 2) return Promise.resolve(undefined);
      pendingSignal = signal;
      return new Promise(() => {});
    },
    actions: { login: async () => 0 },
  });

  await flushMenu(setup);
  assert.match(setup.captureCharFrame(), /Proxy unreachable/);
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal(calls, 2);
  assert.match(setup.captureCharFrame(), /Proxy unreachable/);
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal(calls, 3);
  await setup.mockInput.pressCtrlC();
  await setup.mockInput.pressCtrlC();
  assert.equal(await resultPromise, 130);
  assert.equal(pendingSignal.aborted, true);
});

test("TUI는 proxy 실패를 표시하고 종료할 때 진행 중인 확인을 취소한다", async (t) => {
  const { createTestRenderer } = await import("@opentui/core/testing");
  const { runStartMenu } = await import("../src/tui/menu.mjs");
  const failedSetup = await createTestRenderer({ width: 40, height: 10 });
  t.after(() => failedSetup.renderer.destroy());
  const failedResult = runStartMenu({
    rendererFactory: async () => failedSetup,
    proxyHealthCheck: async () => ({ state: "unreachable" }),
    actions: { login: async () => 0, codex: async () => 0 },
  });
  await flushMenu(failedSetup);
  assert.match(failedSetup.captureCharFrame(), /Proxy unreachable/);
  await failedSetup.mockInput.pressCtrlC();
  await failedSetup.mockInput.pressCtrlC();
  assert.equal(await failedResult, 130);

  const pendingSetup = await createTestRenderer({ width: 72, height: 12 });
  t.after(() => pendingSetup.renderer.destroy());
  let requestSignal;
  const pendingResult = runStartMenu({
    rendererFactory: async () => pendingSetup,
    proxyHealthCheck: ({ signal }) => {
      requestSignal = signal;
      return new Promise(() => {});
    },
    actions: { login: async () => 0, codex: async () => 0 },
  });
  await flushMenu(pendingSetup);
  assert.match(pendingSetup.captureCharFrame(), /Proxy checking/);
  await pendingSetup.mockInput.pressCtrlC();
  await pendingSetup.mockInput.pressCtrlC();
  assert.equal(await pendingResult, 130);
  assert.equal(requestSignal.aborted, true);
});

test("Corner Map은 100x24의 네 모서리와 중앙을 사용한다", async (t) => {
  const { createTestRenderer } = await import("@opentui/core/testing");
  const { runStartMenu } = await import("../src/tui/menu.mjs");
  const setup = await createTestRenderer({ width: 100, height: 24 });
  t.after(() => setup.renderer.destroy());
  const resultPromise = runStartMenu({
    rendererFactory: async () => setup,
    credentialState: "signed-in",
    accountProfile: { email: "user@example.com" },
    proxyHealthCheck: async () => ({ state: "online", latencyMs: 85 }),
    actions: { login: async () => 0, codex: async () => 0 },
  });
  await flushMenu(setup);

  const title = findText(setup.renderer.root, "zgap");
  const status = findText(setup.renderer.root, "● user@example.com");
  const proxy = findText(setup.renderer.root, "● Proxy online · 85 ms");
  const action = findText(setup.renderer.root, "CODEX  ↵");
  const hint = findText(setup.renderer.root, "Arrows move · Tab SAFE/YOLO · L OMP LEAN · Enter select · ^C×2/Esc×2 quit");
  assert.doesNotMatch(setup.captureCharFrame(), /CHOOSE AN ACTION/);
  assert.ok(title.x <= 3 && title.y <= 3, `title at ${title.x},${title.y}`);
  assert.ok(status.x >= 80 && status.y <= 3, `status at ${status.x},${status.y}`);
  assert.ok(proxy.x >= 75 && proxy.y <= 4, `proxy at ${proxy.x},${proxy.y}`);
  assert.ok(action.x <= 20 && action.y >= 5 && action.y <= 18, `action at ${action.x},${action.y}`);
  assert.ok(hint.x >= 20 && hint.y >= 21, `hint at ${hint.x},${hint.y}`);

  await setup.mockInput.pressCtrlC();
  await setup.mockInput.pressCtrlC();
  assert.equal(await resultPromise, 130);
});

test("Corner Map은 ready marker를 한국어로 표시한다", async (t) => {
  const { createTestRenderer } = await import("@opentui/core/testing");
  const { runStartMenu } = await import("../src/tui/menu.mjs");
  const setup = await createTestRenderer({ width: 100, height: 24 });
  t.after(() => setup.renderer.destroy());
  const resultPromise = runStartMenu({
    rendererFactory: async () => setup,
    language: "ko",
    proxyHealthCheck: async () => ({ state: "online", latencyMs: 85 }),
    actions: { login: async () => 0, codex: async () => 0 },
  });
  await flushMenu(setup);

  const ready = findText(setup.renderer.root, "zgap / 준비됨");
  assert.ok(ready && ready.x <= 3 && ready.y >= 21, `ready at ${ready?.x},${ready?.y}`);

  await setup.mockInput.pressCtrlC();
  await setup.mockInput.pressCtrlC();
  assert.equal(await resultPromise, 130);
});

test("인자 없는 CLI는 credential 상태를 시작 메뉴에 전달한다", async (t) => {
  const { main } = await import("../src/cli.mjs");
  const configDir = await tempDir(t);
  let credentialRequest;
  let menuOptions;

  const result = await main({
    argv: [],
    configDir,
    credentialStateReader: async (options) => {
      credentialRequest = options;
      return "signed-in";
    },
    startMenu: async (options) => {
      menuOptions = options;
      return 23;
    },
    entryPath: "/tmp/zgap",
    invokedPath: "/tmp/zgap",
    modulePath: "/tmp/zgap",
  });

  assert.equal(result, 23);
  assert.deepEqual(credentialRequest, { credentialFile: path.join(configDir, "credentials.json") });
  assert.equal(menuOptions.credentialState, "signed-in");
  assert.equal(typeof menuOptions.actions.login, "function");
  assert.equal(typeof menuOptions.actions.codex, "function");
  assert.equal(typeof menuOptions.actions.claude, "function");
  assert.equal(typeof menuOptions.actions.resume, "function");
});

test("시작 메뉴의 dangerous mode 변경은 저장 후 같은 프로세스의 Codex 실행에 적용한다", async () => {
  const { main } = await import("../src/cli.mjs");
  const writes = [];
  let launch;

  const result = await main({
    argv: [],
    configDir: "/tmp/zgap-config",
    credentialStateReader: async () => "signed-out",
    configReader: async () => ({ host: "ai-proxy.zz.gg", origin: "https://ai-proxy.zz.gg" }),
    dangerousModeReader: async () => false,
    dangerousModeWriter: async (enabled) => { writes.push(enabled); },
    codexRunner: async (args, options) => { launch = { args, options }; return 24; },
    startMenu: async (options) => {
      assert.equal(options.dangerousMode, false);
      await options.onDangerousModeChange(true);
      return options.actions.codex();
    },
  });

  assert.equal(result, 24);
  assert.deepEqual(writes, [true]);
  assert.deepEqual(launch, {
    args: [],
    options: {
      configDir: "/tmp/zgap-config",
      origin: "https://ai-proxy.zz.gg",
      dangerousMode: true,
    },
  });
});

test("시작 메뉴의 OMP LEAN 변경은 현재 OMP 실행에만 적용하고 저장하지 않는다", async (t) => {
  const { main } = await import("../src/cli.mjs");
  const configDir = await tempDir(t);
  let launch;

  const result = await main({
    argv: [],
    configDir,
    credentialStateReader: async () => "signed-out",
    configReader: async () => ({ host: "ai-proxy.zz.gg", origin: "https://ai-proxy.zz.gg" }),
    dangerousModeReader: async () => false,
    ompRunner: async (args, options) => { launch = { args, options }; return 25; },
    startMenu: async (options) => {
      assert.equal(options.ompLeanMode, false);
      await options.onOmpLeanModeChange(true);
      return options.actions.omp();
    },
  });

  assert.equal(result, 25);
  assert.deepEqual(launch, {
    args: [],
    options: {
      configDir,
      origin: "https://ai-proxy.zz.gg",
      dangerousMode: false,
      leanMode: true,
    },
  });
  await assert.rejects(readFile(path.join(configDir, "preferences.json"), "utf8"), { code: "ENOENT" });
});

test("직접 OMP 명령은 LEAN OFF로 시작한다", async (t) => {
  const { main } = await import("../src/cli.mjs");
  const configDir = await tempDir(t);
  await writeFile(path.join(configDir, "preferences.json"), '{"dangerousMode":false,"ompLeanSkills":["git"]}\n');
  let launch;

  const result = await main({
    argv: ["omp"],
    configDir,
    configReader: async () => ({ host: "ai-proxy.zz.gg", origin: "https://ai-proxy.zz.gg" }),
    ompRunner: async (args, options) => { launch = { args, options }; return 26; },
  });

  assert.equal(result, 26);
  assert.deepEqual(launch, {
    args: [],
    options: {
      configDir,
      origin: "https://ai-proxy.zz.gg",
      dangerousMode: false,
    },
  });
});

test("저장된 dangerous mode는 Codex와 Claude 직접 명령에 함께 적용된다", async () => {
  const { main } = await import("../src/cli.mjs");
  const launches = [];
  const shared = {
    configDir: "/tmp/zgap-config",
    configReader: async () => ({ host: "ai-proxy.zz.gg", origin: "https://ai-proxy.zz.gg" }),
    dangerousModeReader: async () => true,
    codexRunner: async (args, options) => { launches.push({ agent: "codex", args, options }); return 31; },
    claudeRunner: async (args, options) => { launches.push({ agent: "claude", args, options }); return 32; },
  };

  assert.equal(await main({ ...shared, argv: ["codex", "exec", "hello"] }), 31);
  assert.equal(await main({ ...shared, argv: ["claude", "--print", "hello"] }), 32);
  assert.deepEqual(launches, [
    {
      agent: "codex",
      args: ["exec", "hello"],
      options: {
        configDir: "/tmp/zgap-config",
        origin: "https://ai-proxy.zz.gg",
        dangerousMode: true,
      },
    },
    {
      agent: "claude",
      args: ["--print", "hello"],
      options: {
        configDir: "/tmp/zgap-config",
        origin: "https://ai-proxy.zz.gg",
        dangerousMode: true,
      },
    },
  ]);
});

test("sessions direct command는 현재 디렉터리의 browser를 연다", async (t) => {
  const { main } = await import("../src/cli.mjs");
  let options;

  const result = await main({
    argv: ["resume"],
    configDir: await tempDir(t),
    cwd: "/repo/worktree",
    sessionBrowser: async (value) => { options = value; return 12; },
  });

  assert.equal(result, 12);
  assert.equal(options.cwd, "/repo/worktree");
});

test("session resume은 세션 id와 native 여부만 전달하고 작업 디렉터리 결정은 agent에 맡긴다", async () => {
  const cli = await import("../src/cli.mjs");
  assert.equal(typeof cli.resumeSession, "function");
  const calls = [];
  const runners = {
    codexRunner: async (args, options) => { calls.push({ agent: "codex", args, options }); return 11; },
    claudeRunner: async (args, options) => { calls.push({ agent: "claude", args, options }); return 12; },
    ompRunner: async (args, options) => { calls.push({ agent: "omp", args, options }); return 13; },
  };

  assert.equal(await cli.resumeSession({ agent: "codex", id: "codex-id", cwd: "/repo/codex" }, "/config", { ...runners, native: true, origin: "https://proxy.example.test", dangerousMode: true }), 11);
  assert.equal(await cli.resumeSession({ agent: "claude", id: "claude-id", cwd: "/repo/claude" }, "/config", { ...runners, native: true, dangerousMode: true }), 12);
  assert.equal(await cli.resumeSession({ agent: "omp", id: "exact-omp-id", cwd: "/repo/omp" }, "/config", {
    ...runners,
    origin: "https://proxy.example.test",
    dangerousMode: true,
    leanMode: true,
    ompLeanSkills: ["git", "testing"],
  }), 13);
  // A native resume drops the origin so no runner can fall back to the proxy default.
  assert.deepEqual(calls, [
    { agent: "codex", args: ["resume", "codex-id"], options: { configDir: "/config", native: true, dangerousMode: true } },
    { agent: "claude", args: ["--resume", "claude-id"], options: { configDir: "/config", native: true, dangerousMode: true } },
    {
      agent: "omp",
      args: ["--resume=exact-omp-id"],
      options: {
        configDir: "/config",
        origin: "https://proxy.example.test",
        dangerousMode: true,
        leanMode: true,
        ompLeanSkills: ["git", "testing"],
      },
    },
  ]);
});

test("resume 명령은 로컬 네이티브 선택 시 native로 재개한다", async () => {
  const { main } = await import("../src/cli.mjs");
  const calls = [];
  let browserOptions;

  const result = await main({
    argv: ["resume"],
    cwd: "/repo/launch",
    configDir: "/config",
    configReader: async () => ({ host: "proxy.example.test", origin: "https://proxy.example.test" }),
    dangerousModeReader: async () => false,
    claudeRunner: async (args, options) => { calls.push({ args, options }); return 21; },
    sessionBrowser: async (options) => {
      browserOptions = options;
      return options.onSelect({ agent: "claude", id: "claude-id", cwd: "/repo/recorded" }, { native: true });
    },
  });

  assert.equal(result, 21);
  assert.equal(browserOptions.cwd, "/repo/launch");
  assert.equal("host" in browserOptions, false);
  assert.deepEqual(calls, [{ args: ["--resume", "claude-id"], options: { configDir: "/config", native: true } }]);
});

test("start menu의 Resume에서 뒤로 오면 start menu를 다시 연다", async (t) => {
  const { main } = await import("../src/cli.mjs");
  let menuCalls = 0;
  let browserCalls = 0;

  const result = await main({
    argv: [],
    configDir: await tempDir(t),
    cwd: "/repo",
    credentialStateReader: async () => "signed-in",
    credentialReader: async () => ({ access_token: "invalid" }),
    startMenu: async ({ actions }) => {
      menuCalls += 1;
      if (menuCalls === 1) return actions.resume();
      return 17;
    },
    sessionBrowser: async ({ cwd }) => {
      browserCalls += 1;
      assert.equal(cwd, "/repo");
      return 0;
    },
  });

  assert.equal(result, 17);
  assert.equal(menuCalls, 2);
  assert.equal(browserCalls, 1);
});

test("start menu의 Resume가 quit하면 start menu를 다시 열지 않는다", async (t) => {
  const { main } = await import("../src/cli.mjs");
  let menuCalls = 0;

  const result = await main({
    argv: [],
    configDir: await tempDir(t),
    credentialStateReader: async () => "signed-in",
    credentialReader: async () => ({ access_token: "invalid" }),
    startMenu: async ({ actions }) => {
      menuCalls += 1;
      return actions.resume();
    },
    sessionBrowser: async () => 130,
  });

  assert.equal(result, 130);
  assert.equal(menuCalls, 1);
});

test("로그인 상태에서는 Login을 숨기고 CODEX를 실행한다", async (t) => {
  const { createTestRenderer } = await import("@opentui/core/testing");
  const { runStartMenu } = await import("../src/tui/menu.mjs");
  const setup = await createTestRenderer({ width: 72, height: 12 });
  t.after(() => setup.renderer.destroy());
  const calls = [];

  const resultPromise = runStartMenu({
    rendererFactory: async () => setup,
    credentialState: "signed-in",
    accountProfile: { email: "user@example.com" },
    actions: {
      login: async () => { calls.push("login"); return 7; },
      codex: async () => { calls.push("codex"); return 8; },
    },
  });
  await flushMenu(setup);
  const initial = setup.captureCharFrame();
  assert.match(initial, /user@example\.com/);
  assert.doesNotMatch(initial, /Signed in/);
  assert.match(initial, /CODEX/);
  assert.doesNotMatch(initial, /Login/);
  assert.match(initial, /↵ select/);
  await setup.mockInput.pressEnter();
  assert.equal(await resultPromise, 8);
  assert.deepEqual(calls, ["codex"]);
});

test("중앙 mode rail은 Tab으로 SAFE와 YOLO를 전환한다", async (t) => {
  const { createTestRenderer } = await import("@opentui/core/testing");
  const { runStartMenu } = await import("../src/tui/menu.mjs");
  const setup = await createTestRenderer({ width: 100, height: 24, kittyKeyboard: true });
  t.after(() => setup.renderer.destroy());
  const writes = [];
  const resultPromise = runStartMenu({
    rendererFactory: async () => setup,
    credentialState: "signed-in",
    dangerousMode: false,
    onDangerousModeChange: async (enabled) => { writes.push(enabled); },
    actions: { codex: async () => 0, claude: async () => 0 },
  });

  await flushMenu(setup);
  const initialFrame = setup.captureCharFrame();

  for (const modifiers of [
    { ctrl: true },
    { meta: true },
    { shift: true },
    { super: true },
    { hyper: true },
  ]) {
    await setup.mockInput.pressTab(modifiers);
  }
  await flushMenu(setup);
  assert.deepEqual(writes, []);

  await setup.mockInput.pressTab();
  await flushMenu(setup);
  const writesAfterFirstToggle = [...writes];
  const frameAfterFirstToggle = setup.captureCharFrame();

  await setup.mockInput.pressTab();
  await flushMenu(setup);
  const writesAfterSecondToggle = [...writes];

  await setup.mockInput.pressTab();
  await flushMenu(setup);
  const writesAfterThirdToggle = [...writes];
  const frameAfterThirdToggle = setup.captureCharFrame();

  await setup.mockInput.pressCtrlC();
  await setup.mockInput.pressCtrlC();
  assert.equal(await resultPromise, 130);
  assert.match(initialFrame, /SAFE\s+●━+○\s+YOLO/);
  assert.deepEqual(writesAfterFirstToggle, [true]);
  assert.match(frameAfterFirstToggle, /SAFE\s+○━+●\s+YOLO/);
  assert.match(frameAfterFirstToggle, /Tab switches SAFE\/YOLO · L toggles OMP LEAN/);
  assert.deepEqual(writesAfterSecondToggle, [true, false]);
  assert.deepEqual(writesAfterThirdToggle, [true, false, true]);
  assert.match(frameAfterThirdToggle, /SAFE\s+○━+●\s+YOLO/);
});

test("L은 OMP LEAN을 즉시 전환하고 OMP 시작 시에만 경고를 표시한다", async (t) => {
  const { createTestRenderer } = await import("@opentui/core/testing");
  const { runStartMenu } = await import("../src/tui/menu.mjs");
  const setup = await createTestRenderer({ width: 100, height: 24, kittyKeyboard: true });
  t.after(() => setup.renderer.destroy());
  const writes = [];
  const launches = [];
  const pressL = (modifiers = {}) => setup.renderer.keyInput.emit("keypress", {
    eventType: "press",
    name: "l",
    ...modifiers,
  });
  const resultPromise = runStartMenu({
    rendererFactory: async () => setup,
    credentialState: "signed-in",
    ompLeanMode: false,
    onOmpLeanModeChange: (enabled) => { writes.push(enabled); },
    actions: {
      codex: async () => 0,
      claude: async () => 0,
      omp: async () => { launches.push("omp"); return 7; },
      resume: async () => 0,
    },
  });

  await flushMenu(setup);
  assert.doesNotMatch(setup.captureCharFrame(), /OMP · LEAN/);
  for (const modifiers of [
    { ctrl: true },
    { meta: true },
    { shift: true },
    { super: true },
    { hyper: true },
  ]) pressL(modifiers);
  await flushMenu(setup);
  assert.deepEqual(writes, []);

  pressL();
  await flushMenu(setup);
  assert.deepEqual(writes, [true]);
  assert.match(setup.captureCharFrame(), /OMP · LEAN/);
  assert.doesNotMatch(setup.captureCharFrame(), /OMP LEAN ACTIVE/);

  pressL();
  await flushMenu(setup);
  assert.deepEqual(writes, [true, false]);
  assert.doesNotMatch(setup.captureCharFrame(), /OMP · LEAN/);

  pressL();
  await flushMenu(setup);
  assert.deepEqual(writes, [true, false, true]);
  assert.match(setup.captureCharFrame(), /OMP · LEAN/);

  await setup.mockInput.pressArrow("down");
  await flushMenu(setup);
  await setup.mockInput.pressEnter();
  await flushMenu(setup);
  const warningFrame = setup.captureCharFrame();
  assert.match(warningFrame, /OMP LEAN ACTIVE/);
  assert.match(warningFrame, /Project extensions and rules will not load; only selected skills/);
  assert.match(warningFrame, /may load/);
  assert.match(warningFrame, /Enter continue · Esc cancel/);
  assert.doesNotMatch(warningFrame, /OMP · LEAN/);
  assert.deepEqual(launches, []);

  setup.resize(40, 10);
  await flushMenu(setup);
  const compactWarningFrame = setup.captureCharFrame();
  assert.match(compactWarningFrame, /OMP LEAN ACTIVE/);
  assert.match(compactWarningFrame, /Enter continue/);
  assert.match(compactWarningFrame, /Esc cancel/);
  await setup.mockInput.pressEscape();
  setup.resize(100, 24);
  await flushMenu(setup);
  assert.doesNotMatch(setup.captureCharFrame(), /OMP LEAN ACTIVE/);
  assert.deepEqual(launches, []);

  await setup.mockInput.pressEnter();
  await flushMenu(setup);
  assert.match(setup.captureCharFrame(), /OMP LEAN ACTIVE/);
  await setup.mockInput.pressEnter();
  assert.equal(await resultPromise, 7);
  assert.deepEqual(launches, ["omp"]);
});

test("OMP LEAN 스킬 선택창은 선택을 저장하고 전체 해제한다", async (t) => {
  const { createTestRenderer } = await import("@opentui/core/testing");
  const { runStartMenu } = await import("../src/tui/menu.mjs");
  const setup = await createTestRenderer({ width: 100, height: 24, kittyKeyboard: true });
  t.after(() => setup.renderer.destroy());
  const writes = [];
  let loads = 0;
  let saveFails = false;
  const pressSpace = () => setup.renderer.keyInput.emit("keypress", {
    eventType: "press",
    name: "space",
  });
  const pressC = () => setup.renderer.keyInput.emit("keypress", {
    eventType: "press",
    name: "c",
  });
  const resultPromise = runStartMenu({
    rendererFactory: async () => setup,
    credentialState: "signed-in",
    ompLeanMode: true,
    ompLeanSkills: ["git"],
    onOmpSkillsLoad: async () => {
      loads += 1;
      return [
        { name: "git", source: "codex:user" },
        { name: "playwright", source: "agents:user" },
        { name: "ponytail", source: "claude:user" },
      ];
    },
    onOmpLeanSkillsChange: async (skills) => {
      if (saveFails) throw new Error("disk full");
      writes.push(skills);
    },
    actions: { codex: async () => 0, claude: async () => 0, omp: async () => 0, resume: async () => 0 },
  });

  await flushMenu(setup);
  pressSpace();
  await flushMenu(setup);
  assert.equal(loads, 0);

  await setup.mockInput.pressArrow("down");
  pressSpace();
  await flushMenu(setup);
  const pickerFrame = setup.captureCharFrame();
  assert.equal(loads, 1);
  assert.match(pickerFrame, /OMP LEAN SKILLS/);
  assert.match(pickerFrame, /> \[x\] git/);
  assert.match(pickerFrame, /\[ \] playwright/);
  assert.match(pickerFrame, /Space check/);

  setup.resize(40, 10);
  await flushMenu(setup);
  const compactPickerFrame = setup.captureCharFrame();
  assert.match(compactPickerFrame, /OMP LEAN SKILLS/);
  assert.match(compactPickerFrame, /> \[x\] git/);
  assert.match(compactPickerFrame, /Space check/);
  setup.resize(100, 24);
  await flushMenu(setup);

  await setup.mockInput.pressArrow("down");
  pressSpace();
  await setup.mockInput.pressEnter();
  await flushMenu(setup);
  assert.deepEqual(writes, [["git", "playwright"]]);
  assert.doesNotMatch(setup.captureCharFrame(), /OMP LEAN SKILLS/);

  pressSpace();
  await flushMenu(setup);
  const reopenedPickerFrame = setup.captureCharFrame();
  assert.match(reopenedPickerFrame, /\[x\] git/);
  assert.match(reopenedPickerFrame, /\[x\] playwright/);
  pressC();
  await flushMenu(setup);
  const clearedPickerFrame = setup.captureCharFrame();
  assert.match(clearedPickerFrame, /\[ \] git/);
  assert.match(clearedPickerFrame, /\[ \] playwright/);
  assert.match(clearedPickerFrame, /0 selected/);
  assert.match(clearedPickerFrame, /c clear/);
  await setup.mockInput.pressEnter();
  await flushMenu(setup);
  assert.deepEqual(writes, [["git", "playwright"], []]);

  saveFails = true;
  pressSpace();
  await flushMenu(setup);
  const reopenedClearedPickerFrame = setup.captureCharFrame();
  assert.match(reopenedClearedPickerFrame, /> \[ \] git/);
  assert.match(reopenedClearedPickerFrame, /\[ \] playwright/);
  pressSpace();
  await setup.mockInput.pressEnter();
  await flushMenu(setup);
  assert.deepEqual(writes, [["git", "playwright"], []]);
  assert.match(setup.captureCharFrame(), /Could not save OMP LEAN skills/);
  await setup.mockInput.pressEscape();

  await setup.mockInput.pressCtrlC();
  await setup.mockInput.pressCtrlC();
  assert.equal(await resultPromise, 130);
});

test("OMP LEAN 스킬 선택창은 긴 목록에서도 제목과 안내 영역을 보존한다", async (t) => {
  const { createTestRenderer } = await import("@opentui/core/testing");
  const { runStartMenu } = await import("../src/tui/menu.mjs");
  const setup = await createTestRenderer({ width: 100, height: 24, kittyKeyboard: true });
  t.after(() => setup.renderer.destroy());
  const skills = Array.from({ length: 30 }, (_, index) => ({
    name: `skill-${String(index).padStart(2, "0")}`,
    source: "test:user",
  }));
  const resultPromise = runStartMenu({
    rendererFactory: async () => setup,
    credentialState: "signed-in",
    ompLeanMode: true,
    onOmpSkillsLoad: async () => skills,
    actions: { codex: async () => 0, claude: async () => 0, omp: async () => 0, resume: async () => 0 },
  });

  await flushMenu(setup);
  await setup.mockInput.pressArrow("down");
  setup.renderer.keyInput.emit("keypress", { eventType: "press", name: "space" });
  await flushMenu(setup);

  const assertRegions = (frame) => {
    const lines = frame.split("\n");
    const titleRow = lines.findIndex((line) => line.includes("OMP LEAN SKILLS"));
    const firstSkillRow = lines.findIndex((line) => line.includes("> [ ] skill-00"));
    const hintRow = lines.findIndex((line) => line.includes("Space check"));
    assert.ok(titleRow >= 0, frame);
    assert.ok(firstSkillRow > titleRow, frame);
    assert.ok(hintRow > firstSkillRow, frame);
  };

  assertRegions(setup.captureCharFrame());
  setup.resize(40, 10);
  await flushMenu(setup);
  assertRegions(setup.captureCharFrame());

  await setup.mockInput.pressEscape();
  await setup.mockInput.pressCtrlC();
  await setup.mockInput.pressCtrlC();
  assert.equal(await resultPromise, 130);
});

test("dangerous mode 저장 실패는 SAFE 상태와 오류 안내를 유지한다", async (t) => {
  const { createTestRenderer } = await import("@opentui/core/testing");
  const { runStartMenu } = await import("../src/tui/menu.mjs");
  const setup = await createTestRenderer({ width: 100, height: 24 });
  t.after(() => setup.renderer.destroy());
  const resultPromise = runStartMenu({
    rendererFactory: async () => setup,
    credentialState: "signed-in",
    dangerousMode: false,
    onDangerousModeChange: async () => { throw new Error("disk full"); },
    actions: { codex: async () => 0, claude: async () => 0 },
  });

  await flushMenu(setup);
  await setup.mockInput.pressTab();
  await flushMenu(setup);
  const frameAfterFailedTab = setup.captureCharFrame();

  await setup.mockInput.pressCtrlC();
  await setup.mockInput.pressCtrlC();
  assert.equal(await resultPromise, 130);
  assert.match(frameAfterFailedTab, /SAFE\s+●━+○\s+YOLO/);
  assert.match(frameAfterFailedTab, /Could not save YOLO mode/);
});

test("로그인 상태에서는 CODEX, Claude, Resume를 선택할 수 있다", async (t) => {
  const { createTestRenderer } = await import("@opentui/core/testing");
  const { runStartMenu } = await import("../src/tui/menu.mjs");
  const setup = await createTestRenderer({ width: 100, height: 24 });
  t.after(() => setup.renderer.destroy());
  const calls = [];
  const writes = [];
  const resultPromise = runStartMenu({
    rendererFactory: async () => setup,
    credentialState: "signed-in",
    actions: {
      codex: async () => { calls.push("codex"); return 8; },
      claude: async () => { calls.push("claude"); return 9; },
    },
    onDangerousModeChange: async (enabled) => { writes.push(enabled); },
  });

  await flushMenu(setup);
  const frame = setup.captureCharFrame();
  assert.match(frame, /CODEX/);
  assert.match(frame, /Claude/);
  assert.match(frame, /OMP/);
  assert.match(frame, /Resume/);
  assert.doesNotMatch(frame, /Login/);
  const codexLabel = findText(setup.renderer.root, "CODEX  ↵");
  const claudeLabel = findText(setup.renderer.root, "Claude  ↵");
  const ompLabel = findText(setup.renderer.root, "OMP  ↵");
  const resumeLabel = findText(setup.renderer.root, "Resume  ↵");
  // Four agent cards wrap into a 2x2 grid: row order is Codex/Claude then OMP/Resume.
  assert.equal(codexLabel.y, claudeLabel.y);
  assert.equal(ompLabel.y, resumeLabel.y);
  assert.equal(codexLabel.x, ompLabel.x);
  assert.equal(claudeLabel.x, resumeLabel.x);
  assert.ok(claudeLabel.x > codexLabel.x, `Claude action must be right of Codex: ${claudeLabel.x} <= ${codexLabel.x}`);
  assert.ok(ompLabel.y > codexLabel.y, `OMP action must be below Codex: ${ompLabel.y} <= ${codexLabel.y}`);
  assert.ok(resumeLabel.y > claudeLabel.y, `Resume action must be below Claude: ${resumeLabel.y} <= ${claudeLabel.y}`);
  assert.notEqual(codexLabel.fg.toString(), claudeLabel.fg.toString());

  const cards = [codexLabel, claudeLabel, ompLabel, resumeLabel].map((label) => label.parent);
  const selectedBorder = cards[0].borderColor.toString();
  const unselectedBorder = cards[1].borderColor.toString();
  await setup.mockInput.pressArrow("right");
  assert.equal(cards[1].borderColor.toString(), selectedBorder);
  await setup.mockInput.pressArrow("down");
  assert.equal(cards[3].borderColor.toString(), selectedBorder);
  await setup.mockInput.pressArrow("left");
  assert.equal(cards[2].borderColor.toString(), selectedBorder);
  await setup.mockInput.pressArrow("up");
  assert.equal(cards[0].borderColor.toString(), selectedBorder);
  await setup.mockInput.pressArrow("left");
  await setup.mockInput.pressArrow("up");
  assert.equal(cards[0].borderColor.toString(), selectedBorder);
  await setup.mockInput.pressArrow("right");
  await setup.mockInput.pressArrow("down");
  await setup.mockInput.pressArrow("right");
  await setup.mockInput.pressArrow("down");
  assert.equal(cards[3].borderColor.toString(), selectedBorder);
  assert.equal(cards[1].borderColor.toString(), unselectedBorder);
  assert.deepEqual(writes, []);
  await setup.mockInput.pressEnter();
  await assert.rejects(resultPromise, /Missing menu action: resume/);
  assert.deepEqual(calls, []);
});

test("Stacked Command Cards는 상하 박스와 선택 테두리를 유지한다", async (t) => {
  const { createTestRenderer } = await import("@opentui/core/testing");
  const { runStartMenu } = await import("../src/tui/menu.mjs");
  const wide = await createTestRenderer({ width: 100, height: 24 });
  const compact = await createTestRenderer({ width: 40, height: 10 });
  t.after(() => wide.renderer.destroy());
  t.after(() => compact.renderer.destroy());
  const actions = { codex: async () => 0, claude: async () => 0 };
  const wideResult = runStartMenu({
    rendererFactory: async () => wide,
    credentialState: "signed-in",
    actions,
  });
  const compactResult = runStartMenu({
    rendererFactory: async () => compact,
    credentialState: "signed-in",
    actions,
  });

  await flushMenu(wide);
  await flushMenu(compact);
  const codexCard = findText(wide.renderer.root, "CODEX  ↵").parent;
  const claudeCard = findText(wide.renderer.root, "Claude  ↵").parent;
  assert.equal(codexCard.border, true);
  assert.equal(claudeCard.border, true);
  const selectedBorder = codexCard.borderColor.toString();
  const unselectedBorder = claudeCard.borderColor.toString();
  assert.notEqual(selectedBorder, unselectedBorder);
  assert.match(wide.captureCharFrame(), /╭─+╮/);
  assert.match(compact.captureCharFrame(), /╭─+╮/);
  assert.match(compact.captureCharFrame(), /CODEX/);
  assert.match(compact.captureCharFrame(), /Claude/);
  assert.match(compact.captureCharFrame(), /Resume/);
  assert.match(compact.captureCharFrame(), /SAFE.*YOLO/);
  assert.match(compact.captureCharFrame(), /Esc/);

  await wide.mockInput.pressArrow("right");
  assert.equal(codexCard.borderColor.toString(), unselectedBorder);
  assert.equal(claudeCard.borderColor.toString(), selectedBorder);
  await wide.mockInput.pressCtrlC();
  await wide.mockInput.pressCtrlC();
  await compact.mockInput.pressCtrlC();
  await compact.mockInput.pressCtrlC();
  assert.equal(await wideResult, 130);
  assert.equal(await compactResult, 130);
});

test("compact 로그인 메뉴는 Right로 다음 카드로 이동한다", async (t) => {
  const { createTestRenderer } = await import("@opentui/core/testing");
  const { runStartMenu } = await import("../src/tui/menu.mjs");
  const setup = await createTestRenderer({ width: 40, height: 10 });
  t.after(() => setup.renderer.destroy());
  const calls = [];
  const resultPromise = runStartMenu({
    rendererFactory: async () => setup,
    credentialState: "signed-in",
    actions: {
      codex: async () => { calls.push("codex"); return 8; },
      claude: async () => { calls.push("claude"); return 9; },
    },
  });

  await flushMenu(setup);
  assert.match(setup.captureCharFrame(), /CODEX/);
  await setup.mockInput.pressArrow("right");
  await setup.mockInput.pressEnter();
  assert.equal(await resultPromise, 9);
  assert.deepEqual(calls, ["claude"]);
});

test("만료된 로그인 상태에서는 Login again을 기본 선택한다", async (t) => {
  const { createTestRenderer } = await import("@opentui/core/testing");
  const { runStartMenu } = await import("../src/tui/menu.mjs");
  const setup = await createTestRenderer({ width: 72, height: 12 });
  t.after(() => setup.renderer.destroy());
  const calls = [];
  const resultPromise = runStartMenu({
    rendererFactory: async () => setup,
    credentialState: "expired",
    actions: {
      login: async () => { calls.push("login"); return 7; },
      resume: async () => { calls.push("sessions"); return 10; },
      codex: async () => { calls.push("codex"); return 8; },
    },
  });
  await flushMenu(setup);
  const frame = setup.captureCharFrame();
  assert.match(frame, /Session expired/);
  assert.match(frame, /Login again/);
  assert.match(frame, /Resume/);
  assert.doesNotMatch(frame, /CODEX/);
  await setup.mockInput.pressEnter();
  assert.equal(await resultPromise, 7);
  assert.deepEqual(calls, ["login"]);
});

test("compact 미로그인 메뉴는 Right로 Resume를 실행한다", async (t) => {
  const { createTestRenderer } = await import("@opentui/core/testing");
  const { runStartMenu } = await import("../src/tui/menu.mjs");
  const setup = await createTestRenderer({ width: 72, height: 12 });
  t.after(() => setup.renderer.destroy());
  const calls = [];
  const resultPromise = runStartMenu({
    rendererFactory: async () => setup,
    credentialState: "signed-out",
    actions: {
      login: async () => { calls.push("login"); return 7; },
      resume: async () => { calls.push("sessions"); return 10; },
      codex: async () => { calls.push("codex"); return 8; },
    },
  });
  await flushMenu(setup);
  const frame = setup.captureCharFrame();
  assert.match(frame, /Not signed in/);
  assert.match(frame, /Login/);
  assert.match(frame, /Resume/);
  assert.doesNotMatch(frame, /CODEX/);
  await setup.mockInput.pressArrow("right");
  await setup.mockInput.pressEnter();
  assert.equal(await resultPromise, 10);
  assert.deepEqual(calls, ["sessions"]);
});

test("비compact 미로그인 메뉴는 세로 이동을 유지하고 좌우와 경계에서 멈춘다", async (t) => {
  const { createTestRenderer } = await import("@opentui/core/testing");
  const { runStartMenu } = await import("../src/tui/menu.mjs");
  const setup = await createTestRenderer({ width: 100, height: 24 });
  t.after(() => setup.renderer.destroy());
  const calls = [];
  const resultPromise = runStartMenu({
    rendererFactory: async () => setup,
    credentialState: "signed-out",
    actions: {
      login: async () => { calls.push("login"); return 7; },
      resume: async () => { calls.push("sessions"); return 10; },
    },
  });

  await flushMenu(setup);
  await setup.mockInput.pressArrow("left");
  await setup.mockInput.pressArrow("right");
  await setup.mockInput.pressArrow("down");
  await setup.mockInput.pressArrow("down");
  await setup.mockInput.pressArrow("left");
  await setup.mockInput.pressArrow("right");
  await setup.mockInput.pressEnter();
  assert.equal(await resultPromise, 10);
  assert.deepEqual(calls, ["sessions"]);
});

test("현재 credential 상태의 action이 없으면 성공으로 숨기지 않는다", async (t) => {
  const { createTestRenderer } = await import("@opentui/core/testing");
  const { runStartMenu } = await import("../src/tui/menu.mjs");
  const setup = await createTestRenderer({ width: 72, height: 12 });
  t.after(() => setup.renderer.destroy());
  const resultPromise = runStartMenu({
    rendererFactory: async () => setup,
    credentialState: "signed-in",
    actions: { login: async () => 0 },
  });
  await flushMenu(setup);
  await setup.mockInput.pressEnter();

  await assert.rejects(resultPromise, /Missing menu action: codex/);
});

test("Corner Map의 action text는 mouse drag로 선택할 수 있다", async (t) => {
  const { createTestRenderer } = await import("@opentui/core/testing");
  const { runStartMenu } = await import("../src/tui/menu.mjs");
  const setup = await createTestRenderer({ width: 72, height: 12 });
  t.after(() => setup.renderer.destroy());
  const resultPromise = runStartMenu({
    rendererFactory: async () => setup,
    credentialState: "signed-in",
    actions: { login: async () => 0, codex: async () => 0 },
  });
  await flushMenu(setup);
  const actionLabel = findText(setup.renderer.root, "CODEX");
  await setup.mockMouse.drag(actionLabel.x, actionLabel.y, actionLabel.x + 10, actionLabel.y);

  assert.match(setup.renderer.getSelection()?.getSelectedText() ?? "", /CODEX/);
  await setup.mockInput.pressCtrlC();
  await setup.mockInput.pressCtrlC();
  assert.equal(await resultPromise, 130);
});

test("Corner Map은 40x10으로 줄어도 상태, action, 종료 hint를 유지한다", async (t) => {
  const { createTestRenderer } = await import("@opentui/core/testing");
  const { runStartMenu } = await import("../src/tui/menu.mjs");
  const setup = await createTestRenderer({ width: 72, height: 12 });
  t.after(() => setup.renderer.destroy());
  const resultPromise = runStartMenu({
    rendererFactory: async () => setup,
    credentialState: "signed-in",
    accountProfile: { email: "user@example.com" },
    proxyHealthCheck: async () => ({ state: "online", latencyMs: 85 }),
    actions: { login: async () => 0, codex: async () => 0 },
  });
  await flushMenu(setup);
  setup.resize(100, 24);
  await flushMenu(setup);
  const wideFrame = setup.captureCharFrame();
  assert.match(wideFrame, /user@example\.com/);
  assert.match(wideFrame, /CODEX/);
  assert.match(wideFrame, /Claude/);
  assert.match(wideFrame, /Resume/);
  assert.match(wideFrame, /Esc/);
  setup.resize(72, 24);
  await flushMenu(setup);
  const mediumFrame = setup.captureCharFrame();
  assert.match(mediumFrame, /CODEX/);
  assert.match(mediumFrame, /OMP/);
  setup.resize(100, 18);
  await flushMenu(setup);
  const shortFrame = setup.captureCharFrame();
  assert.match(shortFrame, /CODEX/);
  assert.match(shortFrame, /OMP/);
  setup.resize(60, 10);
  await flushMenu(setup);
  const boundaryFrame = setup.captureCharFrame();
  assert.doesNotMatch(boundaryFrame, /zgap \/ ready/);
  const compactHintMatches = /←↑↓→\s+·\s+Tab\s+mode\s+·\s+L\s+lean\s+·\s+↵\s+select\s+·\s+\^C×2\/Esc×2/.test(boundaryFrame);
  setup.resize(40, 10);
  await flushMenu(setup);
  const frame = setup.captureCharFrame();
  assert.match(frame, /zgap/);
  assert.match(frame, /user@example\.com/);
  assert.match(frame, /Proxy online · 85 ms/);
  assert.match(frame, /CODEX/);
  assert.match(frame, /Claude/);
  assert.match(frame, /Resume/);
  assert.match(frame, /│Resume\s+│/);
  assert.match(frame, /Esc/);
  assert.deepEqual(Array.from(setup.captureSpans().lines[0].spans[0].bg.buffer), [0, 0, 0, 255]);
  await setup.mockInput.pressCtrlC();
  await setup.mockInput.pressCtrlC();
  assert.equal(await resultPromise, 130);
  assert.equal(compactHintMatches, true);
});

test("지원하지 않는 locale은 English로 fallback한다", async (t) => {
  const { createTestRenderer } = await import("@opentui/core/testing");
  const { runStartMenu } = await import("../src/tui/menu.mjs");
  const setup = await createTestRenderer({ width: 40, height: 10 });
  t.after(() => setup.renderer.destroy());
  const resultPromise = runStartMenu({
    rendererFactory: async () => setup,
    credentialState: "signed-in",
    accountProfile: { email: "user@example.com" },
    language: "de-DE",
    actions: { login: async () => 0, codex: async () => 0 },
  });
  await flushMenu(setup);
  const frame = setup.captureCharFrame();
  assert.match(frame, /user@example\.com/);
  assert.doesNotMatch(frame, /Signed in/);
  assert.match(frame, /CODEX/);
  await setup.mockInput.pressCtrlC();
  await setup.mockInput.pressCtrlC();
  assert.equal(await resultPromise, 130);
});

test("OpenTUI menu exits only after two Ctrl+C or two Esc presses within one second", async (t) => {
  const { createTestRenderer } = await import("@opentui/core/testing");
  const { runStartMenu } = await import("../src/tui/menu.mjs");
  const setup = await createTestRenderer({ width: 72, height: 12 });
  t.after(() => setup.renderer.destroy());
  let now = 0;
  const resultPromise = runStartMenu({
    rendererFactory: async () => setup,
    now: () => now,
    actions: { login: async () => 0, codex: async () => 0 },
  });
  await flushMenu(setup);
  await setup.mockInput.pressCtrlC();
  now = 500;
  await setup.mockInput.pressCtrlC();
  assert.equal(await resultPromise, 130);

  const second = await createTestRenderer({ width: 72, height: 12 });
  t.after(() => second.renderer.destroy());
  now = 0;
  const secondResult = runStartMenu({
    rendererFactory: async () => second,
    now: () => now,
    actions: { login: async () => 0, codex: async () => 0 },
  });
  await flushMenu(second);
  await second.mockInput.pressEscape();
  await new Promise((resolve) => setTimeout(resolve, 100));
  now = 1_001;
  await second.mockInput.pressEscape();
  await new Promise((resolve) => setTimeout(resolve, 100));
  now = 1_002;
  await second.mockInput.pressEscape();
  await new Promise((resolve) => setTimeout(resolve, 100));
  now = 1_500;
  await second.mockInput.pressEscape();
  assert.equal(await secondResult, 130);
});

test("OpenTUI menu destroys renderer on selection and action errors", async (t) => {
  const { createTestRenderer } = await import("@opentui/core/testing");
  const { runStartMenu } = await import("../src/tui/menu.mjs");
  const setup = await createTestRenderer({ width: 72, height: 12 });
  t.after(() => setup.renderer.destroy());
  let destroyed = 0;
  const originalDestroy = setup.renderer.destroy.bind(setup.renderer);
  setup.renderer.destroy = () => { destroyed += 1; return originalDestroy(); };
  const selected = runStartMenu({
    rendererFactory: async () => setup,
    actions: { login: async () => 0, codex: async () => 0 },
  });
  await flushMenu(setup);
  await setup.mockInput.pressEnter();
  await selected;
  assert.equal(destroyed, 1);

  const broken = await createTestRenderer({ width: 72, height: 12 });
  t.after(() => broken.renderer.destroy());
  let brokenDestroyed = 0;
  const brokenDestroy = broken.renderer.destroy.bind(broken.renderer);
  broken.renderer.destroy = () => { brokenDestroyed += 1; return brokenDestroy(); };
  const failed = runStartMenu({
    rendererFactory: async () => broken,
    actions: { login: async () => { throw new Error("login failed"); }, codex: async () => 0 },
  });
  await flushMenu(broken);
  await broken.mockInput.pressEnter();
  await assert.rejects(failed, /login failed/);
  assert.equal(brokenDestroyed, 1);
});

test("OpenTUI keeps signal cleanup while reserving Ctrl+C for the double-press handler", async (t) => {
  const { createTestRenderer } = await import("@opentui/core/testing");
  const { runStartMenu } = await import("../src/tui/menu.mjs");
  const setup = await createTestRenderer({ width: 72, height: 12 });
  t.after(() => setup.renderer.destroy());
  let rendererOptions;
  const result = runStartMenu({
    rendererFactory: async (options) => {
      rendererOptions = options;
      return setup;
    },
    actions: { login: async () => 0, codex: async () => 0 },
  });
  await flushMenu(setup);
  await setup.mockInput.pressCtrlC();
  await setup.mockInput.pressCtrlC();
  assert.equal(await result, 130);
  assert.deepEqual(rendererOptions.exitSignals, [
    "SIGTERM",
    "SIGQUIT",
    "SIGABRT",
    "SIGHUP",
    "SIGBREAK",
    "SIGPIPE",
    "SIGBUS",
  ]);
  assert.equal(rendererOptions.exitOnCtrlC, false);
  assert.equal(rendererOptions.backgroundColor, "#000000");
});

test("CLI help는 logout direct command를 안내한다", async () => {
  const child = spawn(process.execPath, [path.join(repoDir, "bin", "zgap.mjs"), "--help"]);
  let stdout = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  const [code] = await once(child, "exit");
  assert.equal(code, 0);
  assert.match(stdout, /zgap logout\s+Sign out on this device/);
  assert.match(stdout, /zgap resume\s+Resume an agent session/);
  assert.match(stdout, /zgap update\s+Update zgap from GitHub main/);
  assert.match(stdout, /put every -c \/ --config option BEFORE exec/);
});

test("global update re-resolves GitHub main past the lockfile pin", async () => {
  const { updateGlobalInstall } = await import("../src/install.mjs");
  const calls = [];
  const result = await updateGlobalInstall({
    run: async (...args) => { calls.push(args); return 0; },
  });
  assert.equal(result, 0);
  assert.deepEqual(calls, [["bun", ["update", "-g", "zgap", "--force", "--no-cache"]]]);
});

test("Bun package dry-run contains runtime files only", async () => {
  const child = spawn(process.execPath, ["pm", "pack", "--dry-run", "--ignore-scripts"], { cwd: repoDir });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const [code] = await once(child, "exit");
  const output = `${stdout}\n${stderr}`;
  assert.equal(code, 0, output);
  const packedLines = output.split(/\r?\n/).filter((line) => line.startsWith("packed "));
  for (const file of [
    "bin/zgap.mjs",
    "bin/zgap-claude.mjs",
    "bin/zgap-codex.mjs",
    "install.sh",
    "install.ps1",
    "src/cli.mjs",
    "src/sessions.mjs",
    "src/tui/menu.mjs",
    "src/tui/session-browser.mjs",
    "src/tui/locales/en.json",
  ]) {
    assert.ok(packedLines.some((line) => line.endsWith(` ${file}`)), `missing packed file: ${file}`);
  }
  for (const excluded of [".agents/", "test/", "AGENTS.md", "VERIFICATION_REPORT.md", "skills-lock.json", "untitled.md"]) {
    assert.equal(packedLines.some((line) => line.endsWith(` ${excluded}`) || line.includes(` ${excluded}`)), false, `unexpected packed file: ${excluded}`);
  }
});

posixTest("installer removes an existing zgap link before installing the remote package", async (t) => {
  const root = await tempDir(t);
  const fakeBin = path.join(root, "bin");
  const marker = path.join(root, "bun-args");
  await mkdir(fakeBin, { recursive: true });
  await mkdir(path.join(root, "install", "global"), { recursive: true });
  await writeFile(path.join(root, "install", "global", "package.json"), '{"dependencies":{"zgap":"/tmp/zgap"}}\n');
  await writeFile(path.join(fakeBin, "bun"), `#!/bin/sh
printf '%s\\n' "$@" >> ${marker}
`);
  await chmod(path.join(fakeBin, "bun"), 0o755);
  const child = spawn("/bin/bash", [path.join(repoDir, "install.sh")], {
    env: { PATH: fakeBin, BUN_INSTALL: root },
  });
  const [code] = await once(child, "exit");
  assert.equal(code, 0);
  assert.equal(
    await readFile(marker, "utf8"),
    "remove\n-g\nzgap\n"
      + "add\n-g\ngithub:kargnas/zgap#main\n--force\n--no-cache\n--registry\nhttps://registry.npmjs.org\n"
      + "update\n-g\nzgap\n--force\n--no-cache\n--registry\nhttps://registry.npmjs.org\n",
  );
  assert.equal((await readdir(root)).includes("zgap"), false);
});

posixTest("installer installs Bun through the official curl command when Bun is absent", async (t) => {
  const root = await tempDir(t);
  const fakeBin = path.join(root, "bin");
  const bunInstall = path.join(root, "bun-install");
  const curlArgs = path.join(root, "curl-args");
  const bunArgs = path.join(root, "bun-args");
  await mkdir(fakeBin, { recursive: true });
  await writeFile(path.join(fakeBin, "curl"), `#!/bin/sh
printf '%s\\n' "$@" > ${curlArgs}
mkdir -p ${bunInstall}/bin
printf '#!/bin/sh\\nprintf "%%s\\n" "$@" >> ${bunArgs}\\n' > ${bunInstall}/bin/bun
chmod +x ${bunInstall}/bin/bun
`);
  await chmod(path.join(fakeBin, "curl"), 0o755);
  const child = spawn("/bin/bash", [path.join(repoDir, "install.sh")], {
    env: { PATH: `${fakeBin}:/bin:/usr/bin`, BUN_INSTALL: bunInstall },
  });
  const [code] = await once(child, "exit");
  assert.equal(code, 0);
  assert.equal(await readFile(curlArgs, "utf8"), "-fsSL\nhttps://bun.com/install\n");
  assert.equal(
    await readFile(bunArgs, "utf8"),
    "add\n-g\ngithub:kargnas/zgap#main\n--force\n--no-cache\n--registry\nhttps://registry.npmjs.org\n"
      + "update\n-g\nzgap\n--force\n--no-cache\n--registry\nhttps://registry.npmjs.org\n",
  );
});

posixTest("Ubuntu installer installs unzip with apt-get before Bun", async (t) => {
  const root = await tempDir(t);
  const fakeBin = path.join(root, "bin");
  const aptArgs = path.join(root, "apt-args");
  const bunInstall = path.join(root, "bun-install");
  await mkdir(fakeBin, { recursive: true });
  await writeFile(path.join(fakeBin, "id"), `#!/bin/sh
printf '0\\n'
`);
  await writeFile(path.join(fakeBin, "apt-get"), `#!/bin/sh
printf '%s\\n' "$@" >> ${aptArgs}
if [ "$1" = install ]; then
  printf '#!/bin/sh\\nexit 0\\n' > ${fakeBin}/unzip
  /bin/chmod +x ${fakeBin}/unzip
fi
`);
  await writeFile(path.join(fakeBin, "curl"), `#!/bin/sh
if ! command -v unzip >/dev/null 2>&1; then
  exit 91
fi
/bin/mkdir -p ${bunInstall}/bin
printf '#!/bin/sh\\nexit 0\\n' > ${bunInstall}/bin/bun
/bin/chmod +x ${bunInstall}/bin/bun
`);
  await writeFile(path.join(fakeBin, "bash"), "#!/bin/sh\nexec /bin/bash \"$@\"\n");
  for (const command of ["id", "apt-get", "curl", "bash"]) {
    await chmod(path.join(fakeBin, command), 0o755);
  }

  const child = spawn("/bin/bash", [path.join(repoDir, "install.sh")], {
    env: { PATH: fakeBin, BUN_INSTALL: bunInstall },
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const [code] = await once(child, "exit");
  assert.equal(code, 0, stderr);
  assert.equal(await readFile(aptArgs, "utf8"), "update\ninstall\n-y\nunzip\n");
});

posixTest("Ubuntu installer uses sudo for unzip when not running as root", async (t) => {
  const root = await tempDir(t);
  const fakeBin = path.join(root, "bin");
  const sudoArgs = path.join(root, "sudo-args");
  const bunInstall = path.join(root, "bun-install");
  await mkdir(fakeBin, { recursive: true });
  await writeFile(path.join(fakeBin, "id"), `#!/bin/sh
printf '1000\\n'
`);
  await writeFile(path.join(fakeBin, "sudo"), `#!/bin/sh
printf '%s\\n' "$@" >> ${sudoArgs}
exec "$@"
`);
  await writeFile(path.join(fakeBin, "apt-get"), `#!/bin/sh
if [ "$1" = install ]; then
  printf '#!/bin/sh\\nexit 0\\n' > ${fakeBin}/unzip
  /bin/chmod +x ${fakeBin}/unzip
fi
`);
  await writeFile(path.join(fakeBin, "curl"), `#!/bin/sh
if ! command -v unzip >/dev/null 2>&1; then
  exit 91
fi
/bin/mkdir -p ${bunInstall}/bin
printf '#!/bin/sh\\nexit 0\\n' > ${bunInstall}/bin/bun
/bin/chmod +x ${bunInstall}/bin/bun
`);
  await writeFile(path.join(fakeBin, "bash"), "#!/bin/sh\nexec /bin/bash \"$@\"\n");
  for (const command of ["id", "sudo", "apt-get", "curl", "bash"]) {
    await chmod(path.join(fakeBin, command), 0o755);
  }

  const child = spawn("/bin/bash", [path.join(repoDir, "install.sh")], {
    env: { PATH: fakeBin, BUN_INSTALL: bunInstall },
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const [code] = await once(child, "exit");
  assert.equal(code, 0, stderr);
  assert.equal(await readFile(sudoArgs, "utf8"), "apt-get\nupdate\napt-get\ninstall\n-y\nunzip\n");
});

posixTest("installer confirms zgap is ready when Bun's bin directory is already on PATH", async (t) => {
  const root = await tempDir(t);
  const fakeBin = path.join(root, "bin");
  await mkdir(fakeBin, { recursive: true });
  await writeFile(path.join(fakeBin, "bun"), "#!/bin/sh\nexit 0\n");
  await chmod(path.join(fakeBin, "bun"), 0o755);
  const child = spawn("/bin/bash", [path.join(repoDir, "install.sh")], {
    env: { PATH: fakeBin, BUN_INSTALL: root },
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const [code] = await once(child, "exit");
  assert.equal(code, 0, stderr);
  assert.ok(stdout.includes(`Installed zgap to ${root}/bin/zgap.`), stdout);
  assert.ok(stdout.includes("Run `zgap` to get started."), stdout);
  assert.equal(stdout.includes("is not on your PATH"), false, stdout);
});

posixTest("installer explains the PATH step when Bun's bin directory is missing from PATH", async (t) => {
  const root = await tempDir(t);
  const fakeBin = path.join(root, "bin");
  const bunInstall = path.join(root, "bun-install");
  await mkdir(fakeBin, { recursive: true });
  await mkdir(path.join(bunInstall, "bin"), { recursive: true });
  await writeFile(path.join(bunInstall, "bin", "bun"), "#!/bin/sh\nexit 0\n");
  await chmod(path.join(bunInstall, "bin", "bun"), 0o755);
  const child = spawn("/bin/bash", [path.join(repoDir, "install.sh")], {
    env: { PATH: fakeBin, BUN_INSTALL: bunInstall, HOME: root, SHELL: "/bin/zsh" },
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const [code] = await once(child, "exit");
  assert.equal(code, 0, stderr);
  assert.ok(stdout.includes(`${bunInstall}/bin is not on your PATH yet`), stdout);
  assert.ok(stdout.includes("add this line to ~/.zshrc:"), stdout);
  assert.ok(stdout.includes('  export PATH="$HOME/bun-install/bin:$PATH"'), stdout);
});

posixTest("installer prints a fish snippet when the login shell is fish", async (t) => {
  const root = await tempDir(t);
  const fakeBin = path.join(root, "bin");
  const bunInstall = path.join(root, "bun-install");
  await mkdir(fakeBin, { recursive: true });
  await mkdir(path.join(bunInstall, "bin"), { recursive: true });
  await writeFile(path.join(bunInstall, "bin", "bun"), "#!/bin/sh\nexit 0\n");
  await chmod(path.join(bunInstall, "bin", "bun"), 0o755);
  const child = spawn("/bin/bash", [path.join(repoDir, "install.sh")], {
    env: { PATH: fakeBin, BUN_INSTALL: bunInstall, SHELL: "/opt/homebrew/bin/fish" },
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const [code] = await once(child, "exit");
  assert.equal(code, 0, stderr);
  assert.ok(stdout.includes("add this line to ~/.config/fish/config.fish:"), stdout);
  assert.ok(stdout.includes(`  fish_add_path "${bunInstall}/bin"`), stdout);
});

for (const bunInstalled of [true, false]) {
  windowsTest(`PowerShell installer adds the remote package when Bun is ${bunInstalled ? "installed" : "absent"}`, async (t) => {
    const root = await tempDir(t);
    const bunInstall = path.join(root, "bun install");
    const bunArgs = path.join(root, "bun-args");
    await mkdir(path.join(bunInstall, "bin"), { recursive: true });
    await mkdir(path.join(bunInstall, "install", "global"), { recursive: true });
    await writeFile(path.join(bunInstall, "install", "global", "package.json"), '{"dependencies":{"zgap":"C:\\\\zgap"}}\n');
    const fakeBun = path.join(root, "fake-bun.cmd");
    await writeFile(fakeBun, `@echo %*>>"${bunArgs}"\r\n`);
    const installedBun = path.join(bunInstall, "bin", "bun.cmd");
    if (bunInstalled) await copyFile(fakeBun, installedBun);
    // A function takes precedence over the cmdlet, so Bun's installer is replaced without network access.
    const script = `function Invoke-RestMethod($Uri) { "Set-Content '${path.join(root, "requested")}' '$Uri'; Copy-Item '${fakeBun}' '${installedBun}'" }
Get-Content -Raw '${path.join(repoDir, "install.ps1")}' | Invoke-Expression
"preference=$ErrorActionPreference"`;
    const system = process.env.SystemRoot;
    const child = spawn(path.join(system, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), [
      "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64"),
    ], {
      env: {
        SystemRoot: system,
        BUN_INSTALL: bunInstall,
        PATH: [path.join(system, "System32"), ...(bunInstalled ? [path.join(bunInstall, "bin")] : [])].join(";"),
        PATHEXT: ".EXE;.CMD",
      },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const [code] = await once(child, "exit");
    assert.equal(code, 0, stderr);
    assert.deepEqual((await readFile(bunArgs, "utf8")).trim().split(/\r?\n/), [
      "remove -g zgap",
      "add -g github:kargnas/zgap#main --force --no-cache --registry https://registry.npmjs.org",
      "update -g zgap --force --no-cache --registry https://registry.npmjs.org",
    ]);
    if (bunInstalled) await assert.rejects(readFile(path.join(root, "requested")), { code: "ENOENT" });
    else assert.equal((await readFile(path.join(root, "requested"), "utf8")).trim(), "https://bun.com/install.ps1");
    assert.ok(stdout.includes(`${path.join(bunInstall, "bin")} is not on your PATH yet`), stdout);
    assert.ok(stdout.includes("preference=Continue"), `the caller's session lost its own error handling:\n${stdout}`);
  });
}
