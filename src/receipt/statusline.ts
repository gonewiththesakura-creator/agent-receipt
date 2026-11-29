/**
 * 状态栏一行输出（ccusage 的 `statusline` 模式的同类能力）。
 *
 * 只读 buildReceipt() 算好的收据字段，不自己算钱、不读日志。
 * 输出严格一行，供 Claude Code 的 statusLine hook 直接显示。
 */
import { readSync } from "node:fs";
import { totalTokens } from "../types.js";
import type { Receipt } from "./receipt.js";

export interface StatuslineOptions {
  /** 不显示任何美元数字（订阅用户适用：只看 token 数与占比）。 */
  noCost?: boolean;
}

/** token 紧凑格式：228800 -> "228.8k"，999 -> "999"，1500000 -> "1.5M"。 */
export function compactTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${trimOneDecimal(n / 1000)}k`;
  return `${trimOneDecimal(n / 1_000_000)}M`;
}

function trimOneDecimal(v: number): string {
  const s = v.toFixed(1);
  return s.endsWith(".0") ? s.slice(0, -2) : s;
}

/** 缓存重写占比：有美元成本时按成本占比算，否则按 token 占比算。 */
function rewriteShare(r: Receipt): number {
  if (r.costUsd !== null && r.costUsd > 0 && r.cacheRewriteCostUsd !== null) {
    return r.cacheRewriteCostUsd / r.costUsd;
  }
  const total = totalTokens(r.usage);
  if (total <= 0) return 0;
  return r.cacheRewriteTokens / total;
}

/** 最近一次模型切换后段的成本占比；没有可用的美元成本时返回 null。 */
function lastSwitchShare(r: Receipt): number | null {
  const sw = r.modelSwitches[r.modelSwitches.length - 1];
  if (!sw) return null;
  if (r.costUsd === null || r.costUsd <= 0) return null;
  if (sw.segmentCostUsd === null) return null;
  return sw.segmentCostUsd / r.costUsd;
}

/**
 * 渲染状态栏一行，格式示例：
 *   💰 $0.71 · 228.8k tokens · 26% rewrite · switch +$0.25
 *
 * 规则（只读收据字段）：
 * - 有美元估算时显示 `$X.XX`（两位小数）；costUsd 为 null 时不显示美元，
 *   只显示 token 数并加 `no $ price` 提示。
 * - 只在缓存重写占比 >= 20% 时追加 `N% rewrite`。
 * - 有模型切换且切换后段成本占比 >= 15% 时追加 `switch +$X.XX`。
 * - opts.noCost 时不显示任何美元数字，只显示 token 数与 rewrite 占比。
 */
export function renderStatusline(r: Receipt, opts: StatuslineOptions = {}): string {
  const parts: string[] = [];

  // 美元：有估算才显示；null 表示有模型不在标价表里，不编价格。
  if (!opts.noCost && r.costUsd !== null) {
    parts.push(`💰 $${r.costUsd.toFixed(2)}`);
  }
  parts.push(`${compactTokens(totalTokens(r.usage))} tokens`);
  if (!opts.noCost && r.costUsd === null) {
    parts.push("no $ price");
  }

  // 缓存重写占比 >= 20% 才值得在状态栏占位置。
  const rewritePct = Math.round(rewriteShare(r) * 100);
  if (rewritePct >= 20) {
    parts.push(`${rewritePct}% rewrite`);
  }

  // 最近一次模型切换：后段成本占比 >= 15% 才提示。
  if (!opts.noCost) {
    const share = lastSwitchShare(r);
    const sw = r.modelSwitches[r.modelSwitches.length - 1];
    // share 非 null 时，lastSwitchShare 已保证 segmentCostUsd 非 null。
    if (share !== null && share >= 0.15 && sw?.segmentCostUsd !== null) {
      parts.push(`switch +$${sw.segmentCostUsd.toFixed(2)}`);
    }
  }

  return parts.join(" · ");
}

/**
 * Claude Code statusLine 实时模式：读它发到 stdin 的会话 JSON。
 *
 * 官方契约（code.claude.com/docs/en/statusline，2026-11-28 查阅）：
 * Claude Code 把会话快照以 JSON 发到 stdin，脚本印什么它就显示什么。
 * 可用的字段（全部可选，缺了就省略该段）：
 * - `model.display_name` / `model.id`：当前模型；
 * - `context_window.used_percentage`：上下文窗口已用占比；
 * - `cost.total_cost_usd`：本会话估算成本，Claude Code 客户端按标价
 *   算的，可能与账单不同，`/clear` 后归零——这是它给的数字，我们
 *   只原样显示，绝不和收据的成本相加（会重复计算）；
 * - `rate_limits.five_hour.used_percentage`：5 小时用量占比。
 * 7 天占比故意不放：它变化慢，`weekly` 已覆盖，状态栏只留快变量。
 *
 * 没有任何可用字段时返回 null，调用方回落到日志模式。
 * 输出严格一行，例如：
 *   💰 $1.23 · Opus 4.5 · ctx 42% · 5h 63%
 */
export function renderStatuslineFromSession(
  input: unknown,
  opts: StatuslineOptions = {},
): string | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const obj = input as Record<string, unknown>;
  const parts: string[] = [];

  const cost = asObject(obj.cost);
  const sessionUsd = asFiniteNumber(cost?.total_cost_usd);
  if (!opts.noCost && sessionUsd !== null) {
    parts.push(`💰 $${sessionUsd.toFixed(2)}`);
  }

  const model = asObject(obj.model);
  const modelName = asNonEmptyString(model?.display_name) ?? asNonEmptyString(model?.id);
  if (modelName !== null) parts.push(modelName);

  const ctx = asObject(obj.context_window);
  const ctxPct = asFiniteNumber(ctx?.used_percentage);
  if (ctxPct !== null) parts.push(`ctx ${Math.round(ctxPct)}%`);

  const limits = asObject(obj.rate_limits);
  const fiveHour = asObject(limits?.five_hour);
  const fiveHourPct = asFiniteNumber(fiveHour?.used_percentage);
  if (fiveHourPct !== null) parts.push(`5h ${Math.round(fiveHourPct)}%`);

  return parts.length > 0 ? parts.join(" · ") : null;
}

function asObject(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

function asFiniteNumber(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function asNonEmptyString(v: unknown): string | null {
  return typeof v === "string" && v.trim() !== "" ? v : null;
}

/**
 * 尝试从 stdin 读 Claude Code 的会话 JSON 并渲染一行。
 *
 * 只在 stdin 不是终端时读（终端里直接跑 `statusline` 时不阻塞）；
 * stdin 为空、不是 JSON、或没有任何可用字段时返回 null，调用方
 * 回落到日志模式。stdin 模式不读日志、不扫文件，所以每次渲染
 * 都是即时的——ccusage 的 `statusline` 曾因每次全量扫描日志
 * （916 个文件 / 763 MB，单次 13–20 秒）被诟病，这条路刻意避开。
 * （读到 EOF 为止：Claude Code 写完 JSON 就会关 stdin，与 `cat` /
 * `jq` 一类 statusline 脚本的读法一致。读到 EAGAIN 时等一等再试：
 * 某些调用方把 stdin 设成非阻塞管道，数据可能晚几毫秒才到；
 * 200ms 内一直没数据就当没有 stdin，直接回落，不 hang 住。）
 */
export function tryRenderStatuslineFromStdin(opts: StatuslineOptions = {}): string | null {
  if (process.stdin.isTTY) return null;
  const raw = readStdinSync();
  if (raw === null || raw.trim() === "") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  return renderStatuslineFromSession(parsed, opts);
}

/** 同步读完 stdin；读不到数据（EAGAIN 超时、其他读错误）返回 null。 */
function readStdinSync(): string | null {
  const chunks: Buffer[] = [];
  const buf = Buffer.alloc(64 * 1024);
  let waitedMs = 0;
  for (;;) {
    let n: number;
    try {
      n = readSync(0, buf, 0, buf.length, null);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException)?.code;
      if (code === "EAGAIN" && waitedMs < 200) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
        waitedMs += 10;
        continue;
      }
      return null;
    }
    if (n === 0) break; // EOF
    chunks.push(Buffer.from(buf.subarray(0, n)));
  }
  return Buffer.concat(chunks).toString("utf8");
}
