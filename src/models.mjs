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

function findListed(name, listed) {
  return listed.find((id) => withoutContextSize(id) === withoutContextSize(name));
}

function findSameModel(saved, listed) {
  const parts = withoutContextSize(saved).split("/");
  for (const index of parts.keys()) {
    const suffix = parts.slice(index).join("/");
    const match = findListed(suffix, listed) ?? listed.find((id) => withoutContextSize(id).endsWith(`/${suffix}`));
    if (match) return match;
  }
  return undefined;
}

// Programs such as magpie save their own model names in an agent's settings, for example
// `provider/vendor/model`, while the proxy lists that model without the leading parts.
export function replaceUnlistedModel(saved, listed) {
  if (findListed(saved, listed)) return null;
  const same = findSameModel(saved, listed);
  return { saved, model: same ?? listed[0], same: same !== undefined };
}

export async function announceReplacedModel(agent, { saved, model, same }) {
  console.error(`zgap: Your ${agent} settings use the model "${saved}", which the proxy does not list. Starting with "${model}".`);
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

// Reads every form that Codex accepts: `-m x`, `-mx`, `-m=x`, `--model x`, and `--model=x`.
function optionValues(args, short, long) {
  return args.flatMap((arg, index) => {
    if (arg === short || arg === long) return [args[index + 1]];
    if (arg.startsWith(`${long}=`)) return [arg.slice(long.length + 1)];
    if (arg.startsWith(short)) return [arg.slice(short.length).replace(/^=/, "")];
    return [];
  });
}

// Returns undefined when the caller chose a model or no settings file names one.
export async function savedCodexModel(args, { cwd, home = os.homedir() }) {
  const chosen = optionValues(args, "-m", "--model").length > 0
    || optionValues(args, "-c", "--config").some((override) => /^model\s*=/.test(override));
  if (chosen) return undefined;
  const codexHome = path.join(home, ".codex");
  const userConfig = path.join(codexHome, "config.toml");
  const [profile] = optionValues(args, "-p", "--profile");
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

// Later files take precedence, and their `env` overrides the process environment, as in Claude Code.
export async function readClaudeSettings({ cwd, env }) {
  const settings = await Promise.all([
    path.join(env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), ".claude"), "settings.json"),
    path.join(cwd, ".claude", "settings.json"),
    path.join(cwd, ".claude", "settings.local.json"),
  ].map((pathname) => readSettings(pathname, JSON.parse)));
  return { ...Object.assign({}, ...settings), env: Object.assign({}, env, ...settings.map((value) => value?.env)) };
}

// Returns the settings that keep another provider's model names away from the proxy, and the
// replacement of the main model when there is one.
export function listedClaudeModels({ model, advisorModel, env }, { modelChosen, listed }) {
  // Claude Code resolves its own names such as `opus` itself, and those never contain a slash.
  const replace = (saved) => (typeof saved === "string" && saved.includes("/") ? replaceUnlistedModel(saved, listed) : null);
  const settings = { env: {} };
  for (const name of CLAUDE_HELPER_MODELS) {
    const helper = replace(env[name]);
    // An empty value returns the choice to Claude Code.
    if (helper) settings.env[name] = helper.same ? helper.model : "";
  }
  const advisor = replace(advisorModel);
  if (advisor?.same) settings.advisorModel = advisor.model;
  const replacement = modelChosen ? null : replace(env.ANTHROPIC_MODEL || model);
  if (replacement && env.ANTHROPIC_MODEL) settings.env.ANTHROPIC_MODEL = replacement.model;
  else if (replacement) settings.model = replacement.model;
  return { replacement, settings };
}
