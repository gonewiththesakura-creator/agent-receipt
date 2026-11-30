/**
 * Versioned pricing table.
 *
 * Prices are per 1,000,000 tokens, in USD.
 *
 * IMPORTANT — honesty note: these are the published list prices as
 * understood in November 2026 (Anthropic Claude and OpenAI model
 * pricing pages). Prices change, and the exact model ids in a user's
 * logs may not match this table. `priceFor()` returns null for an
 * unknown model instead of guessing: in that case the receipt reports
 * token counts only and says the price is unknown.
 *
 * Last verified 2026-11-29 against:
 *   - https://platform.claude.com/docs/en/about-claude/pricing
 *   - https://platform.openai.com/docs/pricing
 *   - https://ai.google.dev/gemini-api/docs/pricing
 * That check added the Gemini rows below. The Claude check found the
 * table was 3x too high for Claude Opus 4.5–4.8 (the old `claude-opus-4`
 * prefix priced them at Opus 4.1 rates) and was missing every Claude
 * 5-family, Fable and Mythos model, so those sessions reported tokens
 * only. Both are fixed below.
 *
 * 2026-11-29 re-verification (all three pages re-read):
 *   - Claude rows: all unchanged (Opus 5.5 $4/$20, Sonnet 5.5 $2/$10,
 *     Opus 4.5–4.8 $5/$25, Fable/Mythos 5.2 $8/$40, 5.1 $10/$50,
 *     Sonnet 5 $2/$10 via its Batch row — the page's Standard cells
 *     for Sonnet 5 render blank, batch $1/$5 implies $2/$10 standard).
 *     New notes, no price change: Claude 4.7+ models use a newer
 *     tokenizer (~30% more tokens for the same text — token counts,
 *     not prices, shift); US-only `inference_geo` adds a 1.1x
 *     multiplier and Fast mode doubles input/output on Fable 5.2 /
 *     Opus 5.5 / Opus 5 / Opus 4.8 — a receipt cannot see either
 *     setting, so the table keeps standard global pricing.
 *   - OpenAI GPT-6 family rows: unchanged (6.2-astra $8/$40,
 *     6.2-sol $2/$10, 6-astra $10/$50, 6.1-sol $2/$10, 6-cyber
 *     $20/$100, 6-rosalind $10/$50). GPT-5 / GPT-5-Codex / GPT-4
 *     rows were again not visible in the fetched copy of the page,
 *     so those entries are unchanged and still carry the 2026-11-20
 *     note below.
 *   - Gemini rows: added gemini-3.1-pro-preview and
 *     gemini-3-flash-preview (see below); 3.8/3.6-flash, 2.5-pro,
 *     2.5-flash(-lite) unchanged. gemini-2.5-pro's deprecation is now
 *     confirmed on the page: from 2026-12-01 its requests route to
 *     gemini-3.8-flash.
 *   - Deliberately NOT added: `gemini-3-pro-preview` — the Google
 *     pricing page no longer lists a text model under that id (the
 *     Pro line is now `gemini-3.1-pro-preview`), so there is no
 *     published price to put in the table; it stays tokens-only.
 *     `gemini-3-pro-image` — text I/O is priced as 3.1 Pro but image
 *     output is $120/1M, and a receipt cannot split text from image
 *     output, so no row. Gemini 4 Carbon / Argon — Standard rates
 *     are $2/$10 through 2026-11-30 and $4/$20 from 2026-12-01; a
 *     static row would be wrong within a day, so no row until the
 *     post-Dec-1 rates are the stable ones.
 *
 * Gemini rows (Standard paid tier, per 1M tokens, verified 2026-11-29):
 *   - gemini-3.1-pro-preview: $2.00 in / $12.00 out / $0.20 cached for
 *     prompts <= 200k tokens; $4.00 / $18.00 / $0.40 above 200k. The
 *     table uses the <= 200k rate, same convention as gemini-2.5-pro:
 *     a long-prompt session may be understated, and the receipt still
 *     says "estimate at list prices".
 *   - gemini-3-flash-preview: $0.50 in / $3.00 out / $0.05 cached
 *     (text/image/video; audio is $1.00/$0.10 — a receipt cannot
 *     split audio from text tokens, so audio sessions may be
 *     understated; the page calls it "our legacy Flash model").
 *   - gemini-3.8-flash and gemini-3.6-flash: $0.75 in / $3.75 out /
 *     $0.075 cached through 2026-12-31; $1.50 / $7.50 / $0.15 from
 *     2027-01-01. The table uses the through-2026-12-31 rates.
 *   - gemini-3.5-flash-lite: $0.30 / $2.50 / $0.03 (no expiry note).
 *   - gemini-2.5-pro: $1.25 / $10.00 / $0.125 for prompts <= 200k
 *     tokens; above 200k it is $2.50 / $15.00 / $0.25. The table uses
 *     the <= 200k rate: a long-prompt session may be understated, and
 *     the receipt still says "estimate at list prices". Deprecated:
 *     from 2026-12-01 requests route to gemini-3.8-flash.
 *   - gemini-2.5-flash: $0.30 / $2.50 / $0.03. Deprecated: from
 *     2026-12-01 requests route to gemini-3.5-flash-lite.
 *   - gemini-2.5-flash-lite: $0.10 / $0.40 / $0.01.
 *   - cacheWrite is 0 for every Gemini row: Gemini has no per-token
 *     cache-write charge (cache storage is billed per hour, which a
 *     receipt cannot attribute per request), so there is nothing to
 *     charge here — the parser never reports cacheWrite for Gemini.
 *   - "gemini-2.5-flash-lite" must stay before "gemini-2.5-flash" in
 *     the table or prefix matching would price it as Flash.
 *   - No generic "gemini" fallback: an unlisted Gemini model stays
 *     tokens-only rather than guessed from a family price.
 *
 * Deliberately NOT priced:
 *   - Claude Haiku 5.5: its price depends on prompt length (up to
 *     100k tokens vs over 100k), which a receipt cannot attribute per
 *     request, so it stays tokens-only rather than guessed.
 *   - Cursor (any model): Cursor bills through its own subscription
 *     usage pool / usage-based billing, not the model vendor's list
 *     price, so a Cursor entry must never be priced at the vendor
 *     rate even when its model id matches a table row (e.g. a Cursor
 *     turn on claude-sonnet-4-5 is not a $3/$15 Anthropic API call).
 *     priceFor()/costOf()/cacheWriteCost() return null for
 *     agent === "cursor"; Cursor receipts report tokens only. No
 *     per-token Cursor price table was verified (the cursor.com
 *     pricing page fetch on 2026-11-21 returned the wrong product's
 *     page), so none is invented here.
 *   - Manual records (agent === "manual"): a locally run or free-tier
 *     model id that happens to match a table row is not a vendor-priced
 *     API call either, so priceFor() returns null for "manual" too.
 *     A manual entry carries dollars only when the user states one
 *     with `record --cost-usd`; otherwise it reports tokens only.
 *   - Claude Sonnet 5 input/output are derived from the same page's
 *     Batch table (batch is a flat 50% discount: $1/$5 batch implies
 *     $2/$10 standard); the cache columns come from its main row.
 *   - GPT-5 / GPT-5-Codex rows were not visible on the OpenAI pricing
 *     page at verification time, so their earlier entries are unchanged
 *     and still carry the old version's uncertainty.
 *
 * Dollar figures produced from this table are ALWAYS estimates at
 * published list prices, not your invoice. Never present them as a
 * bill. See README.md "Honest limits".
 */
