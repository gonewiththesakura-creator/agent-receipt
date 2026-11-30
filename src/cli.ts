#!/usr/bin/env node
/**
 * agent-receipt CLI — local-first cost receipts for AI coding agents.
 *
 * Read-only log parsing by default. The only command that stops another
 * process is `run --cap`, which the user explicitly asks for.
 * No network calls, no uploads, no API keys.
 */
import { existsSync, mkdirSync, writeFileSync, appendFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { parseClaudeFile } from "./parsers/claude.js";
import { parseCodexFile } from "./parsers/codex.js";
import { parseGeminiFile } from "./parsers/gemini.js";
import { parseCursorFile } from "./parsers/cursor.js";
import { parseManualFile } from "./parsers/manual.js";
import { parseOpencodeFile } from "./parsers/opencode.js";
import { parseClineFile } from "./parsers/cline.js";
import { discoverLogs, groupBySession, parsersForFile, parseWithOrder, defaultCursorDir, MANUAL_USAGE_FILE } from "./parsers/index.js";
import { readFileSync } from "node:fs";
import { buildReceipt } from "./receipt/receipt.js";
import type { Receipt } from "./receipt/receipt.js";
import { explainReceipt, verifyExplanation } from "./explain/index.js";
import { forecastResume } from "./receipt/forecast.js";
import { findModelSwitches } from "./receipt/check.js";
import { renderReceiptText, renderForecastText, renderWeeklyText, writeReceiptFiles, writeWeeklyFiles } from "./receipt/render.js";
import { buildWeeklyReport } from "./receipt/weekly.js";
import { compareReceipts, renderComparisonText } from "./receipt/compare.js";
import {
  buildCcusageDaily,
  buildCcusageMonthly,
  buildCcusageSession,
  type CcusageDailyReport,
  type CcusageDailyRow,
  type CcusageMonthlyReport,
  type CcusageSessionReport,
  type CcusageSessionRow,
} from "./receipt/ccusage.js";
import { priceTableStalenessWarning, PRICE_TABLE_VERSION } from "./pricing/prices.js";
import { renderStatusline, tryRenderStatuslineFromStdin } from "./receipt/statusline.js";
import { runWithCap } from "./cap/cap.js";
import type { LogEntry, ParseResult } from "./types.js";

const VERSION = "0.2.0-dev";

function usage(): string {
  return `agent-receipt ${VERSION} — a cost receipt for AI coding agents (local-first)

Usage:
  agent-receipt daily [--date YYYY-MM-DD] [--agent claude|codex|gemini|cursor|opencode|cline|all] [--log-dir DIR]
  agent-receipt monthly [--month YYYY-MM] [--agent claude|codex|gemini|cursor|opencode|cline|all] [--log-dir DIR]
  agent-receipt weekly [--date YYYY-MM-DD] [--days N] [--agent claude|codex|gemini|cursor|opencode|cline|all] [--log-dir DIR] [--out DIR]
  agent-receipt session <id> [--log-dir DIR]
  agent-receipt receipt [--file PATH] [--log-dir DIR] [--out DIR]
  agent-receipt statusline [--file PATH] [--log-dir DIR] [--agent claude|codex|gemini|cursor|opencode|cline|all] [--no-cost]
  agent-receipt explain --file receipt.json   explain a receipt (rule-based; numbers only from the receipt)
  agent-receipt compare --before receipt-a.json --after receipt-b.json
  agent-receipt compare --before-date YYYY-MM-DD --after-date YYYY-MM-DD [--agent claude|codex|gemini|cursor|opencode|cline|all] [--log-dir DIR]
  agent-receipt export --format ccusage [--section daily|monthly|session] [--since YYYY-MM-DD] [--until YYYY-MM-DD] [--agent claude|codex|gemini|cursor|opencode|cline|all] [--log-dir DIR] [--out FILE]
  agent-receipt record --model <id> --input N --output N [--cache-read N] [--cache-write N] [--source NAME] [--project NAME] [--session ID] [--cost-usd X] [--ts ISO] [--log-file PATH]
  agent-receipt check [--file PATH] [--log-dir DIR]        model-switch report
  agent-receipt resume --forecast --file PATH [--ttl-minutes N]
  agent-receipt run --cap <usd> [--quota-pct N --quota-tokens N] [--log-dir DIR] [--out DIR] -- <command...>

Notes:
  - Dollar figures are estimates at published list prices, not your invoice.
  - Subscription quota is shown in tokens / 5h-window share, never as dollars.
  - 'run --cap' polls local logs and can be one request late; see README "Honest limits".
  - 'record' appends one user-reported line to ~/.agent-receipt/manual-usage.jsonl; the figures are taken as given, never verified against a vendor. Manual entries are never priced from the price table — they carry dollars only when you state one with --cost-usd (use 0 for local / free-tier runs).
  - With no logs found, commands print that and exit 0 — they never invent data.
  - 'statusline': when Claude Code pipes session JSON on stdin, that line is shown (model, context %, this session's cost estimate, 5h limit) without scanning logs; otherwise today's latest session from local logs.
`;
}

interface Flags {
  date?: string;
  month?: string;
  days?: number;
  agent?: "claude" | "codex" | "gemini" | "cursor" | "opencode" | "cline" | "manual" | "all";
  logDir?: string;
  file?: string;
  out?: string;
  cap?: number;
  quotaPct?: number;
  quotaTokens?: number;
  ttlMinutes?: number;
  forecast?: boolean;
  noCost?: boolean;
  before?: string;
  after?: string;
  beforeDate?: string;
  afterDate?: string;
  format?: string;
  section?: string;
  since?: string;
  until?: string;
  model?: string;
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  costUsd?: number;
  source?: string;
  project?: string;
  session?: string;
  ts?: string;
  logFile?: string;
}

function parseFlags(args: string[]): { flags: Flags; rest: string[] } {
  const flags: Flags = {};
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const next = () => args[++i];
    if (a === "--date") flags.date = next();
    else if (a === "--month") flags.month = next();
    else if (a === "--days") flags.days = Number(next());
    else if (a === "--agent") flags.agent = next() as Flags["agent"];
    else if (a === "--log-dir") flags.logDir = next();
    else if (a === "--file") flags.file = next();
    else if (a === "--out") flags.out = next();
    else if (a === "--cap") flags.cap = Number(next());
    else if (a === "--quota-pct") flags.quotaPct = Number(next());
    else if (a === "--quota-tokens") flags.quotaTokens = Number(next());
    else if (a === "--ttl-minutes") flags.ttlMinutes = Number(next());
    else if (a === "--forecast") flags.forecast = true;
    else if (a === "--no-cost") flags.noCost = true;
    else if (a === "--before") flags.before = next();
    else if (a === "--after") flags.after = next();
    else if (a === "--before-date") flags.beforeDate = next();
    else if (a === "--after-date") flags.afterDate = next();
    else if (a === "--format") flags.format = next();
    else if (a === "--section") flags.section = next();
    else if (a === "--since") flags.since = next();
    else if (a === "--until") flags.until = next();
    else if (a === "--model") flags.model = next();
    else if (a === "--input") flags.input = Number(next());
    else if (a === "--output") flags.output = Number(next());
    else if (a === "--cache-read") flags.cacheRead = Number(next());
    else if (a === "--cache-write") flags.cacheWrite = Number(next());
    else if (a === "--cost-usd") flags.costUsd = Number(next());
    else if (a === "--source") flags.source = next();
    else if (a === "--project") flags.project = next();
    else if (a === "--session") flags.session = next();
    else if (a === "--ts") flags.ts = next();
    else if (a === "--log-file") flags.logFile = next();
    else if (a === "--") rest.push(...args.slice(i + 1));
    else rest.push(a);
  }
  return { flags, rest };
}

