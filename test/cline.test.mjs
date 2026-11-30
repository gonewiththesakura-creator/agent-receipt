import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const cli = join(root, "dist", "cli.js");
const fixtures = join(here, "fixtures", "cline");
const taskFile = join(fixtures, "tasks", "task-cline-1", "ui_messages.json");
const legacyFile = join(fixtures, "data", "tasks", "task-cli-legacy", "ui_messages.json");
const cliFile = join(fixtures, "data", "sessions", "sess-cli-1", "sess-cli-1.messages.json");

const { parseClineFile, parseClineDir, parseClineRfc3339 } =
  await import("../dist/parsers/cline.js");
const { defaultClineDirs, defaultClineDir, looksLikeClineDir } = await import("../dist/parsers/index.js");
const { buildReceipt } = await import("../dist/receipt/receipt.js");
const { buildCcusageDaily } = await import("../dist/receipt/ccusage.js");

const approx = (a, b, eps = 1e-9) =>
  assert.ok(a !== null && Math.abs(a - b) < eps, `expected ${b}, got ${a}`);

// --- 1. Extension task file: entries, recorded $0, model fallback, rejections ---
test("extension ui_messages.json: entries, recorded $0, silent ignores, counted skips", () => {
  const r = parseClineFile(taskFile);
  assert.equal(r.entries.length, 4);
  assert.equal(r.skippedLines, 5); // all-zero, unknown model, missing counter, missing ts, non-JSON text
  assert.deepEqual(r.files, [taskFile]);
  const byModel = new Map(r.entries.map((e) => [e.model + ":" + e.usage.input, e]));
  const sonnet = r.entries.find((e) => e.usage.input === 1000);
  assert.equal(sonnet.agent, "cline");
  assert.equal(sonnet.sessionId, "task:task-cline-1");
  assert.equal(sonnet.model, "claude-sonnet-4-5");
  assert.equal(sonnet.timestamp, "2026-11-25T10:00:00.000Z");
  assert.equal(sonnet.timestampMs, 1795600800000);
  assert.deepEqual(sonnet.usage, { input: 1000, output: 500, cacheWrite: 300, cacheRead: 2000 });
  assert.equal(sonnet.recordedCostUsd, 0.0123);
  // Recorded $0.00 is a real zero for Cline, not a missing cost.
  const zero = r.entries.find((e) => e.model === "claude-haiku-4-1");
  assert.equal(zero.recordedCostUsd, 0);
  assert.deepEqual(zero.usage, { input: 100000, output: 50000, cacheWrite: 0, cacheRead: 0 });
  // Unknown model, no cost: tokens only.
  const unknown = r.entries.find((e) => e.model === "some-future-model-9");
  assert.equal(unknown.recordedCostUsd, undefined);
  // Model found only inside the text JSON (defensive fallback, unverified).
  const fallback = r.entries.find((e) => e.usage.input === 100 && e.recordedCostUsd === 0.001);
  assert.equal(fallback.model, "claude-sonnet-4-5");
  assert.equal(fallback.recordedCostUsd, 0.001);
  // Partial fragments, text/ask messages, deleted_api_reqs and
  // subagent_usage aggregates are silent, not counted as skipped.
  assert.equal(r.entries.some((e) => e.usage.input === 999), false);
  assert.equal(byModel.size, 4);
});

// --- 2. Legacy CLI task file: same extension shape, task: prefix ---
test("legacy CLI task file under data/tasks/ parses like an extension task", () => {
  const r = parseClineFile(legacyFile);
  assert.equal(r.entries.length, 1);
  assert.equal(r.skippedLines, 0);
  const e = r.entries[0];
  assert.equal(e.sessionId, "task:task-cli-legacy");
  assert.equal(e.model, "claude-sonnet-4-5");
  assert.deepEqual(e.usage, { input: 2000, output: 300, cacheWrite: 100, cacheRead: 400 });
  assert.equal(e.recordedCostUsd, 0.05);
});