export interface ModelPrices {
  /** Fresh (uncached) input tokens. */
  input: number;
  /** Cache-write (creating a new cache entry) tokens. */
  cacheWrite: number;
  /** Cache-read (cache hit) tokens. */
  cacheRead: number;
  /** Output tokens. */
  output: number;
}

export const PRICE_TABLE_VERSION = "2026-11-29";
export const PRICE_TABLE_SOURCE =
  "Anthropic, OpenAI, and Google published list prices, verified 2026-11-29 against " +
  "platform.claude.com/docs/en/about-claude/pricing, " +
  "platform.openai.com/docs/pricing, and " +
  "ai.google.dev/gemini-api/docs/pricing. Verify against the vendor pricing page " +
  "before relying on any figure.";

/**
 * Price-table freshness: a table is only as honest as its last
 * verification. Vendor prices change — Gemini 3.6/3.8 Flash rates double
 * on 2027-01-01, and Opus 4.5–4.8 were once 3x too high in this very
 * table — and a stale table silently produces wrong dollars. Reports
 * therefore warn once the table is older than this many days. The
 * check is local (no network, no fetch), and a tokens-only report
 * never warns: it carries no dollar figure to distrust.
 */
export const PRICE_TABLE_MAX_AGE_DAYS = 30;

/** Whole days between a price-table version date and `asOf` (default: now). */
export function priceTableAgeDays(version: string, asOf: Date = new Date()): number {
  const verified = new Date(`${version}T00:00:00Z`);
  if (Number.isNaN(verified.getTime())) return 0;
  return Math.max(0, Math.floor((asOf.getTime() - verified.getTime()) / 86_400_000));
}

/**
 * One-line staleness warning for a report built from `version`, or null
 * when the table is fresh, the version is unparsable, or the report has
 * no dollar figures.
 */
