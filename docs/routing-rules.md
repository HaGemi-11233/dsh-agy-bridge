# 路由规则（DSH ↔ AGY）

> **零网络回退**：未配置特定免费 Flash LLM（如 `ustc-llm` / `opencode-go` 一类小上下文路由模型）时，`task-router` 默认 **100% 本地零网络运行**，只走 11 条确定性规则，开箱即用、零外部依赖、不会因缺 provider 报错。
>
> 状态：2026-12-02 落地为代码 + 文档；同日二轮更新：`llmMode` 三档、router provider 链（opencode-go 优先）、`/bridge/exec` 状态码语义。
> 2026-12-03 三轮（T9 文档沉淀，仅同步现状；并同步 T7/T8 的 `dsh_create_session` 权限与 cwd 三级解析）：配额降档改为尾部中性键值（正文不再有 banner）、自动续接窗口统一为 **300s（5 分钟）**、`dsh_exec` 新增 `signal`/`spawnErrorCode`/`hint` 与 `EXEC_SPAWN_ERROR`、新增 §10「可分块项目的并行子个体委派协议」。
> 2026-12-05 四轮（批次 C Stage 1）：明确文学/产品叙事/审美类文案归属 AGY、补齐多独立目标强制分块（压进 5 分钟缓存热窗），并落地 Windows `workspace-write` 沙箱执行白名单（同步修正 §10.3 `verifyCmd` 口径，新增 §10.8）。
> 真值来源：任务书 §8「分工建议（DSH / AGY）」+ 5 条路由原则；配额阈值按用户 2026-12-02 拍板统一为 **5h<35% / 7d<20%**（方案 A 单阈值）。
> 代码：`dsh-plugin/lib/task-router.mjs`（判定与档位）、`dsh-plugin/lib/exec-delegate.mjs`（执行委派）。
> 测试：`tests/t11-routing.test.mjs`、`tests/t12-exec-delegate.test.mjs`。改规则必须同步本文件与测试。

## 1. 分工表

| 任务 | 归属 | 理由 |
| --- | --- | --- |
| 浏览器内网页交互、页面核对、截图/看图 | **DSH** | 原生多模态 + 内置浏览器；本地做，零 AGY 冷启/风控税 |
| 图像生成 | **AGY** | 按 L0，生图需要 AGY |
| 艺术审美/视觉方向判断 | **AGY** | 按 L0，艺术审美需要 AGY |
| 文学/产品叙事/审美类文案（README、Release Notes、架构/复盘文案） | **AGY** | 产品叙事与人类审美由 AGY 主笔或逐段终审；DSH 仅做机械同步（徽章/链接/版本号） |
| 复杂架构、跨模块根因、高价值代码审查 | **AGY（ACP，锁单模型）** | Gemini 4 推理优势；单会话 ≤15 轮，里程碑即回 DSH 总结 |
| 高频 Shell、构建测试、批量文件、日志审计 | **DSH** | 零 24k 底座、零 Stage 2/3 误报 |
| 联网检索、抓取公开网页（`web-search` / `web-fetch`） | **DSH** | Official-Deepseek 的 web-search / web-fetch 免费；本地取证零 AGY 风控税 |
| 多轮短步 `dsh_ask` / `dsh_notify` | **合并委派** | 每次 `call_mcp_tool` 都吃 Stage 2；合并可砍约 80% 风控请求 |
| 低配额期（5h <35% 或 7d <20%） | **DSH 主力 + AGY `light`/`cheap` 救急** | 避免打穿 5h 窗口触发 429 |

## 2. 判定顺序（代码实现）

`routeTaskAsync()` 有 `llmMode` 三档：**`ambiguous`（默认，只有确定性规则 `confidence != high` 时才问一次 LLM）** / `always`（无条件问，调试用）/ `off`（纯规则）。LLM 只走「免费 / 基本免费」链：`opencode-go/deepseek-v4.1-flash` → `ustc-llm/deepseek-flash` → `ustc-llm-borrow/deepseek-flash`；`deepseek-official` / `deepseek-account` 在默认拒付名单里，须显式配置才用。请求为 `<=1000` 字符小上下文摘要 + 64 条 LRU 缓存，不可用或超时静默回退确定性 `routeTask()`。`agy_run` 在续接会话（带 `conversationId`）或调用方已显式指定 `complexity` / `model` 时直接把档位设为 `off`（0 网络，不再白烧一次请求）。确定性规则按以下顺序判定，命中即返回：

