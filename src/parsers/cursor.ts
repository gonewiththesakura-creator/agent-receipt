import { readFileSync, existsSync } from "node:fs";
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
 * Parse the Cursor usage log written by hooks/log-cursor-usage.mjs.
 *
 * One line per agent turn (the hook only writes a line when the
 * afterAgentResponse payload carries token counts):
 *   { ts, conversation_id, generation_id, model, project,
 *     input_tokens, output_tokens, cache_read_tokens, cache_write_tokens }
 *
 * Why a hook log, not the Cursor transcripts: Cursor writes no token
 * counts to disk. Its CLI transcripts (under ~/.cursor/chats, and
 * under ~/.cursor/projects in agent-transcripts subfolders) carry no
 * timestamps, token counts, or tool results, and the IDE's state.vscdb
 * rarely carries token counts either — three independent readers
 * agent-session-inspector, all checked 2026-11-21) agree on this. The
 * only place per-turn token counts exist is the `afterAgentResponse`
 * hook payload in the Cursor editor (interactive mode). So this parser
 * reads the file our own hook writes, and nothing else — there is no
 * Cursor transcript parser to write.
 *
 * Known gaps (also in README "Honest limits"): Cursor CLI
 * non-interactive runs do not emit afterAgentResponse/stop at all, so
 * those turns are invisible; subagent turns carry no token counts in
 * hooks, so they never appear here; the hook only sees the parent
 * agent, so every entry has subagent=false.
 *
 * Lines that are not JSON, or carry no tokens, are counted in
 * skippedLines and skipped — parsing never crashes on a malformed line.
 */
export function parseCursorFile(filePath: string, project?: string): ParseResult {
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
    entries.push({
      agent: "cursor",
      sessionId: str(raw.conversation_id ?? raw.session_id),
      project: str(raw.project) ?? project,
      model: str(raw.model ?? raw.model_id),
      timestamp,
      timestampMs,
      usage,
      subagent: false,
    });
  }
  return { entries, skippedLines, files: existsSync(filePath) ? [filePath] : [] };
}