export function priceTableStalenessWarning(
  version: string | undefined,
  hasDollarFigures: boolean,
  asOf: Date = new Date(),
): string | null {
  if (!hasDollarFigures || !version) return null;
  const days = priceTableAgeDays(version, asOf);
  if (days <= PRICE_TABLE_MAX_AGE_DAYS) return null;
  return (
    `Warning: price table v${version} is ${days} days old — vendor prices may have ` +
    `changed since it was verified; check the vendor pricing page before relying on $ figures.`
  );
}

/**
 * Prefixes that must never fall through to a family price: their price
 * depends on something a receipt cannot see, so guessing would be worse
 * than reporting tokens only. Checked before TABLE in priceFor().
 */
const UNPRICED_PREFIXES = [
  // Haiku 5.5: $0.10/$0.50 per 1M for prompts up to 100k tokens,
  // $0.50/$2.50 above that. The receipt does not track prompt length
  // per request, so no single price is correct.
  "claude-haiku-5-5",
];

/** Prefix-matched, in order. First match wins. */
const TABLE: Array<{ prefix: string; prices: ModelPrices }> = [
  // Claude family (Anthropic). Cache write 5m TTL; 1h TTL costs more.
  // Opus 5.5's cache read is 0.05x input ($0.20), not the usual 0.1x.
  { prefix: "claude-opus-5-5", prices: { input: 4, cacheWrite: 5, cacheRead: 0.2, output: 20 } },
  { prefix: "claude-opus-5", prices: { input: 5, cacheWrite: 6.25, cacheRead: 0.5, output: 25 } },
  // Opus 4.5–4.8 dropped to $5/$25; Opus 4 / 4.1 stay at $15/$75 below.
  // These must come before "claude-opus-4" or they would be priced 3x high.
  { prefix: "claude-opus-4-8", prices: { input: 5, cacheWrite: 6.25, cacheRead: 0.5, output: 25 } },
  { prefix: "claude-opus-4-7", prices: { input: 5, cacheWrite: 6.25, cacheRead: 0.5, output: 25 } },
  { prefix: "claude-opus-4-6", prices: { input: 5, cacheWrite: 6.25, cacheRead: 0.5, output: 25 } },
  { prefix: "claude-opus-4-5", prices: { input: 5, cacheWrite: 6.25, cacheRead: 0.5, output: 25 } },
  { prefix: "claude-opus-4", prices: { input: 15, cacheWrite: 18.75, cacheRead: 1.5, output: 75 } },
  { prefix: "claude-opus", prices: { input: 15, cacheWrite: 18.75, cacheRead: 1.5, output: 75 } },
  { prefix: "claude-sonnet-5-5", prices: { input: 2, cacheWrite: 2.5, cacheRead: 0.1, output: 10 } },
  { prefix: "claude-sonnet-5", prices: { input: 2, cacheWrite: 2.5, cacheRead: 0.2, output: 10 } },
  { prefix: "claude-sonnet-4", prices: { input: 3, cacheWrite: 3.75, cacheRead: 0.3, output: 15 } },
  { prefix: "claude-sonnet", prices: { input: 3, cacheWrite: 3.75, cacheRead: 0.3, output: 15 } },
  { prefix: "claude-haiku-4", prices: { input: 1, cacheWrite: 1.25, cacheRead: 0.1, output: 5 } },
  { prefix: "claude-haiku", prices: { input: 1, cacheWrite: 1.25, cacheRead: 0.1, output: 5 } },
  // Fable / Mythos: cache read is 0.025x input, except Fable/Mythos 5 (0.1x).
  { prefix: "claude-fable-5-2", prices: { input: 8, cacheWrite: 10, cacheRead: 0.2, output: 40 } },
  { prefix: "claude-fable-5-1", prices: { input: 10, cacheWrite: 12.5, cacheRead: 0.25, output: 50 } },
  { prefix: "claude-fable-5", prices: { input: 10, cacheWrite: 12.5, cacheRead: 1, output: 50 } },
  { prefix: "claude-mythos-5-2", prices: { input: 8, cacheWrite: 10, cacheRead: 0.2, output: 40 } },
  { prefix: "claude-mythos-5-1", prices: { input: 10, cacheWrite: 12.5, cacheRead: 0.25, output: 50 } },
  { prefix: "claude-mythos-5", prices: { input: 10, cacheWrite: 12.5, cacheRead: 1, output: 50 } },
  // Codex / OpenAI family. Cached input is the cache-read price.
  // GPT-6 variants verified 2026-11-19; the generic gpt-6 / gpt-5 / gpt-4
  // entries below are unchanged from the previous table version.
  { prefix: "gpt-6.2-astra", prices: { input: 8, cacheWrite: 10, cacheRead: 0.4, output: 40 } },
  { prefix: "gpt-6.2-sol", prices: { input: 2, cacheWrite: 2.5, cacheRead: 0.1, output: 10 } },
  { prefix: "gpt-6-astra", prices: { input: 10, cacheWrite: 12.5, cacheRead: 1, output: 50 } },
  { prefix: "gpt-6.1-sol", prices: { input: 2, cacheWrite: 2.5, cacheRead: 0.1, output: 10 } },
  { prefix: "gpt-6-cyber", prices: { input: 20, cacheWrite: 25, cacheRead: 2, output: 100 } },
  { prefix: "gpt-6-rosalind", prices: { input: 10, cacheWrite: 12.5, cacheRead: 1, output: 50 } },
  { prefix: "gpt-6", prices: { input: 1.25, cacheWrite: 1.25, cacheRead: 0.125, output: 10 } },
  { prefix: "gpt-5-codex", prices: { input: 1.25, cacheWrite: 1.25, cacheRead: 0.125, output: 10 } },
  { prefix: "gpt-5", prices: { input: 1.25, cacheWrite: 1.25, cacheRead: 0.125, output: 10 } },
  { prefix: "gpt-4", prices: { input: 2.5, cacheWrite: 2.5, cacheRead: 0.25, output: 10 } },
  { prefix: "codex", prices: { input: 1.25, cacheWrite: 1.25, cacheRead: 0.125, output: 10 } },
  // Gemini family (Google). Cache write is 0: no per-token charge (see header).
  // Order matters: "gemini-2.5-flash-lite" before "gemini-2.5-flash".
  { prefix: "gemini-3.1-pro-preview", prices: { input: 2, cacheWrite: 0, cacheRead: 0.2, output: 12 } },
  { prefix: "gemini-3-flash-preview", prices: { input: 0.5, cacheWrite: 0, cacheRead: 0.05, output: 3 } },
  { prefix: "gemini-3.8-flash", prices: { input: 0.75, cacheWrite: 0, cacheRead: 0.075, output: 3.75 } },
  { prefix: "gemini-3.6-flash", prices: { input: 0.75, cacheWrite: 0, cacheRead: 0.075, output: 3.75 } },
  { prefix: "gemini-3.5-flash-lite", prices: { input: 0.3, cacheWrite: 0, cacheRead: 0.03, output: 2.5 } },
  { prefix: "gemini-2.5-pro", prices: { input: 1.25, cacheWrite: 0, cacheRead: 0.125, output: 10 } },
  { prefix: "gemini-2.5-flash-lite", prices: { input: 0.1, cacheWrite: 0, cacheRead: 0.01, output: 0.4 } },
  { prefix: "gemini-2.5-flash", prices: { input: 0.3, cacheWrite: 0, cacheRead: 0.03, output: 2.5 } },
];

