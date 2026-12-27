import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { CODEX_PROVIDER_ID, ORIGIN } from "./constants.mjs";
import { credentialsPath, defaultConfigDir } from "./credentials.mjs";
import { createEphemeralCatalog, removeEphemeralCatalog, resolveCodexExecutable } from "./catalog.mjs";
import { launchCommand } from "./executable.mjs";
import { announceReplacedModel, configuredCodexModel, replaceUnlistedModel } from "./models.mjs";
import { createRequestContext, requestContextHeaders, resumeSessionId } from "./request-context.mjs";

const CLI_FILE = realpathSync(fileURLToPath(new URL("../bin/zgap.mjs", import.meta.url)));
const FORWARDED_SIGNALS = process.platform === "win32"
  ? ["SIGINT", "SIGTERM"]
  : ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"];

function providerTable(credentialFile, origin, headers, spaced = false) {
  const quote = JSON.stringify;
  const apiBaseUrl = `${origin}/v1`;
  const httpHeaders = `{${quote(Object.keys(headers)[0])}=${quote(Object.values(headers)[0])}}`;
  if (spaced) {
    return `{ name = ${quote(CODEX_PROVIDER_ID)}, base_url = ${quote(apiBaseUrl)}, http_headers = ${httpHeaders}, auth = { command = ${quote(process.execPath)}, args = [${quote(CLI_FILE)}, ${quote("auth-token")}, ${quote(credentialFile)}] } }`;
  }
  return `{name=${quote(CODEX_PROVIDER_ID)},base_url=${quote(apiBaseUrl)},http_headers=${httpHeaders},auth={command=${quote(process.execPath)},args=[${quote(CLI_FILE)},${quote("auth-token")},${quote(credentialFile)}]}}`;
}

function providerConfig(credentialFile, origin, headers) {
  return `model_providers.${CODEX_PROVIDER_ID}=${providerTable(credentialFile, origin, headers)}`;
}

export async function runCodex(args, {
  configDir = defaultConfigDir(),
  cwd = process.cwd(),
  origin = ORIGIN,
  dangerousMode = false,
  native = false,
} = {}) {
  let receivedSignal;
  let child;
  let ephemeral;
  let handlersRemoved = false;
  const signalHandlers = new Map();
  const removeSignalHandlers = () => {
    if (handlersRemoved) return;
    handlersRemoved = true;
    for (const [signal, handler] of signalHandlers) process.removeListener(signal, handler);
  };
  for (const signal of FORWARDED_SIGNALS) {
    const handler = () => {
      if (receivedSignal) return;
      receivedSignal = signal;
      // A Windows console already sent Ctrl+C to the child, and kill() there ends it without cleanup.
      if (process.platform !== "win32" && child?.exitCode == null) child?.kill(signal);
    };
    signalHandlers.set(signal, handler);
    process.on(signal, handler);
  }
  const abortIfSignaled = () => {
    if (receivedSignal) throw new Error(`runCodex interrupted by ${receivedSignal}`);
  };
  const env = { ...process.env };
  // A native launch is the user's own Codex: its environment, provider, and catalog stay untouched.
  if (!native) {
    delete env.CODEX_HOME;
    delete env.OPENAI_BASE_URL;
    delete env.OPENAI_API_KEY;
    delete env.ZGAP_API_KEY;
  }

  try {
    const codexPath = await resolveCodexExecutable({ env, cwd });
    abortIfSignaled();
    const proxyArgs = [];
    if (!native) {
      ephemeral = await createEphemeralCatalog({ configDir, codexPath, env, origin });
      abortIfSignaled();
      const requestHeaders = requestContextHeaders(createRequestContext({
        tool: "codex",
        cwd,
        sessionId: resumeSessionId(args),
      }));
      proxyArgs.push(
        "-c",
        providerConfig(credentialsPath(configDir), origin, requestHeaders),
        "-c",
        `model_provider=${JSON.stringify(CODEX_PROVIDER_ID)}`,
        "-c",
        `model_catalog_json=${JSON.stringify(ephemeral.target)}`,
      );
      const configured = await configuredCodexModel(args, { cwd });
      const replacement = configured && replaceUnlistedModel(configured, ephemeral.catalog.models.map(({ slug }) => slug));
      if (replacement) {
        proxyArgs.push("-c", `model=${JSON.stringify(replacement.model)}`);
        await announceReplacedModel("Codex", configured, replacement);
      }
    }
    const [command, commandArgs] = await launchCommand(codexPath, [
      ...proxyArgs,
      ...(dangerousMode && !args.includes("--dangerously-bypass-approvals-and-sandbox")
        ? ["--dangerously-bypass-approvals-and-sandbox"]
        : []),
      ...args,
    ], { env });
    abortIfSignaled();
    return await new Promise((resolve, reject) => {
      child = spawn(command, commandArgs, { cwd, env, stdio: "inherit" });
      child.once("error", (error) => reject(error.code === "ENOENT"
        ? new Error("Codex CLI is not installed or not in PATH.")
        : error));
      child.once("exit", (code, signal) => {
        resolve(code ?? (signal ? 1 : 0));
      });
    });
  } finally {
    try {
      if (ephemeral) await removeEphemeralCatalog(ephemeral.directory);
    } finally {
      removeSignalHandlers();
      if (receivedSignal) process.kill(process.pid, receivedSignal);
    }
  }
}
