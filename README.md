# DSH-AGY-Bridge

[先导片](https://www.bilibili.com/video/BV1efCBzbEqP) · [正式宣传片](https://www.bilibili.com/video/BV1ZfC9zCE2J)

**让 Gemini 拿主意，让 DeepSeek 干粗活。两边都能发起。**

把 **Google Antigravity（AGY）** 和 **DeepSeek Harness（DSH）** 接在一起。比如重构接口，只需在一个窗口交代任务。Gemini 定方案、做验收，DeepSeek 翻代码、改文件、跑测试。

**能省什么？** 反复读源码、跑测试交给 DeepSeek，少耗 Gemini 额度（DeepSeek 另计费）。随手问答或改几行代码，留在原窗口更快。以下为脱敏实测证据包摘要，克隆仓库后无需 API Key、无需联网即可运行 `node evidence/verify.mjs` 一键复算：

| 核心实测指标 | 数值 | 口径与边界（详见 [evidence/](evidence/README.md)） |
| :--- | :--- | :--- |
| **同口径字符漏斗** | **`158.3 : 1`** | 37 个匹配委派会话中 DSH 原始工作字符与实际回传字符比（`11,984,839 → 75,687`，减幅 `99.37%`；**字符比 / 聚合级**，暂缺逐会话 P50/P90 分布） |
| **长周期日志对账** | **`1.281B / 171h`** | `v0.2.0` 起跨版本真实日志总规模，全周期与分桶对账差额为 `0`（`1,281,393,984` Token；AGY 按 `tEnd` 归桶，详见 [局限性说明](evidence/LIMITATIONS.md)） |
| **DSH 负载占比** *(临时席位)* | **`89.1%`** | 171h 窗口内 DSH 记录 Token 占比（**工作负载分布，非费用节省率**）；待 [配对 A/B 基准](evidence/paired-ab/README.md) 跑满后替换为 `Controller Wakeups per Accepted Task` 降幅 |

> **证据分级透明披露**：`3.3~4.7×` 续航倍数为 [D 级情景推演](#续航估算)（`103h` 为 `171h` 子集，不可叠加）；`91% / 86.7%` 仅为 ACP 冷暖启动单会话微基准；`433B`（Bytes）为确定性交接机制演示；旧版 `95,400 → 14,800` 模拟基线已物理隔离至 `evidence/synthetic/`。完整主张与失败样本见 [CLAIMS.json](evidence/CLAIMS.json) 与 [LIMITATIONS.md](evidence/LIMITATIONS.md)。

[一键安装](#安装) · [第一次协作](#第一次协作) · [怎么用更省](#怎么用更省) · [插件设置](#插件设置) · [实测证据](evidence/README.md) · [手动安装](#手动安装) · [排障与卸载](#排障与卸载) · [English](README.en.md)

熟悉 Agent 可直达以下章节

[双向调用](#双向调用) · [权限与数据](#权限与数据) · [会话接续](#旧会话怎么接着用) · [工具与协议](#工具与协议) · [版本演进](#版本演进)

## 安装

打开 AGY 和 DSH，**任选一边把下面这句话丢给 AI**。想自己装，跳到[手动安装](#手动安装)。

```text
帮我按仓库里的“手动安装”指南装好这个双端桥，先检查环境、预览计划，保留默认权限和原有全局设置，装完告诉我怎么重启和自检。https://github.com/HaGemi-11233/dsh-agy-bridge
```

按提示确认后，**先重启 DSH，再重载 AGY 窗口**，开新会话试一下。

> 桥在本机运行，两端仍可能把提示、代码和工具输出发送给各自的模型服务商。

## 第一次协作

选一个熟悉的小项目，先做只读检查。下面两条任选一条，直接发给对应端。

**在 AGY 里试**

> 请让 DSH 只读检查当前工作区，找出测试入口和一条最小测试命令，附上文件路径和依据。不要写文件或运行测试。你核对后告诉我，改一个接口应该先跑哪组测试。

**在 DSH 里试**

> 请先找出当前项目对外暴露的一个接口，再通过桥请 Gemini 评审改名会影响哪些调用方。只读分析，不改代码。最后把你能从源码验证的结论和仍需我决定的取舍分开列出。

确认两端指向同一个项目，返回的文件确实存在，测试命令与项目配置一致。第一次允许写入时，明确可改的文件、验收命令和停止条件。多个任务同时修改同一仓库时，先用 `bridge_plan_chunks` 检查写入冲突和依赖顺序。
## 怎么用更省

在 AGY 派任务时顺手加上这句。

> 你只定修改范围和验收标准，让 DSH 查代码、改文件并跑测试。只回传改动清单、测试结果和要我拍板的问题，失败时贴关键报错，完整日志留本机。

- **同一件事接着聊**。尽量让执行端在原会话续做，别每轮重讲背景。
- **自己对照算账**。拿同一需求单双端各跑一次，对比 AGY 消耗、DeepSeek 费用和返工次数。如果 AGY 是固定订阅，额度更耐用，月费照旧。

## 双向调用

两端保留各自的会话、工具和授权。

| 从哪里开始 | 任务怎么走 |
| --- | --- |
| AGY → DSH（MCP） | Gemini 定兼容方案 → DeepSeek 改调用点、跑测试 → Gemini 验收 |
| DSH → AGY（ACP 或 CLI） | DeepSeek 找出受影响的调用方 → Gemini 评审兼容风险 → DeepSeek 落实修改 |

## 在 DSH 里外派和查看进度

在 DSH 输入框的模型选择器左侧，点 **外派 · 自动**，选 **优先 AGY**。DSH 仍负责主对话。这个选择会在当前会话里告诉助手，适合外派的工作优先交给谁。可以随时切回自动。不会把每条消息原样转发，重启宿主后恢复自动。

从左栏 **自动化任务** 下方打开 **Bridge 会话**。如果收起了入口，可以在 **更多** 中找回。按状态筛选或搜索项目、任务和模型。展开一条记录看结果，点 **打开 DSH 原会话** 继续讨论。列表最多显示最近 200 项，优先显示仍在运行的任务。后台任务读取本地记录，普通同步调用只保留本次启动以来最近 100 项。

### 在 DSH 中找回旧的 Agent 调用

打开侧栏的 **会话 → 视图选项**。在「普通会话」中选「隐藏已归档」「全部普通会话」或「仅看手动归档」。下方的 **显示 Agent 会话** 默认关闭。打开后，任一普通会话视图都会额外显示已结束的纯 Agent 调用。切换普通会话筛选会保留开关状态。

点 **只看 Agent 会话** 可以单独查看这些调用，再点一次返回之前的列表。切换视图不会改变 DSH 归档状态或删除原文。

会话里的 `user` 也可能是插件代发。Bridge 会核对来源。只要有人工续聊、手动命令或不能确认来源的输入，就保留整条会话。

进入 **Bridge 会话 → 调用历史**，点 **识别旧会话 → 开始识别**。这一步在本机对照 DSH 会话、AGY 工具调用记录、项目路径和派发时间，只建立索引。旧版已经带有 Bridge 调用标记的会话也可以识别。没有可靠证据的普通会话保持原状。索引不会授予外部客户端新的读写权限。

展开工作区可以看到发起会话对应的开发系列，再展开系列可按时间查看每一轮。同批并行任务列在同一轮。版本来自派发标题或系列标题里明确写出的版本号。可以搜索版本、任务或会话 ID，也可以复制发起会话 ID。

在调用历史中，点 **移回侧栏** 可保留自动归组的会话。点 **预览 DSH 归档**，核对并勾选本次要整理的任务。归档交给 DSH 执行，原文和 ID 都保留。要让某个项目今后自动整理，在项目下点 **开启 DSH 自动归档**。已完成的调用需静置 24 小时，空会话需静置 7 天。运行中、待确认、置顶、人工接手和来源不明的会话会跳过。点 **恢复** 后会保留该会话。

## 在 AGY 中用新对话继续

在空闲对话底部点 **新对话继续**。Bridge 会在同一工作区开一个新对话，复制并填入一条简短的提示。输入框有未发送的文字时，选 **带上草稿** 可一起带过去。核对后自行发送。原对话保留，创建时不会调用模型。

点击后，Bridge 会为核实过的新对话申请 5 分钟的只读授权，仅限原 AGY 对话的可见文字。发送原样提示时会再次申请。等了 6 分钟也可以继续，空闲本身不会触发模型或生成交接文件。

如果上次的简短回复已经说清进度、请你做什么、反馈后检查什么，续聊提示会让 AI 先读这一条。比如“已同步登录修复，请重启客户端。回复后我会核对登录日志和版本。”其他情况先读最近 6 条。把“已重启”或实测现象写在提示下方再发送，AI 就能按反馈继续。

Bridge 只在准备续聊时检查原会话末尾，剪贴板不包含旧消息。新对话用 `dsh_quote_session` 的 `view="dialogue"` 和 `lastTurns=1` 或 `lastTurns=6` 读取文字，信息不足再按 `fromTurn`、`toTurn` 向前补读。明确指定轮次时优先按指定范围读取。

AGY 桌面通过插件自带的 `bridge_handoff` 后台服务加载按钮。底栏需要本机 AGY 已启用可验证的本地调试连接。未找到唯一窗口、窗口太窄或没有该按钮时，可在 **Bridge 会话** 选中一条 AGY 记录，点 **新对话继续**，复制草稿到新会话。若创建结果待确认，请先查看会话列表，避免重复创建。

## 插件设置

在 AGY 侧栏打开 **Bridge 设置**。拿不准就选「正常用」。只想让一个应用省着用，直接改它自己的选项。

| 想做什么 | 点哪里 |
| --- | --- |
| 只让 AGY 省一点 | 工作模式与预算 → AGY 用量偏好 → 尽量省 → 保存。保持默认用量偏好不变 |
| 恢复正常 | 选「正常用」固定为常规模式。想跟着默认设置一起变，选「跟随默认」 |
| 一起调整 | 工作模式与预算 → 默认用量偏好。先看预览再保存，应用单独选择、模型和权限会保留 |
| 不想按剩余额度调整外派 | 工作模式与预算 → 按应用单独设置 → 勾选「外派时不考虑 AGY 剩余额度」，保存后生效 |
| 换默认模型，保留例外 | 模型与场景 → 默认模型。高级设置里可单独指定 AGY 的模型。优先使用本次指定，其次是应用单独选择，最后是默认模型。选「使用上面的默认模型」可取消例外 |
| 同一项目的会话放一起 | 协作与等待 → 按项目或任务分组、刷新与用量 → 默认分组 → 按项目 → 保存。同一系列开发任务可选「按任务」 |
| 收起已完成的 DSH 会话 | 协作与等待 → DSH 会话整理 → 设置自动归档与整理 → 选工作区。自动归档开关立即生效 |

日常开发选「正常用」。经常翻长记录、通常只看开头时，选「尽量省」。经常需要补读后半段时，可选「少做限制」。这些偏好不会改变订阅、模型速度、新回答长度或任务完成时返回的结果。关闭「用量提示」只改变提示。

勾选后，DSH 会收到该应用无需因剩余额度降档或改派的说明。AGY 自动选档也会跳过剩余额度判断。额度数字仍可查看，历史预览、会话提醒、读取去重和服务实际限额保持原样。两个设置入口都支持保存。

AGY 默认跟随全局偏好。单独选过的应用，即使选的和当前默认一样，也会保留自己的选择。手动填过的提醒数值同样保留，无需额外固定。要重新跟随，应用选「跟随默认」，单项数值点「恢复继承」。保存前的预览只列出实际会变的用量规则和前后数值。

<details>
<summary>每档实际读多少，什么时候提醒交接？</summary>

下面用一条 3,800 字符的 DSH 历史回复举例。数字是默认回看时取到的原文字符数。

| 偏好 | AGY 回看 | AGY 首次提醒 | AGY 提示需要交接 | AGY 工具调用交接提醒 | AGY 连续大量读写提醒 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 尽量省 | 1,200 | 40,000 Token | 80,000 Token | 12 轮 | 2 次 |
| 正常用 | 3,800 | 65,000 Token | 120,000 Token | 20 轮 | 4 次 |
| 少做限制 | 3,800 | 80,000 Token | 150,000 Token | 32 轮 | 5 次 |

只有助手未指定读取长度时才使用默认预览。原文保留，需要时可读全文。先读预览再取全文，有时反而会多读一次。

AGY 能读到当前上下文用量时，会在首次超过预警线时提醒收尾。回落后再超过会重新提醒。达到交接线时仍会单独提示。累计工具调用达到表中轮数也会提示交接，通常在八成时先预警。连续大量读写达到表中次数时，AGY 会建议减少重复操作。

切档不会自动中断或转交任务，也不会改变等待时间、读取去重、模型或权限。

</details>

也可以直接告诉 AGY「只把 AGY 的用量偏好改成尽量省，其他应用、模型和权限都不动。改完回读告诉我。」

<details>
<summary>给代改设置的 AI</summary>

1. 在有 `dsh_settings` 的客户端调用 `{"action":"get"}`，记下 `revision`，在 `view.fields` 确认目标字段以及 `savedValue`、`effectiveValue`、`source`。缺字段先检查安装和版本。没有工具时给出以上点击路径。
2. 只改指定项。例如读取到修订号 12，调用 `{"action":"patch","expectedRevision":12,"overrides":{"endpointQuota.agy.mode":"economy"}}`。实际使用刚读到的修订号。可选 `economy`、`balanced`、`turbo`、`inherit`，依次对应「尽量省」「正常用」「少做限制」「跟随默认」。旧数字字段 `tokenBudget` 和 `requestSoftLimit` 仅兼容保存，不能用来设置硬限额。
3. 只有要求改整体偏好才用 `basePreset`，先用 `{"action":"preview","nextPreset":"economy"}` 查看 `changes` 里的生效前后值。保留用户手调的数值，只有用户要求恢复继承时才用 `unsetKeys` 移除对应键，如 `modeBudget.maxRounds` 或 `modeBudget.rateLimitNudgeAfterCalls`。改默认模型用 `modelScene.defaultModel`，单独选模型用 `modelScene.agyModel`。取消单独模型选择用 `unsetKeys` 移除该键，指定 `auto` 仍属单独选择。
4. 重新 `get` 核对修改和未改项，遇版本冲突先重读。默认分组、刷新和面板用量查询只保存在面板本地，不写入共享设置。

</details>

[查看面板偏好和 DSH 插件设置](docs/settings.md)。

## 权限与数据

DSH 新会话默认 `workspace-write` 与 `ask`。AGY 钩子默认只预授权部分桥查询，其他操作遵循宿主策略。检查已有的全局放行规则，尤其是运行脚本前。默认规则路由，额外的模型分类需显式开启，可能发送任务片段和文件名并产生费用。详见[路由规则](docs/routing-rules.md)和[权限清单](docs/install-channels.md)。

## 续航估算

> **证据分级：D 级情景推演（非实测费用节省率）**。原始参数与复算逻辑见 [evidence/estimates/endurance-scenarios.json](evidence/estimates/endurance-scenarios.json)，其中 `103h` 样本为上方 `171h` 窗口的时间子集，不得相加。

同一份 AGY 额度能支撑约 3.3～4.7 倍（约 3～5 倍）同类工作的估算，取决于能交给 DSH 多少工作，以及换回 AGY 后需要多少轮才能做完。

为了比较不同输入、缓存和输出比例的任务，这里采用一组分析权重。它只用于本次估算，不代表供应商的计费公式。

```text
等效用量 = 未缓存输入 + 0.1 × 缓存读取 + 5 × 输出
样本中 AGY 实际用量 A = 22.94 百万等效 Token
样本中 DSH 承接用量 D = 105.65 百万等效 Token
预计工作量倍数 = (A + D × k) / A
```

`k` 表示同一批 DSH 工作如果交回 AGY，预计要消耗 D 的多少比例。比如取 50%，相当于假设 AGY 只用一半等效用量就能完成这些任务。

| 假设 k | 全部交给 AGY 时的估计用量（百万等效 Token） | 同一份 AGY 额度可支撑的工作量 |
| --- | ---: | ---: |
| 50% | 75.8 | 3.30 倍 |
| 65% | 91.6 | 3.99 倍 |
| 80% | 107.5 | 4.68 倍 |

按上方展示值计算，末位取整。三行是同一样本的三种假设。想衡量自己的收益，可以选同一个提交、同一条需求和同一组验收测试，分别跑单端和双端，记录两边的用量、耗时与返工次数。

<details>
<summary>微基准与机制演示：ACP 热续接（-91% / -86.7%）与 433B 原文交接</summary>

- **ACP 冷暖启动微基准**：单会话冷启动与热续接对比分别记录到 `24,250 → 2,162` Token（`-91%`）与 `17,688 → 2,356` Token（`-86.7%`）。仅反映单次续接的输入差值，不能直接推算整周费用，也不参与上表计算。
- **确定性原文交接（`433B`）**：实测交接快照为 **433 Bytes**（`1ms` 本地生成，0 模型改写；单位为字节而非 Token），详见 [evidence/observed/handoff-433b/sample.json](evidence/observed/handoff-433b/sample.json)。
- **离线一键复算**：在仓库根目录运行 `node evidence/verify.mjs`（零依赖、无需联网）可复算全部公开指标并查看透明 `[WARN]` 局限性与失败样本。

</details>

## 用任务整理会话

同一项开发工作常常分成几次对话。在 AGY 打开 **Bridge 会话 → 按任务**，就能把它们放在一起看。每条会话仍有自己的原文、ID 和收信目标。

- **把已有对话放在一起**。在任一条上点 **归组**，输入任务名或选已有名称，再勾选其他对话。例如把需求、开发和回归都放进“登录页改版”。可以搜索任务名，也可以点 **取消归组** 单独移出。
- **接着开发**。通过桥成功新建的 AGY 接续会话会沿用原任务。进入 **DSH 会话 → 按任务**，同一工作区里由同一主对话或同一批派发产生的会话会排在一起。展开一组可以同时看到进行中、已完成和已归档的记录。仅仅标题相同、项目相同不会自动合并。
- **每次默认这样看**。打开 **Bridge 设置 → 协作与等待 → 按项目或任务分组、刷新与用量 → 默认分组**，选 **按任务** 并保存。按时间和按项目的视图仍然可用。

### 让完成的 DSH 会话自动收起来

打开 **Bridge 设置 → 协作与等待 → DSH 会话整理 → 设置自动归档与整理**。也可从 **Bridge 会话 → DSH 会话 → 整理设置** 进入。选择工作区，打开 **自动归档** 即时生效。初始默认关闭。

| 想做什么 | 在哪里操作 |
| --- | --- |
| 让工作区保持整洁 | 开启后，已完成且闲置 24 小时、或空置 7 天的会话会自动收起。首次检查约在 1 分钟后，此后每小时检查。 |
| 整理旧的 Agent Invoke | 点 **预览可归档会话**，核对并勾选，再点 **归档已选**。历史记录必须能核实桥调用来源、最后一轮已完成且闲置 7 天。标题相似不足以确认来源。 |
| 保留或找回会话 | 在 **DSH 会话** 点 **保留**，或到 **已归档** 点 **恢复**。恢复后默认保留，随时可以取消保留。 |
| 交给 AI 处理 | 可以说“看看这个工作区哪些旧会话能收起来，先给我看清单”，或者“把这几次登录页联调放在一起”。 |

**归档保留原文和 ID。** 仍可按原有权限查阅，查阅不会恢复会话。向本桥创建并归档的会话按 ID 续发时，桥会先核对工作区和权限，确认恢复后再发送。手动在宿主归档或缺少登记资料的旧会话需要先恢复。

DSH 插件设置里的 `autoArchiveBridgeSessions` 控制未单独设置的工作区。AGY 面板的开关只调整所选工作区内 AGY 创建的 DSH 会话。DSH 本地助手可为当前工作区统一设置。定时和批量整理都跳过正在工作、待答复或审批、已固定、已保留、人工接手、异常中止及无法核实的会话。未登记的历史会话只在手动整理时检查。

<details>
<summary>给 AI 和脚本使用的接口与可选命令</summary>

AGY 的 `dsh_session_manage` 和 DSH 的 `bridge_sessions_manage` 支持 `dshList`、`dshSettings`、`dshSetAuto`、`dshPreview`、`dshTidy`、`dshAssignTask`。AGY 还支持 `agyAssignTask`。归组传 `sessionIds` 和 `taskName`，空名移出。AGY 整理时传已授权的 `workspaceRoot`，开关传布尔值 `value`。确认归档需带预览返回的 `previewId` 及选中的 `sessionIds`，每次最多 100 条，10 分钟内使用一次。提交会重新核对资格。

| 在 DSH 输入 | 用途 |
| --- | --- |
| `/bridge old` | 分类查看旧会话。加页码翻页，例如 `/bridge old 2`。仅凭标题或普通 UUID 无法确认来源时，需按 ID 手动处理。 |
| `/bridge preview-old`、`/bridge tidy-old` | 预览、批量整理历史会话。仅处理用户消息全部带桥调用标记、最后一轮已完成且静置满 7 天的会话。 |
| `/bridge preview`、`/bridge tidy` | 预览、立即整理本桥登记的会话。已完成的会话静置 24 小时，未发过消息的空会话静置 7 天。 |
| `/bridge auto on`、`/bridge auto off` | 按工作区开启或关闭定时整理，默认关闭。开启后约 1 分钟首次检查，之后每小时检查。只处理 `preview` 范围。 |
| `/bridge keep <ID>`、`/bridge release <ID>` | 保留会话或取消保留。请填完整 ID。 |
| `/bridge archive <ID>`、`/bridge archived`、`/bridge restore <ID>` | 手动归档、查看归档列表、恢复并保留。 |

</details>

## 旧会话怎么接着用

把旧会话 ID 贴到新对话里，再加一句话。

> 这是 DSH 的会话 ID。先看我上次提了什么要求，再对照当前代码，告诉我哪些改完了、哪些还没验证。

不知道 ID 时，先按项目和关键词找会话。想查失败原因，再指定出错的那一轮。对话中的图片和视频链接需要单独打开。

<details>
<summary>按轮引用、续读与索引同步</summary>

1. **找对话**。用 `dsh_dialogue_library` 的 `list` 或 `search` 查 DSH、AGY 索引，翻页用 `cursor`。默认只查 MCP 启动目录，项目根不同时请传 `currentWorkspace`。直接调用 HTTP 时缺少当前工作区会返回 `WORKSPACE_UNKNOWN`。跨项目检索需显式传 `scope: "allowed"`，仅覆盖已授权工作区。
2. **读原话**。搜索结果可用于定位会话。请用户在下一条消息中亲自写出要引用的完整 `sessionId`，让 PreInvocation 登记授权。再将 `provider` 和 `sessionId` 原样交给 `dsh_quote_session`，选择 `view="dialogue"`。遇到 `USER_INTENT_GRANT_REQUIRED` 时也按此步骤重试。用 `fromTurn` 和 `toTurn` 限定轮次。若返回 `nextCharOffset`，保持 `provider`、`sessionId` 和 `returnedRange` 中的 `fromTurn`、`toTurn` 不变，将它作为 `charOffset` 继续读取，直接拼接每页 `text`，直到 `truncated=false`。`nextTurn` 用于重读所在轮。
3. **核实结果**。代码以当前工作区为准。需要某轮命令和输出时，用 `view="evidence"` 配合 `turn`。对话里的图片或视频链接需要另行打开，引用文字不会自动附上媒体文件。
4. **索引缺失**。经授权调用 `dsh_dialogue_sync` 增量同步，拿到 `jobId` 后用 `dsh_dialogue_library` 的 `status` 查询。同步和查询分开，浏览侧栏不会启动全量重建。

</details>

## 手动安装

**首次使用通常无需单独登录 CLI。** 同一系统账户下，AGY App、IDE 与 CLI [共享登录态](https://antigravity.google/docs/install/?tab=ide)。DSH 调用 AGY 需要 CLI 能读到有效凭据。若提示未登录，在同一账户的终端运行 `agy login`。安装器和 `doctor` 检查 CLI 版本，无法证明已登录。

准备 Git、Node.js 20+、已安装的 DSH 和已登录的 Antigravity。使用 DSH 调用 AGY 时，确认终端能找到 `agy`。同一系统用户下安装，保留仓库目录，DSH 会链接到其中的插件。使用预构建面板，无需 `npm install`。

```sh
node --version
agy --version
git clone https://github.com/HaGemi-11233/dsh-agy-bridge.git
cd dsh-agy-bridge
node scripts/install.mjs --dry-run
```

检查预览中的 DSH profile、AGY 插件目录和权限。存在多个 profile 时，给预览和安装命令都追加 `--profile=实际名称`。确认路径正确后运行以下命令，按提示确认。

```sh
node scripts/install.mjs
```

**先重启 DSH，再重载 Antigravity 窗口并开新会话**。在仓库目录执行 `npm run doctor`，检查插件链接和本机握手。需要分别安装两端、核验发布包或审查权限时，见[安装渠道与授权](docs/install-channels.md)。

## 排障与卸载

| 现象 | 处理 |
| --- | --- |
| 一端看不到另一端 | 运行 `npm run doctor`，核对 profile 和两端版本。先启动 DSH，再重载 AGY 并新建会话。 |
| 更新后仍像旧版 | 在原仓库更新源码后运行 `node scripts/install.mjs --dry-run` 比较已安装副本，确认后重新安装并重启两端。 |
| 只看到部分历史 | 先核对来源、工作区授权和索引状态。`node scripts/sync-dialogue-library.mjs --check-capabilities` 可检查解码能力。`ZSTD_DECODER_UNAVAILABLE` 表示缺少解码器，恢复后再增量同步。 |
| 回包少了零值或空数组 | 默认省略这些字段，排查时按需传 `verbose: true`。 |
| 需要卸载 | 先预览 `node scripts/install.mjs --uninstall --dry-run`，确认后去掉 `--dry-run`。普通卸载保留全局配置。曾启用宽权限时，查阅[撤销范围](docs/install-channels.md)后再决定是否追加 `--restore-perms`。 |

## 工具与协议

<details>
<summary>查看 23 个工具和长任务用法</summary>

DSH 插件在本机 `127.0.0.1` 提供服务，AGY 插件通过 MCP 连接。反向调用由 DSH 通过 ACP 或 CLI 发起。ACP 可在满足目录、模型和轮次条件时复用会话，到达轮次上限后用原文片段交接。跨模型切换时不要假定旧缓存可直接复用。

| 从哪里发起 | 要做什么 | 工具 |
| --- | --- | --- |
| DSH | 判断分工、校验并行计划 | `agy_route`、`bridge_plan_chunks` |
| DSH | 派给 AGY、中途调整方向 | `agy_run`、`agy_steer` |
| DSH | 查询、等待或取消后台任务 | `agy_status`、`agy_wait`、`agy_cancel` |
| DSH | 查看连接、领取和回复提问或审批 | `agy_bridge_status`、`agy_bridge_inbox`、`agy_bridge_reply` |
| AGY | 创建 DSH 会话、发送任务、取消当前轮 | `dsh_create_session`、`dsh_send_message`、`dsh_cancel_turn` |
| AGY | 增量读取、等待、在侧栏浏览会话 | `dsh_context`、`dsh_wait`、`dsh_cli_sessions` |
| AGY | 检索、按轮引用、同步索引 | `dsh_dialogue_library`、`dsh_quote_session`、`dsh_dialogue_sync` |
| AGY | 通知、提问、请求审批 | `dsh_notify`、`dsh_ask`、`dsh_approve` |
| AGY | 交给本机解释器执行已审查的脚本 | `dsh_exec` |

**长任务**。用 `agy_run` 的 `async: true` 提交后保留 `jobId`。`waitStatus` 表示这次等待的结果，`taskStatus` 表示任务本身的状态。等待超时且任务仍在运行时，用原编号继续等，避免重复提交。反向派发可用 `dsh_wait` 的 `targets` 批量等待，或用 `waitMode: "turn_end"` 等一轮完成。读取新内容时给 `dsh_context` 传 `sinceSeq`。

</details>

## 版本演进

<details>
<summary>查看 v0.2.0 至 v0.3.0 的 12 个版本</summary>

| 版本 | 对日常使用的影响 |
| --- | --- |
| v0.2.0–v0.2.1 | 双端互派首次公开，改进 Windows 打包，默认展示中文说明。 |
| v0.2.2 | 增加中途转向、取消与停滞检测，补齐配额展示和跨平台发布检查。 |
| v0.2.3 | 加入 IDE 宿主适配，扩展面板和 doctor 自检。 |
| v0.2.4 | 精简工具定义和发现信息，减少每轮重复输入，整理回放界面。 |
| v0.2.5 | 保存任务进度与验收摘要，支持批量等待和预算耗尽时交接。 |
| v0.2.6 | 修正 AGY 的 PreToolUse 返回字段，兼容宿主校验。 |
| v0.2.7 | 加入回合结束等待、增量去重、公开进度和安装漂移检查，收紧会话定位与授权。 |
| v0.2.8 | 增加按轮引用与后台任务管理，区分等待结果和任务状态，支持按条件提前返回。 |
| v0.2.9 | 修复 Node 20 下等待定时器可能提前退出的问题。 |
| v0.2.99 | 双端对话库支持搜索与增量同步，默认省略冗余字段，引用正文只返回一份并提供续读位置。 |
| v0.3.0 | 会话面板新增分组、自动刷新与额度统计偏好，支持恢复默认。 |

[查看历次标签](https://github.com/HaGemi-11233/dsh-agy-bridge/tags) · [DSH 工具定义](dsh-plugin/lib/dsh-tools.mjs) · [AGY 工具定义](agy-plugin/bin/dsh-bridge-mcp.mjs)

</details>

<details>
<summary>可选的三端开发版</summary>

本仓库可独立使用。要试用 Codex，准备同级 `dsh-agy-codex` 源码、Node.js 22+ 和 Codex CLI。在双端仓库运行 `npm run upgrade:tri -- --dry-run`，确认备份和目标后用 `npm run upgrade:tri` 切换。避免同时加载两套桥。回滚时在三端目录运行 `node scripts/install.mjs --rollback-legacy`，Codex 客户端会保留。

</details>

<details>
<summary>开发与验证</summary>

运行 `npm test`、`npm run risk:scan` 和 `node scripts/pack-release.mjs --dry-run --skip-tests` 检查源码与打包清单。只在修改侧栏 UI 时需要 `npm ci` 和 `npm run build:ui`。协议细节见 [ACP 记录](docs/acp-protocol-notes.md)，协作目录见[工作区说明](docs/colab-workspace.md)。

</details>

致敬 [inkwite](https://github.com/INK-Q) 的 [agy-fast](https://github.com/INK-Q/agy-fast) 与 [agy-capsule](https://github.com/INK-Q/agy-capsule)。

[MIT License](LICENSE) © 2026 HaGemi-11233

[![CI](https://github.com/HaGemi-11233/dsh-agy-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/HaGemi-11233/dsh-agy-bridge/actions/workflows/ci.yml)
[![MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)
[发布包](https://github.com/HaGemi-11233/dsh-agy-bridge/releases)