function loadEntries(flags: Flags, agentHint?: "claude" | "codex" | "gemini" | "cursor" | "opencode" | "cline"): ParseResult {
  if (flags.file) {
    // First guess: explicit hint, else a "codex" filename means Codex
    // (a Claude-shaped parser would otherwise misread Codex lines,
    // which also carry a top-level `usage` object).
    const first =
      agentHint === "codex" || (agentHint === undefined && flags.file.includes("codex"))
        ? parseCodexFile(flags.file)
        : agentHint === "gemini"
          ? parseGeminiFile(flags.file)
          : agentHint === "opencode" || (agentHint === undefined && flags.file.includes("opencode"))
            ? parseOpencodeFile(flags.file)
            : agentHint === "cline" ||
                (agentHint === undefined &&
                  (flags.file.endsWith("ui_messages.json") || flags.file.endsWith(".messages.json")))
              ? parseClineFile(flags.file)
              : agentHint === "cursor" || (agentHint === undefined && flags.file.includes("cursor-usage"))
              ? parseCursorFile(flags.file)
              : parseClaudeFile(flags.file);
    if (first.entries.length > 0) return first;
    // First guess found nothing: try the other parsers in filename
    // order, so a Gemini session passed as --file is not misread as
    // Codex (its `tokens.cached` looks like a Codex cache field).
    return parseWithOrder(flags.file, undefined, parsersForFile(flags.file));
  }
  return discoverLogs({ logDir: flags.logDir, agent: flags.agent });
}

