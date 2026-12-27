import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "./harness.mjs";
import { readClaudeSettings, replaceUnlistedClaudeModels, replaceUnlistedModel, savedCodexModel } from "../src/models.mjs";

test("목록에 없는 모델은 앞의 provider 이름을 뗀 같은 모델을 먼저 찾고 없으면 첫 모델을 쓴다", () => {
  const codex = ["gpt-a", "gpt-b", "vendor/vendor/gpt-b"];
  assert.equal(replaceUnlistedModel("gpt-b", codex), null);
  for (const [saved, model, same] of [
    ["group/gpt-b", "gpt-b", true],
    ["magpie/openai/gpt-b", "gpt-b", true],
    ["magpie/vendor/vendor/gpt-b", "vendor/vendor/gpt-b", true],
    ["gpt-retired", "gpt-a", false],
  ]) assert.deepEqual(replaceUnlistedModel(saved, codex), { saved, model, same });

  // Another provider can list a model with the same name first.
  const mixed = ["vendor/gpt-b", "gpt-b"];
  assert.equal(replaceUnlistedModel("gpt-b", mixed), null);
  assert.equal(replaceUnlistedModel("group/gpt-b", mixed).model, "gpt-b");

  const claude = ["claude-opus-5[1m]", "claude-openai/gpt-b[1m]"];
  assert.equal(replaceUnlistedModel("claude-openai/gpt-b", claude), null);
  assert.equal(replaceUnlistedModel("magpie/anthropic/claude-opus-5[1m]", claude).model, "claude-opus-5[1m]");
  assert.equal(replaceUnlistedModel("group/gpt-b", claude).model, "claude-openai/gpt-b[1m]");
});

async function settingsFixture(t, agent) {
  const root = await mkdtemp(path.join(os.tmpdir(), "zgap-models-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const cwd = path.join(home, "project");
  await mkdir(path.join(home, agent), { recursive: true });
  await mkdir(path.join(cwd, agent), { recursive: true });
  return { home, cwd };
}

test("Codex 설정의 모델은 프로젝트, profile, 사용자 순서로 읽고 직접 고른 모델에는 관여하지 않는다", async (t) => {
  const { home, cwd } = await settingsFixture(t, ".codex");
  const read = (...args) => savedCodexModel(args, { cwd, home });
  assert.equal(await read(), undefined);
  await writeFile(path.join(home, ".codex", "config.toml"), 'model = "user"\n');
  await writeFile(path.join(home, ".codex", "work.config.toml"), 'model = "profile"\n');
  assert.equal(await read("exec"), "user");
  for (const args of [["--profile", "work"], ["--profile=work"], ["-pwork"]]) {
    assert.equal(await read(...args), "profile", args.join(" "));
  }
  for (const args of [["-m", "x"], ["-mx"], ["exec", "--model=x"], ["-c", 'model="x"'], ["-cmodel=x"], ["--config=model=x"]]) {
    assert.equal(await read(...args), undefined, args.join(" "));
  }
  assert.equal(await read("-c", "model_reasoning_effort=low"), "user");
  await writeFile(path.join(cwd, ".codex", "config.toml"), 'model = "project"\n');
  assert.equal(await read("--profile", "work"), "project");
  const nested = path.join(cwd, "src", "deep");
  await mkdir(nested, { recursive: true });
  assert.equal(await savedCodexModel([], { cwd: nested, home }), "user");
  await mkdir(path.join(cwd, ".git"));
  assert.equal(await savedCodexModel([], { cwd: nested, home }), "project");
  await writeFile(path.join(cwd, ".codex", "config.toml"), "model = broken\n");
  assert.equal(await read(), "user");
});

test("Claude 설정에서는 다른 provider의 이름만 바꾸고 Claude Code의 이름과 직접 고른 모델은 그대로 둔다", async (t) => {
  const { home, cwd } = await settingsFixture(t, ".claude");
  const listed = ["claude-opus-5[1m]", "claude-haiku-5[1m]"];
  const resolve = async ({ env = {}, modelChosen = false } = {}) => replaceUnlistedClaudeModels(
    await readClaudeSettings({ cwd, env: { CLAUDE_CONFIG_DIR: path.join(home, ".claude"), ...env } }),
    { modelChosen, listed },
  );
  const save = (directory, file, value) => writeFile(path.join(directory, ".claude", file), JSON.stringify(value));

  assert.deepEqual((await resolve()).settings, { env: {} });
  await save(home, "settings.json", {
    model: "magpie/anthropic/claude-haiku-5[1m]",
    advisorModel: "group/claude-opus-5[1m]",
    env: { ANTHROPIC_SMALL_FAST_MODEL: "group/claude-haiku-5", CLAUDE_CODE_SUBAGENT_MODEL: "group/unknown" },
  });
  const helpers = {
    advisorModel: "claude-opus-5[1m]",
    env: { ANTHROPIC_SMALL_FAST_MODEL: "claude-haiku-5[1m]", CLAUDE_CODE_SUBAGENT_MODEL: "" },
  };
  assert.deepEqual((await resolve()).settings, { ...helpers, model: "claude-haiku-5[1m]" });
  assert.deepEqual((await resolve({ modelChosen: true })).settings, helpers);
  assert.equal((await resolve({ env: { ANTHROPIC_MODEL: "group/unknown" } })).settings.env.ANTHROPIC_MODEL, "claude-opus-5[1m]");

  for (const model of ["opus[1m]", "claude-retired-4", "claude-haiku-5[1m]"]) {
    await save(cwd, "settings.local.json", { model });
    assert.deepEqual((await resolve()).settings, helpers, model);
  }
});
