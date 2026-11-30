/**
 * ccusage-compatible export — the `daily`, `monthly` and `session`
 * `--json` shapes.
 *
 * Shapes verified against the ccusage docs (ccusage.com/guide/json-output,
 * read 2026-11-24 for daily, re-read 2026-11-27 for monthly / session):
 * a period row carries agent / cacheCreationTokens / cacheReadTokens /
 * inputTokens / outputTokens / modelBreakdowns[] / modelsUsed[] /
 * period / totalCost / totalTokens, and the report ends with a `totals`
 * object. Daily and monthly rows use `period` YYYY-MM-DD / YYYY-MM,
 * `agent` is the single source (or "all" when a period mixes agents),
 * and `metadata.agents` lists the contributing sources. A session row
 * uses `period` = the session id, `agent` = the session's source, and
 * `metadata.lastActivity` = the RFC 3339 timestamp of the session's
 * last entry (omitted when the session has no timestamped entry).
 * `totalTokens` is input + output + cache creation + cache read, as in
 * ccusage.
 *
 * Unpriced models follow ccusage's own rule, not agent-receipt's null:
 * the breakdown entry costs 0 and carries `missingPricing: true`, and
 * the model name is listed in `totals.unpricedModels` (key present only
 * when non-empty). agent-receipt's own receipts keep an unknown cost as
 * null; the export translates that into ccusage's 0 + missingPricing
 * convention so the numbers stay comparable with ccusage and no dollar
 * figure is invented. A tokens-only day (e.g. Cursor, whose entries are
 * never priced) therefore exports as totalCost 0 with every model
 * flagged — the tokens are real, the dollars are honestly absent.
 *
 * Date bounds (`since` / `until`) filter dated entries before grouping,
 * the same as ccusage. Undated entries have no calendar home: daily and
 * monthly count them and leave them out; a session row does have a home
 * for them (their session id), so session export keeps an undated entry
 * in its session and only counts entries with no session id at all as
 * unassigned.
 */
import { buildReceipt, type Receipt } from "./receipt.js";
import { totalTokens, type LogEntry } from "../types.js";

export interface CcusageModelBreakdown {
  cacheCreationTokens: number;
  cacheReadTokens: number;
  cost: number;
  inputTokens: number;
  modelName: string;
  outputTokens: number;
  /** ccusage's marker for "this model had no price, so cost is 0". */
  missingPricing?: true;
}

export interface CcusageDailyRow {
  agent: string;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  inputTokens: number;
  outputTokens: number;
  metadata: { agents: string[] };
  modelBreakdowns: CcusageModelBreakdown[];
  modelsUsed: string[];
  period: string;
  totalCost: number;
  totalTokens: number;
}

export interface CcusageDailyReport {
  daily: CcusageDailyRow[];
  totals: CcusageTotals;
}

/** One row of a ccusage `session --json` report: one session, one source. */
export interface CcusageSessionRow {
  agent: string;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  inputTokens: number;
  outputTokens: number;
  /** Only when the session has a timestamped entry. */
  metadata?: { lastActivity: string };
  modelBreakdowns: CcusageModelBreakdown[];
  modelsUsed: string[];
  /** The session id. */
  period: string;
  totalCost: number;
  totalTokens: number;
}

export interface CcusageMonthlyReport {
  monthly: CcusageDailyRow[];
  totals: CcusageTotals;
}

export interface CcusageSessionReport {
  session: CcusageSessionRow[];
  totals: CcusageTotals;
}

/** The `totals` object shared by all three report shapes. */
export interface CcusageTotals {
  cacheCreationTokens: number;
  cacheReadTokens: number;
  inputTokens: number;
  outputTokens: number;
  totalCost: number;
  totalTokens: number;
  /** Present only when at least one exported model had no price. */
  unpricedModels?: string[];
}

export interface CcusageDailyBuild {
  report: CcusageDailyReport;
  /** Entries with no timestamp, which no calendar day can claim. */
  undatedEntries: number;
  /** Dates exported, ascending. */
  dates: string[];
}

const sortStrings = (xs: string[]): string[] => [...xs].sort();

/** Per-model cost split of one receipt, in ccusage's 0 + missingPricing convention. */
function buildModelBreakdowns(receipt: Receipt): CcusageModelBreakdown[] {
  return Object.keys(receipt.costByModel)
    .sort()
    .map((modelName) => {
      const byModel = receipt.costByModel[modelName];
      const breakdown: CcusageModelBreakdown = {
        cacheCreationTokens: byModel.usage.cacheWrite,
        cacheReadTokens: byModel.usage.cacheRead,
        cost: byModel.costUsd ?? 0,
        inputTokens: byModel.usage.input,
        modelName,
        outputTokens: byModel.usage.output,
      };
      if (byModel.costUsd === null) breakdown.missingPricing = true;
      return breakdown;
    });
}

