# DSH Bilateral Bridge Rules

使用 `dsh-bridge_dsh` MCP 工具与 DeepSeek Harness (DSH) 协作（参数细节以工具 schema 与 `docs/routing-rules.md` 为准，**禁止**翻找 DSH 宿主源码确认调用方式）。

## 工具速查表

| 工具 | 用途与关键默认 | 核心签名（免去再读 schema 一轮） |
| :--- | :--- | :--- |
| `dsh_context` | 无 `sessionId` 发现工作区/主会话（默认 `compact` 精简：`sessions≤8` + `totalSessions`）；带 `sessionId` + `sinceSeq` 增量读 | `dsh_context({ sessionId?, sinceSeq?, compact?, full?, maxMessageChars? })` |
| `dsh_create_session` | 新建并绑定 DSH 会话（默认 `workspace-write` + `approvalPolicy:"ask"`）；支持 `prompt`+`wait`；默认 `messagesMode:"final_only"` | `dsh_create_session({ cwd, title?, prompt?, wait?, timeoutSec?, messagesMode? })` |
| `dsh_dispatch_chunks` | 校验分块契约并一轮完成 Wave 0 并发派发（每块新建独立 DSH 会话，Wave 0 每块必须带非空 `prompt`）；返回 `targets[]` 可直接交给 `dsh_wait` | `dsh_dispatch_chunks({ contract:{chunks:[{chunkId,ownedFiles,readOnlyRefs,verifyCmd,dependsOn,prompt}]}, maxConcurrency?, cwd?, title?, permissionMode?, approvalPolicy? })` |
| `dsh_send_message` | 显式传 sessionId 或使用已有绑定，追发提示（`auto`/`steer`/`queue`）；`interrupt:true` 硬打断当前回合。**正文一律用 `text`**；`message`/`prompt` 仅为兼容别名（优先级 `text` > `message` > `prompt`），新调用不要再用 | `dsh_send_message({ sessionId?, text, mode?, interrupt? })` |
| `dsh_wait` | 等回合结束或收取 `ask_*`/`apr_*` 延迟回复；默认 `timeoutSec:120`（上限 **240**）、`stallTimeoutSec:90`、`messagesMode:"final_only"`。**多目标一律批量**：非空 `targets` 走 `POST /bridge/wait-batch`，N 路共用一个 deadline（≤8 路、`maxConcurrency` 默认 4），顶层回 `results`（按输入序）+ `summary:{total,replyReceived,stillRunning,stalled,timeout,failed}` + `returnWhen`/`wakeReason`。可选 `returnWhen`（`all` 默认 / `any` / `all_or_urgent` 推荐）、`waitMode:'turn_end'`（回合在跑时只有内容冻结才算 stall）与 `compactUnsettled`（默认 true，未定局空占位不占回包） | `dsh_wait({ targets:[{chunkId?,sessionId,sinceSeq?}], mode:"all", returnWhen?, runId?, timeoutSec?, waitMode?, compactUnsettled? })` |
| `dsh_quote_session` | 按 Session ID 读某会话的**可见输入输出**：`view:"dialogue"` 纯对话（可按 `fromTurn`/`toTurn` 切片），`view:"evidence"` 某轮工具证据（需 `turn`，可给 `maxChars` 限长）。`provider:"auto"` 同 ID 多宿主命中时拒绝静默选错，按回包 `candidates` 显式给 `dsh` / `agy` | `dsh_quote_session({ sessionId, provider?: "auto"\|"dsh"\|"agy", view?, fromTurn?, toTurn?, turn?, maxChars? })` |
| `dsh_dialogue_library` | 双端对话库只读检索（覆盖 `dsh` 与 `agy` 归档）：`list → search → dsh_quote_session` **零转换闭环**；翻页只用 `cursor` | `dsh_dialogue_library({ action: "list"\|"search"\|"status", query?, providers?, scope?: "current"\|"allowed"\|"all", limit?, cursor?, jobId?, verbose? })` |
| `dsh_dialogue_sync` | 触发**异步**后台增量同步（立即 `202 + jobId`）；**不暴露 `force`**（全量重建仅限离线 CLI） | `dsh_dialogue_sync({ providers?, sinceMs?, limit?, concurrency? })` |
| `dsh_cancel_turn` | 只取消已核实的目标。pending 或未知状态不得重投 | |
| `dsh_exec` | 在 DSH 宿主执行脚本/命令（先核实项目和授权，优先 `{file, args, cwd}`）；按 `exitCode` 判成败（超时时为 `null`，看 `timedOut`/`code`） | `dsh_exec({ file, args?, cwd?, timeoutSec? })` |
| `dsh_ask` / `dsh_approve` | 阻塞提问 / 敏感操作审批（超时后仍可用 `dsh_wait` 收 10 分钟内延迟回复） | |
| `dsh_notify` | 非阻塞推送进度、里程碑或产物路径 | |

