import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, basename, delimiter, isAbsolute } from "node:path";
import { parseClaudeFile } from "./claude.js";
import { parseCodexFile } from "./codex.js";
import { parseGeminiFile } from "./gemini.js";
import { parseCursorFile } from "./cursor.js";
import { parseManualFile } from "./manual.js";
import { parseOpencodeDir, parseOpencodeFile } from "./opencode.js";
import type { ParseResult } from "../types.js";

export type ParserKind = "claude" | "codex" | "gemini" | "cursor" | "manual" | "opencode";

export function defaultClaudeDir(): string {
  return join(homedir(), ".claude", "projects");
}

export function defaultCodexDir(): string {
  return join(homedir(), ".codex", "sessions");
}

export function defaultGeminiDir(): string {
  return join(homedir(), ".gemini", "tmp");
}

/** Directory holding the Cursor hook log written by hooks/log-cursor-usage.mjs. */
export function defaultCursorDir(): string {
  return join(homedir(), ".agent-receipt");
}

export const CURSOR_USAGE_FILE = "cursor-usage.jsonl";

/** Manual usage log written by `agent-receipt record` (same directory as the Cursor hook log). */
export const MANUAL_USAGE_FILE = "manual-usage.jsonl";

/**
 * OpenCode data dirs, in priority order. OPENCODE_DATA_DIR wins and
 * may list several dirs, split on the OS path separator; else
 * $XDG_DATA_HOME/opencode when XDG_DATA_HOME is absolute; else
 * ~/.local/share/opencode. Mirrors the resolution ccusage uses.
 */
export function defaultOpencodeDirs(): string[] {
  const env = process.env.OPENCODE_DATA_DIR;
  if (env) {
    const dirs = env.split(delimiter).map((d) => d.trim()).filter(Boolean);
    if (dirs.length > 0) return dirs;
  }
  const xdg = process.env.XDG_DATA_HOME;
  if (xdg && isAbsolute(xdg)) return [join(xdg, "opencode")];
  return [join(homedir(), ".local", "share", "opencode")];
}

/** First OpenCode data dir (see defaultOpencodeDirs for the full list). */
export function defaultOpencodeDir(): string {
  return defaultOpencodeDirs()[0];
}

/** True when a directory looks like an OpenCode data dir: a SQLite DB or a storage/message tree. */
export function looksLikeOpencodeDir(dir: string): boolean {
  if (!existsSync(dir)) return false;
  if (existsSync(join(dir, "opencode.db"))) return true;
  try {
    if (readdirSync(dir).some((n) => /^opencode-.*\.db$/.test(n))) return true;
  } catch {
    return false;
  }
  return existsSync(join(dir, "storage", "message"));
}

function walkJsonl(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    let st;
    try {
      st = statSync(p);
    } catch {
      continue;
    }
    if (st.isDirectory()) walkJsonl(p, out);
    else if (name.endsWith(".jsonl")) out.push(p);
  }
  return out;
}

/**
 * Gemini session files only: ~/.gemini/tmp/<project>/chats/session-*.
 * The parent-directory and name checks keep unrelated files out —
 * settings.json, oauth_creds.json, checkpoints, and anything else
 * under ~/.gemini/tmp is not a session log.
 */
function walkGemini(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    let st;
    try {
      st = statSync(p);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      walkGemini(p, out);
    } else if (
      (name.endsWith(".jsonl") || name.endsWith(".json")) &&
      name.startsWith("session-") &&
      basename(dir) === "chats"
    ) {
      out.push(p);
    }
  }
  return out;
}

/** For a --log-dir, collect .jsonl and .json session files, plus SQLite DBs (OpenCode). */
function walkSessionFiles(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    let st;
    try {
      st = statSync(p);
    } catch {
      continue;
    }
    if (st.isDirectory()) walkSessionFiles(p, out);
    else if (name.endsWith(".jsonl") || name.endsWith(".json") || name.endsWith(".db")) out.push(p);
  }
  return out;
}

