import type { Receipt } from "./receipt.js";
import { totalTokens } from "../types.js";

/**
 * Before / after comparison of two receipts.
 *
 * The question it answers is the one every cost-saving change raises:
 * "did it actually save anything?" — switching models, installing a
 * token-saving plugin, compacting before pausing. Both receipts are
 * deterministic outputs of the same calculation, so the delta is a
 * comparison of two measured receipts, never a model estimate.
 *
 * A receipt whose cost is unknown (a model with no price in the table,
 * e.g. a Cursor tokens-only receipt) still compares on tokens; the
 * dollar rows then say so instead of inventing a number.
 */

export interface MetricDelta {
  label: string;
  before: number | null;
  after: number | null;
  /** after - before; null when either side is unknown. */
  delta: number | null;
  /** delta / before * 100; null when before is 0 or either side is unknown. */
  deltaPct: number | null;
  format: "tokens" | "usd" | "count";
}

export interface ReceiptComparison {
  beforeLabel: string;
  afterLabel: string;
  /** False when either receipt has an unknown dollar total. */
  costKnown: boolean;
  metrics: MetricDelta[];
  /** One plain-language line summarising the change. */
  verdict: string;
  /** The cost component whose change is largest, e.g. "cache rewrites". Null when costs are unknown or nothing changed. */
  driver: string | null;
}

function metric(
  label: string,
  before: number | null,
  after: number | null,
  format: MetricDelta["format"],
): MetricDelta {
  const delta = before === null || after === null ? null : after - before;
  const deltaPct =
    delta === null || before === null || before === 0 ? null : (delta / before) * 100;
  return { label, before, after, delta, deltaPct, format };
}

export function compareReceipts(
  before: Receipt,
  after: Receipt,
  labels: { before: string; after: string },
): ReceiptComparison {
  const costKnown = before.costUsd !== null && after.costUsd !== null;
  const metrics: MetricDelta[] = [
    metric("Total tokens", totalTokens(before.usage), totalTokens(after.usage), "tokens"),
    metric("Fresh input", before.usage.input, after.usage.input, "tokens"),
    metric("Cache read", before.usage.cacheRead, after.usage.cacheRead, "tokens"),
    metric("Cache write", before.usage.cacheWrite, after.usage.cacheWrite, "tokens"),
    metric("Output", before.usage.output, after.usage.output, "tokens"),
    metric("Total cost (estimate)", before.costUsd, after.costUsd, "usd"),
    metric("Cache rewrite tokens", before.cacheRewriteTokens, after.cacheRewriteTokens, "tokens"),
    metric("Cache rewrite cost", before.cacheRewriteCostUsd, after.cacheRewriteCostUsd, "usd"),
    metric("Subagent cost", before.subagentCostUsd, after.subagentCostUsd, "usd"),
    metric("Resume rewrites", before.resumeCount, after.resumeCount, "count"),
    metric("Resume cost", before.resumeCostUsd, after.resumeCostUsd, "usd"),
    metric("Model switches", before.modelSwitches.length, after.modelSwitches.length, "count"),
    metric("5h-window tokens", before.fiveHourWindowTokens, after.fiveHourWindowTokens, "tokens"),
    metric("Messages", before.entryCount, after.entryCount, "count"),
  ];

  const totalCost = metrics.find((m) => m.label === "Total cost (estimate)")!;
  const totalTokensMetric = metrics.find((m) => m.label === "Total tokens")!;

  // Biggest cost-component driver: the component whose dollar change is largest.
  let driver: string | null = null;
  if (costKnown && totalCost.delta !== null && totalCost.delta !== 0) {
    const components: Array<{ label: string; delta: number | null }> = [
      { label: "cache rewrites", delta: metrics.find((m) => m.label === "Cache rewrite cost")!.delta },
      { label: "subagents", delta: metrics.find((m) => m.label === "Subagent cost")!.delta },
      { label: "resume rewrites", delta: metrics.find((m) => m.label === "Resume cost")!.delta },
    ];
    let best: { label: string; delta: number } | null = null;
    for (const c of components) {
      if (c.delta === null) continue;
      if (!best || Math.abs(c.delta) > Math.abs(best.delta)) best = { label: c.label, delta: c.delta };
    }
    if (best && Math.abs(best.delta) > 0) driver = best.label;
  }

  const verdict = buildVerdict(totalCost, totalTokensMetric, costKnown, driver);

  return { beforeLabel: labels.before, afterLabel: labels.after, costKnown, metrics, verdict, driver };
}