1. **显式 `hint`**（`dsh` / `agy` / `merge`）覆盖自动判断。
2. **浏览器/看图 + 艺术审美/生图**：先 DSH 截图/取证，再 AGY 审美 → `steps=['dsh','agy']`（审美 `complex`，纯生图 `medium`）。
3. **AGY 专属信号**：艺术审美/UI品控（留白/排版/质感/视觉层次/高级感等）→ AGY（`complex` → `neon-medium`）；图像生成 → AGY（`medium` → `hydrogen-medium`）。
4. **浏览器/看图 + 复杂推理/审计**：先 DSH 取证据，再 AGY 推理 → `steps=['dsh','agy']`。
5. **复杂架构/根因/高价值审查/审计** → AGY（`complex` → `neon-medium` / `audit` → `carbon-medium`）。
6. **联网检索/抓网页 + 复杂推理/审计**：先由 DSH 用免费 `web-search`/`web-fetch` 取证，再交 AGY 推理 → `steps=['dsh','agy']`。
7. **浏览器/看图** → DSH（高置信度）。
8. **多轮短步**（`dsh_ask`/`dsh_notify`/逐条确认）→ 合并委派。
9. **Shell/构建/批量文件/日志** → DSH（高置信度）。
10. **联网检索/抓网页**（无复杂推理）→ DSH（高置信度）。
11. **无信号** → 默认 DSH（**低置信度**），原则 1「先问 DSH 能不能本地做」。

> `agy_run` 在新会话未显式传 `complexity` 时自动继承路由器的 `complexity`（消除双路由器分裂），续接会话（带 `conversationId`）仍保持锁定模型不打穿 Prompt Cache。
> 配额探测超时（默认 15s）或未就绪时标记 `quotaUnknown: true`，绝不将 `null` 当作 `0%` 误触发降档。

## 3. 配额策略

- 触发：**5h 剩余 <35% 或 7d 剩余 <20%**（兼容旧快照的 `lowestRemainingPct < 20`）。
- 低配额期 AGY 档位：

| 复杂度 | 正常 | 低配额 |
| --- | --- | --- |
| simple | `cheap` → hydrogen-low | `cheap` → hydrogen-low |
| medium | `light` → hydrogen-medium | `light` → hydrogen-medium |
| complex | `daily` → neon-medium | `light` → hydrogen-medium（标 `downgraded`） |
| audit | `audit` → carbon-medium | `light` → hydrogen-medium（标 `downgraded`） |

- **显式 `model` 永不降档**（原则 5）。
- 降档**不再在正文顶部前置 banner**：`composeAgyRunText` 把降档信息以**中性键值**追加到尾部 `[agy/...]` 元数据行，形如 `[agy/acp] model=gemini-4-hydrogen-medium quotaDowngraded=quota(5h<35%->gemini-4-hydrogen-medium) elapsed=12.3s conv=...`。原因：这些前缀的读者是程序而非 AGY，正文 banner 既占注意力，也给伪造指令留了位置。
- 程序化消费请读 `data.quotaDowngraded` / `data.quotaDowngradeFrom` / `data.quotaDowngradeReason`（字段保留）；人读时认尾部 `quotaDowngraded=` 即可确认「这条结论来自轻模型」，避免把轻模型输出误当 Carbon 级审计结论。

## 4. 怎么用

派单前先问一次路由器（只读、不调用 AGY）：

```text
agy_route({ task: "打开页面截图并核对按钮", files: [...], addDirs: [...] })
→ [路由建议] 目标=DSH（置信度=high）
  - 依据: §8「浏览器内网页交互、页面核对、截图/看图」
  - 配额: 5h=100% / 7d=64%（正常）
```

- `agy_route` 返回 `text`（人读建议）与 `data`（`target` / `confidence` / `complexity` / `tier` / `model` / `rule` / `steps` / `quota`）。
- `agy_run` 命中「高置信度 DSH 任务」时，只把结构化提示放进结果 `data.routingHint`（`{ suggestedTarget, confidence, rule }`）——**不拼进正文**。理由：这些前缀的读者是 DSH 调用方，不是 AGY；拼进正文会污染 DSH 读到的结果文本。
- 需要强制归属时传 `hint`；需要固定模型时传 `model`（同时豁免配额降档）。
- **自动续接（热 KV Cache）**：未显式传 `conversationId` 时，若同一 DSH 会话在 **5 分钟（300s，`autoResumeIdleMs` 默认值）内**有过一次**成功**的 ACP 运行，则复用该会话（`data.autoResumed: true`）。4 条硬护栏同时成立才续接：`resume !== false`、cwd 一致、model（或 `expectedModel`）一致、累计 `turnCount < 4`；传 `resume: false` 强制新会话。续接失败降级冷启会标 `data.resumeFallback` 与原因。审计同步记录 `autoResumeReason`（为何续接/为何放弃）、`autoResumed` / `resumeFallback`；`resume` 字段按「本次是否真的带了 `conversationId` 运行」（`effectiveResume`）记录，`retried` / `firstErrorCode` 表示首轮失败后是否重试及首个错误码。
- **配额水位**：`GET /bridge/cli/quota`（AGY 侧工具 `cli_app_usage`）返回 `{ fiveHourPct, fiveHourResetAt, sevenDayPct, sevenDayResetAt, stale, sampledAt }`；5h/7d 与 token 无精确换算，**只显示百分比，不做费用估算**。
- **`dsh_create_session` 的权限**：新增 `permissionMode`（DSH 权限预设名：`workspace-write` / `danger-full-access` / `inherit`）与 `approvalPolicy`（`ask` / `never` / `inherit`）。桥接默认 `defaultSessionPermissionMode=workspace-write` + `defaultSessionApprovalPolicy=never`，效果是「工作区内改码/测试免审、跨出工作区仍由沙箱拦截」。该组合不在宿主预设表中，DSH UI 可能显示为 `custom`。返回体回显 `permissionMode` / `permissionPreset` / `approvalPolicy` / `permissionModeApplied`；旧宿主不支持时优雅降级（`permissionModeApplied:false` + `permissionModeNote`）。
- **新建会话的 cwd 解析与工作区授权**：只解析已显式注册的工作区（精确命中 → 祖先工作区，最长前缀）；未注册工作区或越界 cwd 一律 403（`WORKSPACE_UNREGISTERED` / `PATH_OUTSIDE_WORKSPACE`），禁止自动登记工作区，需显式注册工作区或会话级授权放行。返回 `workspaceResolution`（`exact` / `ancestor` / `cwd`）与 `workspaceAutoRegistered`（不再自动落库，恒为 `false`）。

