import test from "node:test";
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const cli = join(root, "dist", "cli.js");
const fixtures = join(here, "fixtures");

const { parseClaudeFile } = await import("../dist/parsers/claude.js");
const { parseCursorFile } = await import("../dist/parsers/cursor.js");
const { buildCcusageDaily, buildCcusageMonthly, buildCcusageSession, receiptToCcusageRow } = await import("../dist/receipt/ccusage.js");
const { buildReceipt } = await import("../dist/receipt/receipt.js");

const approx = (a, b, eps = 1e-9) =>
  assert.ok(a !== null && Math.abs(a - b) < eps, `expected ${b}, got ${a}`);

/** One synthetic log entry. Model prices come from the bundled table. */
const entry = ({ date, time = "10:00:00", model, agent = "claude", session = "s-test", input = 0, output = 0, cacheWrite = 0, cacheRead = 0 }) => ({
  agent,
  sessionId: session,
  project: undefined,
  model,
  timestamp: `${date}T${time}Z`,
  timestampMs: Date.parse(`${date}T${time}Z`),
  usage: { input, output, cacheWrite, cacheRead },
  subagent: false,
});

// --- 1. Single-day row matches the hand-computed fixture numbers ---
// claude-session.jsonl (2026-11-09): total cost $0.7140 (see receipt.test.mjs).
test("ccusage daily row from the Claude fixture", () => {
  const r = parseClaudeFile(join(fixtures, "claude-session.jsonl"));
  const { report, undatedEntries, dates } = buildCcusageDaily(r.entries);
  assert.equal(undatedEntries, 0);
  assert.deepEqual(dates, ["2026-11-09"]);
  assert.equal(report.daily.length, 1);
  const row = report.daily[0];
  assert.equal(row.period, "2026-11-09");
  assert.equal(row.agent, "claude");
  assert.deepEqual(row.metadata, { agents: ["claude"] });
  assert.equal(row.inputTokens, 14500);
  assert.equal(row.outputTokens, 4300);
  assert.equal(row.cacheCreationTokens, 100000);
  assert.equal(row.cacheReadTokens, 110000);
  // totalTokens is input + output + cache creation + cache read, as in ccusage.
  assert.equal(row.totalTokens, 228800);
  approx(row.totalCost, 0.714);
  assert.deepEqual(row.modelsUsed, ["claude-opus-4-1", "claude-sonnet-4-5"]);
  const sonnet = row.modelBreakdowns.find((b) => b.modelName === "claude-sonnet-4-5");
  const opus = row.modelBreakdowns.find((b) => b.modelName === "claude-opus-4-1");
  approx(sonnet.cost, 0.4665);
  approx(opus.cost, 0.2475);
  assert.equal(sonnet.missingPricing, undefined);
  assert.equal(opus.missingPricing, undefined);
  // Totals mirror the single row; no unpricedModels key when all priced.
  assert.equal(report.totals.totalCost, row.totalCost);
  assert.equal(report.totals.totalTokens, row.totalTokens);
  assert.equal(report.totals.unpricedModels, undefined);
});

// --- 2. Multi-day grouping, ascending order, totals sum ---
test("ccusage daily groups by day and sums totals", () => {
  const entries = [
    entry({ date: "2026-11-11", model: "claude-opus-4-1", input: 2000, output: 1000 }),
    entry({ date: "2026-11-10", model: "claude-sonnet-4-5", input: 1000, output: 500 }),
    entry({ date: "2026-11-10", time: "11:00:00", model: "claude-sonnet-4-5", input: 500, output: 100 }),
  ];
  const { report, dates } = buildCcusageDaily(entries);
  assert.deepEqual(dates, ["2026-11-10", "2026-11-11"]);
  assert.deepEqual(report.daily.map((d) => d.period), ["2026-11-10", "2026-11-11"]);
  assert.equal(report.daily[0].inputTokens, 1500);
  assert.equal(report.daily[1].inputTokens, 2000);
  assert.equal(report.totals.inputTokens, 3500);
  assert.equal(report.totals.totalTokens, 3500 + 1600); // input 3500 + output 1600, no cache
  // Opus 4.1: (2000*15 + 1000*75)/1e6 = 0.105; Sonnet: (1500*3 + 600*15)/1e6 = 0.0135.
  approx(report.daily[1].totalCost, 0.105);
  approx(report.totals.totalCost, 0.1185);
});

// --- 3. since / until filter on inclusive date bounds ---
test("ccusage daily respects --since / --until bounds", () => {
  const entries = [
    entry({ date: "2026-11-10", model: "claude-sonnet-4-5", input: 1000, output: 500 }),
    entry({ date: "2026-11-11", model: "claude-sonnet-4-5", input: 1000, output: 500 }),
    entry({ date: "2026-11-12", model: "claude-sonnet-4-5", input: 1000, output: 500 }),
  ];
  const { report } = buildCcusageDaily(entries, { since: "2026-11-11", until: "2026-11-11" });
  assert.deepEqual(report.daily.map((d) => d.period), ["2026-11-11"]);
  assert.equal(report.totals.inputTokens, 1000);
});

