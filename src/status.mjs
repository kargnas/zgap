import { stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { readProxyConfig } from "./config.mjs";
import { REFRESH_START_MS } from "./constants.mjs";
import {
  authHistoryPath,
  credentialsPath,
  decodeAccessTokenProfile,
  defaultConfigDir,
  inspectCredential,
  maskApiKey,
  readAuthHistory,
} from "./credentials.mjs";

const RECENT_EVENT_COUNT = 10;
const COLORS = {
  cyan: "#67E8F9",
  green: "#86EFAC",
  red: "#F87171",
  amber: "#FCD34D",
  muted: "#94A3B8",
  dim: "#64748B",
  bright: "#F8FAFC",
};
const METHOD_NAMES = { oauth: "Browser OAuth", "api-key": "API key" };
const EVENT_LABELS = {
  login: ["signed in", "green"],
  logout: ["signed out", "amber"],
  refresh: ["refreshed", "cyan"],
  refresh_failed: ["refresh failed", "red"],
};
const LABEL_WIDTH = Math.max(...Object.values(EVENT_LABELS).map(([label]) => label.length));
const REFRESH_FAILURES = {
  network: "network error",
  timeout: "request timed out",
  invalid_response: "invalid response from the proxy",
  session_expired: "session expired",
};

function painter(enabled) {
  return (color, text, { bold = false } = {}) => {
    if (!enabled) return text;
    const [red, green, blue] = [1, 3, 5].map((index) => Number.parseInt(COLORS[color].slice(index, index + 2), 16));
    const styled = `\x1b[38;2;${red};${green};${blue}m${text}\x1b[39m`;
    return bold ? `\x1b[1m${styled}\x1b[22m` : styled;
  };
}

function clock(timeZone, now) {
  const format = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const parts = (time) => Object.fromEntries(format.formatToParts(time).map(({ type, value }) => [type, value]));
  const currentYear = parts(now).year;
  const offset = new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "longOffset" })
    .formatToParts(now).find(({ type }) => type === "timeZoneName").value;
  return {
    offset: offset === "GMT" ? "UTC+00:00" : offset.replace("GMT", "UTC"),
    at(time) {
      const { year, month, day, hour, minute } = parts(time);
      return `${month} ${day}${year === currentYear ? "" : ` ${year}`} ${hour}:${minute}`;
    },
  };
}

function duration(ms) {
  const minutes = Math.floor(Math.abs(ms) / 60_000);
  if (minutes >= 2 * 24 * 60) return `${Math.floor(minutes / (24 * 60))}d`;
  if (minutes >= 60) return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
  return `${minutes}m`;
}

function relative(ms) {
  return ms >= 0 ? `in ${duration(ms)}` : `${duration(ms)} ago`;
}

function homeRelative(target) {
  const home = os.homedir();
  return target.startsWith(`${home}${path.sep}`) ? `~${target.slice(home.length)}` : target;
}

function identity(method, account) {
  return [METHOD_NAMES[method] ?? method, account].filter(Boolean).join(" ");
}

function eventDetail(event, time) {
  if (event.event === "login") {
    const session = event.session ? ` (session ${event.session})` : "";
    const replaced = event.replaced ? ` · replaced ${identity(event.replaced.method, event.replaced.account)}` : "";
    return `${identity(event.method, event.account)}${session}${replaced}`;
  }
  if (event.event === "logout") return identity(event.method, event.account) || "unreadable credential file";
  const expiresAt = Date.parse(event.access_expires_at);
  if (event.event === "refresh") return Number.isFinite(expiresAt) ? `access token until ${time.at(expiresAt)}` : "";
  if (event.event !== "refresh_failed") return "";
  const reason = REFRESH_FAILURES[event.reason]
    ?? (/^http_\d+$/.test(event.reason ?? "") ? `proxy returned ${event.reason.slice(5)}` : event.reason ?? "unknown error");
  const repeated = event.count > 1 && Number.isFinite(Date.parse(event.last_at))
    ? ` · ${event.count} times until ${time.at(Date.parse(event.last_at))}`
    : "";
  const kept = event.kept_token && Number.isFinite(expiresAt)
    ? ` · kept current token (${duration(expiresAt - Date.parse(event.at))} left)`
    : "";
  return `${reason}${repeated}${kept}`;
}

