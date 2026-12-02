// Collects the subscription usage of Claude Code, Codex and Copilot and appends one
// sample per limit to usage/data.js, which usage.html loads (it works from file://).
// Run hourly by a CodeAlta automation: `node usage/collect.mjs`.
// No source spends tokens: `claude -p /usage` is a local command of the CLI, the Codex
// app-server answers `account/rateLimits/read` from the account, and GitHub gives the
// Copilot quotas at /copilot_internal/user to the account `gh` is signed in with.
import { spawn, execFile } from "node:child_process";
import { appendFileSync, existsSync, readdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const dataFile = join(here, "data.js");
const alta = join(homedir(), ".alta");

// The newest version folder CodeAlta keeps of a CLI.
function newest(dir) {
  if (!existsSync(dir)) return null;
  const versions = readdirSync(dir).filter((n) => /^\d+(\.\d+)*$/.test(n));
  versions.sort((a, b) => {
    const pa = a.split(".").map(Number), pb = b.split(".").map(Number);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
    return 0;
  });
  return versions.length ? join(dir, versions.at(-1)) : null;
}

function claudeExe() {
  const v = newest(join(alta, "cache", "claude-code"));
  const exe = v && join(v, process.platform === "win32" ? "win-x64\\claude.exe" : "claude");
  return exe && existsSync(exe) ? exe : "claude";
}

function codexExe() {
  const v = newest(join(alta, "cache", "codex-cli"));
  if (!v) return null;
  for (const target of readdirSync(v)) {
    const exe = join(v, target, "bin", process.platform === "win32" ? "codex-app-server.exe" : "codex-app-server");
    if (existsSync(exe)) return exe;
  }
  return null;
}

const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

// "Dec 7, 8:59pm" in local time, in the year that puts it closest to now.
function parseClaudeReset(text, now) {
  const m = /([A-Za-z]{3})[a-z]*\s+(\d{1,2})(?:,\s*(\d{4}))?(?:,?\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm))?/i.exec(text);
  if (!m) return null;
  let hour = m[4] ? Number(m[4]) % 12 : 0;
  if (m[6] && m[6].toLowerCase() === "pm") hour += 12;
  const make = (y) => new Date(y, MONTHS[m[1].toLowerCase()], Number(m[2]), hour, Number(m[5] ?? 0));
  if (m[3]) return make(Number(m[3]));
  const y = now.getFullYear();
  return [make(y - 1), make(y), make(y + 1)].sort((a, b) => Math.abs(a - now) - Math.abs(b - now))[0];
}

function claude(now) {
  return new Promise((resolve, reject) => {
    execFile(claudeExe(), ["-p", "/usage", "--output-format", "json"], { cwd: tmpdir(), timeout: 60000, windowsHide: true, encoding: "utf8" },
      (err, stdout) => {
        const line = stdout.split(/\r?\n/).find((l) => l.startsWith("{"));
        if (!line) return reject(err ?? new Error("claude /usage gave no JSON"));
        const text = JSON.parse(line).result ?? "";
        const samples = [];
        // "Current week (all models): 25% used · resets Dec 7, 8:59pm (America/...)"
        for (const l of text.split(/\r?\n/)) {
          const m = /^\s*Current\s+([^:]+):\s*(\d+(?:\.\d+)?)%\s*used\b(?:.*?resets\s+(.+?)(?:\s*\(|$))?/i.exec(l);
          if (!m) continue;
          const label = m[1].trim();
          const weekly = /week/i.test(label);
          const scope = /\(([^)]+)\)/.exec(label)?.[1] ?? (weekly ? "all models" : label);
          const reset = m[3] ? parseClaudeReset(m[3], now) : null;
          samples.push({
            provider: "claude",
            limit: weekly ? `week:${scope}` : `session:${scope}`,
            label: weekly ? (scope === "all models" ? "Weekly" : `Weekly · ${scope}`) : label,
            window: weekly ? 10080 : 300,
            used: Number(m[2]),
            resetsAt: reset ? reset.toISOString() : null,
          });
        }
        if (!samples.length) return reject(new Error("claude /usage: no limit lines in: " + text.slice(0, 300)));
        resolve(samples);
      });
  });
}

