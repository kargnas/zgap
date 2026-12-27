import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const NOTICE_MS = 2_000;
// Claude Code uses these for background requests and subagents, next to the main model.
const CLAUDE_HELPER_MODELS = ["ANTHROPIC_SMALL_FAST_MODEL", "CLAUDE_CODE_SUBAGENT_MODEL"];

function withoutContextSize(model) {
  return model.replace(/\[[^\]]*\]$/, "");
}

function sameModel(name, listed) {
  const parts = withoutContextSize(name).split("/");
  for (const index of parts.keys()) {
    const suffix = parts.slice(index).join("/");
    const match = listed.find((id) => withoutContextSize(id) === suffix || withoutContextSize(id).endsWith(`/${suffix}`));
    if (match) return match;
  }
  return undefined;
}

// Programs such as magpie save their own model names in an agent's settings, for example
// `provider/vendor/model`, while the proxy lists that model without the leading parts.
// Returns null when the proxy lists the name as it is.
export function replaceUnlistedModel(name, listed) {
  const same = sameModel(name, listed);
  if (same && withoutContextSize(same) === withoutContextSize(name)) return null;
  return { model: same ?? listed[0], same: same !== undefined };
}

export async function announceReplacedModel(agent, name, { model, same }) {
  console.error(`zgap: Your ${agent} settings use the model "${name}", which the proxy does not list. Starting with "${model}".`);
  // The agent's full-screen UI covers this line at once, so a different model stays readable first.
  if (!same && process.stdin.isTTY && process.stderr.isTTY) await delay(NOTICE_MS);
}

async function readSettings(pathname, parse) {
  try {
    return parse(await readFile(pathname, "utf8"));
  } catch {
    // The agent reads the same file and reports a broken one itself.
    return undefined;
  }
}

// Codex looks for project files from the working directory up to the repository root.
function projectDirectories(cwd) {
  const directories = [];
  for (let directory = cwd; ; directory = path.dirname(directory)) {
    directories.push(directory);
    if (existsSync(path.join(directory, ".git"))) return directories;
    if (directory === path.dirname(directory)) return [cwd];
  }
}

function argumentValue(args, names) {
  const index = args.findIndex((arg) => names.includes(arg) || names.some((name) => arg.startsWith(`${name}=`)));
  if (index < 0) return undefined;
  return names.includes(args[index]) ? args[index + 1] : args[index].slice(args[index].indexOf("=") + 1);
}

export async function configuredCodexModel(args, { cwd, home = os.homedir() }) {
  const chosen = args.some((arg, index) => /^(?:-m|--model(?:=|$))/.test(arg)
    || /^(?:-c=?|--config=)model\s*=/.test(arg)
    || (["-c", "--config"].includes(args[index - 1]) && /^model\s*=/.test(arg)));
  if (chosen) return undefined;
  const codexHome = path.join(home, ".codex");
  const userConfig = path.join(codexHome, "config.toml");
  const profile = argumentValue(args, ["-p", "--profile"]);
  // Codex gives the closest project file precedence over the profile and the user's own file.
  for (const pathname of [
    ...projectDirectories(cwd).map((directory) => path.join(directory, ".codex", "config.toml")).filter((file) => file !== userConfig),
    ...(profile ? [path.join(codexHome, `${profile}.config.toml`)] : []),
    userConfig,
  ]) {
    const config = await readSettings(pathname, (source) => Bun.TOML.parse(source));
    const model = config?.profiles?.[config.profile]?.model ?? config?.model;
    if (typeof model === "string" && model) return model;
  }
  return undefined;
}

// Later files take precedence, as in Claude Code.
export async function readClaudeSettings({ cwd, home = process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), ".claude") }) {
  const settings = await Promise.all([
    path.join(home, "settings.json"),
    path.join(cwd, ".claude", "settings.json"),
    path.join(cwd, ".claude", "settings.local.json"),
  ].map((pathname) => readSettings(pathname, JSON.parse)));
  return { ...Object.assign({}, ...settings), env: Object.assign({}, ...settings.map((value) => value?.env)) };
}

// Claude Code resolves its own names such as `opus` itself, and those never contain a slash.
function replaceProviderModel(name, listed) {
  return typeof name === "string" && name.includes("/") ? replaceUnlistedModel(name, listed) : null;
}

// Returns the settings that keep another provider's model names away from the proxy.
export function listedClaudeModels(saved, { env, modelChosen, listed }) {
  const settings = { env: {} };
  for (const name of CLAUDE_HELPER_MODELS) {
    const replacement = replaceProviderModel(saved.env[name] ?? env[name], listed);
    // An empty value returns the choice to Claude Code.
    if (replacement) settings.env[name] = replacement.same ? replacement.model : "";
  }
  const advisor = replaceProviderModel(saved.advisorModel, listed);
  if (advisor?.same) settings.advisorModel = advisor.model;
  if (modelChosen) return { settings };
  const fromEnv = saved.env.ANTHROPIC_MODEL ?? env.ANTHROPIC_MODEL;
  const configured = fromEnv || saved.model;
  const replacement = replaceProviderModel(configured, listed);
  if (replacement && fromEnv) settings.env.ANTHROPIC_MODEL = replacement.model;
  else if (replacement) settings.model = replacement.model;
  return { configured, replacement, settings };
}