function filterByDate(entries: LogEntry[], datePrefix: string): LogEntry[] {
  return entries.filter((e) => (e.timestamp ?? "").startsWith(datePrefix));
}

function printReceipt(entries: LogEntry[], skipped: number, flags: Flags, label: string): number {
  if (entries.length === 0) {
    console.log(`No log entries found for ${label}. Nothing to report — no data was invented.`);
    if (skipped > 0) console.log(`(${skipped} malformed line(s) were skipped.)`);
    return 0;
  }
  const receipt = buildReceipt(entries, { skippedLines: skipped });
  console.log(renderReceiptText(receipt));
  if (flags.out) {
    if (!existsSync(flags.out)) mkdirSync(flags.out, { recursive: true });
    const { mdPath, jsonPath } = writeReceiptFiles(receipt, flags.out);
    console.log(`\nReceipt written to ${mdPath} and ${jsonPath}`);
  }
  return 0;
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...restArgs] = argv;
  if (!cmd || cmd === "--help" || cmd === "-h" || cmd === "help") {
    console.log(usage());
    return 0;
  }
  if (cmd === "--version" || cmd === "-V") {
    console.log(`agent-receipt ${VERSION}`);
    return 0;
  }
  const { flags, rest } = parseFlags(restArgs);

  if (cmd === "daily") {
    const date = flags.date ?? new Date().toISOString().slice(0, 10);
    const r = loadEntries(flags);
    return printReceipt(filterByDate(r.entries, date), r.skippedLines, flags, `daily (${date})`);
  }

  if (cmd === "monthly") {
    const month = flags.month ?? new Date().toISOString().slice(0, 7);
    const r = loadEntries(flags);
    return printReceipt(filterByDate(r.entries, month), r.skippedLines, flags, `monthly (${month})`);
  }

  if (cmd === "weekly") {
    // The report a human actually reads: the 3 most expensive sessions of
    // the window, each with its main cost driver. Daily is too noisy to
    // review every morning; monthly arrives too late.
    const days = flags.days ?? 7;
    if (!Number.isInteger(days) || days < 1 || days > 90) {
      console.error("--days must be an integer between 1 and 90.");
      return 2;
    }
    const endDate = flags.date ?? new Date().toISOString().slice(0, 10);
    const r = loadEntries(flags);
    const report = buildWeeklyReport(r.entries, { endDate, days, skippedLines: r.skippedLines });
    if (report.sessionCount === 0) {
      console.log(
        `No log entries found for weekly (${report.startDate} to ${report.endDate}). Nothing to report — no data was invented.`,
      );
      if (r.skippedLines > 0) console.log(`(${r.skippedLines} malformed line(s) were skipped.)`);
      return 0;
    }
    console.log(renderWeeklyText(report));
    if (flags.out) {
      if (!existsSync(flags.out)) mkdirSync(flags.out, { recursive: true });
      const { mdPath, jsonPath } = writeWeeklyFiles(report, flags.out);
      console.log(`\nReport written to ${mdPath} and ${jsonPath}`);
    }
    return 0;
  }

  if (cmd === "session") {
    const id = rest[0];
    if (!id) {
      console.error("Usage: agent-receipt session <id> [--log-dir DIR]");
      return 2;
    }
    const r = loadEntries(flags);
    const sessions = groupBySession(r.entries);
    const entries = sessions.get(id);
    if (!entries) {
      console.log(`No session with id "${id}" found. Known sessions:`);
      for (const key of sessions.keys()) console.log(`  ${key}`);
      return 0;
    }
    return printReceipt(entries, r.skippedLines, flags, `session ${id}`);
  }

  if (cmd === "receipt") {
    const r = loadEntries(flags);
    // Latest session only, by timestamp.
    const sessions = groupBySession(r.entries);
    let latest: LogEntry[] | undefined;
    let latestMs = -1;
    for (const entries of sessions.values()) {
      const ms = entries[entries.length - 1]?.timestampMs ?? -1;
      if (ms > latestMs) {
        latestMs = ms;
        latest = entries;
      }
    }
    if (!latest) {
      console.log("No log entries found. Nothing to report — no data was invented.");
      return 0;
    }
    return printReceipt(latest, r.skippedLines, flags, "latest session");
  }

  if (cmd === "statusline") {
    // 快路：Claude Code 把会话 JSON 发到 stdin，直接渲染，不扫描日志。
    // stdin 为空 / 非 JSON / 无可用字段时回落到日志模式。
    const stdinLine = tryRenderStatuslineFromStdin({ noCost: flags.noCost });
    if (stdinLine !== null) {
      console.log(stdinLine);
      return 0;
    }
    // 状态栏只吃一行：今天最新会话的收据；--file 时取该文件里的最新会话。
    const r = loadEntries(flags);
    let entries: LogEntry[] | undefined;
    const pool = flags.file
      ? r.entries
      : filterByDate(r.entries, new Date().toISOString().slice(0, 10));
    const sessions = groupBySession(pool);
    let latestMs = -1;
    for (const es of sessions.values()) {
      const ms = es[es.length - 1]?.timestampMs ?? -1;
      if (ms > latestMs) {
        latestMs = ms;
        entries = es;
      }
    }
    if (!entries || entries.length === 0) {
      console.log("agent-receipt: no logs found");
      return 0;
    }
    const receipt = buildReceipt(entries, { skippedLines: r.skippedLines });
    console.log(renderStatusline(receipt, { noCost: flags.noCost }));
    return 0;
  }

  if (cmd === "explain") {
    // 解释层只读收据 JSON：不读日志、不算钱，只解释收据里已有的数字。
    if (!flags.file) {
      console.error("Usage: agent-receipt explain --file receipt.json");
      return 2;
    }
    let receipt;
    try {
      receipt = JSON.parse(readFileSync(flags.file, "utf8"));
    } catch {
      console.error(`Cannot read receipt JSON: ${flags.file}`);
      return 2;
    }
    if (!receipt || typeof receipt !== "object" || !receipt.usage) {
      console.error(`Not a receipt JSON file: ${flags.file}`);
      return 2;
    }
    const lines = explainReceipt(receipt);
    const violations = verifyExplanation(lines, receipt);
    lines.forEach((w, i) => console.log(`  ${i + 1}. ${w}`));
    if (violations.length > 0) {
      console.error("\nWarning: some explanation numbers could not be traced back to the receipt:");
      for (const v of violations) console.error(`  - ${v.kind} ${v.value} in: ${v.line}`);
      return 1;
    }
    return 0;
  }

  if (cmd === "compare") {
    // Before / after: did a change (model switch, token-saving plugin,
    // compacting) actually save anything? Two modes: two receipt JSON
    // files, or two dates built from local logs. Either side may be
    // tokens-only (cost unknown); the comparison still works on tokens.
    // A $ comparison is only as fresh as the older of the two receipts'
    // price tables, so the warning is judged on that older version.
    const staleCompareWarning = (before: Receipt, after: Receipt): string | null => {
      const version = [before.priceTableVersion, after.priceTableVersion]
        .filter((v): v is string => typeof v === "string")
        .sort()[0];
      return priceTableStalenessWarning(
        version,
        before.costUsd !== null && after.costUsd !== null,
      );
    };
    const loadReceiptJson = (path: string): unknown => {
      try {
        return JSON.parse(readFileSync(path, "utf8"));
      } catch {
        console.error(`Cannot read receipt JSON: ${path}`);
        return undefined;
      }
    };
    const isReceiptJson = (v: unknown): v is Parameters<typeof compareReceipts>[0] =>
      !!v &&
      typeof v === "object" &&
      "usage" in v &&
      typeof (v as { usage: unknown }).usage === "object" &&
      (v as { usage: Record<string, unknown> }).usage !== null &&
      ["input", "output", "cacheWrite", "cacheRead"].every(
        (k) => typeof (v as { usage: Record<string, unknown> }).usage[k] === "number",
      );
    if (flags.before && flags.after) {
      const b = loadReceiptJson(flags.before);
      const a = loadReceiptJson(flags.after);
      if (b === undefined || a === undefined) return 2;
      if (!isReceiptJson(b) || !isReceiptJson(a)) {
        console.error("Not a receipt JSON file: expected the receipt.json written by `receipt --out`.");
        return 2;
      }
      console.log(
        renderComparisonText(compareReceipts(b, a, { before: flags.before, after: flags.after }), {
          priceTableWarning: staleCompareWarning(b, a),
        }),
      );
      return 0;
    }
    if (flags.beforeDate && flags.afterDate) {
      const r = loadEntries(flags);
      const beforeEntries = filterByDate(r.entries, flags.beforeDate);
      const afterEntries = filterByDate(r.entries, flags.afterDate);
      if (beforeEntries.length === 0 || afterEntries.length === 0) {
        console.log(
          `No log entries found for ${beforeEntries.length === 0 ? flags.beforeDate : flags.afterDate}. Nothing to compare — no data was invented.`,
        );
        return 0;
      }
      const beforeReceipt = buildReceipt(beforeEntries, { skippedLines: r.skippedLines });
      const afterReceipt = buildReceipt(afterEntries, { skippedLines: r.skippedLines });
      console.log(
        renderComparisonText(
          compareReceipts(beforeReceipt, afterReceipt, {
            before: flags.beforeDate,
            after: flags.afterDate,
          }),
          { priceTableWarning: staleCompareWarning(beforeReceipt, afterReceipt) },
        ),
      );
      return 0;
    }
    console.error(
      "Usage: agent-receipt compare --before receipt-a.json --after receipt-b.json\n" +
        "   or: agent-receipt compare --before-date YYYY-MM-DD --after-date YYYY-MM-DD [--agent ...] [--log-dir DIR]",
    );
    return 2;
  }

  if (cmd === "export") {
    // Machine-readable export of the same local logs, in another tool's
    // shape. Stdout stays pure JSON so it can be piped (`| jq ...`);
    // notes and warnings go to stderr. Only "ccusage" is supported:
    // the daily / monthly / session --json shapes documented at
    // ccusage.com/guide/json-output. --section picks the shape
    // (default daily); each shape carries its own totals.
    if (flags.format !== "ccusage") {
      console.error(
        "Usage: agent-receipt export --format ccusage [--section daily|monthly|session] [--since YYYY-MM-DD] [--until YYYY-MM-DD] [--agent ...] [--log-dir DIR] [--out FILE]",
      );
      return 2;
    }
    const section = flags.section ?? "daily";
    if (section !== "daily" && section !== "monthly" && section !== "session") {
      console.error("--section must be daily, monthly, or session.");
      return 2;
    }
    if (flags.since && !/^\d{4}-\d{2}-\d{2}$/.test(flags.since)) {
      console.error("--since must be a YYYY-MM-DD date.");
      return 2;
    }
    if (flags.until && !/^\d{4}-\d{2}-\d{2}$/.test(flags.until)) {
      console.error("--until must be a YYYY-MM-DD date.");
      return 2;
    }
    const r = loadEntries(flags);
    const range = { since: flags.since, until: flags.until };
    let report: CcusageDailyReport | CcusageMonthlyReport | CcusageSessionReport;
    let rows: (CcusageDailyRow | CcusageSessionRow)[];
    let rowLabel: string;
    let note: string | null = null;
    if (section === "monthly") {
      const b = buildCcusageMonthly(r.entries, range);
      report = b.report;
      rows = b.report.monthly;
      rowLabel = "month(s)";
      if (b.undatedEntries > 0) {
        note = `Note: ${b.undatedEntries} entr${b.undatedEntries === 1 ? "y has" : "ies have"} no timestamp and were not exported.`;
      }
    } else if (section === "session") {
      const b = buildCcusageSession(r.entries, range);
      report = b.report;
      rows = b.report.session;
      rowLabel = "session(s)";
      if (b.unassignedEntries > 0) {
        note = `Note: ${b.unassignedEntries} entr${b.unassignedEntries === 1 ? "y has" : "ies have"} no session id and were not exported.`;
      }
    } else {
      const b = buildCcusageDaily(r.entries, range);
      report = b.report;
      rows = b.report.daily;
      rowLabel = "day(s)";
      if (b.undatedEntries > 0) {
        note = `Note: ${b.undatedEntries} entr${b.undatedEntries === 1 ? "y has" : "ies have"} no timestamp and were not exported.`;
      }
    }
    if (rows.length === 0) {
      console.log("No log entries found for this export. Nothing to report — no data was invented.");
      if (r.skippedLines > 0) console.log(`(${r.skippedLines} malformed line(s) were skipped.)`);
      return 0;
    }
    const json = JSON.stringify(report, null, 2);
    if (flags.out) {
      writeFileSync(flags.out, json + "\n");
      console.log(`ccusage ${section} export written to ${flags.out} (${rows.length} ${rowLabel}).`);
    } else {
      console.log(json);
    }
    // Notes on stderr: stdout must stay pipeable JSON.
    if (note) console.error(note);
    const staleness = priceTableStalenessWarning(PRICE_TABLE_VERSION, report.totals.totalCost > 0);
    if (staleness) console.error(staleness);
    return 0;
  }

  if (cmd === "record") {
    // Manual usage record — the only command that writes a log. It
    // appends one line to ~/.agent-receipt/manual-usage.jsonl (or
    // --log-file, used by tests), in the shape parseManualFile reads.
    // The figures are user-reported and taken as given; nothing here
    // verifies them against a vendor, and a manual entry is never
    // priced from the price table.
    const fail = (msg: string): number => {
      console.error(msg);
      return 2;
    };
    const isNonNegInt = (v: number | undefined): v is number =>
      typeof v === "number" && Number.isInteger(v) && v >= 0;
    if (!flags.model) {
      return fail(
        "record requires --model <id>, e.g. agent-receipt record --model inkling-2-mini --input 12000 --output 3400 --source ollama --cost-usd 0",
      );
    }
    const input = flags.input ?? 0;
    const output = flags.output ?? 0;
    const cacheRead = flags.cacheRead ?? 0;
    const cacheWrite = flags.cacheWrite ?? 0;
    if (!isNonNegInt(input) || !isNonNegInt(output) || !isNonNegInt(cacheRead) || !isNonNegInt(cacheWrite)) {
      return fail("--input, --output, --cache-read and --cache-write must be non-negative integers.");
    }
    if (input + output + cacheRead + cacheWrite === 0) {
      return fail(
        "record needs at least one token: pass --input and/or --output (and optionally --cache-read / --cache-write).",
      );
    }
    if (
      flags.costUsd !== undefined &&
      !(typeof flags.costUsd === "number" && Number.isFinite(flags.costUsd) && flags.costUsd >= 0)
    ) {
      return fail("--cost-usd must be a non-negative number (use 0 for local / free-tier runs).");
    }
    let ts = new Date().toISOString();
    if (flags.ts) {
      const ms = Date.parse(flags.ts);
      if (!Number.isFinite(ms)) return fail(`--ts must be an ISO timestamp, got ${JSON.stringify(flags.ts)}.`);
      ts = new Date(ms).toISOString();
    }
    const line: Record<string, unknown> = {
      ts,
      ...(flags.session ? { session_id: flags.session } : {}),
      model: flags.model,
      ...(flags.project ? { project: flags.project } : {}),
      ...(flags.source ? { source: flags.source } : {}),
      input_tokens: input,
      output_tokens: output,
      ...(cacheRead > 0 ? { cache_read_tokens: cacheRead } : {}),
      ...(cacheWrite > 0 ? { cache_write_tokens: cacheWrite } : {}),
      ...(flags.costUsd !== undefined ? { cost_usd: flags.costUsd } : {}),
    };
    const logFile = flags.logFile ?? join(defaultCursorDir(), MANUAL_USAGE_FILE);
    try {
      const dir = dirname(logFile);
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      appendFileSync(logFile, JSON.stringify(line) + "\n");
    } catch (e) {
      console.error(`Cannot write manual usage log ${logFile}: ${e instanceof Error ? e.message : String(e)}`);
      return 1;
    }
    // Round-trip check: the line just written must parse back as one
    // manual entry, so a schema drift fails loudly here instead of
    // silently vanishing from the next daily receipt.
    const check = parseManualFile(logFile);
    if (check.entries.length === 0) {
      console.error(`Recorded line could not be read back from ${logFile}; the file may be malformed.`);
      return 1;
    }
    const total = input + output + cacheRead + cacheWrite;
    console.log(
      `Recorded: ${flags.model} — ${total.toLocaleString()} tokens (${input.toLocaleString()} in / ${output.toLocaleString()} out` +
        `${cacheRead > 0 ? ` / ${cacheRead.toLocaleString()} cache read` : ""}` +
        `${cacheWrite > 0 ? ` / ${cacheWrite.toLocaleString()} cache write` : ""})` +
        ` — ${flags.costUsd !== undefined ? `$${flags.costUsd.toFixed(4)} (user-reported)` : "tokens only (no cost stated)"}`,
    );
    console.log(`Appended to ${logFile}; it will appear in daily / weekly / monthly / export from now on.`);
    console.log("Note: figures are user-reported and taken as given — the tool never verifies them against a vendor.");
    return 0;
  }

  if (cmd === "check") {
    const r = loadEntries(flags);
    if (r.entries.length === 0) {
      console.log("No log entries found. Nothing to report.");
      return 0;
    }
    const switches = findModelSwitches(r.entries);
    if (switches.length === 0) {
      console.log("No model switches found in these logs.");
      return 0;
    }
    console.log("Model switches found:");
    for (const sw of switches) {
      console.log(
        `  ${sw.fromModel ?? "?"} → ${sw.toModel ?? "?"} at ${sw.timestamp ?? "?"} — ` +
          `segment ${sw.segmentTokens.toLocaleString()} tokens, ` +
          `${sw.segmentCostUsd === null ? "cost unknown (price not in table)" : `$${sw.segmentCostUsd.toFixed(4)} (estimate)`}`,
      );
    }
    console.log("\nNote: this report is retrospective. agent-receipt v0.1 does not block a model switch mid-flight — see README \"Honest limits\".");
    return 0;
  }

  if (cmd === "resume") {
    if (!flags.forecast) {
      console.error("Usage: agent-receipt resume --forecast --file PATH [--ttl-minutes N]");
      return 2;
    }
    if (!flags.file) {
      console.error("resume --forecast requires --file PATH (a session .jsonl log).");
      return 2;
    }
    const r = loadEntries(flags);
    if (r.entries.length === 0) {
      console.log("No log entries found in that file. Nothing to forecast.");
      return 0;
    }
    const forecast = forecastResume(r.entries, {
      cacheTtlMs: flags.ttlMinutes ? flags.ttlMinutes * 60 * 1000 : undefined,
    });
    if (!forecast) {
      console.log("Could not build a forecast from this log.");
      return 0;
    }
    console.log(renderForecastText(forecast));
    return 0;
  }

  if (cmd === "run") {
    if (flags.cap === undefined && flags.quotaPct === undefined) {
      console.error("Usage: agent-receipt run --cap <usd> [--quota-pct N --quota-tokens N] [--log-dir DIR] -- <command...>");
      return 2;
    }
    if (rest.length === 0) {
      console.error("run requires a command after --, e.g. agent-receipt run --cap 5 -- claude");
      return 2;
    }
    const result = await runWithCap(rest, {
      capUsd: flags.cap ?? 0,
      quotaPct: flags.quotaPct,
      quotaTokens: flags.quotaTokens,
      logDir: flags.logDir,
      agent: flags.agent,
      outDir: flags.out,
    });
    if (result.stopped) {
      console.log(`\nagent-receipt stopped the command: ${result.reason}`);
      return 3;
    }
    return result.exitCode ?? 0;
  }

  console.error(`Unknown command: ${cmd}\n`);
  console.log(usage());
  return 2;
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (err) => {
    console.error(`agent-receipt failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  },
);
