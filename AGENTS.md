# AGENTS.md — agent-receipt

Instructions for any coding agent working in this repo. The skill at
`skills/agent-receipt/SKILL.md` is the full contract; this file is the
short version.

## What this is

A local-first CLI that turns AI coding-agent session logs into cost
receipts: per-session tokens and estimated dollars, cache-rewrite
accounting, resume forecasts, model-switch reports, before/after
comparison, and a ccusage-compatible export. No cloud, no uploads,
no telemetry, no paywall. MIT.

## Build & test

```bash
npm install && npm run build   # tsc -> dist/
npm test                       # build + node --test test/ (synthetic fixtures only)
node dist/cli.js --help
```

Node >= 20. No runtime dependencies.

## Rules

- **Numbers only from the CLI.** Every dollar, token count and
  percentage comes from `node dist/cli.js` output or a `receipt.json`
  it wrote. Never estimate, guess, or compute money by hand.
- **Dollars are estimates at published list prices, never a bill.**
  Say so every time a dollar figure is reported.
- **Cursor and manual entries are never priced from the price table.**
  Cursor bills through its own pool; a local / free-tier model is not
  a vendor-priced API call. A manual (`record`) entry carries dollars
  only when the user stated one with `--cost-usd`; that figure is
  user-reported, taken as given, never verified — say so when it is
  in a receipt (`userReportedCost: true`).
- **No logs, no receipt.** When no logs are found, say so. Never
  invent sessions, models, or amounts.
- **Don't push.** Local commits only. Pushing to GitHub needs the
  user's explicit go-ahead in chat.
- **Don't change the license** (MIT) and don't add a paywall, license
  check, telemetry, or ads.
- **Tests use synthetic fixtures only.** Never paste real session logs
  or real billing figures into tests, docs, or examples.