// --- 4. Unpriced model: cost 0 + missingPricing, listed in totals ---
test("ccusage export marks unpriced models like ccusage does", () => {
  const entries = [
    entry({ date: "2026-11-10", model: "claude-sonnet-4-5", input: 1000, output: 500 }),
    entry({ date: "2026-11-10", time: "11:00:00", model: "mystery-model-9000", input: 300, output: 70, cacheRead: 800 }),
  ];
  const { report } = buildCcusageDaily(entries);
  const row = report.daily[0];
  const mystery = row.modelBreakdowns.find((b) => b.modelName === "mystery-model-9000");
  assert.equal(mystery.cost, 0);
  assert.equal(mystery.missingPricing, true);
  assert.equal(mystery.inputTokens, 300);
  assert.equal(mystery.cacheReadTokens, 800);
  // Priced part still counts: (1000*3 + 500*15)/1e6 = 0.0105.
  approx(row.totalCost, 0.0105);
  assert.deepEqual(report.totals.unpricedModels, ["mystery-model-9000"]);
  // Tokens are real even when the price is unknown.
  assert.equal(row.totalTokens, 1000 + 500 + 300 + 70 + 800);
});

// --- 5. Tokens-only day (Cursor): every model flagged, totalCost 0 ---
test("ccusage export of a Cursor day is tokens-only, honestly", () => {
  const r = parseCursorFile(join(fixtures, "cursor-usage.jsonl"));
  const { report } = buildCcusageDaily(r.entries);
  assert.equal(report.daily.length, 1);
  assert.equal(report.daily[0].period, "2026-11-21");
  assert.equal(report.daily[0].totalCost, 0);
  assert.equal(report.daily[0].totalTokens, 71300);
  assert.ok(report.daily[0].modelBreakdowns.every((b) => b.missingPricing === true));
  assert.deepEqual(report.totals.unpricedModels, [
    "(unknown model)",
    "claude-sonnet-4-5",
    "gpt-5-codex",
  ]);
});

// --- 6. Mixed agents in one day: agent "all", metadata lists both ---
test("ccusage row uses agent all when a day mixes agents", () => {
  const entries = [
    entry({ date: "2026-11-10", model: "claude-sonnet-4-5", input: 1000, output: 500 }),
    entry({ date: "2026-11-10", time: "11:00:00", model: "gpt-5", agent: "codex", input: 1000, output: 500 }),
  ];
  const { report } = buildCcusageDaily(entries);
  assert.equal(report.daily[0].agent, "all");
  assert.deepEqual(report.daily[0].metadata, { agents: ["claude", "codex"] });
});

// --- 7. Undated entries are counted, never assigned to a day ---
test("ccusage export counts undated entries instead of inventing a date", () => {
  const dated = entry({ date: "2026-11-10", model: "claude-sonnet-4-5", input: 1000, output: 500 });
  const undated = { ...dated, timestamp: undefined, timestampMs: undefined };
  const { report, undatedEntries } = buildCcusageDaily([dated, undated]);
  assert.equal(undatedEntries, 1);
  assert.equal(report.daily.length, 1);
  assert.equal(report.totals.inputTokens, 1000);
});

// --- 8. receiptToCcusageRow is a pure per-day conversion ---
test("receiptToCcusageRow converts one receipt", () => {
  const r = parseClaudeFile(join(fixtures, "claude-session.jsonl"));
  const receipt = buildReceipt(r.entries);
  const row = receiptToCcusageRow(receipt, "2026-11-09", ["claude"]);
  assert.equal(row.period, "2026-11-09");
  approx(row.totalCost, 0.714);
});

// --- 9. CLI end to end ---
test("CLI export --format ccusage prints pipeable JSON", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-receipt-export-"));
  copyFileSync(join(fixtures, "claude-session.jsonl"), join(dir, "claude-session.jsonl"));
  const { stdout, stderr } = await execFileAsync(process.execPath, [
    cli, "export", "--format", "ccusage", "--log-dir", dir,
  ]);
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.daily.length, 1);
  assert.equal(parsed.daily[0].period, "2026-11-09");
  approx(parsed.daily[0].totalCost, 0.714);
  assert.equal(parsed.totals.totalTokens, 228800);
  // Stderr is not asserted here: once the bundled price table passes
  // 30 days old, the CLI correctly warns there (covered by the
  // price-table tests), which would break an empty-stderr assertion.
});

