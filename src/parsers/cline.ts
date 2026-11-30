import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { LogEntry, ParseResult, Usage } from "../types.js";

/**
 * Cline usage parser (editor extension + CLI).
 *
 * Verified shapes (2026-11-29, from the ccusage Cline guide
 * https://ccusage.com/guide/cline and the Cline adapter README in the
 * ccusage/ccusage repo, main branch: rust/adapters/cline/ — the
 * adapter's Rust source itself could not be read: GitHub blob pages
 * returned 503 on 2026-11-29, so the two points below that the README
 * states only in prose are implemented as documented there and marked
 * ASSUMPTION where the exact field placement is prose-only. The CLI
 * transcript shape is additionally corroborated by sepia's session
 * formats reference, verified against real Cline CLI stores in Oct
 * 2026: https://9aia.com/sepia/reference/session-formats.html).
 * Do not invent other fields.
 *
 * Storage (one "root" holds any of these layouts):
 *   - Extension task: <root>/tasks/<task-id>/ui_messages.json
 *     (extension globalStorage root:
 *     <editor>/User/globalStorage/saoudrizwan.claude-dev, for editors
 *     Code, Code - Insiders, Cursor, Windsurf, VSCodium — see
 *     defaultClineDirs in parsers/index.ts).
 *   - Legacy CLI task: <root>/data/tasks/<task-id>/ui_messages.json
 *     (older Cline CLI, incl. v2.8).
 *   - CLI transcript: <root>/data/sessions/<session-id>/
 *     <session-id>.messages.json, or the same under
 *     <root>/sessions/<session-id>/.
 *   - Data roots: CLINE_DATA_DIR (comma-separated) replaces the
 *     defaults; each root may hold any layout. Default roots are
 *     ~/.cline plus every editor globalStorage location.
 *   - Session ids carry a prefix so formats never merge:
 *     `task:<task-id>` for extension + legacy CLI tasks,
 *     `cli:<session-id>` for CLI transcripts.
 *
 * Extension records (ui_messages.json is a JSON array of messages):
 * only completed `say` events named `api_req_started` count. The
 * event must have its own valid integer-millisecond `ts`, a
 * `modelInfo.modelId`, and a JSON string in `text` with all four
 * unsigned integer counters: `tokensIn`, `tokensOut`, `cacheReads`,
 * `cacheWrites`. `cost` in that JSON string is the recorded cost
 * (corroborated by the Cline Cost Dashboard extension, which reads
 * the same storage: say=api_req_started ->
 * tokensIn/tokensOut/cacheReads/cacheWrites/cost). An explicit
 * `partial: true` flag, a missing/blank/`unknown` model id, an
 * incomplete or malformed counter set, an all-zero record, or a
 * counter total that overflows is skipped. `deleted_api_reqs` and
 * `subagent_usage` say-events are aggregate records and are ignored
 * silently. `task_metadata.json` and `api_conversation_history.json`
 * are never read. Extension `tokensIn` is already fresh input — do
 * NOT subtract cache (unlike the CLI format).
 *
 * CLI records (<id>.messages.json is {messages: [...]}):
 * only assistant messages count — a `role` field, when present, must
 * be "assistant" (ASSUMPTION: the adapter README says "assistant
 * messages" without naming the discriminator field; sepia's real-store
 * shape shows `role: "user|assistant"`, so `role` is used, and a
 * message with no `role` is accepted on metrics + model + timestamp
 * alone). Each record needs a valid timestamp, a non-blank/non-
 * `unknown` `modelInfo.id`, and all four unsigned integer metrics:
 * `inputTokens`, `outputTokens`, `cacheReadTokens`,
 * `cacheWriteTokens`. The timestamp is the message's integer-ms `ts`
 * or, when `ts` is absent, a timezone-qualified RFC 3339 `timestamp`
 * with whole seconds or exactly three fractional digits; an invalid
 * present `ts` is NOT replaced by `timestamp`. CLI `inputTokens`
 * includes cache tokens, so fresh input is
 * inputTokens - cacheReadTokens - cacheWriteTokens, with checked
 * arithmetic: the record is skipped if that sum exceeds the input or
 * overflows. All-zero usage is skipped even when a cost is present.
 * `metrics.cost` is the recorded cost (sepia shows it as an optional
 * metrics field).
 *
 * Cost (differs from OpenCode in one place): a recorded cost is used
 * as-is when present — INCLUDING a recorded $0.00, which is distinct
 * from a missing cost (ccusage cost modes: "Cline: recorded cost when
 * present, including zero"). A missing/non-numeric/negative cost
 * falls back to the price table; an unknown model reports tokens
 * only. A recorded cost never rescues a record missing required
 * counters, model, or timestamp. Recorded costs are
 * provider-reported, never list-price estimates (see
 * LogEntry.recordedCostUsd).
 *
 * Model ids are stored exactly as written — no normalisation, no
 * provider-prefix stripping (ccusage: "valid custom model IDs remain
 * labeled with their actual ID"). A Cline model id may carry a
 * provider prefix (e.g. `deepseek/deepseek-v4-flash`, per sepia's
 * real-store shape); such an id has no price-table row and reports
 * tokens only.
 *
 * Known limitations, NOT verified against a real Cline install yet —
 * the shapes above come from the sources in the header comment, and
 * the fixtures in test/fixtures/cline/ mirror them:
 *   - The extension model attribution is the least certain part:
 *     the adapter README says the event carries
 *     `modelInfo.modelId`; an older third-party verification of
 *     Cline's own message types (2026-09-29) found UI messages name
 *     no model at all. The parser therefore also accepts
 *     `modelInfo.modelId` inside the `text` JSON as a defensive
 *     fallback (documented, tested, but NOT verified against a real
 *     install). If real extension events carry the model nowhere,
 *     extension tasks will parse to zero entries.
 *   - CLI subagent sessions are not read: a subagent's transcript
 *     lives in its parent session's directory under a different file
 *     name, not <id>/<id>.messages.json, so the walker never sees
 *     it. (The `subagent_usage` aggregate inside a task is ignored,
 *     so nothing is double-counted.)
 * See README "Honest limits".
 */