// --- 3. CLI transcript: cache subtraction, timestamp fallback, rejections ---
test("CLI .messages.json: cache subtraction, RFC 3339 fallback, counted skips", () => {
  const r = parseClineFile(cliFile);
  assert.equal(r.entries.length, 5);
  assert.equal(r.skippedLines, 8); // cache>input, bad ts, bad timestamp, all-zero, Unknown, missing counter, non-integer, 4-digit fraction
  const first = r.entries.find((e) => e.usage.input === 2000);
  assert.equal(first.agent, "cline");
  assert.equal(first.sessionId, "cli:sess-cli-1");
  assert.equal(first.model, "claude-sonnet-4-5");
  assert.equal(first.timestamp, "2026-11-25T10:00:00.000Z");
  assert.deepEqual(first.usage, { input: 2000, output: 400, cacheWrite: 1000, cacheRead: 2000 });
  assert.equal(first.recordedCostUsd, 0.02);
  // No cost -> price-table fallback (haiku 100000 in + 50000 out).
  const haiku = r.entries.find((e) => e.model === "claude-haiku-4-1");
  assert.equal(haiku.recordedCostUsd, undefined);
  assert.deepEqual(haiku.usage, { input: 100000, output: 50000, cacheWrite: 0, cacheRead: 0 });
  // RFC 3339 timestamp used only when ts is absent (whole seconds).
  const viaTs = r.entries.find((e) => e.timestamp === "2026-11-25T12:00:00.000Z");
  assert.equal(viaTs.usage.input, 700); // 1000 - (200 + 100)
  assert.equal(viaTs.recordedCostUsd, 0.005);
  // RFC 3339 with exactly three fractional digits is valid.
  const frac = r.entries.find((e) => e.timestamp === "2026-11-25T13:00:00.123Z");
  assert.equal(frac.timestampMs, Date.parse("2026-11-25T13:00:00.123Z"));
  assert.equal(frac.usage.input, 1000);
  // Provider-prefixed model id is stored as written: tokens only.
  const prefixed = r.entries.find((e) => e.model === "deepseek/deepseek-v4-flash");
  assert.equal(prefixed.usage.input, 1400); // 2000 - (500 + 100)
  assert.equal(prefixed.recordedCostUsd, undefined);
  // No message with an invalid ts, an Unknown model, or a
  // cache-sum-over-input record survives.
  assert.equal(r.entries.some((e) => e.usage.input === 500), false);
  assert.equal(r.entries.some((e) => e.model === "Unknown"), false);
});

// --- 4. Whole fixture tree: all four layouts, prefixed session ids ---
test("parseClineDir on the fixture tree", () => {
  const r = parseClineDir(fixtures);
  assert.equal(r.entries.length, 10); // 4 extension + 1 legacy + 5 CLI
  assert.equal(r.skippedLines, 13); // 5 + 0 + 8
  assert.equal(r.files.length, 3);
  assert.deepEqual(
    [...new Set(r.entries.map((e) => e.sessionId))].sort(),
    ["cli:sess-cli-1", "task:task-cli-legacy", "task:task-cline-1"],
  );
  assert.deepEqual(
    [...new Set(r.entries.map((e) => e.model))].sort(),
    ["claude-haiku-4-1", "claude-sonnet-4-5", "deepseek/deepseek-v4-flash", "some-future-model-9"],
  );
});

// --- 5. Bare sessions/ layout (not data/sessions/) ---
test("parseClineDir reads a bare sessions/ layout", () => {
  const dir = mkdtempSync(join(tmpdir(), "cl-bare-"));
  const sessDir = join(dir, "sessions", "sess-bare");
  mkdirSync(sessDir, { recursive: true });
  writeFileSync(
    join(sessDir, "sess-bare.messages.json"),
    JSON.stringify({
      messages: [
        {
          id: "m1", role: "assistant", ts: 1795600800000,
          modelInfo: { id: "claude-sonnet-4-5" },
          metrics: { inputTokens: 1000, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, cost: 0.01 },
        },
      ],
    }),
  );
  const r = parseClineDir(dir);
  assert.equal(r.entries.length, 1);
  assert.equal(r.entries[0].sessionId, "cli:sess-bare");
  assert.equal(r.entries[0].recordedCostUsd, 0.01);
});