/**
 * Parser order for one file, by filename. OpenCode files go first
 * when the path carries them: a file under storage/message, a
 * msg_*.json file, or a SQLite DB — the other parsers find no entries
 * in those anyway, but OpenCode-first keeps the file's agent
 * unambiguous. Gemini session files are tried as Gemini first: a
 * Codex-shaped parser would otherwise misread a Gemini message's
 * `tokens.cached` as a cache-only Codex entry. The Cursor hook log is
 * tried as Cursor first: the other parsers find no entries in it
 * anyway, but Cursor-first keeps the file's agent unambiguous. The
 * manual log is tried as Manual first for the same reason (its
 * `cost_usd` field is only meaningful to the manual parser).
 * Everything else is tried Claude, then Codex, then Gemini, then
 * Cursor, then OpenCode.
 */
export function parsersForFile(file: string): ParserKind[] {
  const name = basename(file);
  if (
    name.endsWith(".db") ||
    name.startsWith("msg_") ||
    file.includes("storage/message")
  ) {
    return ["opencode", "claude", "codex", "gemini", "cursor", "manual"];
  }
  if (name.startsWith("manual-usage")) {
    return ["manual", "claude", "codex", "gemini", "cursor", "opencode"];
  }
  if (name.startsWith("cursor-usage")) {
    return ["cursor", "claude", "codex", "gemini", "manual", "opencode"];
  }
  if (name.startsWith("session-") || file.endsWith(".json")) {
    return ["gemini", "claude", "codex", "cursor", "manual", "opencode"];
  }
  return ["claude", "codex", "gemini", "cursor", "manual", "opencode"];
}

export function parseWithOrder(
  file: string,
  project: string | undefined,
  order: ParserKind[],
): ParseResult {
  for (const kind of order) {
    const r =
      kind === "claude"
        ? parseClaudeFile(file, project)
        : kind === "codex"
          ? parseCodexFile(file, project)
          : kind === "gemini"
            ? parseGeminiFile(file, project)
            : kind === "manual"
              ? parseManualFile(file, project)
              : kind === "opencode"
                ? parseOpencodeFile(file, project)
                : parseCursorFile(file, project);
    if (r.entries.length > 0) return r;
  }
  // No parser found entries: report the first parser's skipped count
  // so the user still hears that the file was unreadable.
  const first =
    order[0] === "claude"
      ? parseClaudeFile(file, project)
      : order[0] === "codex"
        ? parseCodexFile(file, project)
        : order[0] === "gemini"
          ? parseGeminiFile(file, project)
          : order[0] === "manual"
            ? parseManualFile(file, project)
            : order[0] === "opencode"
              ? parseOpencodeFile(file, project)
              : parseCursorFile(file, project);
  return first;
}

/** Project name is the parent directory of the session file, when present. */
function projectOf(file: string, baseDir: string): string | undefined {
  const rel = file.slice(baseDir.length + 1);
  const parts = rel.split("/");
  return parts.length > 1 ? parts[parts.length - 2] : undefined;
}

/** Project name for a Gemini session file: the folder above `chats/`. */
function projectOfGemini(file: string): string | undefined {
  const parts = file.split("/");
  const chatsIdx = parts.lastIndexOf("chats");
  return chatsIdx > 0 ? parts[chatsIdx - 1] : undefined;
}

export interface DiscoverOptions {
  logDir?: string;
  agent?: "claude" | "codex" | "gemini" | "cursor" | "opencode" | "manual" | "all";
}