## 5. 执行委派（`dsh_exec`）

**动机**：AGY 自己跑复杂 shell 会触发其 Stage 2/3 风控审计税；把「文件/命令指针」交给 DSH 在本机执行，零模型调用完成同一件事。

### 5.1 两种模式（二选一）

| 模式 | 参数 | 说明 |
| --- | --- | --- |
| **文件指针（推荐）** | `file` + `args` | 解释器直接执行脚本，不经 shell；按扩展名选 `.sh`→bash、`.ps1`→pwsh、`.mjs/.js`→node、`.py`→python、`.cmd/.bat`→cmd |
| 命令逃生口 | `command` | Windows 下默认 `cmd`，非 Windows 默认 `bash -lc`，一次性短命令才用（严禁逐条转发细碎命令） |

### 5.2 参数

`dsh_exec({ file|command, interpreter?, args?, cwd?, timeoutSec?, maxOutputChars?, conversationId? })`

- `interpreter`：`auto`（默认）/ `bash` / `pwsh` / `node` / `python` / `cmd`。
- `timeoutSec`：默认 120，上限 600；超时回收整个进程树。
- `maxOutputChars`：单流默认 20000，上限 100000；超出标 `truncated`。
- 返回：`{ ok, code, exitCode, interpreter, cwd, stdout, stderr, truncated, timedOut, elapsedMs, signal, spawnErrorCode, hint, text }`。
  - `signal`：进程被信号终止时给出信号名（如 `SIGKILL`）；正常退出为空。
  - `spawnErrorCode`：进程创建失败时的系统错误码（如 `ENOENT`）；未发生 spawn 失败时为空。
  - `hint`：一句人读判读提示（如「超时已回收进程树」），AGY 侧可直接据此决定下一步，不必自己反推退出码语义。
  - **超时路径 `exitCode` 归一化为 `null`**：此时以 `timedOut` / `code` 判读，禁止用 `exitCode === 0` 比较成败。
- 失败码：`EXEC_BAD_REQUEST`（参数）、`EXEC_DENIED`（拒绝清单）、`EXEC_INTERPRETER_MISSING`（解释器不存在，现带 `spawnErrorCode:'ENOENT'`）、`EXEC_SPAWN_ERROR`（非 ENOENT 的 spawn 失败）、`EXEC_TIMEOUT`、`EXEC_FAILED`。
- **HTTP 语义（2026-12-02 修）**：只有 `EXEC_BAD_REQUEST` / `EXEC_DENIED`（尚未进入执行阶段）返回 4xx；`EXEC_FAILED` / `EXEC_TIMEOUT` / `EXEC_INTERPRETER_MISSING` / `EXEC_SPAWN_ERROR` 一律 **200 + 完整 stdout/stderr/text**，AGY 侧按 `exitCode`（超时时为 `null`，改看 `timedOut`/`code`）判断成败，不能只看工具是否报错。

### 5.3 安全边界

- **拒绝清单**：删根/家目录、`mkfs`、`format X:`、`diskpart`、`shutdown/reboot`、`bcdedit`、`reg delete HKLM`、静默递归删除盘符根、fork bomb、`curl|sh`/`iwr|iex`、触碰 `.ssh/.aws/.gnupg/.dsh`。
- 每次执行写入审计日志（`type:"dsh_exec"`，含 subject/cwd/interpreter/exitCode/signal/spawnErrorCode/timedOut/elapsed/truncated，不落完整输出）。
- 拒绝清单不是沙箱：`dsh_exec` 以 DSH 宿主用户权限运行，只能挡明显破坏性操作。

### 5.4 示例

```text
dsh_exec({ file: "E:\\Work\\scripts\\run-tests.sh", args: ["--filter", "bridge"], cwd: "E:\\Work\\repo", timeoutSec: 300 })
→ [DSH exec] ok=true code=OK exit=0 interpreter=bash elapsed=8421ms
  --- stdout ---
  ...
  --- stderr ---
  (empty)
```

