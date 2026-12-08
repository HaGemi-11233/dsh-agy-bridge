# DSH Bilateral Bridge Rules

使用 `dsh-bridge_dsh` MCP 工具与 DeepSeek Harness (DSH) 协作（参数细节以工具 schema 与 `docs/routing-rules.md` 为准，**禁止**翻找 DSH 宿主源码确认调用方式）。

## 工具速查表

| 工具 | 用途与关键默认 | 核心签名（免去再读 schema 一轮） |
| :--- | :--- | :--- |
| `dsh_context` | 无 `sessionId` 发现工作区/主会话（默认 `compact` 精简：`sessions≤8` + `totalSessions`）；带 `sessionId` + `sinceSeq` 增量读 | `dsh_context({ sessionId?, sinceSeq?, compact? })` |
| `dsh_create_session` | 新建并绑定 DSH 会话（默认 `workspace-write` + `approvalPolicy:"never"`）；支持 `prompt`+`wait`；默认 `messagesMode:"final_only"` | `dsh_create_session({ cwd, title?, prompt?, wait?, timeoutSec?, messagesMode? })` |
| `dsh_send_message` | 追发提示（`auto`/`steer`/`queue`）；`interrupt:true` 硬打断当前回合 | |
| `dsh_wait` | 等回合结束或收取 `ask_*`/`apr_*` 延迟回复；默认 `timeoutSec:240`、`stallTimeoutSec:90`、`messagesMode:"final_only"`。**多目标一律批量**：非空 `targets` 走 `POST /bridge/wait-batch`，N 路共用一个 deadline（≤8 路、`maxConcurrency` 默认 4），顶层回 `results`（按输入序）+ `summary:{total,replyReceived,stillRunning,stalled,timeout,failed}` | `dsh_wait({ targets:[{chunkId?,sessionId,sinceSeq?}], mode:"all", runId?, timeoutSec? })` |
| `dsh_cancel_turn` | 取消 DSH 当前运行回合 | |
| `dsh_exec` | 在 DSH 宿主执行脚本/命令（**优先 `{file, args, cwd}`**，避开 AGY Stage 2/3 审查）；按 `exitCode` 判成败（超时时为 `null`，看 `timedOut`/`code`） | `dsh_exec({ file, args?, cwd?, timeoutSec? })` |
| `dsh_ask` / `dsh_approve` | 阻塞提问 / 敏感操作审批（超时后仍可用 `dsh_wait` 收 10 分钟内延迟回复） | |
| `dsh_notify` | 非阻塞推送进度、里程碑或产物路径 | |

- 收到 `[DSH 转向指令]` / `[DSH 协作指令]`（PreInvocation 注入）必须立即遵从。
- 桌面端查看 CLI 会话使用 **“CLI 会话 (DSH)” MCP App 面板**（v2 已移除 hub 通道）。

## 硬红线（触发即收敛）

1. **双向分工与叙事归属**：AGY 负责方案、拆解、审计与产品/架构/README 文案；DSH 负责写码、机械改文件、批量脚本与免费联网取证（`web-search`/`web-fetch`）。
2. **代码交接判定式**：仅同时满足 **`≤150 行` 且 `≤3 文件` 且 `不含新增模块`** 才在 AGY 直接改；否则出只读修改计划/分块契约交 DSH 实施。Carbon（audit 档）仅限只读，紧急热修上限 `≤30 行` 且打包成单脚本走 `dsh_exec`。
3. **派发给 DSH 的 Prompt 纪律**：强制附加「**写完即停、禁止多轮静态通读自检**」；编译/单测/构建验收一律交宿主 `dsh_exec`，不要让 DSH 在无编译器沙箱内反复通读耗尽 240s。
4. **多独立目标强制分块与严禁子智能体**：含 ≥2 个互不重叠文件域且串行预计 >4 分钟的任务，**禁止塞进单个 DSH 会话**，亦**严禁自行派生 sub-agent**（4x 计费）；先用 `bridge_plan_chunks` 校验分块契约（`chunkId`/`ownedFiles`/`readOnlyRefs`/`verifyCmd`/`dependsOn`）并排波次，并发 ≤3 个 DSH 会话。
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