test("CLI export writes --out file and rejects unknown formats", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-receipt-export-"));
  copyFileSync(join(fixtures, "claude-session.jsonl"), join(dir, "claude-session.jsonl"));
  const outPath = join(dir, "ccusage.json");
  const ok = spawnSync(process.execPath, [cli, "export", "--format", "ccusage", "--log-dir", dir, "--out", outPath], { encoding: "utf8" });
  assert.equal(ok.status, 0);
  const parsed = JSON.parse(readFileSync(outPath, "utf8"));
  assert.equal(parsed.daily[0].period, "2026-11-09");

  const bad = spawnSync(process.execPath, [cli, "export", "--format", "yaml", "--log-dir", dir], { encoding: "utf8" });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /--format ccusage/);

  const empty = spawnSync(process.execPath, [
    cli, "export", "--format", "ccusage", "--log-dir", dir, "--since", "2026-11-10",
  ], { encoding: "utf8" });
  assert.equal(empty.status, 0);
  assert.match(empty.stdout, /No log entries found/);
});

// --- 10. Monthly groups by month, period YYYY-MM, same row shape as daily ---
test("ccusage monthly groups by month with YYYY-MM periods", () => {
  const entries = [
    entry({ date: "2026-10-31", model: "claude-sonnet-4-5", input: 1000, output: 500 }),
    entry({ date: "2026-11-10", model: "claude-sonnet-4-5", input: 1000, output: 500 }),
    entry({ date: "2026-11-11", model: "claude-opus-4-1", input: 2000, output: 1000 }),
  ];
  const { report, months, undatedEntries } = buildCcusageMonthly(entries);
  assert.equal(undatedEntries, 0);
  assert.deepEqual(months, ["2026-10", "2026-11"]);
  assert.deepEqual(report.monthly.map((m) => m.period), ["2026-10", "2026-11"]);
  assert.equal(report.monthly[0].inputTokens, 1000);
  assert.equal(report.monthly[1].inputTokens, 3000);
  // Sonnet: (1000*3 + 500*15)/1e6 = 0.0105; Opus: (2000*15 + 1000*75)/1e6 = 0.105.
  approx(report.monthly[0].totalCost, 0.0105);
  approx(report.monthly[1].totalCost, 0.1155);
  assert.equal(report.totals.inputTokens, 4000);
  approx(report.totals.totalCost, 0.126);
  assert.equal(report.totals.unpricedModels, undefined);
  assert.equal(report.daily, undefined);
});

// --- 11. Monthly respects --since / --until and counts undated entries ---
test("ccusage monthly filters by date and counts undated entries", () => {
  const dated = entry({ date: "2026-11-10", model: "claude-sonnet-4-5", input: 1000, output: 500 });
  const entries = [
    dated,
    entry({ date: "2026-11-11", model: "claude-sonnet-4-5", input: 1000, output: 500 }),
    entry({ date: "2026-12-01", model: "claude-sonnet-4-5", input: 1000, output: 500 }),
    { ...dated, timestamp: undefined, timestampMs: undefined },
  ];
  const { report, undatedEntries } = buildCcusageMonthly(entries, { since: "2026-11-11", until: "2026-11-30" });
  assert.equal(undatedEntries, 1);
  assert.deepEqual(report.monthly.map((m) => m.period), ["2026-11"]);
  assert.equal(report.monthly[0].inputTokens, 1000);
  assert.equal(report.totals.inputTokens, 1000);
});

// --- 12. Session groups by session id, lastActivity, oldest first ---
test("ccusage session groups by session id with lastActivity", () => {
  const entries = [
    entry({ date: "2026-11-10", time: "11:00:00", session: "s-a", model: "claude-sonnet-4-5", input: 500, output: 100 }),
    entry({ date: "2026-11-10", time: "10:00:00", session: "s-a", model: "claude-sonnet-4-5", input: 1000, output: 500 }),
    entry({ date: "2026-11-09", time: "09:00:00", session: "s-b", agent: "codex", model: "gpt-5", input: 2000, output: 1000 }),
  ];
  const { report, sessions, unassignedEntries } = buildCcusageSession(entries);
  assert.equal(unassignedEntries, 0);
  // Ordered by last activity, oldest first.
  assert.deepEqual(sessions, ["s-b", "s-a"]);
  const [b, a] = report.session;
  assert.equal(b.period, "s-b");
  assert.equal(b.agent, "codex");
  assert.equal(b.metadata.lastActivity, "2026-11-09T09:00:00Z");
  // GPT-5: (2000*1.25 + 1000*10)/1e6 = 0.0125.
  approx(b.totalCost, 0.0125);
  assert.equal(a.period, "s-a");
  assert.equal(a.agent, "claude");
  assert.equal(a.metadata.lastActivity, "2026-11-10T11:00:00Z");
  assert.equal(a.inputTokens, 1500);
  // Sonnet: (1500*3 + 600*15)/1e6 = 0.0135.
  approx(a.totalCost, 0.0135);
  assert.equal(report.totals.inputTokens, 3500);
  approx(report.totals.totalCost, 0.026);
});