## 6. 双向分工与打包纪律（2026-12-03 用户拍板）

| 方向 | 谁做 | 交付物 |
| --- | --- | --- |
| **DSH → AGY** | 规划（方案设计 / 拆解 / 取舍 / 风险）、审计（代码 / 方案 / 合规） | 结论 + 只读修改计划 + 接口契约 |
| **AGY → DSH** | 简单、重复、机械、可脚本化的执行 | 可执行分步计划 → 单个脚本文件 `dsh_exec({ file })` 一次跑完 |

- **Carbon 档只读白名单**：只允许 `Read` / `Grep` / `Glob` 与只读命令；要改代码就出方案交 DSH，紧急热修上限 `≤30 行` 且必须打包成单文件。
- **复杂写入 / 多步命令一律打包成单个脚本文件**交 DSH 执行，不逐条转发（每次 MCP 调用都吃 1 轮 AGY 上下文 + 1 次 Stage 2）。
- **禁止源码考古**：查接口先看 `tools/list` 的 schema、`README.md`、本文件，或直接 `dsh_ask`；不翻宿主机源码找实现。

## 7. 维护纪律

1. 改**判定规则/档位**：`task-router.mjs` + 本文件 §1–§3 + `tests/t11-routing.test.mjs` 三处同步。
2. 改**执行边界**（拒绝清单/超时/输出上限）：`exec-delegate.mjs` + 本文件 §5 + `tests/t12-exec-delegate.test.mjs` 三处同步。
3. 任务书 §8 与用户最新拍板冲突时，以用户拍板为准，并在本文件首行注明日期与口径。
4. 改完跑 `npm test`；AGY 侧文件改动后跑 `npm run sync:agy`。

## 8. 已知边界

- 运行中的 DSH 宿主只有在**重启后**才会加载新增模块（ESM 缓存）；热重载对已加载模块不生效。
- AGY 侧新增的 `dsh_exec` 需要 AGY 重载插件或新开一轮才会出现在工具列表。
- 路由器默认只对「规则拿不准」的任务做一次语义判断（`llmMode=ambiguous`），高置信度任务 0 网络；长任务轨迹控制仍需调用方自律，见 `agy-plugin/rules/AGENTS.md` 的「预算与交接红线」。
- `agy_run` 对同一 `conversationId` 的累计调用次数会从审计日志重建（跨进程），以 `data.budgetCount` / `data.budgetHintFired` 暴露；达到 4 次只置位，**不写正文、不拦截**。

## 9. 防曲解透传约束（2026-12-03 审计落地）

> 来源：2026-12-03 全链路审计任务 2A（会话 `Bridge Review 4` / `session-387cf0d9` 复盘）；与 §6 分工纪律同等效力。

1. **路由先于派单（硬门禁）**：凡属审计、规划、评估、跨文件设计类任务，必须先单独调用 `agy_route` 拿到结果，再决定是否 `agy_run`；严禁在未看路由结果前先斩后奏或并行抢跑。
2. **高价值任务禁止截留**：当用户明确要求委派，或 `agy_route` 返回 `target=agy (confidence=high)` 时，DSH 严禁以「自己写脚本更快/更省」「AGY 可能有偏见」为由截留任务；DSH 只负责前置原始取证数据落盘与事后按契约改码测试。
3. **原话透传与文件指针优先（反改写铁律）**：任务已落盘为方案文档（`.md`）或用户已给出结构化任务书时，发往 `agy_run.task` 的内容必须采用「中性文件指针模板」，禁止润色、删减、改写、扩写或拼接情绪化/强祈使前缀（如 `【严禁…必须…】`）。
   ```text
   请完整读取以下文件，并严格按方案文档执行指定任务：
   - 方案基准：<绝对路径>
   - 原始取证：<绝对路径列表>
   将最终交付物写入：<目标路径>
   完成后回复交付路径即可。
   ```
4. **禁止投喂未校验二手摘要**：向 AGY 移交数据时只传原始 JSON/JSONL/源码路径；严禁在 prompt 中夹带 DSH 自行估算的统计数字并标注「已核实、不必重算」。
5. **纠偏即刻覆盖原则**：用户中途发出纠偏指令（如「直接转交」「不要自主发挥」「这也是审计任务」）时，视为 L0 最高优先级，立即覆盖原计划，禁止在 CoT 中辩解或仅做局部妥协。

## 10. 可分块项目的并行子个体委派协议（2026-12-03 T9 落地）

> 适用：AGY 与 DSH 同时参与的**多文件**实施任务。本节把「谁拆、谁改、谁验收」写死，堵两个已知事故：AGY 侧自动拆子智能体打穿 4x 费率（Issue #1890），以及 DSH 侧把有依赖的块并行改到互相覆盖。

### 10.1 双侧红线（不可协商）

