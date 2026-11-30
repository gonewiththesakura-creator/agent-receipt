import test from "node:test";
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, existsSync, writeFileSync } from "node:fs";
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
const { parseCodexFile } = await import("../dist/parsers/codex.js");
const { parseGeminiFile } = await import("../dist/parsers/gemini.js");
const { parseCursorFile } = await import("../dist/parsers/cursor.js");
const { buildReceipt } = await import("../dist/receipt/receipt.js");
const { forecastResume } = await import("../dist/receipt/forecast.js");
const { findModelSwitches } = await import("../dist/receipt/check.js");
const { explainReceipt, verifyExplanation, explainWithLlm } = await import("../dist/explain/index.js");
const { renderStatusline, renderStatuslineFromSession, compactTokens } = await import("../dist/receipt/statusline.js");
const { priceFor, costOf, PRICE_TABLE_VERSION, PRICE_TABLE_MAX_AGE_DAYS, priceTableAgeDays, priceTableStalenessWarning } = await import("../dist/pricing/prices.js");
const { buildWeeklyReport, weeklyWindow, topDriverOf } = await import("../dist/receipt/weekly.js");
const { renderWeeklyText, renderWeeklyMarkdown, renderReceiptText, renderReceiptMarkdown, renderForecastText } = await import("../dist/receipt/render.js");
const { compareReceipts, renderComparisonText } = await import("../dist/receipt/compare.js");

const approx = (a, b, eps = 1e-9) =>
  assert.ok(a !== null && Math.abs(a - b) < eps, `expected ${b}, got ${a}`);

// --- 1. Cache-rewrite receipt (synthetic fixture, hand-computed) ---
// Sonnet $3 in / $3.75 cache-write / $0.30 cache-read / $15 out per 1M.
// Opus   $15 in / $18.75 cache-write / $1.50 cache-read / $75 out per 1M.
// msg1: (10000*3 + 50000*3.75 + 2000*15)/1e6 = 0.2475
// msg2: (1000*3 + 50000*0.30 + 500*15)/1e6   = 0.0255
// msg3: (500*3 + 50000*3.75 + 300*15)/1e6    = 0.1935  (resume rewrite)
// msg4: (2000*15 + 50000*1.50 + 1000*75)/1e6 = 0.1800  (opus)
// msg5: (1000*15 + 10000*1.50 + 500*75)/1e6  = 0.0675  (opus subagent)
// total = 0.7140
test("cache-rewrite receipt totals and breakdown", () => {
  const r = parseClaudeFile(join(fixtures, "claude-session.jsonl"));
  assert.equal(r.entries.length, 5);
  assert.equal(r.skippedLines, 1); // one malformed line; the summary line is ignored, not counted
  const receipt = buildReceipt(r.entries, { skippedLines: r.skippedLines });
  approx(receipt.costUsd, 0.714);
  assert.equal(receipt.usage.cacheWrite, 100000);
  assert.equal(receipt.usage.cacheRead, 110000);
  // Only the post-gap rewrite counts (msg3); the first message's cache creation is not a rewrite.
  assert.equal(receipt.cacheRewriteCount, 1);
  assert.equal(receipt.cacheRewriteTokens, 50000);
  approx(receipt.cacheRewriteCostUsd, 0.1875);
  assert.equal(receipt.resumeCount, 1);
  approx(receipt.resumeCostUsd, 0.1875);
  approx(receipt.subagentCostUsd, 0.0675);
  assert.equal(receipt.modelSwitches.length, 1);
  assert.equal(receipt.modelSwitches[0].fromModel, "claude-sonnet-4-5");
  assert.equal(receipt.modelSwitches[0].toModel, "claude-opus-4-1");
  approx(receipt.modelSwitches[0].segmentCostUsd, 0.2475);
  assert.equal(receipt.modelSwitches[0].segmentTokens, 64500);
  // Why-expensive lines: cache rewrite is 26% of the receipt; the switch segment is 35%.
  assert.ok(receipt.whyExpensive.length >= 2);
  assert.match(receipt.whyExpensive.join(" "), /cache rewrite/i);
  assert.match(receipt.whyExpensive.join(" "), /Model switch/i);
});

// --- 2. Codex parser: best-effort shapes, unknown model -> tokens only ---
test("codex parser handles its shapes and unknown prices honestly", () => {
  const r = parseCodexFile(join(fixtures, "codex-session.jsonl"));
  assert.equal(r.entries.length, 4);
  assert.equal(r.skippedLines, 1); // the non-JSON line
  const receipt = buildReceipt(r.entries, { skippedLines: r.skippedLines });
  assert.equal(receipt.costUsd, null); // unknown model makes the dollar total unknown
  assert.deepEqual(receipt.unknownPriceModels, ["some-unknown-model-xyz"]);
  assert.equal(
    receipt.usage.input + receipt.usage.output + receipt.usage.cacheRead + receipt.usage.cacheWrite,
    50950,
  );
});

// --- 2b. Gemini parser: session files, cached tokens split out, priced ---
// Fixture math (per 1M tokens: 2.5 Pro $1.25 in / $0.125 cached / $10 out;
// 3.8 Flash $0.75 in / $0.075 cached / $3.75 out; input already includes cached).
// msg1: fresh (50000-40000)*1.25 + 40000*0.125 + 2000*10 = 37500 / 1e6 = 0.0375
// msg2: fresh (30000-20000)*1.25 + 20000*0.125 + 1000*10 = 25000 / 1e6 = 0.025
// msg3: 8000*0.75 + 500*3.75 = 7875 / 1e6 = 0.007875. Total 0.070375.
test("gemini parser: jsonl session splits cached input and prices it", () => {
  const r = parseGeminiFile(join(fixtures, "session-2026-11-20T10-00-a1b2c3d4.jsonl"));
  assert.equal(r.entries.length, 3);
  assert.equal(r.skippedLines, 1); // the non-JSON line; the user message is not "skipped"
  assert.ok(r.entries.every((e) => e.agent === "gemini"));
  assert.equal(r.entries[0].sessionId, "session-2026-11-20T10-00-a1b2c3d4");
  assert.equal(r.entries[0].model, "gemini-2.5-pro");
  assert.equal(r.entries[2].model, "gemini-3.8-flash");
  const receipt = buildReceipt(r.entries, { skippedLines: r.skippedLines });
  assert.equal(receipt.usage.input, 28000);
  assert.equal(receipt.usage.cacheRead, 60000);
  assert.equal(receipt.usage.cacheWrite, 0); // Gemini has no per-token cache-write charge
  assert.equal(receipt.usage.output, 3500);
  approx(receipt.costUsd, 0.070375);
});

