import { execFile, spawn } from "node:child_process";
import { access, readFile, realpath, stat } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import path from "node:path";

const FORWARDED_SIGNALS = process.platform === "win32"
  ? ["SIGINT", "SIGTERM"]
  : ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"];

async function executable(pathname) {
  try {
    await access(pathname, fsConstants.X_OK);
    return (await stat(pathname)).isFile();
  } catch {
    return false;
  }
}

function searchPath(env) {
  if (process.platform !== "win32") return env.PATH ?? "";
  // Windows names this variable `Path`, and a copied environment loses its case-insensitive lookup.
  return Object.entries(env).find(([name]) => name.toUpperCase() === "PATH")?.[1] ?? "";
}

export async function findExecutable(name, { env = process.env, cwd = process.cwd() } = {}) {
  const suffixes = process.platform === "win32" ? [".exe", ".cmd", ".bat"] : [""];
  for (const entry of searchPath(env).split(path.delimiter)) {
    for (const suffix of suffixes) {
      const candidate = path.resolve(cwd, entry || ".", `${name}${suffix}`);
      if (await executable(candidate)) return realpath(candidate);
    }
  }
  return null;
}

// Windows runs a batch file only through cmd.exe, which corrupts the quotes in zgap's JSON and
// TOML arguments. npm and pnpm shims name the program they start, so zgap starts that directly.
export async function launchCommand(executablePath, args, { env = process.env } = {}) {
  if (!/\.(?:cmd|bat)$/i.test(executablePath)) return [executablePath, args];
  const target = (await readFile(executablePath, "utf8")).match(/"%(?:~dp0|dp0%)\\([^"]+)"\s+%\*/)?.[1];
  if (!target) throw new Error(`Cannot launch ${executablePath}: it is not an npm or pnpm command shim.`);
  const shimDirectory = path.dirname(executablePath);
  const program = path.resolve(shimDirectory, target);
  if (/\.exe$/i.test(program)) return [program, args];
  const runtime = (await readFile(program, "utf8")).match(/^#!\S*env (?:-S )?(\S+)/)?.[1];
  if (!runtime) throw new Error(`Cannot launch ${program}: it does not name its runtime.`);
  const runtimePath = await findExecutable(runtime, {
    env: { PATH: [shimDirectory, searchPath(env)].join(path.delimiter) },
  });
  if (!runtimePath) throw new Error(`Cannot launch ${program}: ${runtime} is not installed or not in PATH.`);
  return [runtimePath, [program, ...args]];
}

export async function captureOutput(name, executablePath, args, { env = process.env } = {}) {
  const [command, commandArgs] = await launchCommand(executablePath, args, { env });
  return new Promise((resolve, reject) => {
    execFile(command, commandArgs, { env, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(new Error(`${name} command failed (${args.join(" ")}): ${stderr.trim() || error.message}`));
      else resolve(stdout);
    });
  });
}

// Passes a signal that stops zgap on to the agent, and ends zgap with the same signal once `run`
// has finished its own cleanup.
export async function superviseAgent(name, run) {
  let receivedSignal;
  let child;
  const onSignal = (signal) => {
    if (receivedSignal) return;
    receivedSignal = signal;
    // A Windows console already sent Ctrl+C to the child, and kill() there ends it without cleanup.
    if (process.platform !== "win32" && child?.exitCode == null) child?.kill(signal);
  };
  const abortIfSignaled = () => {
    if (receivedSignal) throw new Error(`${name} launch interrupted by ${receivedSignal}`);
  };
  const launch = async (executablePath, args, { cwd, env }) => {
    const [command, commandArgs] = await launchCommand(executablePath, args, { env });
    abortIfSignaled();
    return new Promise((resolve, reject) => {
      child = spawn(command, commandArgs, { cwd, env, stdio: "inherit" });
      child.once("error", (error) => reject(error.code === "ENOENT"
        ? new Error(`${name} CLI is not installed or not in PATH.`)
        : error));
      child.once("exit", (code, signal) => resolve(code ?? (signal ? 1 : 0)));
    });
  };

  for (const signal of FORWARDED_SIGNALS) process.on(signal, onSignal);
  try {
    return await run({ abortIfSignaled, launch });
  } finally {
    for (const signal of FORWARDED_SIGNALS) process.removeListener(signal, onSignal);
    if (receivedSignal) process.kill(process.pid, receivedSignal);
  }
}
