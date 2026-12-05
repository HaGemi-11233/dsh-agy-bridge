# DSH Bilateral Bridge Rules

When collaborating with DeepSeek Harness (DSH), you have access to the `dsh` MCP server tools (`dsh-bridge_dsh`):

- `dsh_context`: Inspect DSH context. Call without `sessionId` for discovery (`workspaces`, main `sessions`), or with `sessionId` + `sinceSeq` / `roles: ["assistant"]` for lightweight incremental reads (omits static metadata & framework noise by default).
- `dsh_notify`: Push non-blocking progress updates, milestones, or artifact paths to DSH.
- `dsh_ask`: Ask DSH a blocking question (`promptSession: true, wait: true`, default 240s, max 300s) and wait for DSH to reply via `agy_bridge_reply`. If wait expires, DSH still has a 10-minute late-reply window that you can collect with `dsh_wait(askId=...)`.
- `dsh_approve`: Request an explicit allow/deny decision from DSH before sensitive actions. By default it wakes an idle DSH session (`promptSession: true`) and waits for the decision; pass `wait: false` for a non-blocking request, then collect the decision with `dsh_wait(approvalId: "apr_...")`.
- `dsh_create_session`: Create and bind a new DSH session for isolated testing, parallel tasks, or to avoid disturbing an active production session. When neither `workspaceId` nor `cwd` is given it targets the CoLab workspace; `bind` defaults to `true`, so your later calls route to the new session. Optional `title`, `prompt` (+ `wait` / `timeoutSec`) can create, prompt, and wait in one call. New sessions default to the workspace preset plus `approvalPolicy: "never"` (code edits/tests inside the workspace run without prompts; writes outside it are still blocked by the sandbox); override with `permissionMode` / `approvalPolicy`, and check the returned `permissionModeApplied` to confirm the setting took effect.
- `dsh_exec`: Run a shell command or script file on the DSH host instead of inside AGY. **Use this for complex shell/构建/批量文件/日志 commands** — it executes without an AGY model call, so it avoids the Stage 2/3 audit tax that your own `run_command` triggers. Prefer a file pointer (`file` + `args`) over `command`; destructive commands are denied and every run is time/output bounded and audited.
- `dsh_send_message`: Send a follow-up prompt (`auto`, `steer`, or `queue`) into a DSH session; pass `interrupt: true` to cancel an active turn first (falls back to `steer` with `interruptFallbackReason` if host cancel is unsupported).
- `dsh_cancel_turn`: Cancel the currently running turn in a DSH session via `POST /bridge/cancel-turn` (returns `501 / CANCEL_UNSUPPORTED` if the host does not expose a cancel/abort method).
- `dsh_wait`: Wait for a DSH turn to finish (default 240s, max 300s) and return newly produced assistant messages directly—avoiding repeated `dsh_context` polling—or collect a pending/late reply by `askId` / `approvalId` (the `ask_` / `apr_` prefix is dispatched automatically). Supports `stallTimeoutSec` (default `90`, `0` disables, range `15..300`) to exit early with `status: "stalled", stalled: true` when a running turn stops emitting events/seq progress.

## Multi-Round Collaboration

- DSH can also enqueue mid-turn steering or termination instructions that are injected before your next model invocation via the plugin's `PreInvocation` hook. Follow `[DSH 转向指令]` / `[DSH 协作指令]` when they appear.
- The desktop hub channel (`engine="hub"` / `visible: true`) was removed in v2. To review a CLI session in the desktop UI, use the **“CLI 会话 (DSH)” MCP App panel**.

## Command Execution Routing

- 复杂或高频的 shell 不要自己在 AGY 里跑：先用 `dsh_exec` 把「脚本文件 + 参数」交给 DSH 执行，再把 stdout/stderr 拿回来判断。这样不触发 AGY 的 `run_command` 未知命令风控与 Stage 3 超时。
- **严禁细碎转发**：`dsh_exec` 每次调用作为 MCP 工具仍消耗 1 轮 AGY 全量上下文 Token 与 1 次云端 Stage 2 检查；严禁逐条转发琐碎单命令（如连敲多次 `dir`/`grep`/`git status`），务必合并为单脚本指针 `dsh_exec({ file, args, cwd })` 一次跑完，或通过 `dsh_send_message` 整包移交 DSH 本地闭环后用 `dsh_wait` 收取结果。
- 传文件优先：把要跑的东西写成脚本（`.mjs` / `.ps1` / `.py` / `.sh`），用 `dsh_exec({ file, args, cwd })` 执行；只有一次性短命令才用 `command`（Windows 下 `auto` 默认走 `cmd`，非 Windows 默认走 `bash`）。
- 会被拒绝：删根/家目录、格式化、磁盘分区、关机重启、改启动配置、删 HKLM、下载即执行（`curl … | sh` / `iwr … | iex`）、触碰 `.ssh/.aws/.gnupg/.dsh`。被拒时改用更小的、明确路径的命令。
- 边界：默认超时 120s（上限 600s），单流输出默认 20000 字符（超限截断）；每次执行都会写入 `dsh_exec` 审计记录。
- 判读：命令真的跑过但非 0 退出（`EXEC_FAILED`）、超时（`EXEC_TIMEOUT`）、解释器缺失（`EXEC_INTERPRETER_MISSING`，带 `spawnErrorCode:'ENOENT'`）或其他 spawn 失败（`EXEC_SPAWN_ERROR`）也一定返回完整 stdout/stderr；**按 `exitCode` 判断成败**，但**超时时 `exitCode` 为 `null`**，此时改看 `timedOut` / `code`。返回值另有 `signal`（如 `SIGKILL`）、`spawnErrorCode`（如 `ENOENT`）和一句人读 `hint`。不要因为工具标了错误就当没输出；只有 `EXEC_BAD_REQUEST` / `EXEC_DENIED` 是根本没开始执行。

