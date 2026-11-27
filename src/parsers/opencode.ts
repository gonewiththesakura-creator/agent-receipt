import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, delimiter, dirname, isAbsolute, join } from "node:path";
import { createRequire } from "node:module";
import type { LogEntry, ParseResult, Usage } from "../types.js";

/**
 * OpenCode usage parser.
 *
 * Verified shapes (2026-11-26, from ccusage's Rust loader source —
 * ccusage/ccusage repo, main branch: rust/adapters/opencode/src/
 * parser.rs, loader/session_messages.rs, loader/files.rs, paths.rs —
 * and the ccusage OpenCode docs). Do not invent other fields.
 *
 * Storage:
 *   - Data dir: OPENCODE_DATA_DIR (multiple dirs, split on the OS path
 *     separator) wins; else $XDG_DATA_HOME/opencode when XDG_DATA_HOME
 *     is absolute; else ~/.local/share/opencode.
 *   - SQLite is the PRIMARY source: <dir>/opencode.db, else the first
 *     alphabetically sorted opencode-<channel>.db. Table
 *     `session_message`; only rows with type "assistant" or
 *     "compaction" count, and compaction rows only when the message
 *     JSON has status "completed".
 *   - Legacy JSON fallback: <dir>/storage/message/<sessionID>/
 *     <messageID>.json, one message JSON per file.
 *   - Dedup: DB rows win; a JSON file whose message `id` was already
 *     read from the DB is dropped.
 *
 * Message JSON shape (same for the DB `data` column and JSON files):
 *   tokens: {input, output, reasoning, cache: {read, write}, total};
 *   model from nested model.{id | modelID} + model.providerID, else
 *   top-level modelID / providerID; time: {created} (Unix ms),
 *   falling back to the row's time_created column for DB rows;
 *   cost (number); id; sessionID.
 *
 * Rules (mirror ccusage, not invented):
 *   - BOTH model and provider must be present or the row is skipped.
 *   - Missing or zero timestamp → skip.
 *   - All-zero tokens and no positive cost → skip.
 *   - cost: 0 is an UNKNOWN-cost sentinel, never a real $0 — fall back
 *     to the price table. A positive recorded cost is used as-is: it is
 *     PROVIDER-REPORTED, not a list-price estimate (see
 *     LogEntry.recordedCostUsd).
 *   - Reasoning tokens are billed as output: tokens.reasoning is added
 *     to output. tokens.cache.read → cacheRead, cache.write →
 *     cacheWrite. input is already fresh input — do NOT subtract cache
 *     (unlike Gemini). tokens.total is ignored: the receipt shape has
 *     no field for it.
 *   - Provider "claude-agent" rows are SKIPPED entirely: that provider
 *     runs Claude Code under the hood, so each turn is also in Claude
 *     Code's own logs; counting the OpenCode copy would double-count
 *     in `daily --agent all`.
 *
 * Known limitation, NOT implemented in v1: fork-copy dedup. ccusage
 * skips fork-copied rows via a seq cutoff from the session table; this
 * parser has no such cutoff, so usage copied into a forked session
 * may be counted twice. See README "Honest limits".
 *
 * Not verified against a real OpenCode install yet — the shapes above
 * come from the sources in the header comment, and the fixtures in
 * test/fixtures/opencode/ mirror them.
 */

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;
}

/**
 * Model-name normalization before price lookup (same as ccusage):
 * `claude-haiku-` / `claude-opus-` / `claude-sonnet-` with a dotted
 * version become dashed (`claude-sonnet-4.5` → `claude-sonnet-4-5`);
 * aliases `gemini-3-pro-high` → `gemini-3-pro-preview`,
 * `k2p6` → `kimi-k2.6`. The normalized id is stored in the entry.
 */
export function normalizeOpencodeModel(modelId: string): string {
  const m = modelId.match(/^(claude-(?:haiku|opus|sonnet)-\d+)\.(.+)$/);
  if (m) return `${m[1]}-${m[2].replace(/\./g, "-")}`;
  if (modelId === "gemini-3-pro-high") return "gemini-3-pro-preview";
  if (modelId === "k2p6") return "kimi-k2.6";
  return modelId;
}

/**
 * The `node:sqlite` module, loaded synchronously via createRequire.
 * The codebase is sync, so no dynamic import(). On Node < 22.5 the
 * require throws: the caller catches that, skips the DB path, and
 * still reads JSON files. A static import would break Node 20
 * (engines is node >= 20), so the createRequire approach is required.
 * Cached after the first attempt (success or failure).
 */
let sqliteModule: { DatabaseSync: new (...args: any[]) => any } | null | undefined;
function loadSqlite(): { DatabaseSync: new (...args: any[]) => any } | null {
  if (sqliteModule !== undefined) return sqliteModule;
  try {
    const req = createRequire(import.meta.url);
    sqliteModule = req("node:sqlite") as { DatabaseSync: new (...args: any[]) => any };
  } catch {
    sqliteModule = null;
  }
  return sqliteModule;
}