export async function runStatus(args, {
  configDir = defaultConfigDir(),
  now = Date.now,
  timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone,
  color = process.stdout.isTTY === true,
  log = console.log,
} = {}) {
  if (args.length > 0) throw new Error("Usage: zgap status");
  const paint = painter(color);
  const current = now();
  const time = clock(timeZone, current);
  const credentialFile = credentialsPath(configDir);
  const [credential, { host: configuredHost }, history, fileStat] = await Promise.all([
    inspectCredential(credentialFile),
    readProxyConfig(configDir, { create: false }),
    readAuthHistory(configDir),
    stat(credentialFile).catch((error) => {
      if (error?.code === "ENOENT") return null;
      throw error;
    }),
  ]);
  const separator = paint("dim", " · ");
  const field = (label, value) => `  ${paint("muted", label.padEnd(8))} ${value}`;
  const lines = [];

  if (credential?.kind === "oauth") {
    const profile = decodeAccessTokenProfile(credential.access_token, credential.origin);
    const expired = credential.refreshExpiresAt <= current;
    lines.push([
      paint(expired ? "amber" : "green", expired ? "● Session expired" : "● Signed in", { bold: true }),
      paint("bright", profile.email, { bold: true }),
      paint("cyan", METHOD_NAMES.oauth),
    ].join(separator), "");
    const signedInHost = new URL(credential.origin).host;
    lines.push(field("Host", signedInHost));
    if (signedInHost !== configuredHost) {
      lines.push(field("", paint("amber", `config.yml now points to ${configuredHost}; run zgap login to sign in there`)));
    }
    lines.push(field("Account", [
      `user ${profile.userId}`,
      `session ${profile.sessionId}`,
      profile.emailVerified ? "email verified" : "email not verified",
    ].join(separator)));
    const accessRemaining = credential.accessExpiresAt - current;
    const refreshDue = !expired && accessRemaining <= REFRESH_START_MS;
    const accessColor = expired ? "red" : refreshDue ? "amber" : "green";
    lines.push(field("Access", [
      `issued ${time.at(profile.issuedAt)}`,
      `expires ${time.at(credential.accessExpiresAt)} ${paint(accessColor, `(${relative(accessRemaining)})`)}`,
      ...(refreshDue ? ["refreshes on next use"] : []),
    ].join(separator)));
    const refreshRemaining = credential.refreshExpiresAt - current;
    lines.push(field("Refresh", `expires ${time.at(credential.refreshExpiresAt)} ${paint(expired ? "red" : "green", `(${relative(refreshRemaining)})`)}`));
    if (expired) lines.push(field("", paint("amber", "Run zgap login to sign in again.")));
  } else if (credential?.kind === "api-key") {
    lines.push([
      paint("green", "● Signed in", { bold: true }),
      paint("cyan", `${METHOD_NAMES["api-key"]} ${maskApiKey(credential.apiKey)}`),
    ].join(separator), "");
    lines.push(field("Host", configuredHost));
  } else if (credential?.kind === "invalid") {
    lines.push(`${paint("red", "● Unusable credential file", { bold: true })}${separator}${paint("muted", "run zgap login")}`, "");
  } else {
    lines.push(paint("muted", "○ Not signed in", { bold: true }), "");
  }

  const mode = fileStat && process.platform !== "win32" ? fileStat.mode & 0o777 : null;
  lines.push(field("File", [
    homeRelative(credentialFile),
    ...(fileStat ? [] : ["missing"]),
    ...(mode === null ? [] : [paint(mode & 0o077 ? "amber" : "dim", mode.toString(8).padStart(4, "0"))]),
  ].join(separator)));

  const newest = history.events.toReversed();
  if (!credential && newest.length > 0 && newest[0].event !== "logout") {
    lines.push(field("", paint("amber", "No sign-out was recorded, so credentials.json was removed outside zgap.")));
  }

  lines.push("", `${paint("cyan", "History", { bold: true })}${paint("dim", ` · local time ${time.offset} · newest first`)}`);
  if (newest.length === 0) {
    lines.push(`  ${paint("dim", "No events yet. zgap records sign-in, sign-out, and token refresh from now on.")}`);
  }
  const shown = newest.slice(0, RECENT_EVENT_COUNT).map((event) => ({ event, at: time.at(Date.parse(event.at)) }));
  const timeWidth = Math.max(0, ...shown.map(({ at }) => at.length));
  for (const { event, at } of shown) {
    const [label, labelColor] = EVENT_LABELS[event.event] ?? [event.event, "muted"];
    const detail = eventDetail(event, time);
    lines.push(`  ${paint("muted", at.padEnd(timeWidth))}  ${paint(labelColor, label.padEnd(LABEL_WIDTH), { bold: event.event === "refresh_failed" })}${detail ? `  ${detail}` : ""}`.trimEnd());
  }
  if (history.skipped > 0) {
    lines.push(`  ${paint("amber", `${history.skipped} unreadable ${history.skipped === 1 ? "line" : "lines"} skipped`)}`);
  }
  if (newest.length > 0) {
    const total = `${newest.length} ${newest.length === 1 ? "event" : "events"}`;
    lines.push("", paint("dim", `${shown.length} of ${total} · full log: ${homeRelative(authHistoryPath(configDir))}`));
  }
  log(lines.join("\n"));
  return 0;
}