// Older single-JSON session object: { sessionId, messages: [...] }.
// msg: fresh (20000-5000)*0.30 + 5000*0.03 + 800*2.50 = 6650 / 1e6 = 0.00665.
test("gemini parser: older .json session object with a messages array", () => {
  const r = parseGeminiFile(join(fixtures, "session-2026-11-19T09-00-e5f6a7b8.json"));
  assert.equal(r.entries.length, 1);
  assert.equal(r.skippedLines, 0);
  assert.equal(r.entries[0].agent, "gemini");
  assert.equal(r.entries[0].sessionId, "gem-9");
  assert.equal(r.entries[0].model, "gemini-2.5-flash");
  assert.deepEqual(r.entries[0].usage, { input: 15000, output: 800, cacheWrite: 0, cacheRead: 5000 });
  const receipt = buildReceipt(r.entries, { skippedLines: r.skippedLines });
  approx(receipt.costUsd, 0.00665);
});

test("gemini parser: thought tokens bill as output", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-receipt-gemini-"));
  const file = join(dir, "session-2026-11-20T11-00-abcdef12.jsonl");
  writeFileSync(
    file,
    JSON.stringify({
      type: "gemini",
      timestamp: "2026-11-20T11:00:00Z",
      model: "gemini-2.5-pro",
      tokens: { input: 10000, cached: 0, output: 1000, thoughts: 500 },
    }) + "\n",
    "utf8",
  );
  const r = parseGeminiFile(file);
  assert.equal(r.entries.length, 1);
  assert.equal(r.entries[0].usage.output, 1500);
  assert.equal(r.entries[0].usage.input, 10000);
});

test("CLI daily reads a Gemini session from --log-dir", async () => {
  const { stdout } = await execFileAsync(process.execPath, [
    cli,
    "daily",
    "--date",
    "2026-11-20",
    "--log-dir",
    fixtures,
  ]);
  assert.match(stdout, /Agent:\s+gemini/);
  assert.match(stdout, /\$0\.0704/);
});

// --- 2c. Cursor hook log: the only source of Cursor token counts ---
// Cursor writes no token counts to disk, so usage comes from the hook
// log written by hooks/log-cursor-usage.mjs. The fixture has 3 usable
// turns, one malformed line, and one token-less `stop` line.
test("cursor parser: hook log lines become cursor entries", () => {
  const r = parseCursorFile(join(fixtures, "cursor-usage.jsonl"));
  assert.equal(r.entries.length, 3);
  assert.equal(r.skippedLines, 2); // malformed line + token-less stop line
  assert.ok(r.entries.every((e) => e.agent === "cursor"));
  assert.ok(r.entries.every((e) => e.subagent === false));
  assert.equal(r.entries[0].model, "claude-sonnet-4-5");
  assert.equal(r.entries[0].sessionId, "conv-1");
  assert.equal(r.entries[0].project, "my-app");
  assert.equal(r.entries[1].model, undefined); // hook payload may carry no model
  assert.equal(r.entries[2].model, "gpt-5-codex");
  assert.equal(r.entries[2].project, "other-app");
  const receipt = buildReceipt(r.entries, { skippedLines: r.skippedLines });
  assert.equal(receipt.usage.input, 14500);
  assert.equal(receipt.usage.output, 3300);
  assert.equal(receipt.usage.cacheRead, 52000);
  assert.equal(receipt.usage.cacheWrite, 1500);
});

test("cursor entries are never priced, even when the model id matches a table row", () => {
  // claude-sonnet-4-5 is $3/$15 at Anthropic list prices, but a Cursor
  // turn on it is billed through Cursor's own pool, not the vendor rate.
  assert.deepEqual(priceFor("claude-sonnet-4-5"), { input: 3, cacheWrite: 3.75, cacheRead: 0.3, output: 15 });
  assert.equal(priceFor("claude-sonnet-4-5", "cursor"), null);
  assert.equal(
    costOf("claude-sonnet-4-5", { input: 10000, cacheWrite: 0, cacheRead: 0, output: 2000 }, "cursor"),
    null,
  );
  const r = parseCursorFile(join(fixtures, "cursor-usage.jsonl"));
  const receipt = buildReceipt(r.entries);
  assert.equal(receipt.costUsd, null); // tokens only, never a guessed dollar figure
  assert.deepEqual(receipt.unknownPriceModels.sort(), ["claude-sonnet-4-5", "gpt-5-codex"]);
});

test("CLI daily reads a Cursor hook log from --log-dir", async () => {
  const { stdout } = await execFileAsync(process.execPath, [
    cli,
    "daily",
    "--date",
    "2026-11-21",
    "--log-dir",
    fixtures,
  ]);
  assert.match(stdout, /Agent:\s+cursor/);
  assert.match(stdout, /Total:\s+71,300/);
  assert.match(stdout, /unknown \(price not in table\)/);
  assert.match(stdout, /token counts only/);
});

test("cursor hook: logs token numbers only, answers {}, ignores stop events", () => {
  const home = mkdtempSync(join(tmpdir(), "agent-receipt-cursor-hook-"));
  const hook = join(root, "hooks", "log-cursor-usage.mjs");
  const logFile = join(home, ".agent-receipt", "cursor-usage.jsonl");
  // spawnSync, not execFile: execFile's `input` option never delivers
  // stdin EOF to the child in this environment (verified 2026-11-21:
  // the child hangs until timeout), while spawnSync ends stdin cleanly.
  const runHook = (payload) =>
    spawnSync(process.execPath, [hook], {
      input: typeof payload === "string" ? payload : JSON.stringify(payload),
      env: { ...process.env, HOME: home },
      encoding: "utf8",
      timeout: 10000,
    });
  // A full afterAgentResponse payload: text carries a fake secret that
  // must never reach the log file.
  const out = runHook({
    hook_event_name: "afterAgentResponse",
    conversation_id: "conv-9",
    generation_id: "gen-9",
    model: "claude-sonnet-4-5",
    workspace_roots: ["/home/u/work/my-app"],
    text: "here is the secret DO-NOT-LOG-12345",
    input_tokens: 1000,
    output_tokens: 200,
    cache_read_tokens: 5000,
    cache_write_tokens: 100,
  });
  assert.equal(out.status, 0);
  assert.equal(out.stdout, "{}");
  const logged = readFileSync(logFile, "utf8");
  assert.ok(!logged.includes("DO-NOT-LOG-12345"), "hook must never log prompt/response text");
  const line = JSON.parse(logged.trim());
  assert.equal(line.input_tokens, 1000);
  assert.equal(line.output_tokens, 200);
  assert.equal(line.cache_read_tokens, 5000);
  assert.equal(line.cache_write_tokens, 100);
  assert.equal(line.conversation_id, "conv-9");
  assert.equal(line.model, "claude-sonnet-4-5");
  assert.equal(line.project, "my-app");
  // A stop event carries no tokens: nothing new is logged.
  const out2 = runHook({
    hook_event_name: "stop",
    conversation_id: "conv-9",
    status: "completed",
    loop_count: 1,
  });
  assert.equal(out2.status, 0);
  assert.equal(out2.stdout, "{}");
  assert.equal(readFileSync(logFile, "utf8"), logged);
  // Garbage on stdin: still answers {} and exits 0, logs nothing new.
  const out3 = runHook("not json at all");
  assert.equal(out3.status, 0);
  assert.equal(out3.stdout, "{}");
  assert.equal(readFileSync(logFile, "utf8"), logged);
});