// --- 6. Data-root resolution: CLINE_DATA_DIR (comma-separated) replaces defaults ---
test("defaultClineDirs honours CLINE_DATA_DIR / XDG_CONFIG_HOME / home fallback", () => {
  const savedCline = process.env.CLINE_DATA_DIR;
  const savedXdg = process.env.XDG_CONFIG_HOME;
  try {
    process.env.CLINE_DATA_DIR = "/tmp/cl-a,/tmp/cl-b";
    assert.deepEqual(defaultClineDirs(), ["/tmp/cl-a", "/tmp/cl-b"]);
    assert.equal(defaultClineDir(), "/tmp/cl-a");
    delete process.env.CLINE_DATA_DIR;
    process.env.XDG_CONFIG_HOME = "/tmp/xdg";
    const dirs = defaultClineDirs();
    assert.ok(dirs[0].endsWith(".cline"));
    assert.ok(dirs.includes("/tmp/xdg/Code/User/globalStorage/saoudrizwan.claude-dev"));
    assert.ok(dirs.includes("/tmp/xdg/Cursor/User/globalStorage/saoudrizwan.claude-dev"));
    delete process.env.XDG_CONFIG_HOME;
    assert.ok(defaultClineDir().endsWith(".cline"));
    assert.ok(
      defaultClineDirs().some((d) => d.endsWith("Code/User/globalStorage/saoudrizwan.claude-dev")),
    );
  } finally {
    if (savedCline === undefined) delete process.env.CLINE_DATA_DIR;
    else process.env.CLINE_DATA_DIR = savedCline;
    if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = savedXdg;
  }
});

// --- 7. looksLikeClineDir ---
test("looksLikeClineDir recognises each layout, rejects other dirs", () => {
  assert.equal(looksLikeClineDir(fixtures), true);
  const dir = mkdtempSync(join(tmpdir(), "cl-looks-"));
  assert.equal(looksLikeClineDir(dir), false);
  mkdirSync(join(dir, "sessions"), { recursive: true });
  assert.equal(looksLikeClineDir(dir), true);
  assert.equal(looksLikeClineDir(join(dir, "nope")), false);
});

// --- 8. RFC 3339 timestamp rule ---
test("parseClineRfc3339: whole seconds or exactly 3 fractional digits, timezone required", () => {
  assert.equal(parseClineRfc3339("2026-11-25T12:00:00Z"), Date.parse("2026-11-25T12:00:00Z"));
  assert.equal(parseClineRfc3339("2026-11-25T12:00:00.123Z"), Date.parse("2026-11-25T12:00:00.123Z"));
  assert.equal(parseClineRfc3339("2026-11-25T12:00:00+08:00"), Date.parse("2026-11-25T12:00:00+08:00"));
  assert.equal(parseClineRfc3339("2026-11-25T12:00:00.1234Z"), undefined); // 4 fractional digits
  assert.equal(parseClineRfc3339("2026-11-25T12:00:00.1Z"), undefined); // 1 fractional digit
  assert.equal(parseClineRfc3339("2026-11-25T12:00:00"), undefined); // no timezone
  assert.equal(parseClineRfc3339("2026-11-25 12:00:00Z"), undefined); // space, not T
  assert.equal(parseClineRfc3339("garbage"), undefined);
});

