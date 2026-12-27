import { access, readFile, realpath, stat } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import path from "node:path";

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
