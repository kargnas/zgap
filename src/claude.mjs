import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ORIGIN, REQUEST_TIMEOUT_MS } from "./constants.mjs";
import { credentialsPath, defaultConfigDir, resolveAccessToken } from "./credentials.mjs";
import { findExecutable, launchCommand } from "./executable.mjs";
import { announceReplacedModel, listedClaudeModels, readClaudeSettings } from "./models.mjs";
import { createRequestContext, requestContextHeaders, resumeSessionId } from "./request-context.mjs";

const CLI_FILE = realpathSync(fileURLToPath(new URL("../bin/zgap.mjs", import.meta.url)));
const FORWARDED_SIGNALS = process.platform === "win32"
  ? ["SIGINT", "SIGTERM"]
  : ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"];
const CLEARED_ENV = [
  "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_AWS_API_KEY", "ANTHROPIC_AWS_BASE_URL",
  "ANTHROPIC_AWS_WORKSPACE_ID",
  "ANTHROPIC_BEDROCK_BASE_URL", "ANTHROPIC_BEDROCK_MANTLE_BASE_URL", "ANTHROPIC_BEDROCK_REGION_PREFIX",
  "ANTHROPIC_FOUNDRY_API_KEY", "ANTHROPIC_FOUNDRY_AUTH_TOKEN", "ANTHROPIC_FOUNDRY_BASE_URL",
  "ANTHROPIC_FOUNDRY_RESOURCE", "ANTHROPIC_GOOGLE_CLOUD_BASE_URL", "ANTHROPIC_GOOGLE_CLOUD_LOCATION",
  "ANTHROPIC_GOOGLE_CLOUD_PROJECT", "ANTHROPIC_GOOGLE_CLOUD_WORKSPACE_ID", "ANTHROPIC_IDENTITY_TOKEN",
  "ANTHROPIC_IDENTITY_TOKEN_FILE", "ANTHROPIC_SMALL_FAST_MODEL_AWS_REGION", "ANTHROPIC_UNIX_SOCKET",
  "ANTHROPIC_VERTEX_BASE_URL", "ANTHROPIC_VERTEX_PROJECT_ID", "ANTHROPIC_WORKSPACE_ID", "ANTHROPIC_CUSTOM_HEADERS",
  "CLAUDE_CODE_API_BASE_URL", "CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR", "CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL",
  "CLAUDE_CODE_CUSTOM_OAUTH_URL", "CLAUDE_CODE_GB_BASE_URL", "CLAUDE_CODE_HFI_BEARER_TOKEN",
  "CLAUDE_CODE_HOST_AUTH_ENV_VAR", "CLAUDE_CODE_OAUTH_REFRESH_TOKEN", "CLAUDE_CODE_PROXY_AUTHENTICATE",
  "CLAUDE_CODE_PROXY_URL", "CLAUDE_CODE_SESSION_ACCESS_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY", "CLAUDE_CODE_USE_GATEWAY", "CLAUDE_CODE_USE_MANTLE", "CLAUDE_CODE_USE_ANTHROPIC_AWS",
  "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD", "CLAUDE_CODE_USE_CCR_V2", "CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST",
];
const MODEL_ALIASES = [
  ["ANTHROPIC_DEFAULT_OPUS_MODEL", "claude-opus-"],
  ["ANTHROPIC_DEFAULT_SONNET_MODEL", "claude-sonnet-"],
  ["ANTHROPIC_DEFAULT_FABLE_MODEL", "claude-fable-"],
  ["ANTHROPIC_DEFAULT_HAIKU_MODEL", "claude-haiku-"],
];
// Claude Code keeps only the highest-priority source's modelPicker, so this empty one hides
// rows another provider wrote into the user's settings and /model lists the gateway catalog.
const GATEWAY_MODEL_PICKER = { options: [], replaceBuiltInOptions: false };