// --- 3. Resume forecast ---
test("resume forecast warns when the cache TTL has expired", () => {
  const r = parseClaudeFile(join(fixtures, "claude-session.jsonl"));
  // Last activity 12:06; "now" is 14:00 -> 114 min idle, TTL 60 min -> expired.
  const f = forecastResume(r.entries, { nowMs: Date.parse("2026-11-09T14:00:00Z") });
  assert.ok(f);
  assert.equal(f.cacheExpired, true);
  assert.equal(f.idleMinutes, 114);
  // Context = largest single-entry token total (msg1: 62,000). Last model is Opus, cache-write $18.75/1M.
  assert.equal(f.contextTokens, 62000);
  approx(f.estimatedResumeCostUsd, (62000 * 18.75) / 1_000_000);
  assert.match(f.warning ?? "", /TTL/);
});

test("resume forecast is cheap while the cache is still warm", () => {
  const r = parseClaudeFile(join(fixtures, "claude-session.jsonl"));
  // "now" is 12:30 -> 24 min idle, inside the 60 min TTL.
  const f = forecastResume(r.entries, { nowMs: Date.parse("2026-11-09T12:30:00Z") });
  assert.ok(f);
  assert.equal(f.cacheExpired, false);
  // Warm resume pays the cache-read price ($1.50/1M for Opus).
  approx(f.estimatedResumeCostUsd, (62000 * 1.5) / 1_000_000);
});

// --- 4. Model-switch report ---
test("model-switch report finds the switch and prices its segment", () => {
  const r = parseClaudeFile(join(fixtures, "claude-session.jsonl"));
  const switches = findModelSwitches(r.entries);
  assert.equal(switches.length, 1);
  assert.equal(switches[0].fromModel, "claude-sonnet-4-5");
  assert.equal(switches[0].toModel, "claude-opus-4-1");
  approx(switches[0].segmentCostUsd, 0.2475);
});

// --- 5. Malformed log lines are skipped, never fatal ---
test("malformed lines are skipped without crashing", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-receipt-malformed-"));
  const file = join(dir, "bad.jsonl");
  writeFileSync(
    file,
    [
      "not json",
      "",
      '{"type":"assistant","timestamp":"2026-11-09T10:00:00Z","sessionId":"m","message":{"model":"claude-sonnet-4-5","usage":{"input_tokens":10,"output_tokens":5}}}',
      "[1,2,3]",
      '{"message":{}}',
    ].join("\n"),
    "utf8",
  );
  const r = parseClaudeFile(file);
  assert.equal(r.entries.length, 1);
  assert.equal(r.skippedLines, 3); // non-JSON, array, and usage-less object
});

// --- 6. Cap stop: the wrapper really kills the child and writes evidence ---
test("run --cap stops the child and writes an evidence receipt", { timeout: 20000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-receipt-cap-"));
  const logFile = join(dir, "session.jsonl");
  writeFileSync(logFile, "", "utf8");
  // Each appended line costs $0.06; cap $0.10 means the 2nd line trips it.
  const started = Date.now();
  let stdout = "";
  let stderr = "";
  let code = null;
  try {
    const res = await execFileAsync(
      process.execPath,
      [
        cli,
        "run",
        "--cap",
        "0.10",
        "--log-dir",
        dir,
        "--out",
        dir,
        "--",
        process.execPath,
        join(fixtures, "append-log.mjs"),
        logFile,
      ],
      { timeout: 15000 },
    );
    stdout = res.stdout;
    stderr = res.stderr;
    code = 0;
  } catch (err) {
    stdout = err.stdout ?? "";
    stderr = err.stderr ?? "";
    code = err.code ?? null;
  }
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 12000, `cap run took ${elapsed}ms — the child was not stopped promptly`);
  assert.equal(code, 3, `expected exit code 3 (stopped by cap), got ${code}; stdout=${stdout} stderr=${stderr}`);
  assert.match(stdout, /cap_exceeded/);
  const evidencePath = join(dir, "cap-evidence.json");
  assert.ok(existsSync(evidencePath), "cap-evidence.json was not written");
  const evidence = JSON.parse(readFileSync(evidencePath, "utf8"));
  assert.equal(evidence.stopped, true);
  assert.match(evidence.reason, /cap_exceeded/);
  assert.ok(evidence.finalIncrementalCostUsd >= 0.1);
  assert.ok(existsSync(join(dir, "cap-evidence.md")), "cap-evidence.md was not written");
});

// --- 7. CLI smoke tests on fixtures ---
test("CLI receipt on a fixture file prints a receipt", async () => {
  const { stdout } = await execFileAsync(process.execPath, [
    cli,
    "receipt",
    "--file",
    join(fixtures, "claude-session.jsonl"),
  ]);
  assert.match(stdout, /agent-receipt — session cost receipt/);
  assert.match(stdout, /\$0\.7140/);
  assert.match(stdout, /cache rewrite/i);
});

test("CLI resume --forecast on a fixture file", async () => {
  const { stdout } = await execFileAsync(process.execPath, [
    cli,
    "resume",
    "--forecast",
    "--file",
    join(fixtures, "claude-session.jsonl"),
  ]);
  assert.match(stdout, /resume forecast/i);
  assert.match(stdout, /Cache TTL/);
});

test("CLI check reports the model switch", async () => {
  const { stdout } = await execFileAsync(process.execPath, [
    cli,
    "check",
    "--file",
    join(fixtures, "claude-session.jsonl"),
  ]);
  assert.match(stdout, /claude-sonnet-4-5 → claude-opus-4-1/);
});

test("CLI with no logs found reports that instead of inventing data", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-receipt-empty-"));
  const { stdout } = await execFileAsync(process.execPath, [
    cli,
    "daily",
    "--date",
    "2026-11-09",
    "--log-dir",
    dir,
  ]);
  assert.match(stdout, /No log entries found/);
});