- 收到 `[DSH 转向指令]` / `[DSH 协作指令]`（PreInvocation 注入）必须立即遵从。
- 桌面端查看 CLI 会话使用 **“CLI 会话 (DSH)” MCP App 面板**（v2 已移除 hub 通道）；`dsh_cli_sessions` 附带受鉴权过滤的轻量 `hostSessionsSummary` 摘要（只读索引，**不隐式触发全量同步**）。

## 硬红线（触发即收敛）

1. **双向分工与叙事归属**：AGY 负责方案、拆解、审计与产品/架构/README 文案；DSH 负责写码、机械改文件、批量脚本与免费联网取证（`web-search`/`web-fetch`）。
2. **代码交接判定式**：仅同时满足 **`≤150 行` 且 `≤3 文件` 且 `不含新增模块`** 才在 AGY 直接改；否则出只读修改计划/分块契约交 DSH 实施。Carbon（audit 档）仅限只读，紧急热修上限 `≤30 行` 且打包成单脚本走 `dsh_exec`。
3. **派发给 DSH 的 Prompt 纪律**：强制附加「**写完即停、禁止多轮静态通读自检、禁止调用 `ask_user_question`、禁止触发 Ask user Approval 人工审批阻塞（如越界写工作区外路径、高危/需宿主弹窗确认的命令或阻塞式审批工具；遇范围冲突、歧义或需特权操作直接书面汇报并结束回合交由主控裁决）**」；编译/单测/构建验收一律交宿主 `dsh_exec`，不要让 DSH 在无编译器沙箱内反复通读耗尽等待预算。
4. **多独立目标强制分块与严禁子智能体**：含 ≥2 个互不重叠文件域且串行预计 >4 分钟的任务，**禁止塞进单个 DSH 会话**，亦**严禁自行派生 sub-agent**（4x 计费）；先用 `bridge_plan_chunks` 校验分块契约（`chunkId`/`ownedFiles`/`readOnlyRefs`/`verifyCmd`/`dependsOn`）并排波次，并发 ≤3 个 DSH 会话；**面对 ≥2 个独立、无写冲突的工作包，默认按波次并发派发（单波 ≤3 路）+ `dsh_wait({ targets: [...] })` 批量回收**，避免惯性串行单派。多独立任务优先使用 `dsh_dispatch_chunks` 一轮完成契约校验 + Wave 0 并发派发，再把返回的 `targets` 直接传给 `dsh_wait({ targets, timeoutSec: 210, returnWhen: 'all_or_urgent', waitMode: 'turn_end' })`；单任务优先 `dsh_create_session({ cwd, prompt })` 一步到位。
5. **复杂写入/多步命令单文件打包**：严禁逐条转发琐碎 `dsh_exec`（每次均吃全量上下文与 Stage 2）；合并为单脚本（`.mjs`/`.ps1`/`.sh`）走 `dsh_exec({ file, args, cwd })`。注意 `file` 必须传**绝对路径**，且参数禁止含 `.dsh` 等凭据目录。
6. **跨仓盲搜上限**：查 DSH 宿主根因最多 2 轮 `batch_search`（排除 `backups/`、`payloads/`、`android/`），未命中立即改用 `dsh_ask`。
7. **轮次、上下文与换仓红线（先到者触发）**：
   - Carbon：轮次 8 预警 / 12 止损；Neon：15 / 20；Hydrogen：20 / 25；上下文全档 120k 预警 / 150k 止损。
   - **跨任务或闲置 >5 分钟必换仓 / 开新会话**（KV 缓存过期会整包按 uncached input 重算）；`agy_run` 续接 ≥4 次触发 `data.budgetHintFired: true` 时应汇总换新会话。
   - **预算前置交接**：`hook-pre-tool-use.mjs` 在阈值前（默认 80% 预警 / 100% `handoff-required`）注入三步落盘——`runId` 状态、未决验收项、原文契约指针；命中即**先落盘再冷切新会话**，禁止在旧会话堆轮次「补完」。开关：`DSH_BRIDGE_HOOK_BUDGET=off`。
8. **Windows `workspace-write` 沙箱执行白名单**：
   - 沙箱内仅允许：内置文件读写、`node --check`、单进程静态检查、不含 `child_process` 的 `node --test --test-isolation=none <单文件>`。
   - 严禁在沙箱内运行：`npm test`、默认 `node --test`、`npm run build:ui`（`esbuild`）、`npm ci`/`install`、`gate-and-sync.mjs`、`pack-release.mjs`、`sync-installed-agy-plugin.mjs`、`doctor.mjs` 及任何含 `spawn`/`execFile` 的测试——均由主控走宿主 `dsh_exec` 收口。
