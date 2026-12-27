import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "./harness.mjs";

const ORIGIN = "https://ai-proxy.zz.gg";
// Windows has no POSIX file modes, so the report leaves the mode out.
const PRIVATE_MODE = process.platform === "win32" ? "" : " · 0600";
const NOW = "2026-12-05T10:58:00+09:00";

function accessToken(issuedAt) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const iat = Date.parse(issuedAt) / 1000;
  return [
    encode({ alg: "EdDSA", typ: "JWT" }),
    encode({
      iss: ORIGIN,
      aud: [ORIGIN],
      sub: "7",
      sid: "1842",
      email: "dev@example.com",
      email_verified: true,
      iat,
      exp: iat + 86_400,
      proxy_products: [{ id: "codex", origin: ORIGIN }],
    }),
    "sig",
  ].join(".");
}

// The Windows temporary directory is inside the home directory, which the report shows as `~`.
function shownPath(directory, name) {
  return path.join(directory, name).replace(`${os.homedir()}${path.sep}`, `~${path.sep}`);
}

async function configDir(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "zgap-status-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function writeHistory(directory, events) {
  await writeFile(path.join(directory, "auth-history.jsonl"), `${events.join("\n")}\n`, { mode: 0o600 });
}

async function status(directory, now = NOW) {
  const { runStatus } = await import("../src/status.mjs");
  let output = "";
  const code = await runStatus([], {
    configDir: directory,
    now: () => Date.parse(now),
    timeZone: "Asia/Seoul",
    color: false,
    log: (text) => { output += text; },
  });
  return { code, output };
}

test("status는 OAuth 자격 증명과 최근 기록을 현지 시간으로 보여 주고 파일을 바꾸지 않는다", async (t) => {
  const directory = await configDir(t);
  await writeFile(path.join(directory, "credentials.json"), JSON.stringify({
    access_expires_at: "2026-12-05T23:41:07.000Z",
    access_token: accessToken("2026-12-05T08:41:07+09:00"),
    device_id: "d".repeat(43),
    origin: ORIGIN,
    refresh_expires_at: "2027-01-03T23:41:07.000Z",
    refresh_token: `zgap-rt-${"a".repeat(43)}`,
  }), { mode: 0o600 });
  await writeFile(path.join(directory, "config.yml"), "host: other.example\n");
  await writeHistory(directory, [
    JSON.stringify({ at: "2026-12-03T01:31:12.000Z", event: "login", method: "oauth", account: "dev@example.com", session: "1842", replaced: { method: "api-key", account: "****3f9a" } }),
    JSON.stringify({ at: "2026-12-03T23:30:11.000Z", event: "refresh_failed", reason: "http_503", kept_token: true, session: "1842", access_expires_at: "2026-12-04T01:31:12.000Z", count: 3, last_at: "2026-12-03T23:34:40.000Z" }),
    JSON.stringify({ at: "2026-12-04T23:41:07.000Z", event: "refresh", session: "1842", access_expires_at: "2026-12-05T23:41:07.000Z" }),
  ]);
  const before = (await readdir(directory)).sort();

  const { code, output } = await status(directory);

  assert.equal(code, 0);
  assert.equal(output, [
    "● Signed in · dev@example.com · Browser OAuth",
    "",
    "  Host     ai-proxy.zz.gg",
    "           config.yml now points to other.example; run zgap login to sign in there",
    "  Account  user 7 · session 1842 · email verified",
    "  Access   issued Dec 05 08:41 · expires Dec 06 08:41 (in 21h 43m)",
    "  Refresh  expires Jan 04 2027 08:41 (in 29d)",
    `  File     ${shownPath(directory, "credentials.json")}${PRIVATE_MODE}`,
    "",
    "History · local time UTC+09:00 · newest first",
    "  Dec 05 08:41  refreshed       access token until Dec 06 08:41",
    "  Dec 04 08:30  refresh failed  proxy returned 503 · 3 times until Dec 04 08:34 · kept current token (2h 01m left)",
    "  Dec 03 10:31  signed in       Browser OAuth dev@example.com (session 1842) · replaced API key ****3f9a",
    "",
    `3 of 3 events · full log: ${shownPath(directory, "auth-history.jsonl")}`,
  ].join("\n"));
  assert.deepEqual((await readdir(directory)).sort(), before);
  assert.match(
    (await status(directory, "2026-12-06T06:00:00+09:00")).output,
    /\n {2}Access {3}issued Dec 05 08:41 · expires Dec 06 08:41 \(in 2h 41m\) · refreshes on next use\n/,
  );
});

test("status는 로그아웃 기록 없이 사라진 자격 증명과 읽을 수 없는 기록 줄을 알린다", async (t) => {
  const directory = await configDir(t);
  await writeHistory(directory, [
    JSON.stringify({ at: "2026-11-28T05:20:05.000Z", event: "login", method: "api-key", account: "****3f9a" }),
    "{not json",
  ]);

  const { output } = await status(directory);

  assert.equal(output, [
    "○ Not signed in",
    "",
    `  File     ${shownPath(directory, "credentials.json")} · missing`,
    "           No sign-out was recorded, so credentials.json was removed outside zgap.",
    "",
    "History · local time UTC+09:00 · newest first",
    "  Nov 28 14:20  signed in       API key ****3f9a",
    "  1 unreadable line skipped",
    "",
    `1 of 1 event · full log: ${shownPath(directory, "auth-history.jsonl")}`,
  ].join("\n"));
  assert.equal((await readdir(directory)).includes("config.yml"), false);
});

test("status는 API key의 끝 네 글자만 보여 준다", async (t) => {
  const directory = await configDir(t);
  const apiKey = "sk-live-0123456789abcdef3f9a";
  await writeFile(path.join(directory, "credentials.json"), JSON.stringify({ api_key: apiKey }), { mode: 0o600 });

  const { output } = await status(directory);

  assert.equal(output.includes(apiKey), false);
  assert.equal(output, [
    "● Signed in · API key ****3f9a",
    "",
    "  Host     ai-proxy.zz.gg",
    `  File     ${shownPath(directory, "credentials.json")}${PRIVATE_MODE}`,
    "",
    "History · local time UTC+09:00 · newest first",
    "  No events yet. zgap records sign-in, sign-out, and token refresh from now on.",
  ].join("\n"));
});