| 侧 | 红线 | 原因 |
| --- | --- | --- |
| **AGY** | **严禁**自动拆分/派生 sub-agent 并行执行 | Issue #1890：子智能体按 **4x** 计费，且跨个体上下文不共享，结果难合并 |
| **DSH** | 收到 **≥2 个文件互不重叠（file-disjoint）且无前后强依赖**的实施块时，主会话**应当**拆分为并行 DSH 子个体同步实施（默认并发 **≤3**）；特别是含 ≥2 互不重叠文件域且串行预计 **>4 分钟**的任务，**禁止塞进单个 DSH 会话** | DSH 侧无 4x 费率惩罚，用 `bridge_plan_chunks` 校验后并行 ≤3 会话可将单块压进 5 分钟缓存热窗，大幅缩短墙钟时间 |
| **DSH** | **共享文件修改**（`package.json`、同一文档、同一测试文件等）与**全量测试**统一在主会话**汇总阶段**完成，不下发给子个体 | 共享文件是并行唯一真实冲突点；全量门禁需要一个统一责任人 |

- AGY 的交付物**不是**「已拆好的并行任务列表」，而是**带独占文件边界的分块契约**：拆不拆、并发多少由 DSH 主会话决定；任何「让 AGY 并行开多个子智能体」的要求都应被拒绝并改写为「出分块契约，由 DSH 并行」。
- 不满足并行条件的块（`dependsOn` 非空、`ownedFiles` 与他人重叠、或只有一个块）**一律串行**，不要为了「看起来并行」硬拆。

### 10.2 标准分块契约字段

| 字段 | 类型 | 必填 | 语义 |
| --- | --- | --- | --- |
| `chunkId` | string | 是 | 块标识，同批次唯一（如 `c1-quota-meta`） |
| `ownedFiles` | string[] | 是 | 本块**独占写入**的文件（相对仓库根）；不得与其他块有交集 |
| `readOnlyRefs` | string[] | 否 | 只读依赖的文件/目录，仅供理解上下文，**禁止写入** |
| `verifyCmd` | string | 是 | 本块自验命令（可复现），如 `node --test tests/t5-tools.test.mjs` |
| `dependsOn` | string[] | 否 | 依赖的 `chunkId`；**非空即不得并行**，须等依赖块完成后串行实施；空数组表示可并行 |

```json
{
  "chunks": [
    {
      "chunkId": "c1-quota-meta",
      "ownedFiles": ["dsh-plugin/lib/dsh-tools.mjs"],
      "readOnlyRefs": ["docs/routing-rules.md"],
      "verifyCmd": "node --test tests/t5-tools.test.mjs",
      "dependsOn": []
    },
    {
      "chunkId": "c2-exec-signal",
      "ownedFiles": ["dsh-plugin/lib/exec-delegate.mjs"],
      "readOnlyRefs": ["tests/t12-exec-delegate.test.mjs"],
      "verifyCmd": "node --test tests/t12-exec-delegate.test.mjs",
      "dependsOn": []
    },
    {
      "chunkId": "c3-docs",
      "ownedFiles": ["docs/routing-rules.md", "agy-plugin/rules/AGENTS.md"],
      "readOnlyRefs": [],
      "verifyCmd": "node --test tests/t14-prompt-hardening.test.mjs",
      "dependsOn": ["c1-quota-meta", "c2-exec-signal"]
    }
  ]
}
```

上例可并行的集合是 `{c1, c2}`（文件互不重叠、`dependsOn` 皆空）；`c3` 依赖前两块，只能在其后串行执行。

### 10.3 反向约束（主会话校验清单）

1. **文件不重叠**：同一文件**不得**出现在两个 chunk 的 `ownedFiles`；出现交集即判契约非法——退回 AGY 重出，或把该文件提为主会话独占并改写契约。
2. **无环**：`dependsOn` 必须构成 DAG；非空即串行，禁止「看起来能并行就先跑」。隐式依赖（A 的 `readOnlyRefs` 指向 B 的 `ownedFiles`）视为显式依赖，同样串行。
3. **每块自带验收（须服从沙箱白名单）**：每个 chunk 必须有可在目标运行环境执行的 `verifyCmd`，子个体交付前自验并回报结果。在 Windows `workspace-write` 沙箱内，`verifyCmd` **仅允许** `node --check <文件>`、单进程静态检查，或明确不含 `child_process` 的 `node --test --test-isolation=none <单文件>`（严禁在沙箱内跑默认 `node --test`、`npm test`、`build:ui` 或含 `spawn`/`execFile` 的测试，见 §10.8）。
4. **汇总收口**：子个体只改自己的 `ownedFiles`；共享文件修改、跨块接口对齐，以及**全量门禁（`gate-and-sync.mjs` / `npm test` / `build:ui` / `pack-release.mjs` 等宿主命令）**全部由主控在合并后通过宿主 `dsh_exec` 统一执行，通过后才算交付。

### 10.4 契约校验工具与经济性体检（Batch 4–6 已落地）