function codex() {
  const exe = codexExe();
  if (!exe) return Promise.reject(new Error("codex-app-server not found under ~/.alta/cache/codex-cli"));
  const home = join(alta, "plugin-data", "codex-cli", "codex-cli");
  return new Promise((resolve, reject) => {
    const child = spawn(exe, [], { env: { ...process.env, CODEX_HOME: home }, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    const timer = setTimeout(() => { child.kill(); reject(new Error("codex app-server timed out")); }, 60000);
    const send = (msg) => child.stdin.write(JSON.stringify(msg) + "\n");
    let buf = "", stderr = "";
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
    child.on("exit", (code) => { clearTimeout(timer); reject(new Error(`codex app-server exited ${code}: ${stderr.slice(0, 300)}`)); });
    child.stdout.on("data", (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id === 1) {
          send({ method: "initialized" });
          send({ id: 2, method: "account/rateLimits/read" });
        } else if (msg.id === 2) {
          clearTimeout(timer);
          child.removeAllListeners("exit");
          child.kill();
          if (msg.error) return reject(new Error("codex: " + JSON.stringify(msg.error)));
          resolve(codexSamples(msg.result));
        }
      }
    });
    send({ id: 1, method: "initialize", params: { clientInfo: { name: "usage-collector", title: "Usage collector", version: "1.0.0" } } });
  });
}

function codexSamples(result) {
  const snapshots = [];
  if (result?.rateLimitsByLimitId) for (const [id, s] of Object.entries(result.rateLimitsByLimitId)) snapshots.push({ id, ...s });
  else if (result?.rateLimits) snapshots.push({ id: result.rateLimits.limitId ?? "codex", ...result.rateLimits });
  const samples = [];
  for (const s of snapshots) {
    for (const w of [s.primary, s.secondary]) {
      if (!w) continue;
      const mins = w.windowDurationMins ?? w.windowDurationMinutes ?? null;
      const weekly = mins != null && mins >= 7 * 24 * 60 - 60;
      const name = s.limitName ?? (s.id === "codex" ? null : s.id);
      const reset = w.resetsAt != null ? new Date(typeof w.resetsAt === "number" ? w.resetsAt * 1000 : w.resetsAt) : null;
      samples.push({
        provider: "codex",
        limit: `${weekly ? "week" : `${mins ?? "?"}m`}:${s.id}`,
        label: `${weekly ? "Weekly" : mins ? `${Math.round(mins / 60)}h` : "Window"}${name ? ` · ${name}` : ""}`,
        window: mins,
        used: w.usedPercent,
        resetsAt: reset ? reset.toISOString() : null,
      });
    }
  }
  if (!samples.length) throw new Error("codex: no rate limits in " + JSON.stringify(result).slice(0, 300));
  return samples;
}

// The monthly quotas of Copilot that are not unlimited: premium requests on a personal plan.
function copilot() {
  return new Promise((resolve, reject) => {
    execFile("gh", ["api", "/copilot_internal/user"], { timeout: 60000, windowsHide: true, encoding: "utf8" }, (err, stdout, stderr) => {
      if (err) return reject(new Error("gh api /copilot_internal/user: " + (stderr || err.message).trim().slice(0, 300)));
      const user = JSON.parse(stdout);
      const end = user.quota_reset_date_utc ? new Date(user.quota_reset_date_utc) : null;
      const start = end && new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() - 1, end.getUTCDate()));
      const samples = [];
      for (const [id, q] of Object.entries(user.quota_snapshots ?? {})) {
        if (q.unlimited || !(q.entitlement > 0)) continue;
        samples.push({
          provider: "copilot",
          limit: `month:${id}`,
          label: id === "premium_interactions" ? "Monthly · premium requests" : `Monthly · ${id}`,
          window: start ? Math.round((end - start) / 60000) : 43200,
          used: Math.round((100 - q.percent_remaining) * 10) / 10,
          count: q.entitlement - q.remaining,
          of: q.entitlement,
          resetsAt: end ? end.toISOString() : null,
        });
      }
      if (!samples.length) return reject(new Error("copilot: no limited quota in /copilot_internal/user"));
      resolve(samples);
    });
  });
}

const now = new Date();
const sources = { claude: () => claude(now), codex, copilot };
const results = await Promise.allSettled(Object.values(sources).map((f) => f()));
const lines = [];
for (const [i, r] of results.entries()) {
  const provider = Object.keys(sources)[i];
  if (r.status === "fulfilled") for (const s of r.value) lines.push({ ts: now.toISOString(), ...s });
  else {
    lines.push({ ts: now.toISOString(), provider, error: String(r.reason?.message ?? r.reason) });
    console.error(`${provider}: ${r.reason?.message ?? r.reason}`);
  }
}
if (!existsSync(dataFile)) appendFileSync(dataFile, "// Samples appended by usage/collect.mjs, one per limit and hour.\n");
appendFileSync(dataFile, lines.map((l) => `U(${JSON.stringify(l)});`).join("\n") + "\n");
for (const l of lines) console.log(l.error ? `${l.provider}: ERROR ${l.error}` : `${l.provider} ${l.label}: ${l.used}% (resets ${l.resetsAt})`);
process.exitCode = results.every((r) => r.status === "rejected") ? 1 : 0;