// --- 8. 混合架构：确定性层可复现，解释层只读收据 ---
test("deterministic layer: same fixture twice gives byte-identical receipts", () => {
  const r = parseClaudeFile(join(fixtures, "claude-session.jsonl"));
  const a = buildReceipt(r.entries, { skippedLines: r.skippedLines });
  const b = buildReceipt(r.entries, { skippedLines: r.skippedLines });
  assert.equal(JSON.stringify(a), JSON.stringify(b));
});

test("explain layer: rule-based lines only use numbers from the receipt", () => {
  const r = parseClaudeFile(join(fixtures, "claude-session.jsonl"));
  const receipt = buildReceipt(r.entries, { skippedLines: r.skippedLines });
  const lines = explainReceipt(receipt);
  assert.ok(lines.length >= 1 && lines.length <= 3);
  assert.deepEqual(verifyExplanation(lines, receipt), []);
});

test("explain layer: fabricated numbers are flagged, never passed", () => {
  const r = parseClaudeFile(join(fixtures, "claude-session.jsonl"));
  const receipt = buildReceipt(r.entries, { skippedLines: r.skippedLines });
  const bad = [
    "Cache rewrites cost $9.9999 (87% of this receipt).", // 数字收据里没有
    "Subagents burned 12,345 tokens for nothing.", // token 数收据里没有
  ];
  const violations = verifyExplanation(bad, receipt);
  assert.ok(violations.some((v) => v.kind === "amount" && v.value === "$9.9999"));
  assert.ok(violations.some((v) => v.kind === "percent" && v.value === "87%"));
  assert.ok(violations.some((v) => v.kind === "tokens" && v.value === "12,345 tokens"));
});

test("explain layer: LLM adapter drops lines with numbers not in the receipt", async () => {
  const r = parseClaudeFile(join(fixtures, "claude-session.jsonl"));
  const receipt = buildReceipt(r.entries, { skippedLines: r.skippedLines });
  // 假 adapter：第一行是收据里真实的解释，第二行编了一个假数字。
  const fakeAdapter = async () =>
    `${receipt.whyExpensive[0]}\nCache rewrites cost $9.9999, a huge waste.`;
  const { lines, dropped } = await explainWithLlm(receipt, fakeAdapter);
  assert.equal(lines.length, 1);
  assert.equal(lines[0], receipt.whyExpensive[0]);
  assert.equal(dropped.length, 1);
  assert.match(dropped[0], /\$9\.9999/);
});

test("CLI explain reads a receipt JSON and prints only receipt-backed lines", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-receipt-explain-"));
  const { stdout: receiptOut } = await execFileAsync(process.execPath, [
    cli,
    "receipt",
    "--file",
    join(fixtures, "claude-session.jsonl"),
    "--out",
    dir,
  ]);
  assert.match(receiptOut, /receipt\.json/);
  const { stdout } = await execFileAsync(process.execPath, [
    cli,
    "explain",
    "--file",
    join(dir, "receipt.json"),
  ]);
  assert.match(stdout, /cache rewrite/i);
  assert.match(stdout, /\$0\.1875/);
});

// --- 9. 状态栏 statusline：严格一行，只读收据字段 ---
test("statusline compact token format", () => {
  assert.equal(compactTokens(228800), "228.8k");
  assert.equal(compactTokens(999), "999");
  assert.equal(compactTokens(1000), "1k");
  assert.equal(compactTokens(1500000), "1.5M");
});

test("statusline with dollars: one line, $0.71, rewrite and switch shown", () => {
  const r = parseClaudeFile(join(fixtures, "claude-session.jsonl"));
  const receipt = buildReceipt(r.entries, { skippedLines: r.skippedLines });
  const line = renderStatusline(receipt);
  assert.equal(line.split("\n").length, 1);
  // 总成本 $0.714 -> $0.71；重写 $0.1875 占 26%；切换后段 $0.2475 占 35%。
  assert.equal(line, "💰 $0.71 · 228.8k tokens · 26% rewrite · switch +$0.25");
});

test("statusline with unknown prices: no dollars, only tokens plus 'no $ price'", () => {
  const r = parseCodexFile(join(fixtures, "codex-session.jsonl"));
  const receipt = buildReceipt(r.entries, { skippedLines: r.skippedLines });
  assert.equal(receipt.costUsd, null);
  const line = renderStatusline(receipt);
  assert.equal(line.split("\n").length, 1);
  assert.match(line, /51k tokens · no \$ price/);
  assert.doesNotMatch(line, /\$\d/); // 没有任何美元数字
});

test("statusline --no-cost: tokens and rewrite only, no dollar signs at all", () => {
  const r = parseClaudeFile(join(fixtures, "claude-session.jsonl"));
  const receipt = buildReceipt(r.entries, { skippedLines: r.skippedLines });
  const line = renderStatusline(receipt, { noCost: true });
  assert.equal(line, "228.8k tokens · 26% rewrite");
  assert.equal(line.includes("$"), false);
});

test("statusline hides rewrite below 20%", () => {
  const r = parseClaudeFile(join(fixtures, "claude-session.jsonl"));
  const receipt = buildReceipt(r.entries, { skippedLines: r.skippedLines });
  // 重写成本改成 $0.01，只占总成本约 1%，不应出现在状态栏。
  const small = { ...receipt, cacheRewriteCostUsd: 0.01 };
  assert.doesNotMatch(renderStatusline(small), /rewrite/);
});

test("CLI statusline on a fixture file prints exactly one line with $0.71", async () => {
  const { stdout } = await execFileAsync(process.execPath, [
    cli,
    "statusline",
    "--file",
    join(fixtures, "claude-session.jsonl"),
  ]);
  const lines = stdout.trim().split("\n");
  assert.equal(lines.length, 1);
  assert.match(lines[0], /\$0\.71/);
});

test("CLI statusline with no logs prints one line and exits 0", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-receipt-statusline-empty-"));
  const { stdout } = await execFileAsync(process.execPath, [
    cli,
    "statusline",
    "--log-dir",
    dir,
  ]);
  assert.equal(stdout.trim(), "agent-receipt: no logs found");
});

// --- 9b. 状态栏 stdin 实时模式：Claude Code 发来的会话 JSON，不扫日志 ---

test("statusline stdin: full session JSON renders model, ctx, session $, 5h", () => {
  const line = renderStatuslineFromSession({
    model: { id: "claude-opus-4-5", display_name: "Opus 4.5" },
    context_window: { used_percentage: 42.4 },
    cost: { total_cost_usd: 1.234 },
    rate_limits: { five_hour: { used_percentage: 63.2 } },
  });
  assert.equal(line, "💰 $1.23 · Opus 4.5 · ctx 42% · 5h 63%");
});

test("statusline stdin: display_name missing falls back to model id; absent fields omitted", () => {
  const line = renderStatuslineFromSession({
    model: { id: "claude-sonnet-4-5" },
    context_window: { used_percentage: 7.6 },
  });
  assert.equal(line, "claude-sonnet-4-5 · ctx 8%");
});