| 需求 | 一次调用 | 说明 |
| --- | --- | --- |
| 校验分块契约 / 排并行波次 | `bridge_plan_chunks({ contract, maxConcurrency })` | 返回 `waves`；`FILE_OVERLAP`（含大小写、反斜杠、目录父子重叠）、`UNKNOWN_DEPENDENCY`、`DEPENDENCY_CYCLE` 均为硬错误（`ok:false`）；`IMPLICIT_READ_AFTER_WRITE_DEP` 会自动补一条串行依赖并给出告警 |
| 收口门禁 | `dsh_exec({ file: "<仓库绝对路径>/scripts/gate-and-sync.mjs", cwd: "<repo>" })` | 依次跑 `node --test` → 风控扫描 → 同步 AGY 插件；全绿只回 ≤10 行摘要，失败才打印完整 stderr。`--dry-run` 只列不写 |
| 经济性体检 | `dsh_exec({ file: "<仓库绝对路径>/scripts/report-economics.mjs", args: ["--window", "24h"] })` | 只出聚合指标（续接率 / 缓存命中率 / 失败率 / 重试挽回 / `dsh_exec:agy_run`），零原文、零路径 |
| 只读端点 | `GET /bridge/stats?window=24h\|7d\|all` | 与其它 `/bridge/*` 端点同享 secret + loopback 鉴权，不新增放行口子 |

> **`file` 必须给绝对路径（2026-12-04 实测）**：`validateExecInput` 用的是 `resolvePath(file)`，即相对**桥进程自己的工作目录**解析，而**不是**相对你传的 `cwd` 参数。给相对路径会直接 `EXEC_BAD_REQUEST`（提示「文件不存在」），与 `cwd` 是否真实存在无关。

> **不要给这两个脚本传路径参数**：`dsh_exec` 的凭据目录规则（`exec-delegate.mjs` 的 `CREDENTIAL_DIR_RE`）会拒绝任何参数含 `.dsh` 的调用，所以审计文件位置固定在脚本内部（`~/.dsh/dsh-agy-bridge-audit.jsonl`）。这是刻意设计，不是缺陷——**严禁为图方便放宽 `.dsh` 拒绝规则**。

### 10.5 上游错误码口径（T10）

- `429` / 配额耗尽 / 余额不足 → `RATE_LIMITED`，**永不重试**：重试只会放大限流风险并把等待时间翻倍（对齐 `evaluation-plan.md` 的 `I-05`）。
- `502/503/504/529`、连接重置、socket 挂断、`stream interrupted` → `UPSTREAM_ERROR`，**仅「零流式输出 + 零工具调用」的流前回合**重试 1 次。
- **防重试放大**：已回退过 ACP→CLI 的结果（`fallbackFrom === "acp"`）与已重试过的结果（`retried === true`）不再叠加外层重试——单次 `agy_run` 最多 1 次恢复尝试（要么 ACP→CLI 回退 1 次，要么同通道重试 1 次），不会放大成 4 次进程拉起。注意模型自动降级也会写 `fallbackFrom`（值是模型 id），那条路径仍允许重试。
- 半流中断（已吐出内容或已产生工具调用）一律**不重试**，并保住已累积的 `partialUsage`。
- 空回合（零文本 + 零思考 + 零工具调用）→ `EMPTY_RESULT`，可重试 1 次；只要有工具调用或思考内容，一律按成功结算。

### 10.6 续接窗口

自动续接的空闲窗口是 **5 分钟**（`config.autoResumeIdleMs`，默认 `300_000` ms）：超时记 `idle-window`；同会话 `turnCount >= 4` 命中 `turn-cap` 同样开新会话。两者都会让新会话丢失前序上下文，需要 DSH 侧补一行中性文件指针。

> **重要口径（2026-12-04 实测）**：`turn-cap` 与 `idle-window` **只约束「自动续接」**——一旦调用方**显式传入 `conversationId`**，判定直接跳过（审计记 `autoResumeReason:"explicit"`、`autoResumed:false`），会话可以无限续下去，轮数不再设限。所以「第 5 轮自动换会话」只在不传 id 时成立；想强制轮换请用 `resume:false`。

### 10.7 换仓当轮桥接与运行态可观测（Batch 7 已落地）