/** Read every session log under the default (or given) directories. Read-only. */
export function discoverLogs(opts: DiscoverOptions = {}): ParseResult {
  const agent = opts.agent ?? "all";
  const entries: ParseResult["entries"] = [];
  let skippedLines = 0;
  const files: string[] = [];

  // A single explicit --log-dir is walked once: each file is tried in
  // filename order (Gemini first for session-* / .json files), so the
  // same file is never counted twice.
  if (opts.logDir) {
    // Exception: a --log-dir that IS an OpenCode data dir (SQLite DB
    // and/or storage/message tree) is read as one unit, so DB rows win
    // the dedup over JSON files with the same message id. Those files
    // are then excluded from the generic walk below.
    let claimedFiles = new Set<string>();
    if (looksLikeOpencodeDir(opts.logDir)) {
      const oc = parseOpencodeDir(opts.logDir);
      entries.push(...oc.entries);
      skippedLines += oc.skippedLines;
      files.push(...oc.files);
      claimedFiles = new Set(oc.files);
    }
    for (const f of walkSessionFiles(opts.logDir)) {
      if (claimedFiles.has(f)) continue;
      const r = parseWithOrder(f, projectOf(f, opts.logDir), parsersForFile(f));
      entries.push(...r.entries);
      skippedLines += r.skippedLines;
      files.push(...r.files);
    }
    entries.sort((a, b) => (a.timestampMs ?? 0) - (b.timestampMs ?? 0));
    return { entries, skippedLines, files };
  }

  if (agent === "claude" || agent === "all") {
    const dir = opts.logDir ?? defaultClaudeDir();
    for (const f of walkJsonl(dir)) {
      const r = parseClaudeFile(f, projectOf(f, dir));
      entries.push(...r.entries);
      skippedLines += r.skippedLines;
      files.push(...r.files);
    }
  }
  if (agent === "codex" || agent === "all") {
    const dir = opts.logDir ?? defaultCodexDir();
    for (const f of walkJsonl(dir)) {
      const r = parseCodexFile(f, projectOf(f, dir));
      entries.push(...r.entries);
      skippedLines += r.skippedLines;
      files.push(...r.files);
    }
  }
  if (agent === "gemini" || agent === "all") {
    const dir = opts.logDir ?? defaultGeminiDir();
    for (const f of walkGemini(dir)) {
      const r = parseGeminiFile(f, projectOfGemini(f));
      entries.push(...r.entries);
      skippedLines += r.skippedLines;
      files.push(...r.files);
    }
  }
  if (agent === "opencode" || agent === "all") {
    // SQLite first, then the legacy JSON fallback, DB rows winning the
    // dedup — all inside parseOpencodeDir, per data dir.
    // OPENCODE_DATA_DIR may list several dirs.
    for (const dir of defaultOpencodeDirs()) {
      const r = parseOpencodeDir(dir);
      entries.push(...r.entries);
      skippedLines += r.skippedLines;
      files.push(...r.files);
    }
  }
  if (agent === "cursor" || agent === "all") {
    // The Cursor hook log lives in ~/.agent-receipt, not in a session
    // tree: a single JSONL file, read directly. With --log-dir it is
    // picked up by the walk above (parsersForFile routes
    // cursor-usage*.jsonl to the Cursor parser first).
    if (!opts.logDir) {
      const f = join(defaultCursorDir(), CURSOR_USAGE_FILE);
      const r = parseCursorFile(f);
      entries.push(...r.entries);
      skippedLines += r.skippedLines;
      files.push(...r.files);
    }
  }
  if (agent === "manual" || agent === "all") {
    // The manual log lives next to the Cursor hook log, same pattern:
    // a single JSONL file written by `agent-receipt record`. With
    // --log-dir it is picked up by the walk above (parsersForFile
    // routes manual-usage*.jsonl to the Manual parser first).
    if (!opts.logDir) {
      const f = join(defaultCursorDir(), MANUAL_USAGE_FILE);
      const r = parseManualFile(f);
      entries.push(...r.entries);
      skippedLines += r.skippedLines;
      files.push(...r.files);
    }
  }
  entries.sort((a, b) => (a.timestampMs ?? 0) - (b.timestampMs ?? 0));
  return { entries, skippedLines, files };
}

/** Group entries by session id (falling back to file-derived grouping by project + day). */
export function groupBySession(
  entries: ParseResult["entries"],
): Map<string, ParseResult["entries"]> {
  const map = new Map<string, ParseResult["entries"]>();
  for (const e of entries) {
    const key =
      e.sessionId ??
      `${e.agent}:${e.project ?? "unknown"}:${(e.timestamp ?? "").slice(0, 10)}`;
    const list = map.get(key) ?? [];
    list.push(e);
    map.set(key, list);
  }
  return map;
}

export function sessionFileName(file: string): string {
  return basename(file, ".jsonl");
}