/** A non-negative safe integer, or null when the value is not one. */
function uint(v: unknown): number | null {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null;
}

/** A recorded cost: a finite non-negative number, including 0. Absent otherwise. */
function recordedCost(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
}

/** A usable model id: a non-blank string other than "unknown" (case-insensitive). */
function validModel(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const m = v.trim();
  if (m === "" || m.toLowerCase() === "unknown") return undefined;
  return m;
}

/** modelInfo.modelId when modelInfo is an object, else undefined. */
function modelIdOf(v: unknown): unknown {
  return v && typeof v === "object" ? (v as Record<string, unknown>).modelId : undefined;
}

/**
 * RFC 3339 with a timezone, whole seconds or exactly three fractional
 * digits — the only `timestamp` shape ccusage accepts for CLI
 * messages. Returns epoch ms, or undefined when the shape is wrong.
 */
const RFC3339_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?(Z|[+-]\d{2}:\d{2})$/;
export function parseClineRfc3339(s: string): number | undefined {
  if (!RFC3339_RE.test(s)) return undefined;
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? ms : undefined;
}

interface ClineTaskEvent {
  ts?: unknown;
  type?: unknown;
  say?: unknown;
  text?: unknown;
  partial?: unknown;
  modelInfo?: unknown;
}

/**
 * One extension `say` event. Returns the entry, "skipped" for a
 * usage-shaped record that fails eligibility (counted, so the user
 * hears about it), or null for a message that is not a usage record
 * at all (other say/ask values, partial fragments, aggregate
 * rollups — silent, not malformed).
 */
