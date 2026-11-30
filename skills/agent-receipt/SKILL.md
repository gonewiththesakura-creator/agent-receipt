---
name: agent-receipt
description: "当用户问 AI 编程会话花了多少钱、为什么这么贵、怎么控成本、换了模型或装了省 token 插件后到底省了多少时使用：为 Claude Code、Codex、Gemini CLI、OpenCode、Cline 或 Cursor 会话生成成本收据、解释贵的原因、预测 resume 成本、报告模型切换、对比两个时期的收据、或给会话加硬性上限；本地模型或免费额度用量没有日志时，用 record 手动记一笔。触发场景包括“这次会话花了多少钱”“为什么这么贵”“缓存重写花了多少”“resume 一下要多少钱”“帮我把这次会话成本控在 5 美元内”“有没有偷偷换模型”“上周比这周贵多少”。不要在用户只问通用计费规则、只想看厂商账单、或讨论与成本无关的编码问题时触发；也不要在没有本地会话日志时编造收据。Cursor 只有 token 数、没有美元金额（见下文“Cursor”）。"
license: MIT
compatibility: 需要 Node.js >= 20 与本地 Claude Code（~/.claude/projects）、Codex（~/.codex/sessions）、Gemini CLI（~/.gemini/tmp）、OpenCode（~/.local/share/opencode，SQLite 需 Node >= 22.5）、Cline（编辑器扩展 globalStorage 与 ~/.cline）会话日志、Cursor hook 日志（~/.agent-receipt/cursor-usage.jsonl）或手动 record 的用量（~/.agent-receipt/manual-usage.jsonl）；除 record 只追加一行本地日志外只读解析，不联网、不上传。
---

# agent-receipt —— AI 编程会话的成本收据

给 Claude Code / Codex / Gemini CLI / OpenCode / Cline / Cursor 会话算一笔明白账：这笔钱花在哪、为什么贵、下一步怎么省。
所有金额与 token 数都由本地 CLI 确定性算出，skill 本身绝不自己算钱。
Cursor 只有 token 数、没有美元金额（见下文“Cursor”）。

## 红线（必须遵守）

- **数字只读 CLI 的输出。** 所有金额、token 数、百分比都必须来自
  `node dist/cli.js` 的输出或它写出的 `receipt.json`，不许自己估算、
  心算或编造。收据里没有的数字，解释里也不许出现。
- **金额是估算，不是账单。** 一律说“按公开标价估算”，不要说成发票金额。
- **没有日志就不编收据。** 找不到日志时直接告诉用户没有数据，不要
  编造会话、模型或金额。
- **订阅与 API 别混着算。** 订阅用户只讲 token 数与 5 小时窗口占比，
  不折算成美元；美元上限只用于 API 计费。

## 工作流