// --- 9. Receipt: recorded cost used as-is, including $0; unknown models -> null total ---
test("buildReceipt uses recorded cost (incl. $0), falls back to the table otherwise", () => {
  const r = parseClineDir(fixtures);
  const receipt = buildReceipt(r.entries);
  assert.equal(receipt.agent, "cline");
  assert.equal(receipt.recordedCost, true);
  assert.equal(receipt.costUsd, null); // some-future-model-9 + deepseek/... have no price
  assert.equal(receipt.unknownPriceModels.includes("some-future-model-9"), true);
  assert.equal(receipt.unknownPriceModels.includes("deepseek/deepseek-v4-flash"), true);
  const sonnet = receipt.costByModel["claude-sonnet-4-5"];
  approx(sonnet.costUsd, 0.0123 + 0.001 + 0.05 + 0.02 + 0.005 + 0.0045); // recorded + table fallback
  const haiku = receipt.costByModel["claude-haiku-4-1"];
  approx(haiku.costUsd, 0 + 0.35); // recorded $0 + table fallback

  // Without the unknown models, the total is recorded + table fallback.
  const priced = r.entries.filter(
    (e) => e.model !== "some-future-model-9" && e.model !== "deepseek/deepseek-v4-flash",
  );
  const receipt2 = buildReceipt(priced);
  approx(receipt2.costUsd, 0.0123 + 0.001 + 0.05 + 0.02 + 0.005 + 0.35 + 0.0045);
  assert.equal(receipt2.recordedCost, true);
});

// --- 10. Recorded $0: the cache-rewrite share is 0, not unknown ---
test("buildReceipt: a recorded-$0 entry's rewrite share is 0, not null", () => {
  const e1 = {
    agent: "cline", sessionId: "task:x", project: undefined, model: "claude-sonnet-4-5",
    timestamp: "2026-11-25T10:00:00.000Z", timestampMs: 1795600800000,
    usage: { input: 1000, output: 100, cacheWrite: 0, cacheRead: 0 },
    subagent: false, recordedCostUsd: 0.01,
  };
  const e2 = {
    agent: "cline", sessionId: "task:x", project: undefined, model: "claude-haiku-4-1",
    timestamp: "2026-11-25T11:00:00.000Z", timestampMs: 1795604400000,
    usage: { input: 1000, output: 100, cacheWrite: 500, cacheRead: 0 },
    subagent: false, recordedCostUsd: 0,
  };
  const receipt = buildReceipt([e1, e2]);
  assert.equal(receipt.cacheRewriteCount, 1);
  assert.equal(receipt.cacheRewriteCostUsd, 0);
  approx(receipt.costUsd, 0.01);
  assert.equal(receipt.recordedCost, true);
});

// --- 11. Unknown model, tokens-only ---
test("unknown model is tokens-only, no recorded cost flag without a recorded cost", () => {
  const r = parseClineFile(taskFile);
  const onlyUnknown = r.entries.filter((e) => e.model === "some-future-model-9");
  const receipt = buildReceipt(onlyUnknown);
  assert.equal(receipt.costUsd, null);
  assert.equal(receipt.recordedCost, false);
  assert.equal(receipt.usage.input, 100);
});