/** Sum rows into a `totals` object; unpricedModels only when non-empty. */
function sumTotals(
  rows: {
    cacheCreationTokens: number;
    cacheReadTokens: number;
    inputTokens: number;
    outputTokens: number;
    totalCost: number;
    totalTokens: number;
    modelBreakdowns: CcusageModelBreakdown[];
  }[],
): CcusageTotals {
  const totals = {
    cacheCreationTokens: 0,
    cacheReadTokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalCost: 0,
    totalTokens: 0,
  };
  const unpriced = new Set<string>();
  for (const row of rows) {
    totals.cacheCreationTokens += row.cacheCreationTokens;
    totals.cacheReadTokens += row.cacheReadTokens;
    totals.inputTokens += row.inputTokens;
    totals.outputTokens += row.outputTokens;
    totals.totalCost += row.totalCost;
    totals.totalTokens += row.totalTokens;
    for (const b of row.modelBreakdowns) {
      if (b.missingPricing) unpriced.add(b.modelName);
    }
  }
  return {
    ...totals,
    ...(unpriced.size > 0 ? { unpricedModels: sortStrings([...unpriced]) } : {}),
  };
}

/** One day's receipt as a ccusage daily row. `agents` is the day's agent set. */
export function receiptToCcusageRow(
  receipt: Receipt,
  period: string,
  agents: string[],
): CcusageDailyRow {
  const sortedAgents = sortStrings(agents);
  const modelBreakdowns = buildModelBreakdowns(receipt);
  const totalCost = modelBreakdowns.reduce((sum, b) => sum + b.cost, 0);
  return {
    agent: sortedAgents.length === 1 ? sortedAgents[0] : "all",
    cacheCreationTokens: receipt.usage.cacheWrite,
    cacheReadTokens: receipt.usage.cacheRead,
    inputTokens: receipt.usage.input,
    outputTokens: receipt.usage.output,
    metadata: { agents: sortedAgents },
    modelBreakdowns,
    modelsUsed: modelBreakdowns.map((b) => b.modelName),
    period,
    totalCost,
    totalTokens: totalTokens(receipt.usage),
  };
}

/** One session's receipt as a ccusage session row. */
export function receiptToCcusageSessionRow(
  receipt: Receipt,
  sessionId: string,
  agents: string[],
  lastActivity: string | undefined,
): CcusageSessionRow {
  const sortedAgents = sortStrings(agents);
  const modelBreakdowns = buildModelBreakdowns(receipt);
  const totalCost = modelBreakdowns.reduce((sum, b) => sum + b.cost, 0);
  return {
    agent: sortedAgents.length === 1 ? sortedAgents[0] : "all",
    cacheCreationTokens: receipt.usage.cacheWrite,
    cacheReadTokens: receipt.usage.cacheRead,
    inputTokens: receipt.usage.input,
    outputTokens: receipt.usage.output,
    ...(lastActivity ? { metadata: { lastActivity } } : {}),
    modelBreakdowns,
    modelsUsed: modelBreakdowns.map((b) => b.modelName),
    period: sessionId,
    totalCost,
    totalTokens: totalTokens(receipt.usage),
  };
}

/** Dated entries inside inclusive YYYY-MM-DD bounds; undated entries pass through. */
function inDateRange(e: LogEntry, opts: { since?: string; until?: string }): boolean {
  const date = e.timestamp?.slice(0, 10);
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return true;
  if (opts.since && date < opts.since) return false;
  if (opts.until && date > opts.until) return false;
  return true;
}

/**
 * Group dated log entries by calendar day (UTC date as written in the
 * log, the same convention as the `daily` command) and emit a ccusage
 * daily report. `since` / `until` are inclusive YYYY-MM-DD bounds.
 *
 * Each day's receipt comes from buildReceipt(), so a provider-reported
 * cost (an OpenCode or Cline entry's recorded `cost`) is already in
 * the row's totalCost — the same precedence as the text receipt.
 */
