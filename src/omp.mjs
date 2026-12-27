import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { credentialsPath, defaultConfigDir, resolveAccessToken } from "./credentials.mjs";
import { captureOutput, findExecutable, superviseAgent } from "./executable.mjs";
import {
  assertOmpLaunchArgs,
  assertOmpVersion,
  createOmpProviderHandshakeArgument,
} from "./omp-provider-compat.mjs";

const OMP_EXTENSION_FILE = realpathSync(fileURLToPath(new URL("./omp-provider-extension.mjs", import.meta.url)));
const OMP_LEAN_ARGS = [
  "--no-extensions",
  "--no-skills",
  "--no-rules",
  "--no-title",
  "--tools=read,bash,edit,write",
];

export async function resolveOmpExecutable(options) {
  const ompPath = await findExecutable("omp", options);
  if (!ompPath) {
    const installCommand = process.platform === "win32"
      ? "irm https://omp.sh/install.ps1 | iex"
      : "curl -fsSL https://omp.sh/install | sh";
    throw new Error(`OMP CLI is not installed or not in PATH. Install it with:\n  ${installCommand}`);
  }
  return ompPath;
}

export async function readOmpVersion(ompPath, env = process.env) {
  const output = await captureOutput("OMP", ompPath, ["--version"], { env });
  const match = output.match(/^\s*omp\/([^\s]+)\s*$/im);
  if (!match) throw new Error("OMP 18.0.3 or newer is required; --version returned an invalid response.");
  return match[1];
}

export async function runOmp(launchArgs, {
  configDir = defaultConfigDir(),
  cwd = process.cwd(),
  dangerousMode = false,
  leanMode = false,
  ompLeanSkills = [],
  native = false,
} = {}) {
  const args = launchArgs;
  assertOmpLaunchArgs(args);
  if (!Array.isArray(ompLeanSkills) || ompLeanSkills.some((skill) => typeof skill !== "string" || skill.length === 0)) {
    throw new TypeError("OMP lean skills must be an array of non-empty strings.");
  }
  const hasToolsArg = args.some((arg) => arg === "--tools" || arg.startsWith("--tools="));
  const hasSkillsArg = args.some((arg) => arg === "--skills" || arg === "--no-skills" || arg.startsWith("--skills="));
  const selectedSkills = leanMode ? [...new Set(ompLeanSkills)] : [];
  const leanArgs = leanMode
    ? OMP_LEAN_ARGS.flatMap((arg) => {
      if (arg === "--no-skills") {
        if (hasSkillsArg) return [];
        return selectedSkills.length > 0 ? [`--skills=${selectedSkills.join(",")}`] : [arg];
      }
      if (arg === "--tools=read,bash,edit,write" && hasToolsArg) return [];
      return [arg];
    })
    : [];
  return superviseAgent("OMP", async ({ abortIfSignaled, launch }) => {
    // ZGAP_RUNTIME: the provider extension runs inside OMP, whose `process.execPath` is
    // the OMP single-file binary, so it cannot derive a script runtime for the key command.
    // OMP_SKIP_SETUP: the extension already supplies credentials and the model catalog, so
    // OMP's first-run wizard would only re-ask what zgap owns. Skip it for this child only
    // and leave a user-provided value untouched.
    // A native launch is the user's own OMP: no provider extension, credential, or version gate.
    const env = { ...process.env };
    if (!native) {
      env.ZGAP_RUNTIME = process.execPath;
      if (env.OMP_SKIP_SETUP === undefined) env.OMP_SKIP_SETUP = "1";
    }
    const ompPath = await resolveOmpExecutable({ env, cwd });
    abortIfSignaled();
    const proxyArgs = [];
    if (!native) {
      // OMP rebuilds this extension for every session it creates, so the credential must stay
      // re-readable for the whole run. Fail here instead of inside OMP when it is missing.
      await resolveAccessToken({ credentialFile: credentialsPath(configDir) });
      abortIfSignaled();
      const ompVersion = await readOmpVersion(ompPath, env);
      assertOmpVersion(ompVersion);
      // The proxy's catalog is version-gated; passing the real OMP version keeps
      // newly supported models visible instead of selecting a fuzzy legacy mirror.
      env.ZGAP_OMP_CLIENT_VERSION = ompVersion;
      abortIfSignaled();
      // This random flag exists only if this exact extension loaded; otherwise OMP's second parse rejects it.
      proxyArgs.push("-e", OMP_EXTENSION_FILE, createOmpProviderHandshakeArgument());
    }
    return launch(ompPath, [
      ...proxyArgs,
      ...(dangerousMode && !args.includes("--auto-approve") && !args.includes("--approval-mode") && !args.some((arg) => arg.startsWith("--approval-mode="))
        ? ["--auto-approve"]
        : []),
      ...leanArgs,
      ...args,
    ], { cwd, env });
  });
}