test("statusline stdin: nothing usable returns null so the caller falls back to logs", () => {
  assert.equal(renderStatuslineFromSession({}), null);
  assert.equal(renderStatuslineFromSession({ foo: 1 }), null);
  assert.equal(renderStatuslineFromSession(null), null);
  assert.equal(renderStatuslineFromSession("not json"), null);
  assert.equal(renderStatuslineFromSession({ cost: { total_cost_usd: "1.23" } }), null);
});

test("statusline stdin --no-cost hides the dollar segment", () => {
  const line = renderStatuslineFromSession(
    {
      model: { display_name: "Opus 4.5" },
      cost: { total_cost_usd: 1.23 },
      context_window: { used_percentage: 42 },
    },
    { noCost: true },
  );
  assert.equal(line, "Opus 4.5 · ctx 42%");
});

test("CLI statusline with session JSON on stdin prints one line and never scans logs", () => {
  const input = JSON.stringify({
    model: { display_name: "Opus 4.5" },
    context_window: { used_percentage: 42 },
    cost: { total_cost_usd: 1.23 },
    rate_limits: { five_hour: { used_percentage: 63 } },
  });
  // --log-dir 指向空目录：如果实现偷偷扫了日志，这里会输出 no logs found。
  const dir = mkdtempSync(join(tmpdir(), "agent-receipt-statusline-stdin-"));
  const r = spawnSync(process.execPath, [cli, "statusline", "--log-dir", dir], {
    input,
    encoding: "utf8",
  });
  assert.equal(r.status, 0);
  assert.equal(r.stdout.trim(), "💰 $1.23 · Opus 4.5 · ctx 42% · 5h 63%");
});

test("CLI statusline with garbage on stdin falls back to the fixture log line", () => {
  const r = spawnSync(
    process.execPath,
    [cli, "statusline", "--file", join(fixtures, "claude-session.jsonl")],
    { input: "this is not json", encoding: "utf8" },
  );
  assert.equal(r.status, 0);
  assert.equal(r.stdout.trim().split("\n").length, 1);
  assert.match(r.stdout, /\$0\.71/);
});

test("CLI statusline with empty JSON object on stdin falls back to the fixture log line", () => {
  const r = spawnSync(
    process.execPath,
    [cli, "statusline", "--file", join(fixtures, "claude-session.jsonl")],
    { input: "{}", encoding: "utf8" },
  );
  assert.equal(r.status, 0);
  assert.match(r.stdout, /\$0\.71/);
});

// --- 10. 周报 weekly：窗口内按会话排最贵的 3 个，带主因 ---
// Sonnet $3 in / $3.75 cache-write / $0.30 cache-read / $15 out per 1M.
// Session A (2026-11-16): msg1 (10000*3 + 50000*3.75 + 2000*15)/1e6 = 0.2475;
//   msg2 after a 2h gap (1000*3 + 50000*3.75 + 500*15)/1e6 = 0.1980 (rewrite 0.1875).
//   Session A total 0.4455, rewrite share 42%.
// Session B (2026-11-17): (1000*3 + 100*15)/1e6 = 0.0045.
// Session C (2026-11-01): outside the 7-day window ending 2026-11-18.
function weeklyEntry(sessionId, iso, usage, subagent = false) {
  return {
    agent: "claude",
    sessionId,
    project: "proj",
    model: "claude-sonnet-4-5",
    timestamp: iso,
    timestampMs: new Date(iso).getTime(),
    usage,
    subagent,
  };
}

test("weeklyWindow: 7 days ending on the end date, inclusive", () => {
  const { startMs, endMs } = weeklyWindow("2026-11-18", 7);
  assert.equal(new Date(startMs).toISOString().slice(0, 10), "2026-11-12");
  assert.equal(new Date(endMs).toISOString().slice(0, 10), "2026-11-18");
});

test("weekly report ranks sessions by cost and names the top driver", () => {
  const entries = [
    weeklyEntry("s-A", "2026-11-16T10:00:00Z", { input: 10000, output: 2000, cacheWrite: 50000, cacheRead: 0 }),
    weeklyEntry("s-A", "2026-11-16T12:00:00Z", { input: 1000, output: 500, cacheWrite: 50000, cacheRead: 0 }),
    weeklyEntry("s-B", "2026-11-17T10:00:00Z", { input: 1000, output: 100, cacheWrite: 0, cacheRead: 0 }),
    weeklyEntry("s-C", "2026-11-01T10:00:00Z", { input: 100000, output: 10000, cacheWrite: 0, cacheRead: 0 }),
    { ...weeklyEntry("s-A", "2026-11-16T13:00:00Z", { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 }), timestamp: undefined, timestampMs: undefined },
  ];
  const w = buildWeeklyReport(entries, { endDate: "2026-11-18", days: 7 });
  assert.equal(w.startDate, "2026-11-12");
  assert.equal(w.sessionCount, 2); // s-C is outside the window
  assert.equal(w.untimestampedEntries, 1);
  approx(w.totalCostUsd, 0.45);
  assert.equal(w.topSessions.length, 2);
  assert.equal(w.topSessions[0].sessionId, "s-A");
  approx(w.topSessions[0].costUsd, 0.4455);
  assert.match(w.topSessions[0].topDriver, /cache rewrites \$0\.1875 \(42%\)/);
  assert.equal(w.topSessions[1].sessionId, "s-B");
  assert.equal(w.topSessions[1].topDriver, "spread across messages (no single driver)");
  approx(w.totalCacheRewriteCostUsd, 0.1875);
});

test("weekly report with no priced model: total null, sessions still ranked by tokens", () => {
  const entries = [
    { ...weeklyEntry("s-X", "2026-11-17T10:00:00Z", { input: 5000, output: 500, cacheWrite: 0, cacheRead: 0 }), model: "unknown-model-9" },
  ];
  const w = buildWeeklyReport(entries, { endDate: "2026-11-18", days: 7 });
  assert.equal(w.totalCostUsd, null);
  assert.equal(w.unknownCostSessions, 1);
  assert.equal(w.topSessions[0].sessionId, "s-X");
});