/** True when node:sqlite can be loaded on this Node (22.5+). Test helper. */
export function opencodeSqliteAvailable(): boolean {
  return loadSqlite() !== null;
}

interface OpencodeMessage {
  id?: unknown;
  sessionID?: unknown;
  model?: unknown;
  modelID?: unknown;
  providerID?: unknown;
  time?: unknown;
  tokens?: unknown;
  cost?: unknown;
  status?: unknown;
}

function providerOf(raw: OpencodeMessage): string | undefined {
  const nested = raw.model && typeof raw.model === "object" ? (raw.model as Record<string, unknown>) : null;
  return (nested && typeof nested.providerID === "string" ? nested.providerID : undefined) ??
    (typeof raw.providerID === "string" ? raw.providerID : undefined);
}

function messageToEntry(
  raw: OpencodeMessage,
  opts: { fallbackMs?: number; dbSessionId?: string; project?: string },
): LogEntry | null {
  if (!raw || typeof raw !== "object") return null;

  // Model + provider: nested model.{id|modelID} + model.providerID,
  // else top-level modelID / providerID. Both must be present.
  const nested = raw.model && typeof raw.model === "object" ? (raw.model as Record<string, unknown>) : null;
  const modelId =
    (nested && (typeof nested.id === "string" ? nested.id : typeof nested.modelID === "string" ? nested.modelID : undefined)) ??
    (typeof raw.modelID === "string" ? raw.modelID : undefined);
  const providerId = providerOf(raw);
  if (!modelId || !providerId) return null;

  // Provider "claude-agent" runs Claude Code under the hood: each turn
  // is also in Claude Code's own logs. Skip silently (not a malformed
  // line) so `daily --agent all` never double-counts it.
  if (providerId === "claude-agent") return null;

  // Timestamp: time.created (Unix ms), else the DB row's time_created.
  const timeObj = raw.time && typeof raw.time === "object" ? (raw.time as Record<string, unknown>) : null;
  const created = typeof timeObj?.created === "number" ? timeObj.created : undefined;
  const ms = created ?? opts.fallbackMs;
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return null;
  const timestamp = new Date(ms).toISOString();
  if (timestamp === "Invalid Date") return null;

  // Tokens. Reasoning is billed as output; cache.read/write map
  // straight across; input is already fresh (no cache subtraction).
  // tokens.total is ignored — the receipt shape has no field for it.
  const t = raw.tokens && typeof raw.tokens === "object" ? (raw.tokens as Record<string, unknown>) : null;
  if (!t) return null;
  const cache = t.cache && typeof t.cache === "object" ? (t.cache as Record<string, unknown>) : null;
  const usage: Usage = {
    input: num(t.input),
    output: num(t.output) + num(t.reasoning),
    cacheWrite: num(cache?.write),
    cacheRead: num(cache?.read),
  };
  const cost = typeof raw.cost === "number" && Number.isFinite(raw.cost) && raw.cost > 0 ? raw.cost : undefined;
  if (usage.input + usage.output + usage.cacheWrite + usage.cacheRead === 0 && cost === undefined) return null;

  const sessionId =
    typeof raw.sessionID === "string" ? raw.sessionID : opts.dbSessionId;
  return {
    agent: "opencode",
    sessionId,
    project: opts.project,
    model: normalizeOpencodeModel(modelId),
    timestamp,
    timestampMs: ms,
    usage,
    subagent: false,
    // cost: 0 is an UNKNOWN-cost sentinel, never a real $0 — only a
    // positive recorded cost is stored, and it is provider-reported
    // (taken as given, not a list-price estimate).
    ...(cost !== undefined ? { recordedCostUsd: cost } : {}),
  };
}

/** DB file for one data dir: opencode.db, else the first opencode-<channel>.db alphabetically. */
export function resolveOpencodeDb(dir: string): string | undefined {
  const main = join(dir, "opencode.db");
  if (existsSync(main)) return main;
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return undefined;
  }
  const channel = names.filter((n) => /^opencode-.*\.db$/.test(n)).sort();
  return channel.length > 0 ? join(dir, channel[0]) : undefined;
}

interface DbRead {
  entries: LogEntry[];
  skippedLines: number;
  /** Message ids read from the DB, for JSON-fallback dedup. */
  seenIds: Set<string>;
}

/**
 * Read one SQLite DB file. Returns the entries plus the message ids
 * seen, so the JSON fallback can drop duplicates. A DB file that
 * exists but cannot be read (node:sqlite unavailable, missing table)
 * counts 1 skipped line — so the existing "(N malformed line(s) were
 * skipped.)" message surfaces it — and never aborts the run.
 */