| 用户想做的事 | 怎么做（脚本路径以本 skill 目录为准） |
|---|---|
| 看今天 / 本周 / 本月 / 某会话的收据 | `node scripts/receipt.mjs daily`、`weekly`、`monthly`、`session <id>` 或 `receipt --file <会话 .jsonl>`，见 `scripts/receipt.mjs` |
| 只看某一个 agent 的收据 | 同上加 `--agent gemini`（`claude|codex|gemini|cursor|opencode|cline|all`，默认 all；Gemini 日志在 `~/.gemini/tmp/<项目>/chats/session-*.jsonl`；OpenCode 日志在 `~/.local/share/opencode`（SQLite 主源，Node >= 22.5 才读得到，否则只读 `storage/message/*.json` 旧格式）；Cline 日志在编辑器扩展的 `globalStorage/saoudrizwan.claude-dev/tasks/` 与 `~/.cline/data/`（见下文“Cline”）；Cursor 日志在 `~/.agent-receipt/cursor-usage.jsonl`，见下文“Cursor”） |
| 问“这周最贵的是什么” | `node scripts/receipt.mjs weekly [--date YYYY-MM-DD] [--days N]`：窗口内最贵的 3 个会话，各带主因 |
| 问“换了模型 / 装了省 token 插件后到底省了多少” | `node scripts/receipt.mjs compare --before-date <日期> --after-date <日期>`，或 `compare --before <收据 A.json> --after <收据 B.json>`：逐项差值 + 一句话结论与最大省钱项；任一边没有标价时只比 token，不编美元 |
| 想把用量数据喂给 ccusage 的看板或脚本 | `node scripts/receipt.mjs export --format ccusage [--section daily\|monthly\|session] [--since <日期>] [--until <日期>] [--out <文件>]`：按 ccusage `daily` / `monthly` / `session --json` 的形状导出（`{"daily": [...], "totals": {...}}`，另两种换 `monthly` / `session` 键；session 行的 `period` 是会话 id），stdout 是纯 JSON；没有标价的模型按 ccusage 的规则记 cost 0 + `missingPricing`，不编美元 |
| 本地模型 / 免费额度用量没有日志，想记一笔 | `node scripts/receipt.mjs record --model <id> --input N --output N [--source ollama\|freellm\|local] [--cost-usd 0] [--project <名>] [--ts <ISO>]`：追加一行到 `~/.agent-receipt/manual-usage.jsonl`，之后 daily / weekly / monthly / export 都能看到；见下文“手动记账” |
| 问“为什么这么贵” | 先出收据（同上），再 `node scripts/explain.mjs --receipt <receipt.json>`，只解释收据里的数字 |
| 问“resume 一下要多少钱” | `node scripts/receipt.mjs resume --forecast --file <会话 .jsonl>` |
| 问“有没有偷偷换模型” | `node scripts/receipt.mjs check --file <会话 .jsonl>` |
| 想在 Claude Code 状态栏常驻看当前会话花了多少 | 在 `~/.claude/settings.json` 里设 `statusLine.command` 为 `node <本仓库绝对路径>/dist/cli.js statusline`：Claude Code 把会话 JSON 发到 stdin，显示模型、上下文占比、本会话估算成本（Claude Code 客户端自己算的，可能与账单不同）、5h 用量占比，不扫描日志；没有 stdin 时回落到今天最新会话的收据 |
| 给一次运行加硬上限 | `node scripts/receipt.mjs run --cap 5 -- claude`（API 计费）；订阅用 `--quota-pct 80 --quota-tokens 200000`，见下文“上限” |

脚本只是对仓库 CLI 的薄封装：真正的解析与计算都在 `src/` 里，
脚本不复制任何计算逻辑。CLI 没构建时会提示先跑 `npm run build`。

## 解释“为什么贵”时只许讲这几类原因

按收据字段讲，不要自由发挥：

1. **缓存重写**：`cacheRewriteCostUsd` 占总成本 20% 以上时讲，引用
   `cacheRewriteCount` 与 `cacheRewriteTokens`，建议“先 compact 再暂停，
   或尽快 resume”。
2. **Resume 重写**：`resumeCount > 0` 且 `resumeCostUsd > 0` 时讲，说明
   这笔钱在新工作开始前就已经花了。
3. **子代理（subagent）**：`subagentCostUsd` 占 20% 以上时讲，建议检查
   子代理是否重复干活或陷入循环。
4. **模型切换**：`modelSwitches` 里某段 `segmentCostUsd` 占 15% 以上时讲，
   建议切换到贵模型前先确认。
5. 都不占主导时：讲缓存命中率（cache read 占 token 总数的比例）或
   “最大头是 fresh input 与 output，缩短提示词与上下文最省钱”。

解释文本里的每一个数字都必须能在 `receipt.json` 里找到对应字段，
详见 `references/receipt-format.md`。找不到对应字段的数字一律省略。

## 上限（`run --cap`）

- 只在用户明确要求“控成本 / 别超多少钱”时用；不要主动给用户的
  正常会话加 cap。
- cap 触发时会杀掉子进程并写出 `cap-evidence.json` / `cap-evidence.md`，
  把这两份证据原样告诉用户，不要只说“停了”。
- 如实说明限制：按日志轮询实现，可能晚一个请求才停；只看得到写进
  本地日志的消费。

## 定价与估算口径

- 金额按 `src/pricing/prices.ts` 的版本化标价表算（当前版本见收据
  上的 `priceTableVersion`），详见 `references/pricing.md`。
- 表里没有的模型只报 token 数，不猜价格；收据上会写
  `unknownPriceModels`，转述时不要略过这一点。

## 例子

- 用户：“这次会话花了多少钱？”
  → `node scripts/receipt.mjs receipt --out ./receipts`，读收据后回答：
  总计、缓存重写、子代理各占多少，并附一句最贵的原因。
- 用户：“为什么这么贵？”
  → 先出收据，再用 `scripts/explain.mjs` 解释；只讲收据里有的原因。