function taskEventToEntry(
  ev: ClineTaskEvent,
  sessionId: string,
  project?: string,
): LogEntry | "skipped" | null {
  if (!ev || typeof ev !== "object") return "skipped";
  if (ev.type !== "say" || ev.say !== "api_req_started") return null;
  // A partial fragment is not a record yet: its completed form
  // arrives as a later event. Silent, like a failed compaction.
  if (ev.partial === true) return null;

  // From here the record is usage-shaped: failures count as skipped.
  const ts = ev.ts;
  if (typeof ts !== "number" || !Number.isInteger(ts) || ts <= 0) return "skipped";
  if (typeof ev.text !== "string") return "skipped";
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(ev.text) as Record<string, unknown>;
  } catch {
    return "skipped";
  }
  if (!data || typeof data !== "object") return "skipped";

  // Model: event-level modelInfo.modelId per the adapter README, with
  // the text-JSON modelInfo.modelId as a defensive fallback (see the
  // header comment — extension model attribution is the least certain
  // part of this parser).
  const model = validModel(modelIdOf(ev.modelInfo)) ?? validModel(modelIdOf(data.modelInfo));
  if (!model) return "skipped";

  const tokensIn = uint(data.tokensIn);
  const tokensOut = uint(data.tokensOut);
  const cacheReads = uint(data.cacheReads);
  const cacheWrites = uint(data.cacheWrites);
  if (tokensIn === null || tokensOut === null || cacheReads === null || cacheWrites === null) {
    return "skipped";
  }
  const total = tokensIn + tokensOut + cacheReads + cacheWrites;
  if (!Number.isSafeInteger(total)) return "skipped"; // counter total overflow
  if (total === 0) return "skipped"; // all-zero usage
  const timestamp = new Date(ts).toISOString();
  if (timestamp === "Invalid Date") return "skipped";

  // Extension tokensIn is already fresh input: no cache subtraction.
  const usage: Usage = { input: tokensIn, output: tokensOut, cacheWrite: cacheWrites, cacheRead: cacheReads };
  const cost = recordedCost(data.cost);
  return {
    agent: "cline",
    sessionId,
    project,
    model,
    timestamp,
    timestampMs: ts,
    usage,
    subagent: false,
    // A recorded $0.00 IS a real zero for Cline (unlike OpenCode,
    // where cost 0 is an unknown-cost sentinel): store it, so the
    // receipt uses 0 instead of falling back to the price table.
    ...(cost !== undefined ? { recordedCostUsd: cost } : {}),
  };
}

interface ClineCliMessage {
  role?: unknown;
  ts?: unknown;
  timestamp?: unknown;
  modelInfo?: unknown;
  metrics?: unknown;
}

/**
 * One CLI transcript message. Same three-way return as
 * taskEventToEntry: a message with no metrics block is not a usage
 * record (silent); a message with metrics that fails eligibility is
 * counted as skipped.
 */
function cliMessageToEntry(
  msg: ClineCliMessage,
  sessionId: string,
  project?: string,
): LogEntry | "skipped" | null {
  if (!msg || typeof msg !== "object") return "skipped";
  // Only assistant messages carry usage. A `role` field that is
  // present and not "assistant" means this is not a usage record
  // (user messages, tool results). No `role` at all: accept on
  // metrics + model + timestamp alone (see header comment).
  if (typeof msg.role === "string" && msg.role !== "assistant") return null;
  const metrics = msg.metrics as Record<string, unknown> | null | undefined;
  if (metrics === undefined || metrics === null) return null;
  if (typeof metrics !== "object") return "skipped";

  // Timestamp: integer-ms `ts` wins when present; an invalid present
  // `ts` is NOT replaced by `timestamp`.
  let ms: number | undefined;
  if (msg.ts !== undefined && msg.ts !== null) {
    if (typeof msg.ts !== "number" || !Number.isInteger(msg.ts) || msg.ts <= 0) return "skipped";
    ms = msg.ts;
  } else if (typeof msg.timestamp === "string") {
    ms = parseClineRfc3339(msg.timestamp);
    if (ms === undefined) return "skipped";
  } else {
    return "skipped";
  }

  const model =
    msg.modelInfo && typeof msg.modelInfo === "object"
      ? validModel((msg.modelInfo as Record<string, unknown>).id)
      : undefined;
  if (!model) return "skipped";

  const input = uint(metrics.inputTokens);
  const output = uint(metrics.outputTokens);
  const cacheRead = uint(metrics.cacheReadTokens);
  const cacheWrite = uint(metrics.cacheWriteTokens);
  if (input === null || output === null || cacheRead === null || cacheWrite === null) {
    return "skipped";
  }
  // CLI inputTokens includes cache tokens: fresh input is input minus
  // both cache counters, with checked arithmetic — skip inconsistent
  // or overflowing totals instead of clamping.
  const cacheSum = cacheRead + cacheWrite;
  if (!Number.isSafeInteger(cacheSum) || cacheSum > input) return "skipped";
  const freshInput = input - cacheSum;
  if (freshInput + output + cacheRead + cacheWrite === 0) return "skipped"; // all-zero, even with a cost
  const timestamp = new Date(ms).toISOString();
  if (timestamp === "Invalid Date") return "skipped";

  const usage: Usage = { input: freshInput, output, cacheWrite, cacheRead };
  const cost = recordedCost(metrics.cost);
  return {
    agent: "cline",
    sessionId,
    project,
    model,
    timestamp,
    timestampMs: ms,
    usage,
    subagent: false,
    // A recorded $0.00 is a real zero for Cline: store it.
    ...(cost !== undefined ? { recordedCostUsd: cost } : {}),
  };
}