9. **收口门禁与经济性脚本**：
   - 收口验收：`dsh_exec({ file: "<repo绝对路径>/scripts/gate-and-sync.mjs", cwd: "<repo>" })`（单测 → 风控 → 同步 AGY 插件）。
   - 经济性体检：`dsh_exec({ file: "<repo绝对路径>/scripts/report-economics.mjs", args: ["--window", "24h"] })`。
   - 上游错误：`RATE_LIMITED`（429）永不重试；`UPSTREAM_ERROR`（502/503/504/重置）仅零输出时重试 1 次；半流中断绝不重试。
10. **发现开销**：已知目标 `cwd` 时直接 `dsh_create_session({ cwd })`（自动匹配或注册工作区），不要先无参 `dsh_context()` 做发现。
11. **验收与缓存**：验收优先在宿主 `dsh_exec` 末尾附带 `git diff --stat` / 关键 diff，避免整文件重读；单会话写码尽量控制在 <4 分钟，以保 5 分钟 KV 缓存。

## 长写入与增量读取纪律

**长等待（V2.1 Bridge Watch，强制）**：派发长任务后**不要反复轮询**，更禁止用重复游标 `dsh_context` 轮询进度。
推荐**单次阻塞式** `dsh_wait({ targets:[...], timeoutSec: 210, returnWhen: 'all_or_urgent', waitMode: 'turn_end' })`：
理论下限只需 **1 次推理**即可收口，遇到异常（待决审批/提问、stall、error、incomplete）**秒醒**，不会白等满 210s；
阻塞期间 KV Cache 保持热态，比 `schedule` + 二次唤醒更省。回包看顶层 `wakeReason`：
`all_completed`（全收口）/ `deadline`（等满预算）/ `urgent_approval` / `urgent_ask` / `urgent_stalled` /
`urgent_incomplete` / `urgent_error`（异常秒醒，先处理决策再续等）。
`returnWhen` 三档：`all`（默认，等满共享 deadline）/ `any`（任一路完成或异常即唤醒）/ `all_or_urgent`（推荐，等全部完成但异常秒醒）。
`dsh_context` 只用来取增量正文：回包出现 `unchanged: true` 说明没有新活动，立即转 `dsh_wait`，不得原地换个体位重试。

- **短任务等待（W1a）**：≤150s 可直接在 `dsh_create_session` 传 `waitTimeoutSec` + 唯一 `requestId`；返回 `waitCompleted: true` 或 `receiptStatus === 'completed'` 后**禁止**再重复调用 `dsh_wait`。
- **自动无思考续等（W1b）**：`PostToolUse(dsh_wait)` 仅对 `receiptStatus === 'still_running_budget'` 自动续等并合并结果（`overwriteResult`），其余状态直接透传；现已同时支持 `dsh_create_session(waitTimeoutSec)` 续等、共享绝对 `cacheDeadlineAt`（不击穿 5 分钟缓存窗口）以及用户 Steer 中断秒停；一键退回开关 `DSH_BRIDGE_HOOK_WAIT_CONTINUE=off`（也支持 `0/false/no/disabled`）。

**优先增量游标与摘要**：`dsh_context({ sessionId, sinceSeq })` 只取新增正文；单条回包过大时传 `maxMessageChars`
取摘要（附 `truncated` / `originalChars`），确需全文再显式 `full: true` 展开。`dsh_wait` 可加 `waitMode: 'turn_end'`
（回合仍在跑时只有内容冻结才算 stall）与 `compactUnsettled`（默认 true，未定局的空占位不占回包）。

**对话库闭环（先查索引，再取原文）**：`dsh_dialogue_library({ action: "list" })` 浏览 → `search` 带 `query` 命中 →
把命中行的 `sessionId` / `provider` **原样**交给 `dsh_quote_session`。回包行与 quote 入参同构（`dsh` 与 `agy` 双端归档统一覆盖），
**禁止**中间手搓格式转换，也禁止先整篇读原始 `transcript_full.jsonl` / `rollout-*.jsonl` 再筛。`status` 只看索引概况
（含 `degraded` 计数），`jobId` 用于收敛一次同步作业；`dsh_dialogue_sync` 触发**异步**后台增量同步（立即 `202 + jobId`），
MCP 侧**不暴露 `force`**——全量重建只允许离线执行，不要试图绕桥强行全量。

**稀疏回传（默认，排查才展开）**：所有桥接工具与 HTTP 响应默认省略零值、空数组与冗余诊断字段并输出紧凑 JSON；
确需全量字段时显式传 `verbose: true`（HTTP 侧亦可用 `DSH_BRIDGE_VERBOSE_RESPONSE=1`）。**不要**为"看清结构"常态打开 verbose。

