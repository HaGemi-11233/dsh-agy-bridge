<div align="center">

# dsh-agy-bridge

双端桥保留独立安装和旧协议。三端研发主线为同级目录 `dsh-agy-codex`。两仓齐备、Node 22+ 且已安装 Codex CLI 时，在本目录用 `npm run upgrade:tri -- --dry-run` 预览，运行 `npm run upgrade:tri` 切换。切换会备份原 DSH 配置与 AGY 插件。回滚在三端目录执行 `node scripts/install.mjs --rollback-legacy`，Codex 客户端仍保留。

**Google Antigravity ↔ DeepSeek Harness 对等双主控混动桥**

不搞多号池 · 不碰违规反代 · 不阉割原生工具链  
双端各自保留完整原生 Agent 循环，仅凭 **1 个正规订阅号** 支撑全天高强度重构。

[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)
[![Runtime Deps: 0](https://img.shields.io/badge/runtime_deps-0-blue.svg)](#系统架构)
[![Tests: 367 passing](https://img.shields.io/badge/tests-367_passing-brightgreen.svg)](#安装细节与排障)
[![CI](https://github.com/HaGemi-11233/dsh-agy-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/HaGemi-11233/dsh-agy-bridge/actions/workflows/ci.yml)
[![GitHub Release](https://img.shields.io/github/v/release/HaGemi-11233/dsh-agy-bridge?label=release)](https://github.com/HaGemi-11233/dsh-agy-bridge/releases)
[![ToS-Safe: Dual Native Loops](https://img.shields.io/badge/ToS--safe-dual_native_loops-informational.svg)](#合规与安全装甲)

[**核心定位**](#核心定位) · [**极速安装**](#极速一行安装) · [**系统架构**](#系统架构) · [**四大本质区别**](#当前研究现状dsh-agy-bridge-究竟好在哪) · [**日常姿势**](#两种日常工作流) · [**核心机制**](#核心机制拆解六项底层工程设计) · [**实测账单**](#单账号实测账单) · [**ToS 自证**](#tos-边界自证表) · **English →** [README.en.md](./README.en.md)

</div>

---

> **同名区分声明**：本仓库由 **[HaGemi-11233](https://github.com/HaGemi-11233)** 独立维护。GitHub 上存在多个同名或近名的 DSH × AGY 项目（多为 Provider 接入、单向桥或多账号池），**与本项目并非同一实现**，请以仓库地址与作者为准。

## 核心定位

| 核心支柱 | 落地机制 |
|:--|:--|
| **单账号对等双主控** | DSH 与 AGY 互为 Lead：DSH 侧用 `agy_run` 请 AGY 出架构与审校；AGY 侧通过 **12 个原生 MCP 工具** 将繁重执行甩给 DSH，完成后用 `@[Quote]` 一键吸回原文 |
| **`dsh_exec` 零税卸载** | 将脚本指针交由本机解释器直跑（**0 次 AGY 模型调用**），绕开高频 Shell 触发的云端 Stage 2/3 风控审计税 |
| **433B 纯原文换仓** | 每满 4 轮自动落盘约 **433 字节纯原文快照**并授权新会话直读，**严禁模型改写摘要**，从架构上切断二次幻觉 |
| **路由与公开进度** | 默认纯规则。模型分类与默认供应商回退分别授权。内置 `progress-rules` 默认启用，检测到独立版时避让。 |

## 分别安装与授权

一行命令可选。见[双端独立安装、验收与回滚](docs/install-channels.md)。两个市场的上架和索引彼此独立，当前只验证本地包。安装前请核实来源、目标项目与数据范围。默认仅自动放行本桥查询，创建、发送、取消、执行、审批和原生工具沿用宿主确认。模型分类关闭，启用后可能产生额外费用。

## 极速一行安装

> **前置**：Node.js ≥ 20 · 已安装 DeepSeek Harness · 已登录 Google Antigravity（终端 `agy --version` 可用）。Windows / macOS / Linux 通用，**全程无需 `npm install`**（0 运行时依赖，侧边栏面板已预构建随包分发）。

```bash
git clone https://github.com/HaGemi-11233/dsh-agy-bridge.git && node dsh-agy-bridge/scripts/install.mjs
```

脚本会自动备份并幂等写入 DSH profile 注册项（Windows `junction` / macOS·Linux symlink）、合并高敏路径 deny 规则、同步 AGY 侧插件资产；完成后**先重启 DSH，再重载 Antigravity 窗口**即可双端握手。排障命令与手动分步配置见[安装细节与排障](#安装细节与排障)。

## 系统架构

一条设计铁律贯穿全局：**两端各自保留完整的官方原生工具循环，桥只负责「热续接调度」与「零税脚本卸载」，绝不触碰账号凭据。**

```text
┌─────────────────────────── 终端侧：DeepSeek Harness (DSH) ───────────────────────────┐
│  原生极速循环（高频改码 · 并发写盘 · 免费联网检索）                                   │
│  插件 @local/dsh-agy-bridge（7 工具：agy_run / agy_route / bridge_plan_chunks / …）  │
│  本机回环网关 127.0.0.1:47821（X-Bridge-Secret 常量时间校验 + Host/Origin 防重绑）    │
│  本地审计账本 ~/.dsh/dsh-agy-bridge-audit.jsonl                                      │
└──────────────────┬────────────────────────────────────────────────▲──────────────────┘
                   │ ① DSH 派脑力活给 AGY                           │ ② AGY 甩苦力活给 DSH
                   │ • 默认常驻 agy acp（NDJSON JSON-RPC）          │ • stdio MCP → 本机 :47821
                   │ • 300s 热窗增量续接（输入 -91%）               │ • dsh_exec 本地解释器直跑脚本
                   │ • 满 4 轮自动落盘 433B 纯原文快照换仓          │   （0 次 AGY 模型调用、0 风控税）
                   │ • 异常时无状态回退 agy -p stream-json          │ • 后台会话按授权改码 + 晚到回复回收
┌──────────────────▼────────────────────────────────────────────────┴──────────────────┐
│  原生桌面/IDE 循环（架构设计 · UI 审美 · 代码与安全终审）                            │
│  插件 ~/.gemini/config/plugins/dsh-agy-bridge/                                       │
│   ├─ MCP Server（12 工具：dsh_exec / dsh_create_session / dsh_cancel_turn / dsh_wait / …）│
│   ├─ Rules & Hooks（超 3 文件/150 行自动分流后台；PreToolUse 自放行；PreInvocation 转向）│
│   └─ 原生侧边栏面板「CLI 会话 (DSH)」（缓存率透视 · 5h/7d 双池进度条 · @[Quote] 一键直引）│
└──────────────────────── 桌面侧：Google Antigravity (AGY) ────────────────────────────┘
```

## 核心亮点：实测输入 −91%

| 指标 | 冷启动 / 全量路径 | 热窗 / 本项目路径 | 变化 |
|:--|--:|--:|--:|
| 单轮输入 Token（本机实测） | 24,250 | **2,162** | **−91%** |
| 跨端交接载荷 | 全量历史重发 | **~433 B 纯原文快照** | 数量级下降 |
| `dsh_exec` 执行成本 | AGY 模型调用 + 云端审核 | **0 次模型调用** | 风控税归零 |

> 数据来自单账号真实跑量，口径与复现方式见[单账号实测账单](#单账号实测账单)。

---

<details>
<summary>背景：从「两难局面」到「12 月 1 日 ToS 更新」（点击展开）</summary>

Google AI 订阅中的 Antigravity 额度，是一个让人又爱又恨的东西：

- **Gemini 是中文开发者用得最顺手的顶级模型之一**：有言曰，前端 Claude、后端 GPT、人性审美 Gemini。在跨区风控趋严、多家头部编程模型使用门槛抬高的当下，随着 Google 在港区等地正式开放 Antigravity，Gemini 成为了国内开发者事实上最顺手的一线官方主力模型之一。

- **但 Antigravity 单跑时的额度经济性堪忧**：在官方 Orchestrator 子代理存在上下文膨胀、跨模型切换无法共用 KV Cache、自定义 Agent 按 4x 费率计费，以及未知命令与特定关键词易触发全量云端审计的现实约束下，重度用户往往被迫二选一：

  - 要么让顶配 Carbon 去改拼写、修十遍 Lint、敲二十次 `npm test`、抓十几个网页——额度飞速见底，最终滑向多账号号池，顶着封禁风险硬凑配额；

  - 要么自己手动当人肉 SuperAgent，让顶级模型只做规划与分析，再靠复制粘贴把任务搬运给低成本模型。

将 AGY 和白菜价的 **DeepSeek Harness (DSH)** 连起来，是顺理成章的解法。但这条路线在 12 月 1 日前后经历了一次剧烈洗牌：

- **12 月 1 日之前（反代封号潮与手搓 GUI 接口的求生期）**：

  - 早期最野的路子是「提取 OAuth 凭据 + 协议反代 + 多账号号池」（把 AGY 伪装成 OpenAI / Anthropic API 给外部刷），结果 11 月底迎来大面积停用服务权限，连反代项目自己的 README 都挂上了封号警告。与此同时，各类非正规灰区订阅权益也被集中清理，重度用户急缺一套真正合规的省 Token 方案。
  - 而当时私自自动化调未开放通道也有处罚先例，因此本项目最早的 v1 版本（旧代码中的 `engine="hub"`）为了严守合规底线，专门绕开灰区，老老实实对接 AGY 桌面端公开接口手搓了一套会话同步。

- **12 月 1 日之后（官方放开 `agy acp`，所有人站上同一起跑线）**：

  - 随着 Google 更新用户协议、正式向外部 Harness 开放官方 `agy acp`（Agent Client Protocol）标准通道，合规大门彻底敞开。我们也在 v2 砍掉手搓的 `hub` 旧通道，全面切到了官方 **`agy acp` + 原生插件 MCP/Hook** 正门上。

但当各类多 AI 编排器都接上 `agy acp` 之后，**真正拉开差距的工程问题才刚刚开始**：高强度跑下来，为什么单账号额度依然迅速见底、跨端上下文依然失真、多文件并发依然互相踩踏？

</details>

---

## 当前研究现状：DSH-AGY-Bridge 究竟好在哪？

与市面上现有的 AGY 桥接与编排方案对比，`dsh-agy-bridge` 在四个根本维度上走了完全相反的路：

### 1. 「裸模型供应商（Model Provider）」 vs 「保留主观能动性的双原生 Agent」

大多数插件的做法，是把 AGY 降级成一个「大号文本生成后端（Provider）」：外部工具拼好一段二手上下文塞过去，只要 AGY 吐一段文本回来，不需要甚至刻意关掉 AGY 自己的原生工具链（`read_file` / `edit_file` / 原生符号检索）。

- 这不仅**削弱了 AGY 最值钱的原生 Agent 主观能动性**（它自己按需切片读代码、顺藤摸瓜查依赖的直觉全没了），而且在条款上，**「关掉官方工具把订阅端当裸模型代理（raw model proxy）」本身就是一个需要谨慎对待的灰区**。
- **`dsh-agy-bridge` 不阉割任何一边的工具循环**：AGY 跑原汁原味的官方循环，DSH 跑自己的本地极速循环。两边不是「驾驶员与燃料」，而是**「主架构师」与「本地特种工程队」的对等协作**——合规边界写进架构基因，不需要任何混淆黑魔法。

### 2. 「外部单向主控（Master → Worker）」 vs 「全双工双主控互派（Peer-to-Peer）」

多数外部编排器采用**单向主控**模型：由编排器拉起 AGY、拿完结果就走。当你人正坐在 Antigravity 桌面端（GUI/IDE）里看代码、调界面时，这类编排对你是割裂甚至不可见的。

- **`dsh-agy-bridge` 是真正可逆的双工主控**：你在终端用 DSH 时能调 `agy_run` 请 AGY 出蓝图；**反过来，当你坐在 AGY 桌面端当主控时**，AGY 也能通过 12 个原生 MCP 工具把改 8 个文件、跑 200 条单测的苦力反手甩给后台 DSH，跑完直接在 AGY 右侧原生侧边栏点一下 **`@[Quote]`** 就把结果吸回当前对话做终审。

### 3. 「用户需求模型转述（二次幻觉）」 vs 「原文指针直传（433B 零失真交接）」

跨 Agent 协作最隐蔽的慢性毒药叫**「二次幻觉」**：用户提了一句需求 → 本地小模型按自己的理解「总结扩写」成提示词发给 AGY → AGY 回了一堆细节 → 本地模型再「摘要」一遍塞进历史。传过两道手，函数签名变了、边界条件漏了、小模型脑补的假需求被当成了圣旨。

- **`dsh-agy-bridge` 对「传话筒失真」下了死手**：跨端派活坚持传**真实文件路径指针与静态 JSON 契约**，让接手方用自己的原生工具读一手源码；每满 4 轮换仓时**严禁模型写摘要**，只提取约 **433 字节纯原文快照**授权新会话直读；侧边栏 `@[Quote]` 也是原文直引，彻底切断中间商改写。

### 4. 「每句话都在花 Gemini 额度」 vs 「逐 Token 抠出来的单账号混动经济学」

把 AGY 当底层模型或粗放重刷全量历史，注定要靠多账号池续命。而本项目的唯一设计前提就是**「尽量节省昂贵的顶级模型额度」**：靠 **ACP 5 分钟热续接（输入 −91%）+ 4 轮防雪球换仓 + `dsh_exec` 零模型调用绕开云端命令风控税 + 低水位自动降档**，把单账号里程硬生生拉长 3～5 倍。

| 对比维度               | 多账号池 / 凭据反代                        | 单向 Provider 编排器<br>*(如 `dsh-agy-link`、`t3code` 等)* | **`dsh-agy-bridge`（本项目）**                                   |
|:---------------------- |:------------------------------------------- |:--------------------------------------------------------------- |:---------------------------------------------------------------- |
| **架构原型**           | 提取凭据轮换，伪装成 OpenAI / Anthropic API | 把 AGY 当底层 Provider，由外部单向拉起                          | **两个原生 Agent 对等双主控循环**                                |
| **主控方向**           | 仅外部工具可用                              | 外部单一主控（人在 AGY 桌面端时无感）                           | **双主控可逆：DSH 与 AGY 都能当 Lead**                           |
| **AGY 工具链**         | 被剥离成纯文本模型                          | 常被当作被动问答节点                                            | **两端原生工具链全开，保留完整 Agent 直觉**                      |
| **跨端信息流**         | 全量重发历史上下文                          | 常经模型转述/摘要                                               | **传文件指针 + 433B 纯原文快照 + `@[Quote]` 直引**               |
| **云端审核开销**       | 视外部宿主而定                              | AGY 原生工具调用仍会触发分级审核                                | **`dsh_exec` 单脚本交本地直跑（0 次 AGY 模型调用）**             |
| **额度模型**           | 多号并行分摊硬烧                            | 每轮携带全量上下文的单号消耗                                    | **单账号精算混动（轻重工作自动分流 + 热窗内只追加增量输入）**    |
| **条款边界**           | 明确违规（多款同类项目 README 自挂封号警告）| 取决于是否保留原生工具链与凭据隔离（本表不对第三方实现下判断）  | **官方 `agy acp` + 原生插件 MCP，凭据提取=0、多号池=0**          |

---

## 两种日常工作流

装好之后无需改变原有习惯——无论你平时主用 **Antigravity 桌面端** 还是 **DSH 终端**，另一边都会自动变成你的混动副引擎：

### 姿势 A：坐在 Antigravity 桌面端当主控（前台定架构，脏活甩后台）

1. **脑力活留前台**：在 AGY 里讨论架构、审视 UI，让 AGY 产出一份只读修改计划或多分块 JSON 契约。
2. **苦力活甩后台**：
   - 遇到构建、跑全量单测、批量扫日志等复杂 Shell？AGY 写好脚本后把绝对路径传给 **`dsh_exec`**，由本机解释器直跑——**仅发生一次工具调用，彻底绕开高频 `run_command` 触发云端 Stage 2/3 风控审查的卡顿与上下文重刷**。
   - 遇到多文件繁琐改码？AGY 调 `dsh_create_session` / `dsh_send_message` 派给后台吃白菜价额度的 DSH 闭环执行（工作区内按会话策略审批）。

> **无需手动点名，自动按量分流**：插件启用后内置常驻规则（`rules/AGENTS.md`）——同时满足 `≤ 3 个文件`、`≤ 150 行` 且不含新增模块的顺手小改，AGY 会直接就地改完；一旦跨多文件、新增模块或需要跑复杂脚本/全量门禁，**即使你在对话中只字未提 DSH**，AGY 也会自动唤醒后台运行中的 DSH 接手（若想强制指定，顺嘴补一句「交 DSH 跑」即可）。

### 姿势 B：在终端用 DSH 当主控（本地高频写码，关键节点请高参）

1. **零联网自动路由**：`agy_route` 用 **11 条本地确定性规则**（0 延迟、0 API 开销）先做简单判断——常规改码、跑测试、免费联网检索留本地秒回；复杂规划、安全审计、前端审美才派往 AGY。
2. **5 分钟内上下文自动续接**：`agy_run` 走常驻 `agy acp` 通道，5 分钟热窗口内追问只发增量（实测输入从冷启动 `24,250` 直降至 **`2,162` token，立省 91%**）。
3. **静态锁并发施工**：面对横跨十余个文件的重构（纯靠顶配模型逐行改码成本过高，缺少强规划直接并发又极易改乱），先让 AGY 产出分块契约，本地调 **`bridge_plan_chunks`** 在动第一个字节前拦下路径冲突、排出串并行波次，再由 DSH 按波次并发落盘。

---

## 解决的真实痛点与核心功能

如果你在重度编码中踩过下面任何一条坑，这就是本桥每一个模块存在的理由：

| 你遇到的真实痛点                                                                                          | 对应的核心功能                                                                                                       |
|:--------------------------------------------------------------------------------------------------------- |:-------------------------------------------------------------------------------------------------------------------- |
| **顶配额度太不禁烧**——改拼写、修报错、跑单测全算进 AGY 的 `5h / 7d` 池，逼得人定闹钟卡窗口或攒号池        | **轻重混动分流 + Cache 热续接（仅追加 ~9% 输入）+ 低水位预警与降档**：架构与审计归 AGY，高频改码与免费检索归本地 DSH |
| **双开软件靠人肉复制粘贴太割裂**——要么只能在终端单向调 AGY，人在 AGY 桌面端写代码时指派不了后台           | **对等双主控 + 原生侧边栏一键 `@[Quote]`**：AGY 与 DSH 互为副引擎，后台跑完直接在侧边栏一键吸回原文结果              |
| **AGY 内连敲 Shell 命令又卡又费钱**——频繁触发云端 Stage 2/3 审查等待，非 0 退出易吞日志、超时易留孤儿进程 | **`dsh_exec` 零模型调用直跑**：脚本指针直交本机解释器（0 风控税），完整保留报错输出并整树清理超时子孙进程            |
| **长会话滚雪球 vs 切新会话瞬间失忆**——聊长了每轮重付十万旧 Token；让小模型总结切仓又必出二次幻觉          | **满 4 轮自动纯原文换仓**：落盘 433B 纯原文快照并自动挂载读取权限，斩断上下文膨胀，0 模型摘要失真                    |
| **多文件并发修改互相覆盖踩踏**——派多个云端子代理既昂贵，又常因路径大小写或先后依赖把仓库改坏              | **`bridge_plan_chunks` 静态防撞锁**：写盘前拦死同名/大小写/斜杠/父子目录重叠与隐式写后读冲突，自动排波次             |
| **跨端同步提问超时即作废 / 跑偏卡死只能干等**——阻塞等待一超时答案就丢；后台长任务偏航或停滞只能硬等满 4 分钟 | **10 分钟晚到回复回收 + 双向中断转向 + 卡死早退**：超时补答同回合接回；`agy_steer` / `dsh_cancel_turn` / `interrupt` 随时改向或中止，`dsh_wait` 检测停滞自动早退 |
| **如何减少反复确认** | 保留默认项目权限，只让本桥自动处理查询。敏感操作保留宿主审批。 |

---

## 核心机制拆解：六项底层工程设计

如果把 Agent 比作一台发动机，**AGY 是高转速 V12 引擎**，**DSH 是大扭矩纯电驱**，下面六套精密机构组成了中间的变速箱与电池管理系统（BMS）：

### 1. 热窗续接 + 轮次 > 4 自动纯原文换仓

- **热窗续接**：ACP 进程常驻，只要 `cwd`、模型档位、续接开关与轮次上限（`< 4`）四道护栏对齐，自动复用热会话——实测缓存命中率 **88.6%**，单轮耗时从 `25.7s` 压至 `3.0s`。
- **无损换挡**：同一会话满 4 轮后（哪怕调用方显式传了旧 `conversationId` 也会触发越界提醒），自动引导切入新仓并通过 `mergeAddDirs` 挂载 `handoff-*.md` 纯原文快照。实测第 5 轮不仅准确复述前 4 轮改过的函数名，还能继续吃到 **79.4%（`17,414` token）** 的缓存读。

### 2. `dsh_exec` 的排障工程学（不吞报错、不乱码、不留孤儿进程）

- 严格区分「未启动即拒止（`EXEC_DENIED` / `EXEC_BAD_REQUEST`）」与「启动后失败/超时（`EXEC_FAILED` / `EXEC_TIMEOUT` / `EXEC_INTERPRETER_MISSING`）」——只要进程跑过，哪怕非 0 退出也完整返回 `stdout/stderr`、`signal`、`spawnErrorCode` 与一句人话诊断 `hint`。
- 针对 Windows 顽疾做专项治理：超时先走 `taskkill /T /F` 连根清理整棵子孙进程树（实测孙进程残留数为 **0**），将 `TerminateProcess` 的假退出码 `1` 归一化为 `null`，并自动识别无损解码中文控制台 CP936/GBK 字节流。内置 `gate-and-sync.mjs` 与 `report-economics.mjs` 两条单入口母舰脚本，把十条琐碎命令压成一次零税调用。

### 3. `bridge_plan_chunks` 静态 DAG 冲突锁

- AGY 主会话只用强模型 1 轮输出静态契约（`ownedFiles` / `readOnlyRefs` / `verifyCmd` / `dependsOn`），绝不在云端盲拆重型子代理（既省配额，也彻底避开早期 CLI `--agent` Issue #1890 那类多倍计费隐患）。
- 规划器对路径做跨平台归一化，在动刀前静态拦下同名、大小写（`Foo.ts` vs `foo.ts`）、正反斜杠与父子目录包含冲突；若发现 B 块 `readOnlyRefs` 命中了 A 块 `ownedFiles`，自动补齐串行依赖并抛出 `IMPLICIT_READ_AFTER_WRITE_DEP` 告警。

### 4. 上游精准容错 + 10 分钟晚到回收 + 同源琥珀降档

- **不傻重试**：上游返回 `429`（配额限流）**永不重试**；返回 `502/503/504` 仅在**零流式输出（`!hasStream`）且耗时 `< 60s`** 时退避重试 1 次，半流中断绝不重刷，且失败路径必通过 `extractPartialUsage` 保底记账。
- **晚到回收**：`dsh_ask` 阻塞等待超时后，DSH 侧 10 分钟内补交的答复仍会被缓冲，AGY 调 `dsh_wait(askId)` 即可当场收回（双 Actor 实测 5s 超时、第 8s 作答无损接回）。
- **明牌降档**：`agy_route` 将按量付费 API 焊死在默认拒付黑名单（`DEFAULT_DENY_PROVIDERS`）中；当配额跌破 `5h < 35%` 或 `7d < 20%` 时，路由与侧边栏 UI 同源触发降档并点亮琥珀色 **`⚠ 配额保护降档已启用`**。

### 5. 原生侧边栏 `CLI 会话 (DSH)` + ESM 脏代码未重启自检

- 原生注册于 Antigravity 侧边栏与副栏：支持 GUI 内离线直读本机 CLI 会话库、展示 `ACP / CLI·桥 / CLI` 通道徽章、单轮 Token 与缓存率，以及一键 `@[Quote]`。
- 内置 `code-freshness` 时间戳比对：由于 DSH 无法热重载插件，一旦检测到你改了桥源码却忘了重启宿主，`agy_bridge_status` 首屏立即醒目提示 `⚠ 代码已更新但宿主未重启`。

### 6. 双端对话库 + 默认稀疏回传 + 工作区鉴权

- **对话库只读检索**：`dsh_dialogue_library` 统一覆盖 `dsh` 与 `agy` 双端会话归档，`action` 取 `list` / `search` / `status`；回包行与 `dsh_quote_session` 入参同构，构成 `list → search → quote` **零转换闭环**（命中行的 `sessionId` / `provider` 原样交给 quote），翻页只用 `cursor`，不必先整篇读原始会话日志再筛。
- **异步增量同步**：`dsh_dialogue_sync` 触发后台增量作业并立即返回 `202 + jobId`，随后用 `dsh_dialogue_library({ action: "status", jobId })` 收敛；MCP 侧**不暴露 `force`**，全量重建只允许离线执行。
- **默认稀疏回传**：所有桥接工具与 HTTP 响应默认省略零值、空数组与冗余诊断字段并输出紧凑 JSON，直接压低跨端 Token 开销；确需全量字段时显式传 `verbose: true`（或设 `DSH_BRIDGE_VERBOSE_RESPONSE=1`），**不要**为「看清结构」常态打开。
- **工作区鉴权与离线 CLI**：`scope: "current" | "allowed" | "all"`（默认 `current`），可见面 = 服务白名单 ∩ 调用方授权 ∩ `scope`；`all` 需服务与调用方开关同时为真，缺省失败关闭且回包**零本机绝对路径泄露**。白名单 `DSH_BRIDGE_DIALOGUE_ALLOW_ROOTS`，双端索引隔离落 `indexes/dual/library-index.json`。
- **离线构建与降级**：`node scripts/sync-dialogue-library.mjs [--check-capabilities] [--dry-run] [--providers dsh,agy] [--limit N] [--since 7d] [--force] [--json]`；无 zstd 解码器时（Node 20 兼容路径）显式返回 `degraded` + `ZSTD_DECODER_UNAVAILABLE` + `retryable: true`——既不是空库也不是永久失败，能力恢复后增量同步自动重试。

---

## 安装细节与排障

> **前置环境**：Node.js ≥ 20；本机已安装 DeepSeek Harness；已安装并登录 Google Antigravity（终端可执行 `agy --version`）。支持 Windows / macOS / Linux（内置 Windows 盘符大小写与反斜杠权限规则自动归一化）。

首屏的一行命令等价于下面两步展开：

```bash
git clone https://github.com/HaGemi-11233/dsh-agy-bridge.git
node dsh-agy-bridge/scripts/install.mjs --profile=desktop   # 多 profile 时按提示附加
```

全程**无需执行 `npm install`**（侧边栏面板已预构建随包分发，安装脚本仅使用 Node.js 内置模块）：

- 自动备份并幂等写入 DSH profile 注册项，直接建立免联网目录链接（Windows 用 `junction` 免管理员权限，macOS/Linux 用 `dir` symlink）；
- 保留 AGY 全局权限，将插件资产拷入 `~/.gemini/config/plugins/dsh-agy-bridge`。
- 按提示**先重启 DSH → 再重载 Antigravity 窗口**即可完成双端握手。

常用运维与排障命令：

```bash
node scripts/install.mjs --dry-run        # 仅预览将要修改的文件与链接，零落盘
node scripts/install.mjs --agy-mode=mount # AGY 侧改为写入 plugins.json 原地挂载仓库（免同步）
node scripts/doctor.mjs                   # 5 项只读连通性体检（附一键修复口令）
node scripts/sync-dialogue-library.mjs --check-capabilities # 双端对话库能力自检（无 zstd 解码器时显式返回 degraded 而非空库）
node scripts/install.mjs --uninstall      # 对称干净卸载（保留 *.bak-* 备份与安全 deny 规则）
```

<details>
<summary>手动分步配置（供安全审计与定制化查阅）</summary>

### 1. 注册 DSH 侧插件（先启动回环服务端）

编辑 `~/.dsh/profiles/<profile>/package.json`（修改前建议备份，参考 [`snippets/dsh-package.snippet.json`](snippets/dsh-package.snippet.json)），将 `<path-to-dsh-agy-bridge>` 替换为仓库绝对路径（正斜杠 `/`）：

```json
{
  "dependencies": {
    "@local/dsh-agy-bridge": "link:<path-to-dsh-agy-bridge>/dsh-plugin"
  },
  "dsh": {
    "profile": {
      "bundles_append": [
        "@local/dsh-agy-bridge"
      ]
    }
  }
}
```

建立 `<profile>/node_modules/@local/dsh-agy-bridge` 指向 `<repo>/dsh-plugin` 的目录链接（Windows `junction` / POSIX `symlink`）后**先重启 DSH**，生成 `~/.dsh/dsh-agy-bridge.json` 并监听 `127.0.0.1:47821`。

### 2. 安装并配置 Antigravity 侧插件

```bash
node scripts/apply-global-permissions.mjs --dry-run # 仅预览可选宽权限，日常使用无需合并
node scripts/sync-installed-agy-plugin.mjs --install # 首次创建插件目录并拷入资产
```

（若希望原地挂载仓库，可改为参照 [`snippets/agy-plugins.snippet.json`](snippets/agy-plugins.snippet.json) 配置 `~/.gemini/config/plugins.json`。）随后**重载 Antigravity 窗口**。

### 3. 重建前端面板（仅修改 UI 源码的贡献者需要）

```bash
npm install
npm run build:ui
```

</details>

### 10 秒自检与门禁验证

```bash
node scripts/doctor.mjs         # 检查环境、软链、回环握手与插件健康度
npm test                               # 跑全量离线自动化单测（367 项全绿，含 T24 隐私门禁、T25 漂移检测、T27–T30 协议减税/批量等待与 T31 内置 progress-rules）
node scripts/gate-and-sync.mjs --json  # 一键执行：单测 → 风控扫描 → 增量同步已安装插件（支持 --json 结构化摘要与 --snapshot-id；--skip-sync 仅跑门禁）
node scripts/install.mjs --dry-run     # 预览安装计划并执行只读 SHA-256 已安装 AGY 客户端漂移检测（自动避让三端桥目录）
```

---

## 单账号实测账单

以下数据均为作者本机（2026-12-04）在单官方订阅号上的真实运行记录，括号内为可复现的对应单测文件：

| 指标项                             | 实测结果                                              | 代码与测试出处                                           |
|:---------------------------------- |:----------------------------------------------------- |:-------------------------------------------------------- |
| **首轮 → 热续接轮输入 Token**      | `24,250 → 2,162`（**−91%**）                          | ACP 续接链路，`tests/t8-acp-driver.test.mjs`             |
| **热续接轮缓存命中率**             | **88.6%**（耗时 `25.7s → 3.0s`）                      | 同一实测会话                                             |
| **满 4 轮换仓交接快照体积**        | **433 字节**（纯原文，0 模型改写）                    | `turn-cap=4`，`tests/bridge-store.test.mjs`              |
| **第 5 轮换新仓后缓存读取率**      | **79.4%**（读取 `17,414` token 缓存）                 | 跨仓交接实测（准确复述前序修改函数名）                   |
| **`dsh_exec` 消耗的 AGY 模型调用** | **0 次**（0 云端命令审计税）                          | 本地解释器直跑，`tests/t12-exec-delegate.test.mjs`       |
| **低水位自动降档阈值**             | `5h < 35%` 或 `7d < 20%` → 降档 + 琥珀告警            | `ROUTING_QUOTA_THRESHOLDS`，`tests/t11-routing.test.mjs` |
| **异步晚到回复回收窗口**           | **10 分钟**（实测 5s 超时、8s 作答同回合接回）        | `DEFAULT_LATE_REPLY_WINDOW_MS`，`tests/t9` / `tests/t22` |
| **核心包第三方运行时依赖**         | **0 个**                                              | `dsh-plugin/package.json`                                |
| **自动化单测覆盖**                 | **367 项全绿**                                        | `npm test`（含 `t24` 隐私门禁、`t25` 漂移检测、`t27–t30` 与 `t31`） |
| **网络监听暴露面**                 | **仅本机回环 `127.0.0.1`**（带 `Host`/`Origin` 校验） | `dsh-plugin/lib/bridge-server.mjs`                       |

---

## 双向工具速查表

### DSH → AGY（7 个工具）

| 工具名               | 作用说明                                                                                                          |
|:-------------------- |:----------------------------------------------------------------------------------------------------------------- |
| `agy_run`            | 在 Antigravity 执行任务。默认 `engine="acp"`（常驻 300s 热续接，受目录/模型/轮次四护栏保护），可选 `"cli"` 回退。 |
| `agy_route`          | 只读分流器：结合 11 条零网络本地规则与实时 `5h/7d` 配额，判定留本地、派 AGY 还是拆分为规划+执行两步。             |
| `agy_steer`          | 向正在运行的 AGY 回合排入中途转向修正（在 AGY 下一轮 `PreInvocation` 自动生效）。                                 |
| `agy_bridge_inbox`   | 读取 AGY 投递过来的提问、审批请求与进度通知。                                                                     |
| `agy_bridge_reply`   | 答复 `ask_*` 提问，或对 `apr_*` 审批做出放行/拒绝裁决。                                                           |
| `agy_bridge_status`  | 查看桥健康度、在线通道、进程 PID、实时配额，以及 ESM 代码修改未重启告警。                                         |
| `bridge_plan_chunks` | 静态校验多文件分块契约，拦截路径冲突与隐式写后读依赖，输出并发波次计划。                                          |

### AGY → DSH（12 个 MCP 工具 + 2 个原生 Hook）

| 工具 / Hook                    | 作用说明                                                                                                             |
|:------------------------------ |:-------------------------------------------------------------------------------------------------------------------- |
| `dsh_exec`                     | **零税执行器**：将脚本文件（`.mjs`/`.ps1`/`.sh`）交由本机解释器直跑，0 次 AGY 模型调用，带进程树回收与完整错误诊断。 |
| `dsh_create_session`           | 创建并绑定 DSH 会话：三级路径自动归组（告别「未分组」），默认 `workspace-write` + `ask`；支持可选 `runId` / `chunkId` 派发前登记 `RunStore` 基线游标，防快速完成漏收与换仓丢现场。 |
| `dsh_send_message`             | 向指定 DSH 会话发送后续指令（正文统一 `text`，兼容 `message`/`prompt` 别名，严格优先级 `text > message > prompt`；支持 `auto` / `steer` / `queue`）；传 `interrupt: true` 先中止运行中回合再投递（不支持取消时优雅降级为 `steer`）。 |
| `dsh_cancel_turn`              | 主动中止指定 DSH 会话当前运行中的回合（能力探测宿主 `sessionController.cancel`，不支持时返回 `501 / CANCEL_UNSUPPORTED`）。 |
| `dsh_context`                  | 按需增量读取 DSH 会话上下文（支持 `sinceSeq` 游标与角色过滤；同游标无新活动时 LRU 256 去重返回极简 `unchanged: true`；支持 `maxMessageChars` 摘要截断与 `full: true` 全文展开，避免全量拉取撑爆窗口）。 |
| `dsh_ask` / `dsh_approve`      | 向 DSH 发起阻塞式追问或敏感操作审批（可唤醒空闲会话，超时自动转入 10 分钟晚到回收窗）。                              |
| `dsh_wait`                     | 等待 DSH 回合完成并取回新增回复，或凭 `ask_*` / `apr_*` 回收晚到答复；支持 `targets` 有界并发批量等待（`mode: "all"`、`POST /bridge/wait-batch`、共享截止时间与断连清理）、`waitMode: "turn_end"`（按进度签名续等、冻结才 `stalled`）、`compactUnsettled` 未就绪瘦身、`timeoutSec: 0` 立即快照、`runId` / `_timing` 探针，以及 `stallTimeoutSec`（默认 90s，`0` 禁用）卡死早退。 |
| `dsh_notify`                   | 向 DSH 非阻塞推送里程碑进度或产物路径。                                                                              |
| `dsh_cli_sessions`             | 驱动 Antigravity 侧边栏「CLI 会话 (DSH)」原生面板，浏览历史、经济性指标与一键引用；附带受鉴权过滤的轻量 `hostSessionsSummary` 摘要（只读索引，**不隐式触发全量同步**）。                                  |
| `dsh_dialogue_library`         | **双端对话库只读检索**：`action` 取 `list` / `search` / `status`，覆盖 `dsh` 与 `agy` 双端会话归档；回包行与 `dsh_quote_session` 入参同构，构成 `list → search → quote` **零转换闭环**（翻页只用 `cursor`）；`scope` 决定可见工作区，`verbose: true` 展开完整字段。 |
| `dsh_dialogue_sync`            | **异步增量同步**：触发后台作业并立即返回 `202 + jobId`，随后用 `dsh_dialogue_library({ action: "status", jobId })` 收敛；MCP 侧**不暴露 `force`**，全量重建仅限离线 CLI `node scripts/sync-dialogue-library.mjs --force`。 |
| `PreToolUse` / `PreInvocation` | 原生插件 Hook：`PreToolUse` 仅自动放行本桥上下文、等待和会话查询并在 80%/100% 轮次预算前注入 `runId` 落盘与冷切交接提示；`PreInvocation` 在回合间隙无感注入 DSH 转向指令。 |

---

## 合规与安全装甲

### 明确的合规红线

- **我们做了什么**：调用未修改的官方 `agy` CLI（走公开 `agy acp` 协议）；用官方原生插件与 MCP 规范扩展 AGY；完整保留双端原生工具循环；一切通信死锁本机回环，零遥测、零云端中转。
- **我们没做什么**：不提取或共享 OAuth 凭据、不修改 `agy` 二进制、不轮换多账号池、不将 AGY 反代包装成 OpenAI/Anthropic 接口、不关闭 AGY 工具将其降级为裸模型代理。

### ToS 边界自证表

> 下表每一条都能在仓库里当面对照，而不是一句「我们很合规」。

| 边界项 | 本项目事实 | 可复核位置 |
|:--|:--|:--|
| **通信通道** | 仅走官方 `agy acp`（NDJSON JSON-RPC）与 AGY 原生插件 MCP / Hook，无任何私有接口 | `dsh-plugin/lib/acp-driver.mjs`、`agy-plugin/plugin.json` |
| **私有 API 调用** | **0 处**：不碰未公开通道、不自造私有 endpoint | 全仓检索无私有接口调用 |
| **凭据提取** | **0 处**：不读 OAuth token、不写 keyring、不做协议反代 | `permission-policy.mjs` 凭据路径读写双禁 |
| **多账号池** | **0 个**：单账号、无轮换、无号池目录 | 无号池/账号切换实现 |
| **按量计费环境变量** | 拉起 `agy` 前**统一剥离** `GEMINI_API_KEY` / `GOOGLE_API_KEY` / `AGY_ADC_AUTH` / `DSH_AGY_LOCAL_KEY`（大小写不敏感） | `sanitizeAgySpawnEnv()`，覆盖 ACP / CLI / 配额探测 / 侧边栏全部启动点 |
| **网络暴露** | 仅绑定 `127.0.0.1:47821`；校验 `Host` / `Origin` 防 DNS 重绑；`X-Bridge-Secret` 走 `timingSafeEqual` | `bridge-server.mjs` |
| **Windows 路径护栏** | UNC（`\\server\share`、`\\?\UNC\`）与跨盘符路径一律 **fail-closed**：不可作工作目录 / 脚本路径 / 权限目标 / 分块 `ownedFiles` | `isUncPath()` / `isCrossDrivePath()`，`tests/t26-boundary-hardening.test.mjs` |

### 五层本机纵深防御

1. **网络层**：仅绑定 `127.0.0.1`，严格校验 `Host` 与 `Origin` 阻断浏览器 DNS Rebinding 攻击，`X-Bridge-Secret` 采用 `timingSafeEqual` 防时序侧信道。
2. **高敏凭据层**：`.ssh`、`.aws`、`.gnupg`、`~/.dsh/.credentials.yaml`、`~/.dsh/dsh-agy-bridge.json`、`~/.dsh/agy-token.json` 等路径**在所有权限档位（包括最高的 `full` 档）下一律读写双禁**。
3. **危险命令层**：删根/家目录、磁盘格式化、修改系统启动项、`curl … | sh` 下载即执行、编码混淆 PowerShell 与递归强删指令一律硬拦截。
4. **跨端防注入层**：进入 DSH 的跨端不可信文本统一关入 `<untrusted_agy_payload>` 隔离笼（安全策略声明置顶于标签外部），并对一切伪造闭合标签变体（含带空格或属性的 `</untrusted_agy_payload >`、`<system-reminder>`）做双重幂等全角转义（`＜`）。
5. **路径边界层**：Windows UNC 路径（`\\server\share`、`\\?\UNC\`）与跨盘符路径在进入权限裁决、`dsh_exec` 委派、分块契约前一律 **fail-closed**——宁可让一次操作失败，也不让 `E:\repo` 与 `C:\repo` 在剥盘符归一后互相冒充。

### 坦诚的适用边界（什么情况下你不需要装它？）

这是一把专为**高强度多文件重构**打造的重型电动扳手。如果你每天只是打开编辑器问 AI 两三句话、改一两个小函数，**请直接使用 Antigravity/DSH**——对轻度场景来说，原版最省心。只有当你经常在一小时内横跨七八个文件改架构、跑几百项测试门禁、中途还要推翻重排三次方案，又不想为额度捉襟见肘时，这套混动系统才会真正替你值回票价。

---

## 同生态互补工具

本项目完全独立开发与分发（0 外部依赖），但与 Antigravity 社区另外两款优秀的开源工具天然互补——它们由另一位独立开发者 **[inkwhite](https://github.com/INK-Q)** 创作维护，特此致敬：

|     | 项目                                                  | 核心定位                                                 | 作者                       |
|:--- |:----------------------------------------------------- |:-------------------------------------------------------- |:-------------------------- |
| ⚡   | [`agy-fast`](https://github.com/INK-Q/agy-fast)       | 单会话内批量检索、符号大纲切片与原子多段编辑加速         | inkwhite                   |
| 🔍  | [`agy-capsule`](https://github.com/INK-Q/agy-capsule) | 状态栏实时透视真实上下文占用、双池配额倒计时与缓存命中率 | inkwhite                   |
| 🔀  | **`dsh-agy-bridge`**                                  | **Antigravity ↔ DSH 跨引擎双主控混动编排与零税执行委派** | **HaGemi-11233（本项目）** |

---

## 开源许可

[MIT License](LICENSE) © 2026 HaGemi-11233