// --- 13. Session: no session id is counted; undated entries stay in their session ---
test("ccusage session counts entries without a session id; undated entries stay", () => {
  const dated = entry({ date: "2026-11-10", session: "s-a", model: "claude-sonnet-4-5", input: 1000, output: 500 });
  const undated = { ...dated, timestamp: undefined, timestampMs: undefined };
  const noSession = { ...dated, sessionId: undefined };
  const { report, unassignedEntries, sessions } = buildCcusageSession([dated, undated, noSession]);
  assert.equal(unassignedEntries, 1);
  assert.deepEqual(sessions, ["s-a"]);
  assert.equal(report.session.length, 1);
  assert.equal(report.session[0].inputTokens, 2000);
  assert.equal(report.session[0].metadata.lastActivity, "2026-11-10T10:00:00Z");
  assert.equal(report.totals.inputTokens, 2000);
});

// --- 14. A session with no timestamps has no metadata ---
test("ccusage session row omits metadata when the session has no timestamps", () => {
  const undated = {
    ...entry({ date: "2026-11-10", session: "s-a", model: "claude-sonnet-4-5", input: 1000, output: 500 }),
    timestamp: undefined,
    timestampMs: undefined,
  };
  const { report } = buildCcusageSession([undated]);
  assert.equal(report.session.length, 1);
  assert.equal(report.session[0].metadata, undefined);
  assert.equal(report.session[0].period, "s-a");
});

// --- 15. Session date bounds filter dated entries only ---
test("ccusage session date bounds filter dated entries, undated stay", () => {
  const entries = [
    entry({ date: "2026-11-10", session: "s-a", model: "claude-sonnet-4-5", input: 1000, output: 500 }),
    entry({ date: "2026-11-12", session: "s-a", model: "claude-sonnet-4-5", input: 1000, output: 500 }),
    {
      ...entry({ date: "2026-11-10", session: "s-a", model: "claude-sonnet-4-5", input: 1000, output: 500 }),
      timestamp: undefined,
      timestampMs: undefined,
    },
  ];
  const { report } = buildCcusageSession(entries, { since: "2026-11-11", until: "2026-11-30" });
  assert.equal(report.session.length, 1);
  assert.equal(report.session[0].inputTokens, 2000);
});

// --- 16. Unpriced models flagged in monthly and session totals ---
test("ccusage monthly and session flag unpriced models in totals", () => {
  const entries = [
    entry({ date: "2026-11-10", session: "s-a", model: "mystery-model-9000", input: 300, output: 70, cacheRead: 800 }),
  ];
  const m = buildCcusageMonthly(entries);
  assert.equal(m.report.monthly[0].totalCost, 0);
  assert.equal(m.report.monthly[0].modelBreakdowns[0].missingPricing, true);
  assert.deepEqual(m.report.totals.unpricedModels, ["mystery-model-9000"]);
  const s = buildCcusageSession(entries);
  assert.equal(s.report.session[0].totalCost, 0);
  assert.equal(s.report.session[0].modelBreakdowns[0].missingPricing, true);
  assert.deepEqual(s.report.totals.unpricedModels, ["mystery-model-9000"]);
});

// --- 17. CLI end to end: --section monthly / session / bad value ---
test("CLI export --section monthly and session emit their shapes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-receipt-export-"));
  copyFileSync(join(fixtures, "claude-session.jsonl"), join(dir, "claude-session.jsonl"));
  const monthly = await execFileAsync(process.execPath, [
    cli, "export", "--format", "ccusage", "--section", "monthly", "--log-dir", dir,
  ]);
  const m = JSON.parse(monthly.stdout);
  assert.equal(m.monthly.length, 1);
  assert.equal(m.monthly[0].period, "2026-11");
  approx(m.monthly[0].totalCost, 0.714);
  assert.equal(m.daily, undefined);
  assert.equal(m.totals.totalTokens, 228800);

  const session = await execFileAsync(process.execPath, [
    cli, "export", "--format", "ccusage", "--section", "session", "--log-dir", dir,
  ]);
  const s = JSON.parse(session.stdout);
  assert.equal(s.session.length, 1);
  assert.equal(s.session[0].period, "s-1");
  assert.equal(s.session[0].agent, "claude");
  assert.equal(s.session[0].metadata.lastActivity, "2026-11-09T12:06:00Z");
  approx(s.session[0].totalCost, 0.714);
  assert.equal(s.totals.totalTokens, 228800);

  const bad = spawnSync(process.execPath, [
    cli, "export", "--format", "ccusage", "--section", "yearly", "--log-dir", dir,
  ], { encoding: "utf8" });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /--section must be daily, monthly, or session/);
});