export function buildCcusageDaily(
  entries: LogEntry[],
  opts: { since?: string; until?: string } = {},
): CcusageDailyBuild {
  const byDate = new Map<string, LogEntry[]>();
  let undatedEntries = 0;
  for (const e of entries) {
    const date = e.timestamp?.slice(0, 10);
    if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      undatedEntries++;
      continue;
    }
    if (opts.since && date < opts.since) continue;
    if (opts.until && date > opts.until) continue;
    const day = byDate.get(date) ?? [];
    day.push(e);
    byDate.set(date, day);
  }
  const dates = [...byDate.keys()].sort();
  const daily: CcusageDailyRow[] = dates.map((date) => {
    const dayEntries = byDate.get(date) ?? [];
    const receipt = buildReceipt(dayEntries);
    const agents = sortStrings([...new Set(dayEntries.map((e) => e.agent))]);
    return receiptToCcusageRow(receipt, date, agents);
  });
  const report: CcusageDailyReport = { daily, totals: sumTotals(daily) };
  return { report, undatedEntries, dates };
}

export interface CcusageMonthlyBuild {
  report: CcusageMonthlyReport;
  /** Entries with no timestamp, which no calendar month can claim. */
  undatedEntries: number;
  /** Months exported, ascending. */
  months: string[];
}

/**
 * Group dated log entries by calendar month (YYYY-MM from the log's UTC
 * date) and emit a ccusage monthly report — the same row shape as daily,
 * with `period` YYYY-MM. Date bounds filter dated entries first, so a
 * month row only covers the requested range; undated entries are
 * counted and left out, as in the daily build.
 */
export function buildCcusageMonthly(
  entries: LogEntry[],
  opts: { since?: string; until?: string } = {},
): CcusageMonthlyBuild {
  const byMonth = new Map<string, LogEntry[]>();
  let undatedEntries = 0;
  for (const e of entries) {
    const date = e.timestamp?.slice(0, 10);
    if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      undatedEntries++;
      continue;
    }
    if (opts.since && date < opts.since) continue;
    if (opts.until && date > opts.until) continue;
    const month = date.slice(0, 7);
    const bucket = byMonth.get(month) ?? [];
    bucket.push(e);
    byMonth.set(month, bucket);
  }
  const months = [...byMonth.keys()].sort();
  const monthly: CcusageDailyRow[] = months.map((month) => {
    const monthEntries = byMonth.get(month) ?? [];
    const receipt = buildReceipt(monthEntries);
    const agents = sortStrings([...new Set(monthEntries.map((e) => e.agent))]);
    return receiptToCcusageRow(receipt, month, agents);
  });
  const report: CcusageMonthlyReport = { monthly, totals: sumTotals(monthly) };
  return { report, undatedEntries, months };
}

export interface CcusageSessionBuild {
  report: CcusageSessionReport;
  /** Entries with no session id, which no session row can claim. */
  unassignedEntries: number;
  /** Session ids exported, in last-activity order. */
  sessions: string[];
}

/**
 * Group log entries by session id and emit a ccusage session report:
 * one row per session, `period` is the session id, `agent` names the
 * session's source, `metadata.lastActivity` is the session's latest
 * timestamp (omitted when the session has none). Rows are ordered by
 * last activity, oldest first, so the report reads chronologically;
 * sessions with no timestamp sort first, then by session id.
 *
 * Date bounds filter dated entries only: an undated entry stays in its
 * session, because a session — unlike a calendar day — is a home for
 * it. Entries with no session id at all are counted as unassigned and
 * left out, never invented into a session.
 */
export function buildCcusageSession(
  entries: LogEntry[],
  opts: { since?: string; until?: string } = {},
): CcusageSessionBuild {
  const bySession = new Map<string, LogEntry[]>();
  let unassignedEntries = 0;
  for (const e of entries) {
    if (!e.sessionId) {
      unassignedEntries++;
      continue;
    }
    if (!inDateRange(e, opts)) continue;
    const bucket = bySession.get(e.sessionId) ?? [];
    bucket.push(e);
    bySession.set(e.sessionId, bucket);
  }
  const rows = [...bySession.entries()].map(([sessionId, sessionEntries]) => {
    const receipt = buildReceipt(sessionEntries);
    const agents = sortStrings([...new Set(sessionEntries.map((e) => e.agent))]);
    const timestamps = sessionEntries
      .map((e) => e.timestamp)
      .filter((t): t is string => typeof t === "string");
    const lastActivity = timestamps.length > 0 ? sortStrings(timestamps).at(-1) : undefined;
    return {
      row: receiptToCcusageSessionRow(receipt, sessionId, agents, lastActivity),
      lastActivity: lastActivity ?? "",
    };
  });
  rows.sort((a, b) =>
    a.lastActivity === b.lastActivity
      ? a.row.period.localeCompare(b.row.period)
      : a.lastActivity.localeCompare(b.lastActivity),
  );
  const session = rows.map((r) => r.row);
  const report: CcusageSessionReport = { session, totals: sumTotals(session) };
  return { report, unassignedEntries, sessions: session.map((r) => r.period) };
}
