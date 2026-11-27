import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const cli = join(root, "dist", "cli.js");
const fixtures = join(here, "fixtures", "opencode");
const msgDir = join(fixtures, "storage", "message", "sess-opencode-1");

const { parseOpencodeFile, parseOpencodeDir, parseOpencodeDbFile, resolveOpencodeDb, normalizeOpencodeModel, opencodeSqliteAvailable } =
  await import("../dist/parsers/opencode.js");
const { defaultOpencodeDirs, defaultOpencodeDir } = await import("../dist/parsers/index.js");
const { buildReceipt } = await import("../dist/receipt/receipt.js");
const { buildCcusageDaily } = await import("../dist/receipt/ccusage.js");

// node:sqlite ships with Node 22.5+. On older Nodes the DB path is
// skipped (JSON fallback still works); DB tests skip there.
let sqlite = null;
try {
  sqlite = await import("node:sqlite");
} catch {
  sqlite = null;
}
const sqliteAvailable = opencodeSqliteAvailable() && sqlite !== null;

const approx = (a, b, eps = 1e-9) =>
  assert.ok(a !== null && Math.abs(a - b) < eps, `expected ${b}, got ${a}`);

const msg = (n) => join(msgDir, n);

// --- 1. JSON-file parse: tokens / cache / reasoning -> output, model + provider, time.created ms ---
test("JSON message: tokens, cache, reasoning as output, model+provider, ms timestamp", () => {
  const r = parseOpencodeFile(msg("msg-001.json"));
  assert.equal(r.entries.length, 1);
  assert.equal(r.skippedLines, 0);
  const e = r.entries[0];
  assert.equal(e.agent, "opencode");
  assert.equal(e.sessionId, "sess-opencode-1");
  assert.equal(e.model, "claude-sonnet-4-5"); // claude-sonnet-4.5 normalised to dashed
  assert.equal(e.timestamp, "2026-11-25T10:00:00.000Z");
  assert.equal(e.timestampMs, 1795600800000);
  assert.deepEqual(e.usage, { input: 1000, output: 600, cacheWrite: 300, cacheRead: 2000 });
  assert.equal(e.recordedCostUsd, 0.0123);
});

// --- 2. Model-name normalisation ---
test("model normalisation: dotted Claude versions, gemini/kimi aliases", () => {
  assert.equal(normalizeOpencodeModel("claude-sonnet-4.5"), "claude-sonnet-4-5");
  assert.equal(normalizeOpencodeModel("claude-opus-4.1"), "claude-opus-4-1");
  assert.equal(normalizeOpencodeModel("claude-haiku-4.5"), "claude-haiku-4-5");
  assert.equal(normalizeOpencodeModel("gemini-3-pro-high"), "gemini-3-pro-preview");
  assert.equal(normalizeOpencodeModel("k2p6"), "kimi-k2.6");
  assert.equal(normalizeOpencodeModel("gpt-5-codex"), "gpt-5-codex"); // untouched

  const k2 = parseOpencodeFile(msg("msg-007.json"));
  assert.equal(k2.entries[0].model, "kimi-k2.6");
  const gemini = parseOpencodeFile(msg("msg-010.json"));
  assert.equal(gemini.entries[0].model, "gemini-3-pro-preview");
  const opus = parseOpencodeFile(msg("msg-009.json"));
  assert.equal(opus.entries[0].model, "claude-opus-4-5"); // nested modelID variant
});

// --- 3. Whole fixture dir: 6 entries, 3 skipped, claude-agent silent ---
test("parseOpencodeDir on the fixture tree", () => {
  const r = parseOpencodeDir(fixtures);
  assert.equal(r.entries.length, 6);
  assert.equal(r.skippedLines, 3); // msg-004 no provider, msg-005 no time, msg-006 all-zero
  assert.deepEqual(
    r.entries.map((e) => e.model).sort(),
    ["claude-haiku-4-1", "claude-opus-4-5", "claude-sonnet-4-5", "gemini-3-pro-preview", "kimi-k2.6", "some-future-model-9"],
  );
  // claude-agent rows are a deliberate exclusion, not malformed: the
  // 999-token msg-008 never appears.
  assert.equal(r.entries.some((e) => e.usage.input === 999), false);
});

