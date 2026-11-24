# agent-receipt

[![Tests](https://github.com/gonewiththesakura-creator/agent-receipt/actions/workflows/test.yml/badge.svg)](https://github.com/gonewiththesakura-creator/agent-receipt/actions/workflows/test.yml)

A cost receipt for AI coding agents. Local-first, no cloud, no uploads.

## Sponsors

> 欢迎赞助本项目。赞助是自愿的，不解锁任何功能——核心功能永远
> 开源免费（MIT），现在没有任何付费墙。赞助只用于支持维护。
>
> 联系与赞助请走 GitHub：[gonewiththesakura-creator/agent-receipt](https://github.com/gonewiththesakura-creator/agent-receipt)
> 的 Issues / Discussions。
>
> （目前暂无赞助商。变现方向见 [docs/monetization.md](docs/monetization.md)。）

## The problem

Your AI coding bill is rarely dominated by code written. It is dominated
by context cache rewrites, silent model switches, and subscription quota
burned by session resumes — and budget alerts are not hard caps.

`agent-receipt` parses the session logs already on your machine
(Claude Code, Codex CLI, Gemini CLI — and Cursor, via a hook that
captures the per-turn token counts Cursor itself never writes to
disk), and gives you three things:

1. **A receipt** — per-session cost, split into fresh input / cache
   read / cache write / output, with cache rewrites and subagent work
   listed separately.
2. **An explanation** — plain-language lines saying *why* it was
   expensive (cache rewrite after a long gap, a model switch, a
   subagent loop).
3. **A cap** — a hard stop when a session's incremental cost reaches
   the limit you set, with an evidence receipt explaining why it stopped.

## Quick start

```bash
git clone https://github.com/gonewiththesakura-creator/agent-receipt.git
cd agent-receipt && npm install && npm run build
node dist/cli.js daily

# Receipt for today (reads ~/.claude/projects, ~/.codex/sessions, ~/.gemini/tmp, and the Cursor hook log ~/.agent-receipt/cursor-usage.jsonl)
node dist/cli.js daily
# Weekly report: the 3 most expensive sessions of the last 7 days, each with its main cost driver
node dist/cli.js weekly [--date YYYY-MM-DD] [--days N] [--out ./reports]
# Receipt for a whole month (defaults to the current month)
node dist/cli.js monthly [--month YYYY-MM]
# Receipt for one session by id
node dist/cli.js session <id>
# Receipt for the latest session, and write receipt.md / receipt.json
node dist/cli.js receipt --out ./receipts
# Receipt for one session file
node dist/cli.js receipt --file ~/.claude/projects/my-proj/<session>.jsonl
# Did a change actually save anything? Compare two days, or two receipt files
node dist/cli.js compare --before-date 2026-11-15 --after-date 2026-11-22
node dist/cli.js compare --before ./before/receipt.json --after ./after/receipt.json
# What will resuming this session cost?
node dist/cli.js resume --forecast --file <session>.jsonl
# Where did model switches burn money?
node dist/cli.js check --file <session>.jsonl
# Run an agent under a $5 cap (API billing)
node dist/cli.js run --cap 5 -- claude
# ...or under a 5-hour-window quota share (subscription billing)
node dist/cli.js run --cap 0 --quota-pct 80 --quota-tokens 200000 -- codex exec "fix the tests"
```

## Example receipt

```
agent-receipt — session cost receipt
====================================================
Agent:                claude
Session:              s-1
Models:               claude-sonnet-4-5, claude-opus-4-1
Messages:             5

Tokens
----------------------------------------------------
  Fresh input:        14,500
  Cache read:         110,000
  Cache write:        100,000
  Output:             4,300
  Total:              228,800

Cost (estimate)
----------------------------------------------------
  Total:              $0.7140
  Cache rewrites:     1 rewrite(s), 50,000 tokens, $0.1875
  Subagents:          $0.0675
  Resume rewrites:    1 resume(s), $0.1875
  5h-window tokens:   228,800

Why it was expensive
----------------------------------------------------
  1. $0.1875 (26% of this receipt) went to cache rewrites — 1 rewrite(s)
     of 50,000 tokens. Resuming a large session after the cache TTL expires
     re-writes the whole context. Compact the session before pausing, or
     resume sooner.
  2. Model switch claude-sonnet-4-5 → claude-opus-4-1: the segment after
     the switch cost $0.2475 (35%). Confirm before switching to a more
     expensive model.
```

The numbers above are from the synthetic fixture in
`test/fixtures/claude-session.jsonl` — small made-up numbers, not a real
bill. See `docs/receipt-example.md` for the same receipt in Markdown.

## As a skill (Claude Code, Codex, Cursor)

`agent-receipt` ships as a skill (see `skills/agent-receipt/`,
built after the [Agent Skills spec](https://agentskills.io/specification)
and Anthropic's [anthropics/skills](https://github.com/anthropics/skills)
repo): ask your coding agent about session cost and it loads the skill.

Install as a plugin marketplace (in Claude Code):

```
/plugin marketplace add gonewiththesakura-creator/agent-receipt
/plugin install agent-receipt@agent-receipt-marketplace
```

Or copy the skill by hand:

```bash
cp -r skills/agent-receipt ~/.claude/skills/agent-receipt
```

Then just ask, for example: “这次会话花了多少钱？” / “为什么这么贵？”
/ “resume 一下要多少钱？” / “帮我把这次任务控在 5 美元内。”
The skill routes each question to the CLI (`receipt`, `explain`,
`resume --forecast`, `check`, `run --cap`) — every number it reports
comes from the CLI's deterministic output, never from the model's own
arithmetic. Details: `skills/agent-receipt/SKILL.md`.

Codex and Cursor ship the same skill from the same directory: the repo
also carries `.codex-plugin/plugin.json` and `.cursor-plugin/plugin.json`
(layout follows obra/superpowers, which ships one plugin manifest per
host). Installing from this repo in a real Codex or Cursor has not been
verified yet — the manifests are there, the install path is still
unproven, same caveat as the Claude Code marketplace command above.

## 状态栏（Status line）

想在 Claude Code 状态栏里常驻看到当前会话花了多少钱，用 `statusline`
命令（灵感来自 ccusage 的 `ccusage statusline`）：

```bash
node dist/cli.js statusline
```

输出严格只有一行，例如（合成夹具的真实输出）：

```
💰 $0.71 · 228.8k tokens · 26% rewrite · switch +$0.25
```

在 Claude Code 的 `settings.json` 里接上（`~/.claude/settings.json`）：

```json
{
  "statusLine": {
    "type": "command",
    "command": "node /绝对路径/agent-receipt/dist/cli.js statusline"
  }
}
```

注意：

- 路径必须是绝对路径，且要先跑过 `npm run build`（`dist/cli.js` 由构建生成）。
- 它只读本地日志，不发网络、不写文件；没有当天日志时只输出一行
  `agent-receipt: no logs found`，不编数据。
- 订阅用户（不看美元）可以加 `--no-cost`，只显示 token 数与占比。
- 显示规则：美元两位小数；有模型不在标价表里时不显示美元，只显示
  token 数并提示 `no $ price`；缓存重写占比 ≥20% 才显示 `N% rewrite`；
  模型切换后段成本占比 ≥15% 才显示 `switch +$X.XX`。

## Before / after comparison

Switched models, installed a token-saving plugin, started compacting
before pausing — did it actually save anything? `compare` diffs two
receipts (two dates built from local logs, or two `receipt.json` files
written by `receipt --out`) and reports the change per metric, with a
one-line verdict naming the biggest driver:

```bash
node dist/cli.js compare --before-date 2026-11-15 --after-date 2026-11-22
node dist/cli.js compare --before ./before/receipt.json --after ./after/receipt.json
```

Both sides are deterministic receipts, so the delta is a comparison of
two measured receipts, not an estimate of savings. If either side has
an unknown dollar total (a model with no price in the table, or a
Cursor tokens-only receipt), the dollar rows say "unknown" and the
verdict falls back to tokens — it never invents a price. This is also
how to check a third party's savings claim (for example a plugin
advertising "-31% token quota"): run your own receipts before and
after, and compare them.

## How it works

- **Sources.** Claude Code: `~/.claude/projects/<project>/<session>.jsonl`
  (messages with `usage: {input_tokens, output_tokens,
  cache_creation_input_tokens, cache_read_input_tokens}`). Codex CLI:
  `~/.codex/sessions/**/*.jsonl`, parsed best-effort — Codex log
  formats vary, so unknown fields are skipped and unknown lines are
  counted, never fatal. Gemini CLI: `~/.gemini/tmp/<project>/chats/
  session-*.json` (older, one object with a `messages` array) or
  `session-*.jsonl` (current, one message per line), with
  `tokens: {input, cached, output}` on assistant messages. The input
  figure already includes cached tokens, so the fresh input is
  input − cached (ccusage's rule — otherwise the same tokens would be
  counted twice); thinking tokens bill at the output rate and are
  added to output. Cursor: there is no transcript parser, because
  Cursor writes no token counts to disk — its CLI transcripts carry
  no timestamps, token counts, or tool results, and the IDE's
  state.vscdb rarely carries token counts either. Instead
  `hooks/log-cursor-usage.mjs`, registered as an `afterAgentResponse`
  hook in `~/.cursor/hooks.json` (see `hooks/cursor-hooks.example.json`),
  captures the per-turn token counts from the hook payload and appends
  them to `~/.agent-receipt/cursor-usage.jsonl`, which
  `daily --agent cursor` reads. Only the four token numbers plus ids
  are logged — never prompt or response text.
- **Pricing.** `src/pricing/prices.ts` is a versioned table
  (current version `2026-11-20`, verified that day against the
  Anthropic, OpenAI, and Google pricing pages) of published list prices. It
  covers the Claude 5 family, Fable, Mythos, GPT-6 variants, and Gemini
  (3.8/3.6 Flash, 3.5 Flash-Lite, 2.5 Pro/Flash/Flash-Lite); the
  2026-11-19 check fixed Opus 4.5–4.8, which the old table had priced
  3x too high. Claude Haiku 5.5 is intentionally unpriced — its price
  depends on prompt length, which a receipt cannot attribute, so it
  reports tokens only. Two Gemini caveats, both in the table header:
  Gemini 2.5 Pro is priced at its ≤200k-token rate (above 200k it
  costs more), and Gemini 3.6/3.8 Flash rates double on 2027-01-01.
  Cursor is tokens-only by design: Cursor bills through its own
  subscription usage pool, not the model vendor's list price, so a
  Cursor turn is never priced at the vendor rate even when its model
  id matches a table row.
  Dollar figures are **estimates at published
  list prices, not your invoice**.
  A model with no price in the table reports token counts only and says
  so on the receipt — it never guesses a price.
- **Subscription vs API.** Subscription users have no dollar bill, so
  their cost is shown in tokens and 5-hour-window share. Dollar caps
  apply to API billing; subscription enforcement uses `--quota-pct`
  against a `--quota-tokens` budget you supply. The two are never mixed.
- **Cache rewrites.** A cache-write on any message after the first, or
  after a gap longer than the cache TTL (default 60 minutes), is counted
  as a rewrite and priced separately. A resume after a >TTL gap is
  counted as a resume rewrite.
- **The cap.** `run --cap` snapshots the cost in your local logs, spawns
  the child in its own process group, and polls the logs. When the
  incremental cost since the snapshot reaches the cap, it kills the
  process group and writes `cap-evidence.json` / `cap-evidence.md`
  explaining why it stopped.

## Architecture: deterministic calculation + LLM explanation

There are two layers, and they never mix (the split follows
alibaba/open-code-review's "deterministic engineering × agent" pattern:
deterministic code guarantees the result, the model only decides
the wording):

- **Deterministic layer (`src/receipt/`, `src/parsers/`, `src/pricing/`).**
  Every amount, token count, cache rewrite, resume cost and model-switch
  segment cost is computed here, from local logs and a versioned price
  table. It is reproducible: the same log file run twice produces a
  byte-identical receipt (covered by a test). It never calls a model.
- **Explanation layer (`src/explain/`).** It only reads a finished
  receipt and writes plain-language lines about *why* it was expensive.
  It never recomputes a number: every dollar amount, percentage and
  token count in its output must already exist as a field in the
  receipt, enforced by `verifyExplanation()`. The rule-based
  explainer (`explainReceipt()`) needs no model at all.
- **LLM adapter (`src/explain/llm.ts`, optional).** If you want a model
  to write the explanation, it receives only the receipt JSON — never
  log text or prompts — and every line it returns is verified the same
  way; lines with numbers that are not in the receipt are dropped, not
  fixed up. See `docs/explain-llm-adapter.md`.

**The red line: the LLM explains, it never calculates.** Numbers come
from the deterministic layer; the model only turns them into sentences.

## Privacy

All parsing happens on your machine. No logs, prompts, or API keys leave
the machine. Receipts store token counts, model names, tool names and
cost numbers — never prompt text. There are no network calls at runtime.

## Honest limits

Read this before relying on the tool:

- **Estimates, not bills.** Dollar figures use a versioned list-price
  table. Your invoice may differ (discounts, different TTLs, plan
  changes). The table version is printed on every receipt.
- **Prices go stale.** The bundled price table is verified against
  vendor pages on the date printed on every receipt. Once it is more
  than 30 days old, receipts, weekly reports, forecasts and
  comparisons print a warning to re-check vendor prices before
  trusting $ figures. Tokens-only reports never warn — they carry no
  dollars to distrust. The check is local; nothing is fetched.
- **The cap can be one request late.** `run --cap` polls log files, so
  a request that starts just before the cap is hit may still complete.
  It is a local enforcement aid, not a mathematical guarantee of zero
  overshoot. It also only sees spend the agent writes to local logs;
  delayed or missing logs are invisible to it.
- **Model switches are reported, not blocked.** v0.1's `check` command
  finds switches in a session log and prices the segment after them.
  The hook in `hooks/` only *logs* the model seen at session start —
  Claude Code hooks run around tool calls, not around the model's choice
  of model, so a switch cannot be vetoed mid-flight by a hook. Do not
  configure the hook expecting confirmation prompts.
- **Cursor is hook-only, editor-only, and tokens-only.** Cursor
  writes no token counts to disk, so there is no Cursor transcript
  parser: usage appears only if you install
  `hooks/log-cursor-usage.mjs` as an `afterAgentResponse` hook, and
  only for turns in the Cursor editor (interactive mode). Cursor CLI
  non-interactive runs do not emit `afterAgentResponse` at all, and
  subagent turns carry no token counts in hooks, so both are invisible
  to this tool — a Cursor receipt is a lower bound, not the whole
  bill. Cursor entries report token counts only, never dollars
  (Cursor bills through its own pool, not vendor list prices), and
  the model id may be absent from the hook payload, in which case the
  receipt says so.
- **Log formats change.** Vendors change local log shapes and prices
  without notice. Unknown lines are skipped and counted; unknown models
  report tokens only. If a vendor changes its format, receipts may go
  quiet rather than wrong — check the "skipped lines" count.
- **The motivating numbers are unverified.** The pain-point research
  behind this project cites forum reports (for example, a cache rewrite
  costing a large share of a session, or a resume burning much of a
  5-hour window). Those figures are **unverified secondary claims** and
  appear nowhere in this code, README, or tests as facts. Tests use
  small synthetic fixtures only.
- **Not a substitute for the vendor console.** For API billing, the
  Anthropic / OpenAI console is the authoritative bill. This tool tells
  you *why* a session was expensive; the console tells you what you owe.

## Development

```bash
npm install
npm run build     # tsc -> dist/
npm test          # build + node --test test/ (synthetic fixtures only)
node dist/cli.js --help
```

Node >= 20. No runtime dependencies; TypeScript is a dev dependency only.

## Roadmap

- **v0.1**: Claude Code + Codex receipts, API hard cap,
  model-switch report + logging hook, resume forecast.
- **v0.2** (in development): Claude Code skill + plugin marketplace (plus
  Codex / Cursor plugin manifests), deterministic /
  explanation layer split, Gemini CLI parser (done 2026-11-20),
  Cursor hook capture (done 2026-11-21 — a transcript parser is
  impossible, Cursor writes no token counts to disk; the hook log
  is the only source), idle
  auto-compact suggestions, Claude Code 状态栏 statusline.
  Weekly report (`weekly`: the three most expensive sessions of the
  window, each with its main cost driver) is done. Before/after
  comparison (`compare`: two dates or two receipt files, with the
  biggest saving driver named) is done 2026-11-22.
- **v1.0**: team roll-up from exported receipts, price-table freshness
  checks (staleness warning done 2026-11-23 — receipts warn once the
  table is over 30 days old; no network fetch), export compatible with
  ccusage-style reports.

## Support & consulting

- **Sponsors.** See the Sponsors section at the top — voluntary, no
  paywall, no unlocked features. The open-core plan is in
  [docs/monetization.md](docs/monetization.md).
- **Consulting.** Deployment support (wiring receipts into your team's
  agent workflow) and feature work (custom receipt formats and reports)
  are welcome. Reach out via GitHub Issues / Discussions on
  [gonewiththesakura-creator/agent-receipt](https://github.com/gonewiththesakura-creator/agent-receipt)
  — no email is published for this project.

## License

MIT — see `LICENSE`. Copyright 2026 gonewiththesakura-creator.