test("CLI weekly on fixture logs prints the top session with its driver", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-receipt-weekly-"));
  const projDir = join(dir, "proj");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(projDir, { recursive: true });
  const line = (sessionId, iso, input, output, cacheWrite) =>
    JSON.stringify({ type: "assistant", timestamp: iso, sessionId, message: { model: "claude-sonnet-4-5", usage: { input_tokens: input, output_tokens: output, cache_creation_input_tokens: cacheWrite, cache_read_input_tokens: 0 } } });
  writeFileSync(join(projDir, "s-a.jsonl"), [
    line("s-a", "2026-11-16T10:00:00Z", 10000, 2000, 50000),
    line("s-a", "2026-11-16T12:00:00Z", 1000, 500, 50000),
    "",
  ].join("\n"));
  writeFileSync(join(projDir, "s-b.jsonl"), line("s-b", "2026-11-17T10:00:00Z", 1000, 100, 0) + "\n");
  const { stdout } = await execFileAsync(process.execPath, [
    cli, "weekly", "--date", "2026-11-18", "--log-dir", dir,
  ]);
  assert.match(stdout, /weekly report \(2026-11-12 to 2026-11-18, 7 days\)/);
  assert.match(stdout, /Most expensive sessions/);
  assert.match(stdout, /1\. s-a/);
  assert.match(stdout, /cache rewrites \$0\.1875 \(42%\)/);
  assert.match(stdout, /2\. s-b/);
});

test("CLI weekly with an empty log dir reports nothing invented", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-receipt-weekly-empty-"));
  const { stdout } = await execFileAsync(process.execPath, [
    cli, "weekly", "--date", "2026-11-18", "--log-dir", dir,
  ]);
  assert.match(stdout, /No log entries found for weekly/);
});

test("CLI weekly rejects --days outside 1..90", async () => {
  await assert.rejects(
    execFileAsync(process.execPath, [cli, "weekly", "--days", "0"]),
    /--days must be an integer between 1 and 90/,
  );
});

// --- 11. 标价表：2026-11-29 对厂商定价页核实后的价格 ---
// 来源：platform.claude.com/docs/en/about-claude/pricing、
// platform.openai.com/docs/pricing 与 ai.google.dev/gemini-api/docs/pricing
// （2026-11-20 查阅）。数字按每 1M token。
test("price table version is the verified 2026-11-29 table", () => {
  assert.equal(PRICE_TABLE_VERSION, "2026-11-29");
});

test("price table: Opus 4.5-4.8 are $5/$25, not the old Opus 4.1 $15/$75", () => {
  // Regression: the old "claude-opus-4" prefix priced Opus 4.5 sessions 3x high.
  for (const model of ["claude-opus-4-5", "claude-opus-4-6", "claude-opus-4-7", "claude-opus-4-8"]) {
    assert.deepEqual(priceFor(model), { input: 5, cacheWrite: 6.25, cacheRead: 0.5, output: 25 });
  }
  // Opus 4 / 4.1 really are $15/$75 — the fix must not change them.
  assert.deepEqual(priceFor("claude-opus-4-1"), { input: 15, cacheWrite: 18.75, cacheRead: 1.5, output: 75 });
  assert.deepEqual(priceFor("claude-opus-4"), { input: 15, cacheWrite: 18.75, cacheRead: 1.5, output: 75 });
});

test("price table: Claude 5-family, Fable and Mythos are priced", () => {
  assert.deepEqual(priceFor("claude-opus-5-5"), { input: 4, cacheWrite: 5, cacheRead: 0.2, output: 20 });
  assert.deepEqual(priceFor("claude-opus-5"), { input: 5, cacheWrite: 6.25, cacheRead: 0.5, output: 25 });
  assert.deepEqual(priceFor("claude-sonnet-5-5"), { input: 2, cacheWrite: 2.5, cacheRead: 0.1, output: 10 });
  assert.deepEqual(priceFor("claude-sonnet-5"), { input: 2, cacheWrite: 2.5, cacheRead: 0.2, output: 10 });
  assert.deepEqual(priceFor("claude-fable-5-2"), { input: 8, cacheWrite: 10, cacheRead: 0.2, output: 40 });
  assert.deepEqual(priceFor("claude-fable-5-1"), { input: 10, cacheWrite: 12.5, cacheRead: 0.25, output: 50 });
  assert.deepEqual(priceFor("claude-fable-5"), { input: 10, cacheWrite: 12.5, cacheRead: 1, output: 50 });
  assert.deepEqual(priceFor("claude-mythos-5-2"), { input: 8, cacheWrite: 10, cacheRead: 0.2, output: 40 });
  assert.deepEqual(priceFor("claude-mythos-5"), { input: 10, cacheWrite: 12.5, cacheRead: 1, output: 50 });
  // Dated model ids still match by prefix.
  assert.deepEqual(priceFor("claude-opus-5-20261101"), { input: 5, cacheWrite: 6.25, cacheRead: 0.5, output: 25 });
});

test("price table: Haiku 5.5 stays unpriced (prompt-length tiered, never guessed)", () => {
  assert.equal(priceFor("claude-haiku-5-5"), null);
  assert.equal(priceFor("claude-haiku-5-5-20261101"), null);
  assert.equal(costOf("claude-haiku-5-5", { input: 1000, cacheWrite: 0, cacheRead: 0, output: 100 }), null);
  // Haiku 4.5 is still priced.
  assert.deepEqual(priceFor("claude-haiku-4-5"), { input: 1, cacheWrite: 1.25, cacheRead: 0.1, output: 5 });
});

test("price table: GPT-6 variants priced, unknown models still null", () => {
  assert.deepEqual(priceFor("gpt-6.2-astra"), { input: 8, cacheWrite: 10, cacheRead: 0.4, output: 40 });
  assert.deepEqual(priceFor("gpt-6.2-sol"), { input: 2, cacheWrite: 2.5, cacheRead: 0.1, output: 10 });
  assert.deepEqual(priceFor("gpt-6-astra"), { input: 10, cacheWrite: 12.5, cacheRead: 1, output: 50 });
  assert.deepEqual(priceFor("gpt-6.1-sol"), { input: 2, cacheWrite: 2.5, cacheRead: 0.1, output: 10 });
  assert.deepEqual(priceFor("gpt-6-cyber"), { input: 20, cacheWrite: 25, cacheRead: 2, output: 100 });
  assert.deepEqual(priceFor("gpt-6-rosalind"), { input: 10, cacheWrite: 12.5, cacheRead: 1, output: 50 });
  // The "-law" variants share their base model's price via the same prefix.
  assert.deepEqual(priceFor("gpt-6.2-astra-law"), { input: 8, cacheWrite: 10, cacheRead: 0.4, output: 40 });
  assert.equal(priceFor("some-unknown-model-xyz"), null);
});

test("price table: an Opus 4.5 session costs a third of the old (wrong) figure", () => {
  const usage = { input: 1_000_000, cacheWrite: 0, cacheRead: 0, output: 1_000_000 };
  approx(costOf("claude-opus-4-5", usage), 30); // $5 in + $25 out
  approx(costOf("claude-opus-4-1", usage), 90); // $15 in + $75 out
});