| 机制 | 行为 | 开关 / 观测点 |
| --- | --- | --- |
| **换仓当轮桥接**（`P-01`） | `turn-cap` / `idle-window` 且**同 cwd** 时，`pickAutoResumeConversation` 返回 `rotatedFrom` + `priorSnapshot`；`agy_run` 在**派发前**把上一轮纯原文快照写成 `handoff-<id>.md`、挂进本轮 `files`，任务尾追加中性引用行 `[Context ref: rotated from <id8> (<reason>); verbatim prior turn output in <path>]` | `config.autoBridgeOnRotate`（默认开）。关掉只停止生成快照，`rotateReason` 遥测照报 |
| **换仓遥测** | `data.rotatedFromConversationId` / `data.rotateReason` / `data.handoffFile`；尾部元数据 `rotated=<reason>(from=<id8>)` | 跨工作区**不**携带 `priorSnapshot`（防串味） |
| **代码新鲜度**（`P-03`） | 以**模块加载时刻**（`MODULE_LOADED_AT_MS`，非端口监听时刻）比对 `index.js` + `lib/*.{mjs,js}` 的最大 mtime，容差 500ms | `agy_bridge_status` 首屏 + `GET /bridge/stats` 的 `codeStale` / `freshness` |
| **运行态阶段可见**（`P-05`） | ACP `onEvent` 在 `thinking` / `tool_call` 阶段也发 `{type:"heartbeat", phase, toolCount, lastToolName, elapsedMs}`（阶段切换 ≥1s、同阶段 ≥15s） | `getAcpStats().activeTurnDetails` 与 `/bridge/stats.activeTurns` |
| **显式会话超轮告警**（`F-2`） | 显式 `conversationId` 仍**不硬切**（保护面板续接与 `dsh_ask` 长链路），但累计 ≥6 次时置位 `data.budgetWarning = "explicit-conversation-over-turn-cap"` | 仅告警，不拦截 |
| **边界消毒纵深防御**（`F-3`） | `wrapUntrustedAgyInbox` 内部对正文做**幂等**转义（复用 `FORGED_BOUNDARY_TAG_RE` + `ASCII_CONTROL_RE`），安全性不再依赖调用点自觉 | 只处理正文，header 的真实开边界不转义 |

> **快照内容红线**：`handoff-*.md` 只搬运**纯原文**（上一轮输出截断 ≤2400 字符 + 触达文件 ≤12 条），**不做任何模型总结或改写**，避免 DSH 侧擅自篡改用户原意。

### 10.8 Windows `workspace-write` 沙箱执行白名单（2026-12-05 拍板）

> 根因记录（`session-48627ef0`）：Windows 下 `workspace-write` 沙箱会屏蔽命名管道以及带管道 `stdio` 的嵌套 `spawn` / `execFile` 调用；在沙箱内直接运行 `npm test`、默认隔离模式的 `node --test` 或 `esbuild` 均会触发管道/子进程异常或卡死。

| 分类 | 命令清单 | 执行位置 |
| --- | --- | --- |
| **沙箱内允许** | 内置文件读写编辑、`node --check <file>`、单进程静态检查、明确不含 `child_process` 的 `node --test --test-isolation=none <单文件>` | DSH 子会话（`workspace-write` 沙箱） |
| **沙箱内严禁** | `npm test`、默认 `node --test`（含隔离子进程）、`npm run build:ui`（`esbuild`）、`npm ci` / `npm install`、`scripts/gate-and-sync.mjs`、`scripts/pack-release.mjs`、`scripts/sync-installed-agy-plugin.mjs`、`scripts/doctor.mjs`，以及任何调用 `spawn`/`execFile` 的测试 | **一律由主控经宿主 `dsh_exec` 执行** |

- 编写分块契约时，凡涉及子进程测试或全量构建/同步的 chunk，其 `verifyCmd` 必须降级为 `node --check` 或纯 mock 单进程测试（`--test-isolation=none`），把完整门禁留在主控 `dsh_exec({ file: "<repo>/scripts/gate-and-sync.mjs", cwd: "<repo>" })` 收口阶段。

### 10.9 批量等待、`runId` 分块凭证与预算前置交接（Wave 2 落地）

> 依据：`handoff-dsh-bridge-run-state-and-batch-wait.md` §2–§5；单会话 API 100% 向后兼容，只有显式传非空 `targets` 才走批量入口。

#### 10.9.1 批量等待 `dsh_wait({ targets, mode: "all" })`

| 项 | 口径 |
| :--- | :--- |
| MCP 入口 | `dsh_wait({ targets: [{ chunkId?, sessionId, sinceSeq? }], mode: "all", runId?, timeoutSec?, stallTimeoutSec?, maxConcurrency?, maxTextCharsPerTarget? })` |
| 桥路由 | `POST /bridge/wait-batch`（非批量仍走 `/bridge/wait-turn`） |
| 返回值 | 顶层 `results`（**按输入顺序**，每项 `{ chunkId, sessionId, ok, status, sinceSeqUsed, nextSeq, hasTargetReply, elapsedSec, messages, error? }`）与 `summary: { total, replyReceived, stillRunning, stalled, timeout, failed }` |
| 共享 deadline | N 路共用一个截止时间：`timeoutSec` 是**整批**的预算，不是每路预算；`stallTimeoutSec` 同理按整批空闲计时 |
| 规模 | `targets` ≤ 8 路，`maxConcurrency` 默认 4（上限 4），`maxTextCharsPerTarget` 默认 8000 |
| 判定 | 只有 `summary.replyReceived === summary.total` 才算整批收齐；`stalled`/`timeout`/`stillRunning` 一律**不算收齐**，必须显式记录未决项 |

- **首轮预算用法**：首轮 200–210s 预算下，一次 `dsh_wait({ targets, timeoutSec: 190 })` 优于 3 次独立 `dsh_wait({ timeoutSec: 190 })`——后者串行叠加、且后几路的 deadline 会在前一路等待期间过期。等待层排队定责用 `node scripts/bench-wait-queue.mjs`。