function usd(n: number): string {
  return `$${Math.abs(n).toFixed(4)}`;
}

function pct(n: number): string {
  return `${n >= 0 ? "+" : ""}${n.toFixed(1)}%`;
}

function buildVerdict(
  totalCost: MetricDelta,
  totalTokensMetric: MetricDelta,
  costKnown: boolean,
  driver: string | null,
): string {
  if (costKnown && totalCost.delta !== null) {
    if (totalCost.delta === 0) {
      return "No cost change: the two receipts cost the same (estimate).";
    }
    const cheaper = totalCost.delta < 0;
    const base =
      `After cost ${usd(totalCost.delta)} ${cheaper ? "less" : "more"} than before` +
      (totalCost.deltaPct !== null ? ` (${pct(totalCost.deltaPct)})` : "") +
      ".";
    return driver ? `${base} Biggest driver: ${driver}.` : base;
  }
  // Costs unknown on at least one side: fall back to tokens, and say so.
  if (totalTokensMetric.delta === null || totalTokensMetric.delta === 0) {
    return "No token change. Dollar comparison unavailable: a model price is not in the table.";
  }
  const fewer = totalTokensMetric.delta < 0;
  return (
    `After used ${Math.abs(totalTokensMetric.delta).toLocaleString()} tokens ` +
    `${fewer ? "fewer" : "more"} than before` +
    (totalTokensMetric.deltaPct !== null ? ` (${pct(totalTokensMetric.deltaPct)})` : "") +
    ". Dollar comparison unavailable: a model price is not in the table."
  );
}

function fmtValue(m: MetricDelta, v: number | null): string {
  if (v === null) return "unknown";
  if (m.format === "usd") return `$${v.toFixed(4)}`;
  return v.toLocaleString();
}

function fmtDelta(m: MetricDelta): string {
  if (m.delta === null) return "—";
  const sign = m.delta > 0 ? "+" : m.delta < 0 ? "−" : "";
  if (m.format === "usd") return `${sign}$${Math.abs(m.delta).toFixed(4)}`;
  return `${sign}${Math.abs(m.delta).toLocaleString()}`;
}

function fmtPct(m: MetricDelta): string {
  if (m.deltaPct === null) return "—";
  const sign = m.deltaPct > 0 ? "+" : m.deltaPct < 0 ? "−" : "";
  return `${sign}${Math.abs(m.deltaPct).toFixed(1)}%`;
}

export function renderComparisonText(
  c: ReceiptComparison,
  opts: { priceTableWarning?: string | null } = {},
): string {
  const lines: string[] = [];
  lines.push("agent-receipt — before / after comparison");
  lines.push("=".repeat(68));
  lines.push(`Before: ${c.beforeLabel}`);
  lines.push(`After:  ${c.afterLabel}`);
  lines.push("");
  const labelW = 24;
  const numW = 15;
  lines.push(
    `${"Metric".padEnd(labelW)}${"Before".padStart(numW)}${"After".padStart(numW)}${"Δ".padStart(numW)}${"Δ%".padStart(8)}`,
  );
  lines.push("-".repeat(68));
  for (const m of c.metrics) {
    lines.push(
      `${m.label.padEnd(labelW)}${fmtValue(m, m.before).padStart(numW)}${fmtValue(m, m.after).padStart(numW)}${fmtDelta(m).padStart(numW)}${fmtPct(m).padStart(8)}`,
    );
  }
  lines.push("");
  lines.push(`Verdict: ${c.verdict}`);
  lines.push("");
  lines.push("Estimate at published list prices, not your invoice.");
  if (!c.costKnown) {
    lines.push("Dollar rows say \"unknown\" where a model has no price in the table — token counts only for those models.");
  }
  if (opts.priceTableWarning) lines.push(opts.priceTableWarning);
  return lines.join("\n");
}