test("price table: Gemini rows priced from Google's page, flash-lite is not flash", () => {
  // Standard paid tier, per 1M tokens, verified 2026-11-29 on
  // ai.google.dev/gemini-api/docs/pricing. Cache write is 0: Gemini
  // has no per-token cache-write charge.
  assert.deepEqual(priceFor("gemini-3.1-pro-preview"), { input: 2, cacheWrite: 0, cacheRead: 0.2, output: 12 });
  assert.deepEqual(priceFor("gemini-3-flash-preview"), { input: 0.5, cacheWrite: 0, cacheRead: 0.05, output: 3 });
  assert.deepEqual(priceFor("gemini-3.8-flash"), { input: 0.75, cacheWrite: 0, cacheRead: 0.075, output: 3.75 });
  assert.deepEqual(priceFor("gemini-3.6-flash"), { input: 0.75, cacheWrite: 0, cacheRead: 0.075, output: 3.75 });
  assert.deepEqual(priceFor("gemini-3.5-flash-lite"), { input: 0.3, cacheWrite: 0, cacheRead: 0.03, output: 2.5 });
  assert.deepEqual(priceFor("gemini-2.5-pro"), { input: 1.25, cacheWrite: 0, cacheRead: 0.125, output: 10 });
  assert.deepEqual(priceFor("gemini-2.5-flash"), { input: 0.3, cacheWrite: 0, cacheRead: 0.03, output: 2.5 });
  // Order matters: flash-lite must not fall through to the flash row.
  assert.deepEqual(priceFor("gemini-2.5-flash-lite"), { input: 0.1, cacheWrite: 0, cacheRead: 0.01, output: 0.4 });
  // No generic "gemini" fallback: unlisted Gemini models stay tokens-only.
  assert.equal(priceFor("gemini-9-unknown"), null);
  // gemini-3-pro-preview has no published price on Google's pricing
  // page (the Pro line is now gemini-3.1-pro-preview), so it stays
  // tokens-only rather than guessed from the 3.1 Pro row.
  assert.equal(priceFor("gemini-3-pro-preview"), null);
  approx(costOf("gemini-2.5-pro", { input: 1_000_000, cacheWrite: 0, cacheRead: 0, output: 1_000_000 }), 11.25);
});

// --- Compare: before / after receipts ---
// Full fixture: $0.7140, 228,800 tokens, 1 cache rewrite ($0.1875).
// First two messages only: $0.2730 (0.2475 + 0.0255), 113,500 tokens, no rewrite.
test("compareReceipts diffs cost, tokens and cache rewrites, and names the driver", () => {
  const full = parseClaudeFile(join(fixtures, "claude-session.jsonl"));
  const before = buildReceipt(full.entries);
  const after = buildReceipt(full.entries.slice(0, 2));
  const c = compareReceipts(before, after, { before: "full", after: "first-two" });
  assert.equal(c.costKnown, true);
  const byLabel = Object.fromEntries(c.metrics.map((m) => [m.label, m]));
  approx(byLabel["Total cost (estimate)"].delta, -0.441);
  assert.ok(Math.abs(byLabel["Total cost (estimate)"].deltaPct - -61.8) < 0.05);
  assert.equal(byLabel["Total tokens"].delta, -115300);
  assert.equal(byLabel["Cache rewrite cost"].delta, -0.1875);
  assert.equal(byLabel["Cache rewrite tokens"].delta, -50000);
  assert.equal(byLabel["Model switches"].delta, -1);
  assert.equal(c.driver, "cache rewrites");
  assert.match(c.verdict, /cost \$0\.4410 less than before \(-61\.8%\)/);
  assert.match(c.verdict, /Biggest driver: cache rewrites/);
  const text = renderComparisonText(c);
  assert.match(text, /before \/ after comparison/i);
  assert.match(text, /Verdict: After cost/);
});

test("compareReceipts with an unknown-price receipt compares on tokens, not dollars", () => {
  const claude = buildReceipt(parseClaudeFile(join(fixtures, "claude-session.jsonl")).entries);
  const codex = buildReceipt(parseCodexFile(join(fixtures, "codex-session.jsonl")).entries);
  assert.equal(codex.costUsd, null);
  const c = compareReceipts(claude, codex, { before: "claude", after: "codex" });
  assert.equal(c.costKnown, false);
  const cost = c.metrics.find((m) => m.label === "Total cost (estimate)");
  assert.equal(cost.delta, null);
  assert.equal(c.driver, null);
  assert.match(c.verdict, /Dollar comparison unavailable/);
  assert.match(c.verdict, /tokens/);
  assert.match(renderComparisonText(c), /unknown/);
});

test("compareReceipts of a receipt with itself reports no change", () => {
  const r = buildReceipt(parseClaudeFile(join(fixtures, "claude-session.jsonl")).entries);
  const c = compareReceipts(r, r, { before: "a", after: "a" });
  assert.ok(c.metrics.every((m) => m.delta === 0));
  assert.match(c.verdict, /No cost change/);
});

test("CLI compare --before/--after reads two receipt JSON files", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-receipt-compare-"));
  const full = parseClaudeFile(join(fixtures, "claude-session.jsonl"));
  const before = buildReceipt(full.entries);
  const after = buildReceipt(full.entries.slice(0, 2));
  const beforePath = join(dir, "before.json");
  const afterPath = join(dir, "after.json");
  writeFileSync(beforePath, JSON.stringify(before), "utf8");
  writeFileSync(afterPath, JSON.stringify(after), "utf8");
  const { stdout } = await execFileAsync(process.execPath, [
    cli, "compare", "--before", beforePath, "--after", afterPath,
  ]);
  assert.match(stdout, /before \/ after comparison/i);
  assert.match(stdout, /After cost \$0\.4410 less than before/);
  assert.match(stdout, /Biggest driver: cache rewrites/);
});

test("CLI compare --before-date/--after-date builds both receipts from logs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-receipt-compare-dates-"));
  const line = (ts, input, output) =>
    JSON.stringify({ type: "assistant", timestamp: ts, sessionId: "s-cmp", message: { model: "claude-sonnet-4-5", usage: { input_tokens: input, output_tokens: output, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } }) + "\n";
  writeFileSync(join(dir, "day1.jsonl"), line("2026-11-15T10:00:00Z", 10000, 2000));
  writeFileSync(join(dir, "day2.jsonl"), line("2026-11-22T10:00:00Z", 1000, 500));
  const { stdout } = await execFileAsync(process.execPath, [
    cli, "compare",
    "--before-date", "2026-11-15", "--after-date", "2026-11-22",
    "--log-dir", dir,
  ]);
  assert.match(stdout, /Before: 2026-11-15/);
  assert.match(stdout, /After:  2026-11-22/);
  // Day 1: (10000*3 + 2000*15)/1e6 = $0.0600; day 2: (1000*3 + 500*15)/1e6 = $0.0105.
  assert.match(stdout, /After cost \$0\.0495 less than before/);
});