export function parseOpencodeDbFile(dbPath: string, project?: string): DbRead {
  const entries: LogEntry[] = [];
  const seenIds = new Set<string>();
  if (!existsSync(dbPath)) return { entries, skippedLines: 0, seenIds };
  const sqlite = loadSqlite();
  if (!sqlite) {
    // Node < 22.5 has no node:sqlite: the DB cannot be read here.
    // Count 1 skipped line per such DB file so the user hears about
    // it instead of silently getting a tokens-only JSON fallback.
    return { entries, skippedLines: 1, seenIds };
  }
  let db: any;
  let skippedLines = 0;
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    const rows = db
      .prepare("SELECT id, session_id, type, data, time_created, seq FROM session_message")
      .all() as Array<Record<string, unknown>>;
    for (const row of rows) {
      const type = row.type;
      if (type !== "assistant" && type !== "compaction") continue; // user / tool rows carry no billable usage
      let raw: OpencodeMessage;
      try {
        raw = JSON.parse(String(row.data));
      } catch {
        skippedLines++;
        continue;
      }
      if (type === "compaction" && raw.status !== "completed") {
        // Failed compactions record billed usage with no model — skip.
        continue;
      }
      // Provider "claude-agent" is a deliberate exclusion (it would
      // double-count Claude Code logs), not a malformed row: silent.
      if (providerOf(raw) === "claude-agent") continue;
      const e = messageToEntry(raw, {
        fallbackMs: typeof row.time_created === "number" ? row.time_created : undefined,
        dbSessionId: typeof row.session_id === "string" ? row.session_id : undefined,
        project,
      });
      if (e) {
        entries.push(e);
        if (typeof raw.id === "string") seenIds.add(raw.id);
      } else {
        // Rejected for missing model/provider, missing timestamp, or
        // all-zero tokens with no positive cost.
        skippedLines++;
      }
    }
    return { entries, skippedLines, seenIds };
  } catch {
    return { entries, skippedLines: 1, seenIds };
  } finally {
    try {
      db?.close();
    } catch {
      /* already closed */
    }
  }
}

function walkMessageJson(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    let st;
    try {
      st = statSync(p);
    } catch {
      continue;
    }
    if (st.isDirectory()) walkMessageJson(p, out);
    else if (name.endsWith(".json")) out.push(p);
  }
  return out;
}

/**
 * Parse one legacy JSON message file (storage/message/<sessionID>/
 * <messageID>.json), or one SQLite DB file (*.db). A .jsonl file or
 * any other extension is not an OpenCode file: empty result, so
 * parseWithOrder moves on to the next parser.
 */
export function parseOpencodeFile(filePath: string, project?: string): ParseResult {
  if (filePath.endsWith(".db")) {
    const r = parseOpencodeDbFile(filePath, project);
    return { entries: r.entries, skippedLines: r.skippedLines, files: [filePath] };
  }
  if (!filePath.endsWith(".json") || !existsSync(filePath)) {
    return { entries: [], skippedLines: 0, files: [] };
  }
  let raw: OpencodeMessage;
  try {
    raw = JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return { entries: [], skippedLines: 1, files: [filePath] };
  }
  const e = messageToEntry(raw, { project });
  if (!e) {
    // A claude-agent message is a deliberate exclusion, not a
    // malformed file: silent, not counted as skipped.
    return { entries: [], skippedLines: providerOf(raw) === "claude-agent" ? 0 : 1, files: [filePath] };
  }
  return { entries: [e], skippedLines: 0, files: [filePath] };
}

/**
 * Parse one OpenCode data dir: SQLite first, then the legacy JSON
 * fallback, dropping JSON files whose message id the DB already
 * supplied. A dir with neither a DB nor a storage/message tree
 * returns an empty result.
 */
export function parseOpencodeDir(dir: string, project?: string): ParseResult {
  const entries: LogEntry[] = [];
  let skippedLines = 0;
  const files: string[] = [];
  if (!existsSync(dir)) return { entries, skippedLines, files };

  const dbPath = resolveOpencodeDb(dir);
  let seenIds = new Set<string>();
  if (dbPath) {
    const r = parseOpencodeDbFile(dbPath, project);
    entries.push(...r.entries);
    skippedLines += r.skippedLines;
    seenIds = r.seenIds;
    files.push(dbPath);
  }

  for (const f of walkMessageJson(join(dir, "storage", "message"))) {
    let raw: OpencodeMessage;
    try {
      raw = JSON.parse(readFileSync(f, "utf8"));
    } catch {
      skippedLines++;
      files.push(f);
      continue;
    }
    // DB rows win: a JSON file whose message id was already read from
    // the DB is dropped silently (a duplicate, not a malformed line).
    if (typeof raw?.id === "string" && seenIds.has(raw.id)) {
      files.push(f);
      continue;
    }
    // A claude-agent message is a deliberate exclusion, not malformed.
    if (providerOf(raw) === "claude-agent") {
      files.push(f);
      continue;
    }
    const e = messageToEntry(raw, { project });
    if (e) entries.push(e);
    else skippedLines++;
    files.push(f);
  }
  return { entries, skippedLines, files };
}
