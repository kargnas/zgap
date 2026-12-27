import { chmod, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test as bunTest } from "bun:test";

// bun's runner drops node:test suites whenever registration overlaps another file's
// execution, so the whole test tree silently shrinks under a full `bun test`. This wraps
// bun:test with the only node:test context feature the suites use: `t.after(cleanup)`.
export function test(name, fn) {
  bunTest(name, async () => {
    const cleanups = [];
    const context = { after: (cleanup) => { cleanups.push(cleanup); } };
    try {
      await fn(context);
    } finally {
      for (const cleanup of cleanups.reverse()) await cleanup();
    }
  });
}

const onWindows = process.platform === "win32";
const skipped = (name) => bunTest.skip(name, () => {});
export const posixTest = onWindows ? skipped : test;
export const windowsTest = onWindows ? test : skipped;

// Installs a Node script as an agent command. Windows gets the .cmd shim that npm would create.
export async function installFakeAgent(directory, name, source) {
  if (!onWindows) {
    const file = path.join(directory, name);
    await writeFile(file, source);
    await chmod(file, 0o755);
    return file;
  }
  await writeFile(path.join(directory, `${name}.mjs`), source);
  const shim = path.join(directory, `${name}.cmd`);
  await writeFile(shim, `@ECHO off\r\nSETLOCAL\r\nSET dp0=%~dp0\r\n"node"  "%dp0%\\${name}.mjs" %*\r\n`);
  return shim;
}

// The TUI reads its locale files before it draws, which takes longer than a fixed delay on a slow machine.
export async function untilMounted({ renderer }) {
  const deadline = Date.now() + 5_000;
  while (!renderer.isDestroyed && renderer.root.getChildrenCount() === 0 && Date.now() < deadline) await delay(5);
}