- 用户：“resume 一下要多少钱？”
  → `resume --forecast`，讲清缓存是否已过期、resume 重写多少钱、
  以及“先 compact 再 resume 更便宜”的建议。
- 用户：“这周花了多少钱？最贵的是什么？”
  → `node scripts/receipt.mjs weekly`，报周总计与最贵的 3 个会话、
  各自的主因（缓存重写 / 子代理 / 模型切换）；没有日志就直说没有数据。

## Cursor

- Cursor 不把 token 数写进本地 transcript，所以没有 Cursor 日志
  解析器：用量只来自 `hooks/log-cursor-usage.mjs` 这个 hook——
  用户须把它配进 `~/.cursor/hooks.json` 的 `afterAgentResponse`
  事件（示例见 `hooks/cursor-hooks.example.json`），hook 会把每轮
  的 token 数追加到 `~/.agent-receipt/cursor-usage.jsonl`。
- 只有编辑器里的交互会话能被记录：Cursor CLI 非交互运行根本
  不触发 `afterAgentResponse`，子代理的轮次在 hook 里也没有
  token 数，所以 Cursor 收据是下限、不是全账单——转述时必须说
  这一点，不要说成全部用量。
- Cursor 收据只有 token 数、没有美元金额：Cursor 按自己的订阅
  用量池计费，不是按厂商标价；即使模型 id 看着像标价表里的
  模型，也绝不按厂商价折算成美元。模型 id 也可能缺失，缺失时
  直接说模型未知、只有 token 数。

## 手动记账（`record`）

- 本地模型（Ollama、llama.cpp、MLX）与免费额度网关不产生会话
  日志，收据看不到这部分用量：用户报 token 数时用 `record`
  手动记一笔，`daily --agent manual` 只看手动记的。
- 手动记的条目**永远不按标价表折算**：免费额度网关跑
  `claude-sonnet-4-5` 也不是一笔厂商标价调用。美元只有用户用
  `--cost-usd` 自己报才有（本地 / 免费跑用 `--cost-usd 0`）；
  不报就是只有 token 数。
- 用户报的数字**只当作用户说的**：工具不联网核对，收据上
  `userReportedCost: true` 时必须告诉用户“这部分美元是用户自己
  报的，不是厂商标价算的”，不要把它说成账单或厂商价格。
- OpenCode 的成本是**厂商报的，不是标价算的**：收据上
  `recordedCost: true` 时必须告诉用户“这部分美元是 OpenCode 日志
  里记的 `cost`，照单全收，不是按公开标价估算的”，也不要把它说
  成账单；`cost: 0` 的条目不是真的 $0，只是成本未知、回落到标价
  表。`claude-agent` 的行会被跳过（那是 Claude Code 的套壳，算进
  去会在 `daily --agent all` 里重复记账）；fork 出来的会话里被复制
  的用量可能被记两次。
- Cline 的成本也是**厂商报的，不是标价算的**：收据上
  `recordedCost: true` 时必须告诉用户“这部分美元是 Cline 日志
  里记的 `cost`，照单全收，不是按公开标价估算的”，也不要把它说
  成账单；和 OpenCode 不同，Cline 记的 `cost: 0` 是真的 $0（不是
  成本未知），不会回落到标价表。扩展任务只认已完成的
  `api_req_started` 事件（`partial`、删请求的汇总、子代理汇总都
  不算）；CLI 会话的 `inputTokens` 本来就含缓存 token，收据里的
  fresh input 是扣掉缓存读/写之后剩下的。会话 id 带
  `task:` / `cli:` 前缀，扩展任务和 CLI 会话即使同名也不会并成
  一个。模型 id 按日志原样记（可能带 `provider/` 前缀，如
  `deepseek/deepseek-v4-flash`），标价表里没有就只报 token 数。
  子代理自己的 CLI 会话读不到（转录本不在 `<id>/<id>.messages.json`
  的位置）。Cline 解析器尚未拿真实安装验证过，格式来自 ccusage
  的 Cline 适配器文档与 CLI 转录本实测形状。

## 边界情况

- 没有任何日志：直接说没找到日志、没有数据可报，不要编。
- 收据总成本为 null（有模型不在标价表里）：只讲 token 数，不讲美元。
- 用户问的是厂商账单（Anthropic / OpenAI 控制台）：告诉用户以厂商
  控制台为准，本工具只解释“为什么贵”，不替代账单。