/** Read a Cline messages file: a JSON array, or an object with a `messages` array. */
function readMessageArray(filePath: string): { items: unknown[] } | { items: null } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return { items: null };
  }
  if (Array.isArray(parsed)) return { items: parsed };
  if (parsed && typeof parsed === "object" && Array.isArray((parsed as Record<string, unknown>).messages)) {
    return { items: (parsed as Record<string, unknown>).messages as unknown[] };
  }
  return { items: null };
}

function parseClineMessagesFile(
  filePath: string,
  sessionId: string,
  isCli: boolean,
  project?: string,
): ParseResult {
  const parsed = readMessageArray(filePath);
  if (parsed.items === null) {
    return { entries: [], skippedLines: 1, files: [filePath] };
  }
  const entries: LogEntry[] = [];
  let skippedLines = 0;
  for (const item of parsed.items) {
    const e = isCli
      ? cliMessageToEntry(item as ClineCliMessage, sessionId, project)
      : taskEventToEntry(item as ClineTaskEvent, sessionId, project);
    if (e === null) continue; // not a usage record: silent
    if (e === "skipped") {
      skippedLines++;
      continue;
    }
    entries.push(e);
  }
  return { entries, skippedLines, files: [filePath] };
}

/**
 * Parse one Cline file by name: `ui_messages.json` is an extension /
 * legacy CLI task file (session id from the parent task directory),
 * `*.messages.json` is a CLI transcript (session id from the file
 * name). Any other name is not a Cline file: empty result, so
 * parseWithOrder moves on to the next parser.
 */
export function parseClineFile(filePath: string, project?: string): ParseResult {
  const name = basename(filePath);
  if (!existsSync(filePath)) return { entries: [], skippedLines: 0, files: [] };
  if (name === "ui_messages.json") {
    return parseClineMessagesFile(filePath, `task:${basename(dirname(filePath))}`, false, project);
  }
  if (name.endsWith(".messages.json")) {
    return parseClineMessagesFile(
      filePath,
      `cli:${name.slice(0, -".messages.json".length)}`,
      true,
      project,
    );
  }
  return { entries: [], skippedLines: 0, files: [] };
}

function listSubdirs(dir: string): string[] {
  if (!existsSync(dir)) return [];
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((n) => {
      try {
        return statSync(join(dir, n)).isDirectory();
      } catch {
        return false;
      }
    })
    .sort();
}

/**
 * Parse one Cline data root: extension tasks (`tasks/`), legacy CLI
 * tasks (`data/tasks/`), and CLI transcripts (`data/sessions/` and
 * `sessions/`). A root with none of those layouts returns an empty
 * result. Each root may hold any layout, so the same walk serves
 * ~/.cline, an editor globalStorage root, and a CLINE_DATA_DIR root.
 */
export function parseClineDir(dir: string, project?: string): ParseResult {
  const entries: LogEntry[] = [];
  let skippedLines = 0;
  const files: string[] = [];
  if (!existsSync(dir)) return { entries, skippedLines, files };

  for (const tasksDir of [join(dir, "tasks"), join(dir, "data", "tasks")]) {
    for (const taskId of listSubdirs(tasksDir)) {
      const f = join(tasksDir, taskId, "ui_messages.json");
      if (!existsSync(f)) continue;
      const r = parseClineMessagesFile(f, `task:${taskId}`, false, project);
      entries.push(...r.entries);
      skippedLines += r.skippedLines;
      files.push(...r.files);
    }
  }

  for (const sessionsDir of [join(dir, "data", "sessions"), join(dir, "sessions")]) {
    for (const sessionId of listSubdirs(sessionsDir)) {
      const f = join(sessionsDir, sessionId, `${sessionId}.messages.json`);
      if (!existsSync(f)) continue;
      const r = parseClineMessagesFile(f, `cli:${sessionId}`, true, project);
      entries.push(...r.entries);
      skippedLines += r.skippedLines;
      files.push(...r.files);
    }
  }
  return { entries, skippedLines, files };
}