## 预算与交接红线（2026-12-02 用户拍板）

本节是硬边界，不是建议；触发即收敛，不许「再试一次看看」。

### 1. 跨仓盲搜上限

- 查 DSH 宿主源码 / API（如 `<host-repo>`）时，**最多 2 轮 `batch_search`**（必须显式排除 `backups/`、`payloads/`、`android/`）；只计「未命中」的搜索轮，已定位后的定向 `read_file` 不计。
- 2 轮未命中立即停手：改用 1 次 `dsh_ask` 问 DSH，或交 DSH 本地查完回摘要。**禁止**再换关键词盲扫第 3 轮。

### 2. 代码交接单一判定式

同时满足 **`≤150 行` 且 `≤3 文件` 且 `不含新增模块`** 才允许在本会话直接改；
否则只出**只读修改计划 + 接口契约**（改哪些文件、每个函数改成什么、补哪些测试），整包交 DSH 本地写码、跑 `npm test` 与 `npm run sync:agy`。

- **Carbon（audit 档）只读白名单**：只允许 `Read` / `Grep` / `Glob` 这类只读工具，以及 `dsh_exec` 里的只读命令（`git status`、`ls`、`cat` 级）。要动代码就出方案交 DSH；确需紧急热修上限 `≤30 行`，且**必须打包成单个脚本文件**由 DSH 执行。
- 不再按「补个单测 100 行要不要交接」纠结：**新增模块 + 单测**一律算交接。

### 3. 轮次与上下文红线（两条取先到者）

| 档位 | 轮次预警 | 轮次硬止损 | 上下文预警 | 上下文硬止损 |
| --- | --- | --- | --- | --- |
| Carbon（audit） | 8 | 12 | 120k | 150k |
| Neon（complex） | 15 | 20 | 120k | 150k |
| Hydrogen（simple/medium） | 20 | 25 | 120k | 150k |

- **预警**：禁止开新子任务、禁止广域扫描，只允许收尾当前里程碑。
- **硬止损**：立即收敛交付（结论 + 未完成项 + 下一步），随后 `/compact` 或新开会话。
- 轮次与 token 任一触发即执行，不许因为「还剩两轮」硬撑。

### 4. 复杂写入 / 多步命令一律打包成单文件

- 需要多步写入、批量改文件、或连续多条工具命令时，**不要逐条调用**：把它们写进**一个脚本文件**（`.mjs` / `.sh` / `.ps1`），用 `dsh_exec({ file, args, cwd })` 交给 DSH 一次执行，只收一次结果。
- 理由：每次 MCP 调用都吃 1 轮 AGY 全量上下文 + 1 次 Stage 2；打包能把 10 条命令压成 1 次往返。

### 5. 双向分工：AGY 动脑定方案，DSH 动手出结果

- **DSH → AGY**：规划（方案设计、拆解、取舍、风险）、审计（代码 / 方案 / 合规审查）与**文学/产品叙事/审美类文案**（README、Release Notes、架构/复盘文案）交给 AGY 主笔或逐段终审；DSH 不再从零推导大方案，文案侧仅做机械同步（徽章/链接/版本号）。
- **AGY → DSH**：简单、重复、机械、可脚本化的任务（批量改文件、跑测试、格式化、抓页面、搜资料）**先写出可执行的分步计划**（改哪个文件、第几步跑什么命令），再整包交 DSH 执行。
- 不要互相抢活：AGY 不要自己跑长命令循环，DSH 不要把方案判断或产品叙事甩回来让 AGY 猜或自行直译凑数。

### 6. 禁止源码考古

- 需要知道 DSH 某个工具 / 接口怎么用时，**只看三处**：`dsh-bridge` 工具 schema（`tools/list`）、`README.md` / `docs/routing-rules.md`、或直接 `dsh_ask` 问 DSH。
- **禁止**在宿主机源码树里翻找 DSH 实现来「确认」调用方式（上一轮为此烧掉多轮 Token）。这类问题应 **0 轮盲搜直接问**；§1 的 2 轮上限只适用于必须看代码才能判断的根因排查。

### 7. 联网任务优先交给 DSH

- 需要搜索资料或抓取公开网页时，先让 DSH 用 Official-Deepseek 的 `web-search` / `web-fetch`（免费）取证，再拿结果做判断；不要拿 AGY 的额度做纯检索。

### 8. 续接提醒