// --- 12. CLI end-to-end: daily --agent cline --log-dir ---
test("CLI daily --agent cline --log-dir reads a Cline data root", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cl-cli-"));
  const taskDir = join(dir, "tasks", "task-1");
  mkdirSync(taskDir, { recursive: true });
  writeFileSync(
    join(taskDir, "ui_messages.json"),
    JSON.stringify([
      {
        ts: 1795600800000, type: "say", say: "api_req_started",
        text: JSON.stringify({ tokensIn: 1000, tokensOut: 500, cacheReads: 2000, cacheWrites: 300, cost: 0.0123 }),
        modelInfo: { modelId: "claude-sonnet-4-5" },
      },
      {
        ts: 1795604400000, type: "say", say: "api_req_started",
        text: JSON.stringify({ tokensIn: 100000, tokensOut: 50000, cacheReads: 0, cacheWrites: 0, cost: 0 }),
        modelInfo: { modelId: "claude-haiku-4-1" },
      },
    ]),
  );
  const sessDir = join(dir, "data", "sessions", "sess-1");
  mkdirSync(sessDir, { recursive: true });
  writeFileSync(
    join(sessDir, "sess-1.messages.json"),
    JSON.stringify({
      messages: [
        {
          id: "m1", role: "assistant", ts: 1795600800000,
          modelInfo: { id: "claude-sonnet-4-5" },
          metrics: { inputTokens: 5000, outputTokens: 400, cacheReadTokens: 2000, cacheWriteTokens: 1000, cost: 0.02 },
        },
      ],
    }),
  );
  const outDir = join(dir, "out");
  const { stdout } = await execFileAsync(process.execPath, [
    cli, "daily", "--date", "2026-11-25", "--agent", "cline", "--log-dir", dir, "--out", outDir,
  ]);
  assert.match(stdout, /Agent:\s+cline/);
  assert.match(stdout, /\$0\.0323/); // 0.0123 + 0 (recorded $0) + 0.02
  assert.match(stdout, /provider-reported costs/);
  const receipt = JSON.parse(readFileSync(join(outDir, "receipt.json"), "utf8"));
  assert.equal(receipt.recordedCost, true);
  approx(receipt.costUsd, 0.0323);
  assert.equal(receipt.entryCount, 3);
});

// --- 13. CLI end-to-end: export --format ccusage includes cline rows at recorded cost ---
test("CLI export --format ccusage includes cline rows with recorded cost", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cl-export-"));
  const taskDir = join(dir, "tasks", "task-1");
  mkdirSync(taskDir, { recursive: true });
  writeFileSync(
    join(taskDir, "ui_messages.json"),
    JSON.stringify([
      {
        ts: 1795600800000, type: "say", say: "api_req_started",
        text: JSON.stringify({ tokensIn: 1000, tokensOut: 500, cacheReads: 2000, cacheWrites: 300, cost: 0.0123 }),
        modelInfo: { modelId: "claude-sonnet-4-5" },
      },
    ]),
  );
  const { stdout } = await execFileAsync(process.execPath, [
    cli, "export", "--format", "ccusage", "--agent", "cline", "--log-dir", dir,
  ]);
  const report = JSON.parse(stdout);
  assert.equal(report.daily.length, 1);
  const row = report.daily[0];
  assert.equal(row.period, "2026-11-25");
  assert.equal(row.agent, "cline");
  approx(row.totalCost, 0.0123);
  assert.deepEqual(row.modelsUsed, ["claude-sonnet-4-5"]);
  const sonnet = row.modelBreakdowns.find((b) => b.modelName === "claude-sonnet-4-5");
  approx(sonnet.cost, 0.0123);
  assert.equal(sonnet.missingPricing, undefined);
});

// --- 14. ccusage daily builder: recorded cost flows through buildReceipt ---
test("buildCcusageDaily uses recorded cost for cline entries", () => {
  const r = parseClineFile(taskFile);
  const sonnet = r.entries.filter((e) => e.model === "claude-sonnet-4-5" && e.usage.input === 1000);
  const { report } = buildCcusageDaily(sonnet);
  assert.equal(report.daily.length, 1);
  approx(report.daily[0].totalCost, 0.0123);
  assert.equal(report.totals.unpricedModels, undefined);
});

// --- 15. Non-Cline files still parse via their own parser ---
test("parseClineFile ignores non-Cline files", () => {
  const dir = mkdtempSync(join(tmpdir(), "cl-misc-"));
  const f = join(dir, "notes.jsonl");
  writeFileSync(f, '{"hello": "world"}\n');
  const r = parseClineFile(f);
  assert.equal(r.entries.length, 0);
  assert.equal(r.skippedLines, 0);
  assert.ok(existsSync(f));
  // A ui_messages.json that is not valid JSON counts 1 skipped line.
  const bad = join(dir, "ui_messages.json");
  writeFileSync(bad, "{not json");
  const rb = parseClineFile(bad);
  assert.equal(rb.entries.length, 0);
  assert.equal(rb.skippedLines, 1);
});