**工作区鉴权与离线 CLI**：`scope: "current" | "allowed" | "all"`（默认 `current`），可见面 = 服务白名单 ∩ 调用方授权 ∩ `scope`；
`scope: "all"` 需服务开关与调用方开关**同时**为真，否则失败关闭；缺省**零本机绝对路径泄露**，双端索引隔离落
`indexes/dual/library-index.json`。白名单：`DSH_BRIDGE_DIALOGUE_ALLOW_ROOTS`（工作区根列表）。全量重建**只允许离线**执行：
`node scripts/sync-dialogue-library.mjs [--check-capabilities] [--dry-run] [--providers dsh,agy] [--limit N] [--since 7d] [--force] [--json]`。
无 zstd 解码器时（Node 20 兼容路径）结果是 `degraded` + `ZSTD_DECODER_UNAVAILABLE` + `retryable: true`——
既不是空库也不是永久失败，能力恢复后增量同步自动重试。

## Read 分流纪律（不阉割原生 `read_file`）

| 场景 | 首选 | 规则 |
| :--- | :--- | :--- |
| 未知大文件（>800 行）或 ≥3 个未知文件 | `quick_outline` → 分段 `read_file` | 先大纲定位再并行分段，单次 ≤200 行 |
| 跨文件/符号/关键词定位 | `batch_search` | 批搜命中 `file:L1-L2` 后再读片段 |
| 已知文件或精确片段 | `read_file` + `StartLine`/`EndLine` | 有界范围读 ≤46KB；精准小读（<30KB）可直接整读 |
| 跨 6+ 文件盲区、全盘日志、批量统计 | DSH 摘要（派发 DSH 会话） | 只回 2–5KB 摘要 + 精确 `file:L1-L2` 指针 |
| 必要全读（>30KB 非多媒体无范围整读） | `read_file` 无范围 | 先被 Read Guard 拦截；3–60 秒恢复窗内改有界分段或说明必需全读后可放行 1 次（单会话 10 分钟 ≤3 次、同文件快照 5 分钟 ≤1 次） |
| 重复读/写后验收 | 去重拦截 / 宿主 `git diff --stat` | 同会话同文件同范围 100% 覆盖去重（5 分钟 TTL）；刚写完代码禁止 AGY 整文件重读 |

- **大文件整读拦截（W2 Read Guard）**：原生 `read_file` 无范围整读非多媒体文件 >30KB 会 deny；有界范围读上限 46KB（单次 ≤200 行）；同会话同文件同范围 100% 覆盖去重 5 分钟 TTL；必要整读/重读恢复窗 3–60 秒（单会话 10 分钟 ≤3 次、同文件快照 5 分钟 ≤1 次）。先 `quick_outline` / `batch_search` 定位再分段读；一键退回 `DSH_BRIDGE_HOOK_READ_GUARD=off`（阈值 `DSH_BRIDGE_READ_GUARD_MAX_BYTES` 默认 30720、`DSH_BRIDGE_READ_GUARD_RANGED_MAX_BYTES` 默认 47104）。
- **单会话对话优先切片**：用户给出 Session ID、要看某会话的「可见输入输出 / 纯对话 / 历史讨论」时，一律 `dsh_quote_session({ sessionId, provider: "auto", view: "dialogue", fromTurn?, toTurn? })`，**禁止直接读原生** `transcript_full.jsonl` / `rollout-*.jsonl` 等日志；`provider:"auto"` 撞多宿主会返回 `AMBIGUOUS_SESSION_ID`，按回包 `candidates` 显式指定 `provider: "dsh"` 或 `provider: "agy"` 重试，不要猜宿主。
- **工具原始日志才用 evidence**：仅在用户追问某轮的工具调用/命令/输出时切 `view: "evidence"` 并给 `turn`（可加 `maxChars` 限长）；要整段对话仍回 `view: "dialogue"`。

## 授权与公开进度

首次派发前说明项目路径、写入范围和审批方式。默认使用 workspace-write + ask。不得代用户选择 never 或放宽全局权限。仅上下文、等待和会话查询由本桥钩子自动放行，其他操作交回宿主。先核对 permissionConfirmed 和 prompted，再跟踪回合。

长写入/大任务派发后**优先单次阻塞式收口**：`dsh_wait({ targets:[...], timeoutSec:210, returnWhen:'all_or_urgent', waitMode:'turn_end' })`（AGY 客户端上限 **240 秒**，单次即可覆盖 210s，无需中途中转）。仅当确实需要跨过 240s 上限时才退回 `schedule(DurationSeconds=220)` 分段等待。运行中可引用 liveTextPreview 的公开正文或阶段、工具名和字符数。无正文时不要臆测内容。保留派发前 sinceSeq，结束后核对最后回复、文件与测试。