/**
 * Price row for a model, or null when the model is unpriced.
 *
 * `agent` matters: a Cursor entry is never priced, even when its model
 * id matches a table row — Cursor bills through its own pool, not the
 * vendor's list price, so pricing it at the vendor rate would invent
 * a dollar figure. The same holds for a manual entry (agent
 * "manual"): a locally run or free-tier model is not a vendor-priced
 * API call. Callers that have a LogEntry pass e.agent.
 */
export function priceFor(
  model: string | undefined,
  agent?: string,
): ModelPrices | null {
  if (!model) return null;
  if (agent === "cursor" || agent === "manual") return null;
  const lower = model.toLowerCase();
  // Never guess from a family fallback for these: their price depends on
  // something the receipt cannot see (e.g. Haiku 5.5's prompt-length tier).
  for (const prefix of UNPRICED_PREFIXES) {
    if (lower.startsWith(prefix)) return null;
  }
  for (const entry of TABLE) {
    if (lower.startsWith(entry.prefix)) return entry.prices;
  }
  return null;
}

/** Cost in USD for one usage record, or null if the model price is unknown. */
export function costOf(
  model: string | undefined,
  usage: { input: number; cacheWrite: number; cacheRead: number; output: number },
  agent?: string,
): number | null {
  const p = priceFor(model, agent);
  if (!p) return null;
  const perMillion = 1_000_000;
  return (
    (usage.input * p.input +
      usage.cacheWrite * p.cacheWrite +
      usage.cacheRead * p.cacheRead +
      usage.output * p.output) /
    perMillion
  );
}

/** Cache-write-only cost (used by the resume forecast). Null if price unknown. */
export function cacheWriteCost(
  model: string | undefined,
  tokens: number,
  agent?: string,
): number | null {
  const p = priceFor(model, agent);
  if (!p) return null;
  return (tokens * p.cacheWrite) / 1_000_000;
}
