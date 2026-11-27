import { existsSync, readFileSync } from "node:fs";
import type { LogEntry, ParseResult, Usage } from "../types.js";

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

function parseTs(v: unknown): { timestamp: string | undefined; timestampMs: number | undefined } {
  if (typeof v === "string" && v.length > 0) {
    const ms = Date.parse(v);
    return { timestamp: v, timestampMs: Number.isFinite(ms) ? ms : undefined };
  }
  if (typeof v === "number" && Number.isFinite(v)) {
    // Epoch seconds or milliseconds.
    const ms = v < 1e12 ? v * 1000 : v;
    return { timestamp: new Date(ms).toISOString(), timestampMs: ms };
  }
  return { timestamp: undefined, timestampMs: undefined };
}

/**
 * Parse the manual usage log written by `agent-receipt record`.
 *
 * One line per manually recorded use, in the same shape as the Cursor
 * hook log, plus an optional `source` tag and an optional user-stated
 * `cost_usd`:
 *   { ts, session_id?, model, project?, source?,
 *     input_tokens, output_tokens, cache_read_tokens?, cache_write_tokens?,
 *     cost_usd? }
 *
 * Why a manual log exists at all: a growing share of AI usage leaves
 * no session log on disk — local models (Ollama, llama.cpp, MLX) and
 * free-tier gateways (e.g. a self-hosted router stacking free LLM
 * tiers behind one OpenAI-compatible endpoint) produce no Claude
 * Code / Codex / Gemini / Cursor log file. Without `record`, that
 * usage is invisible to every receipt. The numbers here are
 * user-reported: the tool takes them as given and never verifies
 * them against a vendor, so a manual entry is only as honest as the
 * person who typed it. See README "Honest limits".
 *
 * Cost: a manual entry is never priced from the price table — a
 * locally run or free-tier model id that happens to match a table
 * row (e.g. a free-tier gateway serving claude-sonnet-4-5) is not a
 * vendor-priced API call, so pricing it at list rates would invent a
 * dollar figure. priceFor() returns null for agent "manual" for the
 * same reason it does for "cursor". A manual entry carries dollars
 * only when the user states one with `record --cost-usd`; otherwise
 * it reports tokens only.
 *
 * Lines that are not JSON, or carry no tokens, are counted in
 * skippedLines and skipped — parsing never crashes on a malformed line.
 */
export function parseManualFile(filePath: string, project?: string): ParseResult {
  const entries: LogEntry[] = [];
  let skippedLines = 0;
  if (!existsSync(filePath)) return { entries, skippedLines, files: [] };
  const text = readFileSync(filePath, "utf8");
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let raw: any;
    try {
      raw = JSON.parse(trimmed);
    } catch {
      skippedLines++;
      continue;
    }
    if (!raw || typeof raw !== "object") {
      skippedLines++;
      continue;
    }
    const usage: Usage = {
      input: num(raw.input_tokens),
      output: num(raw.output_tokens),
      cacheWrite: num(raw.cache_write_tokens),
      cacheRead: num(raw.cache_read_tokens),
    };
    if (usage.input + usage.output + usage.cacheWrite + usage.cacheRead === 0) {
      skippedLines++;
      continue;
    }
    const { timestamp, timestampMs } = parseTs(raw.ts ?? raw.timestamp);
    const costUsd =
      typeof raw.cost_usd === "number" && Number.isFinite(raw.cost_usd) && raw.cost_usd >= 0
        ? raw.cost_usd
        : undefined;
    entries.push({
      agent: "manual",
      sessionId: str(raw.session_id ?? raw.conversation_id),
      project: str(raw.project) ?? project,
      model: str(raw.model ?? raw.model_id),
      timestamp,
      timestampMs,
      usage,
      subagent: false,
      ...(costUsd !== undefined ? { costUsd } : {}),
      ...(str(raw.source) ? { source: str(raw.source) } : {}),
    });
  }
  return { entries, skippedLines, files: existsSync(filePath) ? [filePath] : [] };
}