async function fetchClaudeModels(configDir, origin) {
  const url = new URL("/v1/models", origin);
  url.searchParams.set("flavor", "anthropic");
  const token = await resolveAccessToken({ credentialFile: credentialsPath(configDir) });
  const response = await fetch(url, {
    headers: { "x-api-key": token },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const catalog = await response.json().catch(() => null);
  if (!response.ok) throw new Error(`Claude model catalog request failed (${response.status}).`);
  if (!Array.isArray(catalog?.data) || catalog.data.length === 0
    || catalog.data.some((model) => typeof model?.id !== "string" || !model.id.trim())) {
    throw new Error("Claude model catalog returned an invalid response.");
  }
  return catalog.data;
}

function claudeSettingsEnv(origin, requestHeaders, modelAliases) {
  return {
    ...Object.fromEntries(CLEARED_ENV.map((name) => [name, ""])),
    ...Object.fromEntries(MODEL_ALIASES.map(([name]) => [name, ""])),
    ANTHROPIC_BASE_URL: origin,
    ...modelAliases,
    CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: "1",
    CLAUDE_CODE_MAX_CONTEXT_TOKENS: "262144",
    CLAUDE_CODE_SKIP_FAST_MODE_ORG_CHECK: "1",
    // Claude Code caches prompts for an hour only on its own subscription sign-in and for
    // 5 minutes behind an API key such as the apiKeyHelper below. With 5 minutes, a session
    // idle for longer writes its whole context to the cache again instead of reading it.
    ENABLE_PROMPT_CACHING_1H: "1",
    ANTHROPIC_CUSTOM_HEADERS: Object.entries(requestHeaders).map(([key, value]) => `${key}: ${value}`).join("\n"),
  };
}

export async function resolveClaudeExecutable(options) {
  const claudePath = await findExecutable("claude", options);
  if (!claudePath) throw new Error("Claude CLI is not installed or not in PATH.");
  return claudePath;
}

function shellQuote(value) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function apiKeyHelper(credentialFile) {
  // Claude Code runs this through cmd.exe on Windows, where only double quotes group a path.
  const quote = process.platform === "win32" ? (value) => `"${value}"` : shellQuote;
  return [process.execPath, CLI_FILE, "auth-token", credentialFile].map(quote).join(" ");
}

async function extractClaudeSettings(args, cwd) {
  const forwarded = [];
  let value;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--") {
      forwarded.push(...args.slice(index));
      break;
    }
    if (arg !== "--settings" && !arg.startsWith("--settings=")) {
      forwarded.push(arg);
      continue;
    }
    value = arg === "--settings" ? args[++index] : arg.slice("--settings=".length);
    if (!value?.trim() || value.startsWith("-")) {
      throw new Error("Claude --settings requires a JSON object or a file path.");
    }
  }
  if (value === undefined) return { args: forwarded, settings: {} };

  let settings;
  try {
    settings = JSON.parse(value);
  } catch {
    if (/^\s*[\[{]/.test(value)) throw new Error("Claude --settings contains invalid JSON.");
    let contents;
    try {
      contents = await readFile(path.resolve(cwd, value), "utf8");
    } catch (error) {
      throw new Error(`Could not read Claude --settings file (${error.code}).`);
    }
    try {
      settings = JSON.parse(contents);
    } catch {
      throw new Error("Claude --settings file contains invalid JSON.");
    }
  }
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
    throw new Error("Claude --settings must contain a JSON object.");
  }
  if (Object.hasOwn(settings, "env") && (!settings.env || typeof settings.env !== "object"
    || Array.isArray(settings.env) || Object.values(settings.env).some((entry) => typeof entry !== "string"))) {
    throw new Error("Claude --settings env must be an object with string values.");
  }
  return { args: forwarded, settings };
}

export async function runClaude(args, {
  configDir = defaultConfigDir(),
  cwd = process.cwd(),
  origin = ORIGIN,
  dangerousMode = false,
  native = false,
} = {}) {
  let receivedSignal;
  let child;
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
  const env = { ...process.env };
  const proxyArgs = [];
  const abortIfSignaled = () => {
    if (receivedSignal) throw new Error(`runClaude interrupted by ${receivedSignal}`);
  };
  try {
    const claudePath = await resolveClaudeExecutable({ env, cwd });
    abortIfSignaled();
    // A native launch is the user's own Claude Code: its environment and settings stay untouched.
    const separator = args.indexOf("--");
    const informational = args.slice(0, separator < 0 ? args.length : separator)
      .some((arg) => ["--help", "-h", "--version", "-v"].includes(arg));
    if (!native && !informational) {
      const extracted = await extractClaudeSettings(args, cwd);
      args = extracted.args;
      abortIfSignaled();
      const models = await fetchClaudeModels(configDir, origin);
      abortIfSignaled();
      for (const name of CLEARED_ENV) delete env[name];
      for (const [name] of MODEL_ALIASES) delete env[name];
      // Claude Code needs the family aliases for its built-in model and advisor pickers.
      const modelAliases = Object.fromEntries(MODEL_ALIASES.flatMap(([name, prefix]) => {
        const model = models.find(({ id }) => id.startsWith(prefix));
        return model ? [[name, model.id]] : [];
      }));
      const requestHeaders = requestContextHeaders(createRequestContext({
        tool: "claude",
        cwd,
        sessionId: resumeSessionId(args),
      }));
      const { configured, replacement, settings: listedModels } = listedClaudeModels(await readClaudeSettings({ cwd }), {
        env,
        modelChosen: Boolean(extracted.settings.model) || args.some((arg) => /^--model(?:=|$)/.test(arg)),
        listed: models.map(({ id }) => id),
      });
      if (replacement) await announceReplacedModel("Claude Code", configured, replacement);
      env.ANTHROPIC_BASE_URL = origin;
      Object.assign(env, modelAliases);
      env.CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY = "1";
      env.CLAUDE_CODE_MAX_CONTEXT_TOKENS = "262144";
      env.ANTHROPIC_CUSTOM_HEADERS = Object.entries(requestHeaders).map(([key, value]) => `${key}: ${value}`).join("\n");
      // SDK callers supply hooks and permissions here; only proxy-owned settings take precedence.
      proxyArgs.push("--settings", JSON.stringify({
        modelPicker: GATEWAY_MODEL_PICKER,
        ...listedModels,
        ...extracted.settings,
        apiKeyHelper: apiKeyHelper(credentialsPath(configDir)),
        env: { ...listedModels.env, ...extracted.settings.env, ...claudeSettingsEnv(origin, requestHeaders, modelAliases) },
      }));
    }
    const [command, commandArgs] = await launchCommand(claudePath, [
      ...proxyArgs,
      ...(dangerousMode && !args.includes("--dangerously-skip-permissions")
        ? ["--dangerously-skip-permissions"]
        : []),
      ...args,
    ], { env });
    abortIfSignaled();
    return await new Promise((resolve, reject) => {
      child = spawn(command, commandArgs, { cwd, env, stdio: "inherit" });
      child.once("error", (error) => reject(error.code === "ENOENT"
        ? new Error("Claude CLI is not installed or not in PATH.")
        : error));
      child.once("exit", (code, signal) => resolve(code ?? (signal ? 1 : 0)));
    });
  } finally {
    removeSignalHandlers();
    if (receivedSignal) process.kill(process.pid, receivedSignal);
  }
}
