#!/usr/bin/env node
/**
 * Cursor hook: log per-turn token usage.
 *
 * Wire it up in ~/.cursor/hooks.json (user-wide) or .cursor/hooks.json
 * (one project), e.g. as in hooks/cursor-hooks.example.json:
 *   { "version": 1, "hooks": { "afterAgentResponse": [
 *     { "command": "node ~/.agent-receipt/hooks/log-cursor-usage.mjs", "timeout": 5 }
 *   ] } }
 *
 * Why a hook at all: Cursor writes no token counts to disk. Its CLI
 * transcripts (under ~/.cursor/chats, and under ~/.cursor/projects in
 * agent-transcripts subfolders) carry no timestamps, token counts, or
 * tool results, and the IDE's state.vscdb rarely carries token counts
 * either. The only place per-turn token counts exist is
 * the `afterAgentResponse` hook payload in the Cursor editor
 * (interactive mode), which carries input_tokens, output_tokens,
 * cache_read_tokens and cache_write_tokens (verified 2026-11-21
 * against the Cursor forum staff reply, chrisnas's hook-payload
 * write-up, and VibeCorral's Cursor CLI guide).
 *
 * What it does: reads the hook JSON payload from stdin and, only when
 * the payload carries token counts, appends one line to
 * ~/.agent-receipt/cursor-usage.jsonl with the timestamp, the four
 * token counts, conversation/generation ids, the model id if present,
 * and the workspace basename. `agent-receipt daily --agent cursor`
 * reads that file.
 *
 * What it does NOT do, and never will:
 * - It never logs prompt or response text. Hook payloads can contain
 *   user prompts, file contents, shell output, and secrets; this hook
 *   extracts only the four token numbers plus ids, and drops the rest.
 * - It never blocks or steers Cursor. It always writes exactly "{}"
 *   to stdout and exits 0 (Cursor reads a JSON response from stdout;
 *   exit code 2 would block the action, so this hook never exits 2
 *   and never returns permission / continue / updated_input fields).
 * - It cannot see Cursor CLI non-interactive runs: Cursor does not
 *   emit afterAgentResponse/stop there at all, so those turns simply
 *   never reach this hook. Subagent turns carry no token counts in
 *   hooks either, so they never appear in the log.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, basename } from "node:path";

function num(v) {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0;
}

function str(v) {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => (input += chunk));
process.stdin.on("end", () => {
  // Always answer with a no-op JSON object and exit 0: stdout is the
  // hook protocol, not a log stream, and this hook must never block
  // or steer the agent. Everything below is best-effort.
  try {
    // A BOM at the start makes JSON.parse reject an otherwise valid
    // payload (Cursor has been observed emitting one).
    const payload = JSON.parse((input || "{}").replace(/^\uFEFF/, ""));
    const inputTokens = num(payload?.input_tokens);
    const outputTokens = num(payload?.output_tokens);
    const cacheRead = num(payload?.cache_read_tokens);
    const cacheWrite = num(payload?.cache_write_tokens);
    // No token counts (e.g. a `stop` event, which carries status and
    // loop count but no tokens): nothing to log, exit quietly.
    if (inputTokens + outputTokens + cacheRead + cacheWrite === 0) return;
    const roots = payload?.workspace_roots;
    const project = Array.isArray(roots) && typeof roots[0] === "string"
      ? basename(roots[0].replace(/^'/, ""))
      : undefined;
    const dir = join(homedir(), ".agent-receipt");
    mkdirSync(dir, { recursive: true });
    appendFileSync(
      join(dir, "cursor-usage.jsonl"),
      JSON.stringify({
        ts: new Date().toISOString(),
        event: str(payload?.hook_event_name),
        conversation_id: str(payload?.conversation_id),
        generation_id: str(payload?.generation_id),
        model: str(payload?.model ?? payload?.model_id),
        project,
        input_tokens: inputTokens,
        output_tokens: outputTokens,
        cache_read_tokens: cacheRead,
        cache_write_tokens: cacheWrite,
      }) + "\n",
      "utf8",
    );
  } catch {
    // Not JSON, or the log write failed — never let the observer break
    // the observed. Stay silent; stdout still gets "{}" below.
  } finally {
    process.stdout.write("{}");
    process.exit(0);
  }
});
