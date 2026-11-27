/**
 * Tests for `agent-receipt record` — manual usage records for local
 * and free-tier runs that leave no session log on disk.
 *
 * All figures below are synthetic and hand-computed; no vendor price
 * is relied on for manual entries (they are never priced from the
 * table — see prices.ts).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, copyFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const cli = join(root, "dist", "cli.js");
const fixtures = join(here, "fixtures");

const { parseManualFile } = await import("../dist/parsers/manual.js");
const { buildReceipt } = await import("../dist/receipt/receipt.js");
const { priceFor } = await import("../dist/pricing/prices.js");
const { buildCcusageDaily } = await import("../dist/receipt/ccusage.js");

const approx = (a, b, eps = 1e-9) =>
  assert.ok(a !== null && Math.abs(a - b) < eps, `expected ${b}, got ${a}`);

function runCli(args, env = {}) {
  return spawnSync(process.execPath, [cli, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
}

function manualEntry(overrides = {}) {
  return {
    agent: "manual",
    sessionId: undefined,
    project: undefined,
    model: "inkling-2-mini",
    timestamp: "2026-11-25T10:00:00Z",
    timestampMs: Date.parse("2026-11-25T10:00:00Z"),
    usage: { input: 12000, output: 3400, cacheWrite: 0, cacheRead: 0 },
    subagent: false,
    ...overrides,
  };
}

// --- 1. Parser: shape, source, cost, skipped lines ---

test("manual parser reads record lines, keeps source and cost, skips junk", () => {
  const dir = mkdtempSync(join(tmpdir(), "ar-manual-"));
  const file = join(dir, "manual-usage.jsonl");
  writeFileSync(
    file,
    [
      JSON.stringify({
        ts: "2026-11-25T10:00:00Z",
        session_id: "local-1",
        model: "inkling-2-mini",
        project: "demo",
        source: "ollama",
        input_tokens: 12000,
        output_tokens: 3400,
        cost_usd: 0,
      }),
      JSON.stringify({
        ts: "2026-11-25T11:00:00Z",
        model: "claude-sonnet-4-5",
        source: "freellm",
        input_tokens: 500,
        output_tokens: 100,
      }),
      "not json at all",
      JSON.stringify({ ts: "2026-11-25T12:00:00Z", model: "x", input_tokens: 0, output_tokens: 0 }),
      "",
    ].join("\n"),
  );
  const r = parseManualFile(file);
  assert.equal(r.entries.length, 2);
  assert.equal(r.skippedLines, 2); // malformed line + zero-token line
  assert.equal(r.entries[0].agent, "manual");
  assert.equal(r.entries[0].model, "inkling-2-mini");
  assert.equal(r.entries[0].source, "ollama");
  assert.equal(r.entries[0].sessionId, "local-1");
  assert.equal(r.entries[0].project, "demo");
  assert.equal(r.entries[0].costUsd, 0);
  assert.equal(r.entries[0].usage.input, 12000);
  assert.equal(r.entries[0].usage.output, 3400);
  assert.equal(r.entries[1].model, "claude-sonnet-4-5");
  assert.equal(r.entries[1].source, "freellm");
  assert.equal(r.entries[1].costUsd, undefined);
});

test("manual parser on a missing file returns nothing", () => {
  const r = parseManualFile(join(tmpdir(), "does-not-exist-manual.jsonl"));
  assert.equal(r.entries.length, 0);
  assert.equal(r.skippedLines, 0);
});

// --- 2. Pricing: manual entries are never priced from the table ---

test("priceFor returns null for manual even when the model id is priced", () => {
  assert.equal(priceFor("claude-sonnet-4-5", "manual"), null);
  assert.equal(priceFor("gpt-5", "manual"), null);
});

// --- 3. Receipt: override cost, userReportedCost, rewrite attribution ---

test("manual entry without a stated cost is tokens-only, model stays unpriced", () => {
  const receipt = buildReceipt([manualEntry({ model: "claude-sonnet-4-5" })]);
  assert.equal(receipt.costUsd, null);
  assert.deepEqual(receipt.unknownPriceModels, ["claude-sonnet-4-5"]);
  assert.equal(receipt.userReportedCost, false);
  assert.equal(receipt.usage.input, 12000);
});

test("manual entry with a stated cost uses exactly that cost", () => {
  const receipt = buildReceipt([
    manualEntry({ costUsd: 0.05 }),
    manualEntry({
      costUsd: 0,
      timestamp: "2026-11-25T10:05:00Z",
      timestampMs: Date.parse("2026-11-25T10:05:00Z"),
      usage: { input: 1000, output: 200, cacheWrite: 0, cacheRead: 0 },
    }),
  ]);
  approx(receipt.costUsd, 0.05);
  assert.equal(receipt.userReportedCost, true);
  assert.deepEqual(receipt.unknownPriceModels, []);
  approx(receipt.costByModel["inkling-2-mini"].costUsd, 0.05);
});

test("manual entry with cost 0: rewrite share is 0, not unknown", () => {
  const first = manualEntry({ costUsd: 0 });
  const second = manualEntry({
    costUsd: 0,
    timestamp: "2026-11-25T10:05:00Z",
    timestampMs: Date.parse("2026-11-25T10:05:00Z"),
    usage: { input: 100, output: 50, cacheWrite: 8000, cacheRead: 0 },
  });
  const receipt = buildReceipt([first, second]);
  approx(receipt.costUsd, 0);
  assert.equal(receipt.cacheRewriteCount, 1);
  assert.equal(receipt.cacheRewriteTokens, 8000);
  approx(receipt.cacheRewriteCostUsd, 0);
});

test("manual entry with a nonzero stated cost: rewrite share stays unknown", () => {
  const first = manualEntry({ costUsd: 0.05 });
  const second = manualEntry({
    costUsd: 0.05,
    timestamp: "2026-11-25T10:05:00Z",
    timestampMs: Date.parse("2026-11-25T10:05:00Z"),
    usage: { input: 100, output: 50, cacheWrite: 8000, cacheRead: 0 },
  });
  const receipt = buildReceipt([first, second]);
  approx(receipt.costUsd, 0.1);
  assert.equal(receipt.cacheRewriteCount, 1);
  assert.equal(receipt.cacheRewriteTokens, 8000);
  assert.equal(receipt.cacheRewriteCostUsd, null);
});

// --- 4. ccusage export: manual entries flow through ---

test("ccusage export carries a manual entry with its stated cost", () => {
  const { report } = buildCcusageDaily([manualEntry({ costUsd: 0 })]);
  assert.equal(report.daily.length, 1);
  assert.equal(report.daily[0].totalCost, 0);
  assert.equal(report.daily[0].totalTokens, 15400);
  assert.deepEqual(report.daily[0].metadata.agents, ["manual"]);
  assert.equal(report.daily[0].modelBreakdowns[0].missingPricing, undefined);
});

test("ccusage export flags a manual entry without a stated cost as unpriced", () => {
  const { report } = buildCcusageDaily([manualEntry()]);
  assert.equal(report.daily[0].totalCost, 0);
  assert.equal(report.daily[0].modelBreakdowns[0].missingPricing, true);
  assert.deepEqual(report.totals.unpricedModels, ["inkling-2-mini"]);
});

// --- 5. CLI: record writes, daily reads, validation rejects ---

test("CLI record writes a line that daily then reports", () => {
  const dir = mkdtempSync(join(tmpdir(), "ar-record-"));
  const logFile = join(dir, "manual-usage.jsonl");
  const rec = runCli([
    "record",
    "--model", "inkling-2-mini",
    "--input", "12000",
    "--output", "3400",
    "--source", "ollama",
    "--cost-usd", "0",
    "--ts", "2026-11-25T10:00:00Z",
    "--log-file", logFile,
  ]);
  assert.equal(rec.status, 0, rec.stderr);
  assert.match(rec.stdout, /Recorded: inkling-2-mini/);
  assert.match(rec.stdout, /15,400 tokens/);
  assert.match(rec.stdout, /\$0\.0000 \(user-reported\)/);
  const lines = readFileSync(logFile, "utf8").trim().split("\n");
  assert.equal(lines.length, 1);
  const parsed = JSON.parse(lines[0]);
  assert.equal(parsed.model, "inkling-2-mini");
  assert.equal(parsed.source, "ollama");
  assert.equal(parsed.cost_usd, 0);

  const daily = runCli(["daily", "--date", "2026-11-25", "--log-dir", dir]);
  assert.equal(daily.status, 0, daily.stderr);
  assert.match(daily.stdout, /15,400/);
  assert.match(daily.stdout, /Total:\s+\$0\.0000/);
  assert.match(daily.stdout, /user-reported costs/);
});

test("CLI record without a stated cost reports tokens only", () => {
  const dir = mkdtempSync(join(tmpdir(), "ar-record-"));
  const logFile = join(dir, "manual-usage.jsonl");
  const rec = runCli([
    "record",
    "--model", "some-local-model",
    "--input", "100",
    "--output", "50",
    "--ts", "2026-11-25T10:00:00Z",
    "--log-file", logFile,
  ]);
  assert.equal(rec.status, 0, rec.stderr);
  assert.match(rec.stdout, /tokens only \(no cost stated\)/);
  const daily = runCli(["daily", "--date", "2026-11-25", "--log-dir", dir]);
  assert.match(daily.stdout, /unknown \(price not in table\)/);
});

test("CLI record mixes with parsed Claude logs in one daily receipt", () => {
  const dir = mkdtempSync(join(tmpdir(), "ar-record-"));
  copyFileSync(join(fixtures, "claude-session.jsonl"), join(dir, "claude-session.jsonl"));
  const logFile = join(dir, "manual-usage.jsonl");
  const rec = runCli([
    "record",
    "--model", "inkling-2-mini",
    "--input", "1000",
    "--output", "100",
    "--cost-usd", "0",
    "--ts", "2026-11-09T13:00:00Z",
    "--log-file", logFile,
  ]);
  assert.equal(rec.status, 0, rec.stderr);
  // Claude fixture for 2026-11-09 costs $0.7140 (see receipt.test.mjs);
  // the manual $0 entry adds 1,100 tokens and no dollars.
  const daily = runCli(["daily", "--date", "2026-11-09", "--log-dir", dir]);
  assert.equal(daily.status, 0, daily.stderr);
  assert.match(daily.stdout, /Total:\s+\$0\.7140/);
  assert.match(daily.stdout, /229,900/); // 228,800 fixture + 1,100 manual
  assert.match(daily.stdout, /inkling-2-mini/);
});

test("CLI record rejects bad input with exit 2 and writes nothing", () => {
  const dir = mkdtempSync(join(tmpdir(), "ar-record-"));
  const logFile = join(dir, "manual-usage.jsonl");
  const cases = [
    ["record", "--input", "100", "--output", "50", "--log-file", logFile], // no --model
    ["record", "--model", "m", "--input", "-5", "--output", "50", "--log-file", logFile],
    ["record", "--model", "m", "--input", "1.5", "--output", "50", "--log-file", logFile],
    ["record", "--model", "m", "--input", "0", "--output", "0", "--log-file", logFile],
    ["record", "--model", "m", "--input", "100", "--output", "50", "--cost-usd", "-1", "--log-file", logFile],
    ["record", "--model", "m", "--input", "100", "--output", "50", "--ts", "not-a-date", "--log-file", logFile],
  ];
  for (const args of cases) {
    const r = runCli(args);
    assert.equal(r.status, 2, `expected exit 2 for ${args.join(" ")}, got ${r.status}: ${r.stdout}${r.stderr}`);
  }
  // Nothing was written: the log file was never created.
  assert.equal(existsSync(logFile), false);
});

test("CLI daily --agent manual shows only manual entries (default log dirs)", () => {
  // The --log-dir walk reads every file regardless of --agent (existing
  // discoverLogs behaviour), so the agent filter is tested through the
  // default directories, with HOME pointed at a scratch dir.
  const home = mkdtempSync(join(tmpdir(), "ar-home-"));
  const rec = runCli(
    [
      "record", "--model", "inkling-2-mini", "--input", "1000", "--output", "100",
      "--cost-usd", "0", "--ts", "2026-11-09T13:00:00Z",
    ],
    { HOME: home },
  );
  assert.equal(rec.status, 0, rec.stderr);
  assert.match(rec.stdout, /manual-usage\.jsonl/);

  const only = runCli(["daily", "--date", "2026-11-09", "--agent", "manual"], { HOME: home });
  assert.equal(only.status, 0, only.stderr);
  assert.match(only.stdout, /1,100/);

  // No Claude logs exist under the scratch HOME, so --agent claude
  // finds nothing even though a manual entry exists for that day.
  const claudeOnly = runCli(["daily", "--date", "2026-11-09", "--agent", "claude"], { HOME: home });
  assert.equal(claudeOnly.status, 0, claudeOnly.stderr);
  assert.match(claudeOnly.stdout, /No log entries found/);
});