test("CLI compare with neither files nor dates exits 2", () => {
  const r = spawnSync(process.execPath, [cli, "compare"], { encoding: "utf8" });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /Usage: agent-receipt compare/);
});

// --- Price-table staleness warning ---
// The table is only as honest as its last verification: vendor prices
// change (Gemini Flash doubles 2027-01-01), so reports warn once the
// table is more than 30 days old. Tokens-only reports never warn.
test("priceTableAgeDays counts whole days from the version date", () => {
  assert.equal(PRICE_TABLE_MAX_AGE_DAYS, 30);
  assert.equal(priceTableAgeDays("2026-11-20", new Date("2026-11-20T12:00:00Z")), 0);
  assert.equal(priceTableAgeDays("2026-11-20", new Date("2026-12-20T00:00:00Z")), 30);
  assert.equal(priceTableAgeDays("2026-11-20", new Date("2026-12-21T00:00:00Z")), 31);
  assert.equal(priceTableAgeDays("not-a-date", new Date("2026-12-21T00:00:00Z")), 0);
});

test("priceTableStalenessWarning fires only past 30 days and only with dollar figures", () => {
  assert.equal(priceTableStalenessWarning("2026-11-20", true, new Date("2026-11-23T00:00:00Z")), null);
  assert.equal(priceTableStalenessWarning("2026-11-20", true, new Date("2026-12-20T00:00:00Z")), null);
  assert.equal(priceTableStalenessWarning("2026-11-20", false, new Date("2027-01-15T00:00:00Z")), null);
  assert.equal(priceTableStalenessWarning(undefined, true, new Date("2027-01-15T00:00:00Z")), null);
  const w = priceTableStalenessWarning("2026-11-20", true, new Date("2026-12-21T00:00:00Z"));
  assert.match(w, /price table v2026-11-20 is 31 days old/);
  assert.match(w, /check the vendor pricing page/);
});

test("renderReceiptText warns on a stale table, stays quiet when fresh", () => {
  const r = buildReceipt(parseClaudeFile(join(fixtures, "claude-session.jsonl")).entries);
  assert.notEqual(r.costUsd, null);
  const fresh = new Date("2026-11-23T00:00:00Z");
  assert.doesNotMatch(renderReceiptText(r, fresh), /days old/);
  assert.doesNotMatch(renderReceiptMarkdown(r, fresh), /days old/);
  const stale = { ...r, priceTableVersion: "2026-09-01" };
  assert.match(renderReceiptText(stale, fresh), /price table v2026-09-01 is 83 days old/);
  assert.match(renderReceiptMarkdown(stale, fresh), /price table v2026-09-01 is 83 days old/);
});

test("renderReceiptText never warns for a tokens-only receipt", () => {
  const r = buildReceipt(parseCodexFile(join(fixtures, "codex-session.jsonl")).entries);
  assert.equal(r.costUsd, null);
  const stale = { ...r, priceTableVersion: "2026-09-01" };
  assert.doesNotMatch(renderReceiptText(stale, new Date("2026-11-23T00:00:00Z")), /days old/);
});

test("renderWeeklyText warns only when the window has priced sessions", () => {
  const entries = [
    weeklyEntry("s-A", "2026-11-16T10:00:00Z", { input: 10000, output: 2000, cacheWrite: 50000, cacheRead: 0 }),
  ];
  const w = buildWeeklyReport(entries, { endDate: "2026-11-18", days: 7 });
  assert.notEqual(w.totalCostUsd, null);
  const fresh = new Date("2026-11-23T00:00:00Z");
  assert.doesNotMatch(renderWeeklyText(w, fresh), /days old/);
  assert.doesNotMatch(renderWeeklyMarkdown(w, fresh), /days old/);
  const stale = { ...w, priceTableVersion: "2026-09-01" };
  assert.match(renderWeeklyText(stale, fresh), /price table v2026-09-01 is 83 days old/);
  assert.match(renderWeeklyMarkdown(stale, fresh), /price table v2026-09-01 is 83 days old/);
  const unpriced = buildWeeklyReport(
    [{ ...weeklyEntry("s-X", "2026-11-17T10:00:00Z", { input: 5000, output: 500, cacheWrite: 0, cacheRead: 0 }), model: "unknown-model-9" }],
    { endDate: "2026-11-18", days: 7 },
  );
  assert.equal(unpriced.totalCostUsd, null);
  assert.doesNotMatch(renderWeeklyText({ ...unpriced, priceTableVersion: "2026-09-01" }, fresh), /days old/);
});

test("renderForecastText warns on a stale table when a resume cost exists", () => {
  const entries = parseClaudeFile(join(fixtures, "claude-session.jsonl")).entries;
  const f = forecastResume(entries, { nowMs: new Date("2026-11-18T12:00:00Z").getTime() });
  assert.notEqual(f.estimatedResumeCostUsd, null);
  assert.doesNotMatch(renderForecastText(f, new Date("2026-11-23T00:00:00Z")), /days old/);
  assert.match(renderForecastText(f, new Date("2027-02-01T00:00:00Z")), /price table v2026-11-29 is 64 days old/);
});

test("renderComparisonText carries through a caller-supplied staleness warning", () => {
  const full = parseClaudeFile(join(fixtures, "claude-session.jsonl"));
  const c = compareReceipts(buildReceipt(full.entries), buildReceipt(full.entries.slice(0, 2)), { before: "full", after: "first-two" });
  assert.doesNotMatch(renderComparisonText(c), /days old/);
  assert.match(
    renderComparisonText(c, { priceTableWarning: "Warning: price table v2026-09-01 is 83 days old" }),
    /price table v2026-09-01 is 83 days old/,
  );
});

test("CLI compare --before/--after warns when the receipts' table is stale", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-receipt-compare-stale-"));
  const full = parseClaudeFile(join(fixtures, "claude-session.jsonl"));
  const before = { ...buildReceipt(full.entries), priceTableVersion: "2026-09-01" };
  const after = { ...buildReceipt(full.entries.slice(0, 2)), priceTableVersion: "2026-09-01" };
  const beforePath = join(dir, "before.json");
  const afterPath = join(dir, "after.json");
  writeFileSync(beforePath, JSON.stringify(before));
  writeFileSync(afterPath, JSON.stringify(after));
  const { stdout } = await execFileAsync(process.execPath, [
    cli, "compare", "--before", beforePath, "--after", afterPath,
  ]);
  assert.match(stdout, /price table v2026-09-01 is \d+ days old/);
});