#### 10.9.2 `runId` 分块凭证（P0-A）

- `dsh_create_session({ runId, chunkId, cwd, prompt })`：**派发 prompt 之前**采样 `lastSeq` 写入 `RunStore` 的 `baselineSeq`（新会话为 `0`）。
- `dsh_wait({ runId, chunkId, sessionId })` 不传 `sinceSeq` 时，自动取 `Math.max(baselineSeq, lastCollectedSeq)`；**禁止**进入等待后才取当前 `lastSeq`（会把派发期间已发生的回复漏掉）。
- 三类状态严格分离，不得互相顶替：`workerState`（`dispatched`/`running`/`reply_received`/`stopped_no_reply`/`failed`）、`artifactState`（`pending`/`ready`/`scope_violation`）、`gateState`（`pending`/`passed`/`failed`）。
- **会话停止但增量为空 = `stopped_no_reply`，严禁标完成**；只有 `gateState === "passed"` 才算交付完成。

#### 10.9.3 结构化门禁 `--json` 回传（P0-B）

- 收口命令：`dsh_exec({ file: "<repo>/scripts/gate-and-sync.mjs", args: ["--json"], cwd: "<repo>" })`。
- JSON 结构：`{ candidateSnapshot: { snapshotId, gitHead, dirtyFiles, dirtyHash }, overallPassed, stages: [{ name, label, passed, exitCode, exitCategory, elapsedMs, firstFailure, stderrTail, fullLogPath }] }`；`exitCategory` 五类互斥：`passed` / `not_started` / `timeout` / `assertion_failed` / `runtime_error`。
- 回传纪律：主控只读 `overallPassed` + 失败 stage 的 `firstFailure`/`exitCategory`/`fullLogPath`，**不要整段回贴 stdout**；`gateState` 只由该结果更新，分块自身不得自评通过。

#### 10.9.4 预算前置交接（`agy-plugin/bin/hook-pre-tool-use.mjs`）

在发起下一次工具调用前，PreToolUse 读取轮次/预算；越过软阈值注入结构化交接提示，越过硬阈值升级为 `handoff-required`。安全判定不变：非 DSH 工具仍是 `{"decision":"ask"}`，DSH 工具仍是 allow + `permissionOverrides`（与 `tests/t1-hooks.test.mjs` 100% 兼容）。

| 环境变量 | 作用 |
| :--- | :--- |
| `DSH_BRIDGE_ROUND_LIMIT` | 轮次硬阈值（默认 20；Carbon 档建议 12） |
| `DSH_BRIDGE_TOOL_ROUNDS` | 宿主直接给当前轮次（给了就不自增计数器） |
| `DSH_BRIDGE_BUDGET_LIMIT_USD` / `DSH_BRIDGE_BUDGET_USED_USD` | 预算阈值与已用量（`0`=关闭） |
| `DSH_BRIDGE_WARN_RATIO` | 软阈值比例（默认 0.8，即 80% 预警） |
| `DSH_BRIDGE_RUN_ID` / `DSH_BRIDGE_CONTRACT_REF` / `DSH_BRIDGE_CONTRACT_HEAD` | 交接记录里的 `runId` 与**原文契约指针** |
| `DSH_BRIDGE_HOOK_STATE` | 计数状态文件（默认 `<tmp>/dsh-agy-bridge/hook-budget.json`） |
| `DSH_BRIDGE_HANDOFF_EVERY` | 同档重复提醒间隔轮次（默认 3） |
| `DSH_BRIDGE_HOOK_BUDGET=off` | 整块关闭预算守卫 |

交接提示固定三步，**先落盘再冷切**：① 落盘 `runId` 状态（`workerState`/`artifactState`/`gateState`/`lastCollectedSeq`，原子写）；② 列全未决验收项（chunkId + 缺什么 + 核对命令）；③ 写入原文契约路径与 `gitHead`，新会话第一动作读原文契约，禁止摘要/改写/凭记忆重建。提示文本**不能**替代落盘文件。

#### 10.9.5 对照实验汇总（`scripts/bench-wave2-ab.mjs`）

- 用法：`node scripts/bench-wave2-ab.mjs --input <file|dir> [--json] [--out <file>]`；无实测数据时用 `--mock` 跑通表格（会显式标注「演示数据」）。
- 四项硬指标：① 最终收齐时间（首包 vs 全量收齐，含首包后尾延迟）；② 遗漏/重复回收数；③ 门禁返工次数与回归/漏检数；④ 主控未缓存输入与缓存读取量（冷启动 / 后续累计分开 + 命中率）。
- 输入兼容 `scripts/bench-wait-queue.mjs --json`（自动展开成 `legacy`/`batch` 两条派生记录，带 `~` 标记）。
- **不预设节流比例**：脚本只做实测差值（按 `kind` 分对照各出一张差值表），结论由人判断；分母为 0 时变化率记 `—`。
