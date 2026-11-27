/**
 * ccusage-compatible daily export — the `daily --json` shape.
 *
 * Shape verified against the ccusage docs (ccusage.com/guide/json-output,
 * read 2026-11-24): a daily row carries agent / cacheCreationTokens /
 * cacheReadTokens / inputTokens / outputTokens / metadata.agents /
 * modelBreakdowns[] / modelsUsed[] / period (YYYY-MM-DD) / totalCost /
 * totalTokens, and the report ends with a `totals` object. `totalTokens`
 * is input + output + cache creation + cache read, as in ccusage.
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
  totals: {
    cacheCreationTokens: number;
    cacheReadTokens: number;
    inputTokens: number;
    outputTokens: number;
    totalCost: number;
    totalTokens: number;
    /** Present only when at least one exported model had no price. */
    unpricedModels?: string[];
  };
}

export interface CcusageDailyBuild {
  report: CcusageDailyReport;
  /** Entries with no timestamp, which no calendar day can claim. */
  undatedEntries: number;
  /** Dates exported, ascending. */
  dates: string[];
}

const sortStrings = (xs: string[]): string[] => [...xs].sort();

/** One day's receipt as a ccusage daily row. `agents` is the day's agent set. */
export function receiptToCcusageRow(
  receipt: Receipt,
  period: string,
  agents: string[],
): CcusageDailyRow {
  const sortedAgents = sortStrings(agents);
  const modelBreakdowns: CcusageModelBreakdown[] = Object.keys(receipt.costByModel)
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

/**
 * Group dated log entries by calendar day (UTC date as written in the
 * log, the same convention as the `daily` command) and emit a ccusage
 * daily report. `since` / `until` are inclusive YYYY-MM-DD bounds.
 *
 * Each day's receipt comes from buildReceipt(), so a provider-reported
 * cost (an OpenCode entry's recorded `cost`) is already in the row's
 * totalCost — the same precedence as the text receipt.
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
  const totals = {
    cacheCreationTokens: 0,
    cacheReadTokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalCost: 0,
    totalTokens: 0,
  };
  const unpriced = new Set<string>();
  for (const row of daily) {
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
  const report: CcusageDailyReport = {
    daily,
    totals: {
      ...totals,
      ...(unpriced.size > 0 ? { unpricedModels: sortStrings([...unpriced]) } : {}),
    },
  };
  return { report, undatedEntries, dates };
}