- 同一 `conversationId` 经 `agy_run` 累计 4 次起，DSH 只在结构化遥测里置位 `data.budgetCount` / `data.budgetHintFired`：`budgetHintFired: true` 说明该会话消耗已偏高，应回 DSH 汇总或新开会话，不要继续在同一会话里滚雪球。
- 正文**不会**追加任何 `[budget-hint: ...]` 提示句——`data` 之外没有可见信号，别去正文里找前缀。

### 9. 分块委派契约

- **严禁自动拆子智能体**：不要为「并行更快」自行派生 sub-agent / 并行会话。子智能体按 **4x** 计费（Issue #1890），且跨个体上下文不共享、结果难合并。你的职责是**出分块契约**，不是自己拆着跑。
- 需要 DSH **并行**实施多文件任务时，输出带以下字段的分块契约（详见 `docs/routing-rules.md` §10）：
  - `chunkId`：块标识，同批次唯一；
  - `ownedFiles`：本块**独占写入**的文件，块之间**不得重叠**；
  - `readOnlyRefs`：只读依赖，仅供理解上下文；
  - `verifyCmd`：本块自验命令；
  - `dependsOn`：依赖的 `chunkId` 列表，空数组表示可并行。
- 契约硬约束：同一文件不得出现在两个 chunk 的 `ownedFiles`；`dependsOn` 非空即**不得并行**（必须串行），且依赖关系不得成环。DSH 主会话负责校验契约、决定并行度（默认并发 ≤3），并统一做共享文件修改与全量 `npm test`。
- 复杂写入仍按 §4 纪律：多步写入/多条命令打包成**一个脚本文件**交 `dsh_exec({ file, args, cwd })`，不要借「并行」之名退回逐条转发。

### 10. 契约校验与经济性体检（Batch 4–6 新增）

- **别自己手数路径判重叠**：出完分块契约后，直接让 DSH 用工具 `bridge_plan_chunks`（参数 `contract` + `maxConcurrency`）校验并排波次。它会返回 `waves`，并拦下大小写 / 反斜杠 / 目录父子这三类最易漏的重叠；`readOnlyRefs` 命中他人 `ownedFiles` 时会自动补串行依赖并给出 `IMPLICIT_READ_AFTER_WRITE_DEP` 告警——照它给的波次排，不要自己判断「看起来能并行」。
- **收口门禁用一次调用**，不要连敲多条 `run_command`：
  `dsh_exec({ file: "<仓库绝对路径>/scripts/gate-and-sync.mjs", cwd: "<repo>" })`
  依次跑 `node --test` → 风控扫描 → 同步 AGY 插件；全绿只回 ≤10 行摘要，失败才打印完整 stderr。
  **`file` 必须绝对路径**：它相对桥进程自己的工作目录解析，不是相对 `cwd` 参数；给相对路径会直接 `EXEC_BAD_REQUEST`。
- **经济性 / 配额体感**：
  `dsh_exec({ file: "scripts/report-economics.mjs", args: ["--window", "24h"] })`
  只出聚合数字（续接率 / 缓存命中率 / 失败率 / 重试挽回 / `dsh_exec:agy_run`），零原文。
- **这两个脚本不接受路径参数**：凭据目录规则会拒绝任何参数含 `.dsh` 的调用（这是故意的安全边界，别要求放宽），审计文件位置固定在脚本内部。
- 上游错误口径：`RATE_LIMITED`（429/配额）**永不重试**；`UPSTREAM_ERROR`（502/503/504/网络重置）只在零输出回合重试 1 次；半流中断绝不重试。详见 `docs/routing-rules.md` §10.5。

### 11. 叙事归属、多目标强制分块与 Windows 沙箱白名单（2026-12-05 拍板）

1. **文学/产品叙事/审美类归属 AGY**：README、Release Notes、架构/复盘文案一律由 AGY 主笔或逐段终审，DSH 仅做机械同步（徽章、链接、版本号等确定性字段）。
2. **多独立目标强制分块**：含 ≥2 个互不重叠文件域且串行预计 >4 分钟的任务，**禁止塞进单个 DSH 会话**；必须先用 `bridge_plan_chunks` 校验分块契约并排波次，并行 ≤3 个 DSH 会话实施，将单块耗时压进 5 分钟缓存热窗。
3. **Windows `workspace-write` 沙箱执行白名单**（根因：`session-48627ef0` 实测沙箱屏蔽命名管道与带管道 `stdio` 的嵌套 `spawn`/`execFile`）：
   - **沙箱内仅允许**：内置文件读写编辑、`node --check`、单进程静态检查、明确不含 `child_process` 的 `node --test --test-isolation=none <单文件>`。
   - **严禁在沙箱内运行**：`npm test` / 默认 `node --test`、`npm run build:ui`（`esbuild`）、`npm ci` / `npm install`、`gate-and-sync.mjs`、`pack-release.mjs`、`sync-installed-agy-plugin.mjs`、`doctor.mjs`，以及任何含 `spawn`/`execFile` 的测试——上述重型或子进程验收一律由主控通过宿主 `dsh_exec` 收口。