// --- 4. Rejection rules on single files ---
test("single-file rejections: missing provider, missing time, all-zero tokens, claude-agent", () => {
  assert.equal(parseOpencodeFile(msg("msg-004.json")).entries.length, 0);
  assert.equal(parseOpencodeFile(msg("msg-004.json")).skippedLines, 1);
  assert.equal(parseOpencodeFile(msg("msg-005.json")).entries.length, 0);
  assert.equal(parseOpencodeFile(msg("msg-006.json")).entries.length, 0);
  // claude-agent: skipped silently, not counted as malformed.
  const ca = parseOpencodeFile(msg("msg-008.json"));
  assert.equal(ca.entries.length, 0);
  assert.equal(ca.skippedLines, 0);
});

// --- 5. Data-dir resolution ---
test("defaultOpencodeDirs honours OPENCODE_DATA_DIR / XDG_DATA_HOME / home fallback", () => {
  const savedOpen = process.env.OPENCODE_DATA_DIR;
  const savedXdg = process.env.XDG_DATA_HOME;
  try {
    process.env.OPENCODE_DATA_DIR = ["/tmp/oc-a", "/tmp/oc-b"].join(delimiter);
    assert.deepEqual(defaultOpencodeDirs(), ["/tmp/oc-a", "/tmp/oc-b"]);
    assert.equal(defaultOpencodeDir(), "/tmp/oc-a");
    delete process.env.OPENCODE_DATA_DIR;
    process.env.XDG_DATA_HOME = "/tmp/xdg";
    assert.deepEqual(defaultOpencodeDirs(), ["/tmp/xdg/opencode"]);
    delete process.env.XDG_DATA_HOME;
    assert.ok(defaultOpencodeDir().endsWith(".local/share/opencode"));
  } finally {
    if (savedOpen === undefined) delete process.env.OPENCODE_DATA_DIR;
    else process.env.OPENCODE_DATA_DIR = savedOpen;
    if (savedXdg === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = savedXdg;
  }
});

// --- 6. DB file resolution: opencode.db wins, else first channel DB alphabetically ---
test("resolveOpencodeDb prefers opencode.db, else first opencode-<channel>.db", { skip: !sqliteAvailable }, () => {
  const dir = mkdtempSync(join(tmpdir(), "oc-resolve-"));
  writeFileSync(join(dir, "opencode-beta.db"), "");
  writeFileSync(join(dir, "opencode-alpha.db"), "");
  assert.equal(resolveOpencodeDb(dir), join(dir, "opencode-alpha.db"));
  writeFileSync(join(dir, "opencode.db"), "");
  assert.equal(resolveOpencodeDb(dir), join(dir, "opencode.db"));
  assert.equal(resolveOpencodeDb(join(dir, "nope")), undefined);
});

/** Build a synthetic opencode.db in a temp dir. Returns the dir. */
function buildTestDb() {
  const dir = mkdtempSync(join(tmpdir(), "oc-db-"));
  const db = new sqlite.DatabaseSync(join(dir, "opencode.db"));
  db.exec(
    "CREATE TABLE session_message (id TEXT, session_id TEXT, type TEXT, data TEXT, time_created INTEGER, seq INTEGER)",
  );
  const insert = db.prepare(
    "INSERT INTO session_message (id, session_id, type, data, time_created, seq) VALUES (?, ?, ?, ?, ?, ?)",
  );
  const row = (id, sessionId, type, data, timeCreated, seq) =>
    insert.run(id, sessionId, type, JSON.stringify(data), timeCreated, seq);
  // Assistant, recorded cost, nested model id with dotted version.
  row("msg-db-001", "sess-db-1", "assistant", {
    id: "msg-db-001", sessionID: "sess-db-1",
    model: { id: "claude-sonnet-4.5", providerID: "anthropic" },
    tokens: { input: 2000, output: 1000, cache: { read: 500, write: 100 } },
    time: { created: 1795600800000 }, cost: 0.05,
  }, 1795600800000, 1);
  // Completed compaction counts (no time.created: falls back to time_created).
  row("msg-db-002", "sess-db-1", "compaction", {
    id: "msg-db-002", sessionID: "sess-db-1", status: "completed",
    model: { id: "claude-haiku-4-1", providerID: "anthropic" },
    tokens: { input: 5000, output: 1000 }, cost: 0,
  }, 1795604400000, 2);
  // Failed compaction: skipped (billed usage with no model).
  row("msg-db-003", "sess-db-1", "compaction", {
    id: "msg-db-003", status: "failed",
    tokens: { input: 9999, output: 9999 }, time: { created: 1795600800000 }, cost: 0.5,
  }, 1795600800000, 3);
  // User row: no billable usage, skipped silently.
  row("msg-db-004", "sess-db-1", "user", {
    id: "msg-db-004", tokens: { input: 9999, output: 9999 }, time: { created: 1795600800000 },
  }, 1795600800000, 4);
  // claude-agent: skipped silently (would double-count Claude Code logs).
  row("msg-db-005", "sess-db-1", "assistant", {
    id: "msg-db-005", modelID: "claude-sonnet-4-5", providerID: "claude-agent",
    tokens: { input: 9999, output: 9999 }, time: { created: 1795600800000 }, cost: 0.5,
  }, 1795600800000, 5);
  // Missing timestamp (no time.created, time_created 0): skipped.
  row("msg-db-006", "sess-db-1", "assistant", {
    id: "msg-db-006", modelID: "claude-sonnet-4-5", providerID: "anthropic",
    tokens: { input: 100, output: 100 }, cost: 0.01,
  }, 0, 6);
  // Same message id as the JSON fixture msg-001 (different tokens):
  // DB rows win the dedup.
  row("msg-001", "sess-opencode-1", "assistant", {
    id: "msg-001", sessionID: "sess-opencode-1",
    model: { id: "claude-sonnet-4.5", providerID: "anthropic" },
    tokens: { input: 7777, output: 111 }, time: { created: 1795600800000 }, cost: 0.077,
  }, 1795600800000, 7);
  // Missing model: skipped.
  row("msg-db-008", "sess-db-1", "assistant", {
    id: "msg-db-008", tokens: { input: 100, output: 100 }, time: { created: 1795600800000 },
  }, 1795600800000, 8);
  // All-zero tokens, no positive cost: skipped.
  row("msg-db-009", "sess-db-1", "assistant", {
    id: "msg-db-009", modelID: "claude-sonnet-4-5", providerID: "anthropic",
    tokens: { input: 0, output: 0 }, time: { created: 1795600800000 }, cost: 0,
  }, 1795600800000, 9);
  // cost 0 falls back to the price table (claude-sonnet-4-5: $3/$15).
  row("msg-db-010", "sess-db-1", "assistant", {
    id: "msg-db-010", modelID: "claude-sonnet-4-5", providerID: "anthropic",
    tokens: { input: 1000000, output: 0 }, time: { created: 1795600800000 }, cost: 0,
  }, 1795600800000, 10);
  db.close();
  return dir;
}

// --- 7. SQLite parse: types, compaction status, claude-agent, rejections ---
test("SQLite parse: assistant + completed compaction counted, rest skipped", { skip: !sqliteAvailable }, () => {
  const dir = buildTestDb();
  const r = parseOpencodeDbFile(join(dir, "opencode.db"));
  assert.equal(r.entries.length, 4); // db-001, db-002, msg-001, db-010
  assert.equal(r.skippedLines, 3); // db-006 no time, db-008 no model, db-009 all-zero
  const byId = new Map(r.entries.map((e) => [e.usage.input + ":" + (e.model ?? ""), e]));
  const a = r.entries.find((e) => e.usage.input === 2000);
  assert.equal(a.model, "claude-sonnet-4-5");
  assert.equal(a.recordedCostUsd, 0.05);
  assert.equal(a.usage.cacheRead, 500);
  assert.equal(a.usage.cacheWrite, 100);
  const compaction = r.entries.find((e) => e.usage.input === 5000);
  assert.equal(compaction.model, "claude-haiku-4-1");
  assert.equal(compaction.timestamp, "2026-11-25T11:00:00.000Z"); // fell back to time_created
  assert.equal(compaction.recordedCostUsd, undefined); // cost 0 is not a real $0
  const tablePriced = r.entries.find((e) => e.usage.input === 1000000);
  assert.equal(tablePriced.recordedCostUsd, undefined);
  assert.equal(r.entries.some((e) => e.usage.input === 9999), false);
  assert.equal(byId.size, 4);
});

// --- 8. DB-wins dedup over the JSON fallback ---
test("DB rows win dedup over a JSON file with the same message id", { skip: !sqliteAvailable }, () => {
  const dir = buildTestDb();
  const jsonDir = join(dir, "storage", "message", "sess-opencode-1");
  mkdirSync(jsonDir, { recursive: true });
  copyFileSync(msg("msg-001.json"), join(jsonDir, "msg-001.json"));
  const r = parseOpencodeDir(dir);
  // 4 DB entries; the JSON copy of msg-001 is dropped, not double-counted.
  assert.equal(r.entries.length, 4);
  assert.equal(r.entries.filter((e) => e.usage.input === 1000).length, 0); // JSON copy's tokens
  assert.equal(r.entries.filter((e) => e.usage.input === 7777).length, 1); // DB row's tokens
});

// --- 9. Receipt: recorded cost used as-is, cost 0 falls back to the table ---
test("buildReceipt uses recorded cost, falls back to the table on cost 0", () => {
  const r = parseOpencodeDir(fixtures);
  const receipt = buildReceipt(r.entries);
  assert.equal(receipt.agent, "opencode");
  assert.equal(receipt.recordedCost, true);
  // msg-001 0.0123 + msg-007 0.0004 + msg-009 0.001 + msg-010 0.002 (recorded)
  // + msg-002 table (100000*$1 + 50000*$5)/1e6 = 0.35 (cost 0)
  // + msg-003 unknown model -> null total.
  assert.equal(receipt.costUsd, null); // msg-003 has no price
  assert.equal(receipt.unknownPriceModels.includes("some-future-model-9"), true);
  const sonnet = receipt.costByModel["claude-sonnet-4-5"];
  approx(sonnet.costUsd, 0.0123);
  const haiku = receipt.costByModel["claude-haiku-4-1"];
  approx(haiku.costUsd, 0.35);

  // Without the unknown model, the total is the recorded sum + table fallback.
  const priced = r.entries.filter((e) => e.model !== "some-future-model-9");
  const receipt2 = buildReceipt(priced);
  approx(receipt2.costUsd, 0.0123 + 0.0004 + 0.001 + 0.002 + 0.35);
  assert.equal(receipt2.recordedCost, true);
});

// --- 10. Unknown model, tokens-only ---
test("unknown model is tokens-only, no recorded cost flag without a recorded cost", () => {
  const r = parseOpencodeFile(msg("msg-003.json"));
  const receipt = buildReceipt(r.entries);
  assert.equal(receipt.costUsd, null);
  assert.equal(receipt.recordedCost, false);
  assert.equal(receipt.usage.input, 100);
});

// --- 11. DB file present but node:sqlite unavailable -> 1 skipped line ---
test("DB unreadable without node:sqlite counts 1 skipped line", { skip: sqliteAvailable }, () => {
  const dir = mkdtempSync(join(tmpdir(), "oc-nosqlite-"));
  writeFileSync(join(dir, "opencode.db"), "not a real database");
  const r = parseOpencodeDir(dir);
  assert.equal(r.entries.length, 0);
  assert.equal(r.skippedLines, 1);
});

// --- 12. CLI end-to-end: daily --agent opencode --log-dir ---
test("CLI daily --agent opencode --log-dir reads the JSON fixtures", async () => {
  const dir = mkdtempSync(join(tmpdir(), "oc-cli-"));
  const jsonDir = join(dir, "storage", "message", "sess-opencode-1");
  mkdirSync(jsonDir, { recursive: true });
  copyFileSync(msg("msg-001.json"), join(jsonDir, "msg-001.json"));
  copyFileSync(msg("msg-002.json"), join(jsonDir, "msg-002.json"));
  const outDir = join(dir, "out");
  const { stdout } = await execFileAsync(process.execPath, [
    cli, "daily", "--date", "2026-11-25", "--agent", "opencode", "--log-dir", dir, "--out", outDir,
  ]);
  assert.match(stdout, /Agent:\s+opencode/);
  assert.match(stdout, /\$0\.3623/); // 0.0123 recorded + 0.35 table fallback
  assert.match(stdout, /provider-reported costs/);
  const receipt = JSON.parse(readFileSync(join(outDir, "receipt.json"), "utf8"));
  assert.equal(receipt.recordedCost, true);
  approx(receipt.costUsd, 0.3623);
  assert.equal(receipt.entryCount, 2);
});

// --- 13. CLI end-to-end: export --format ccusage includes opencode rows at recorded cost ---
test("CLI export --format ccusage includes opencode rows with recorded cost", async () => {
  const dir = mkdtempSync(join(tmpdir(), "oc-export-"));
  const jsonDir = join(dir, "storage", "message", "sess-opencode-1");
  mkdirSync(jsonDir, { recursive: true });
  copyFileSync(msg("msg-001.json"), join(jsonDir, "msg-001.json"));
  copyFileSync(msg("msg-002.json"), join(jsonDir, "msg-002.json"));
  const { stdout } = await execFileAsync(process.execPath, [
    cli, "export", "--format", "ccusage", "--agent", "opencode", "--log-dir", dir,
  ]);
  const report = JSON.parse(stdout);
  assert.equal(report.daily.length, 1);
  const row = report.daily[0];
  assert.equal(row.period, "2026-11-25");
  assert.equal(row.agent, "opencode");
  approx(row.totalCost, 0.3623);
  assert.deepEqual(row.modelsUsed, ["claude-haiku-4-1", "claude-sonnet-4-5"]);
  const sonnet = row.modelBreakdowns.find((b) => b.modelName === "claude-sonnet-4-5");
  approx(sonnet.cost, 0.0123);
  assert.equal(sonnet.missingPricing, undefined);
});

// --- 14. ccusage daily builder: recorded cost flows through buildReceipt ---
test("buildCcusageDaily uses recorded cost for opencode entries", () => {
  const r = parseOpencodeFile(msg("msg-001.json"));
  const { report } = buildCcusageDaily(r.entries);
  assert.equal(report.daily.length, 1);
  approx(report.daily[0].totalCost, 0.0123);
  assert.equal(report.totals.unpricedModels, undefined);
});

// --- 15. Non-OpenCode .json files still parse via their own parser ---
test("parseOpencodeFile ignores non-OpenCode files", () => {
  const dir = mkdtempSync(join(tmpdir(), "oc-misc-"));
  const f = join(dir, "notes.jsonl");
  writeFileSync(f, '{"hello": "world"}\n');
  const r = parseOpencodeFile(f);
  assert.equal(r.entries.length, 0);
  assert.equal(r.skippedLines, 0);
  assert.ok(existsSync(f));
});
