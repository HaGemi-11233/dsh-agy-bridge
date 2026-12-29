# 双端桥设置速查

**把想改的效果告诉 AI 就行。** 例如，复制下面这句话给 AGY 或 DSH。

> 按仓库 docs/settings.md 检查我正在用的双端桥。以后打开面板按项目分组，保留自动刷新，关闭额度和用量查询。其他设置和权限不动。改完回读，告诉我改前和改后的值。

想临时调整，就说「只改这一次」。想长期保留，就说「以后默认」。下面列的是仓库默认值，已有的本机偏好、插件配置和宿主授权可能不同。

## 面板里能改的 3 项

在 AGY 打开 **CLI 会话 (DSH) → 插件设置**，按钮在「刷新」旁。改完点「保存」。

| 设置 | 默认值 | 可以怎么改 | 生效范围 |
| --- | --- | --- | --- |
| 默认分组 `groupBy` | 按时间 `time` | 按项目 `workspace` | 决定下次打开的分组。列表上临时切换不会改默认值 |
| 自动刷新会话 `automatic` | 开 `true` | 关 `false` | 关闭后打开时仍加载一次，之后点「刷新」更新 |
| 查询额度与用量统计 `metrics` | 开 `true` | 关 `false` | 同时停掉面板的两类查询，可减少相关授权提示。不会停止模型计费 |

自动刷新开启时，有会话运行约每 2 秒刷新列表，空闲时约每 10 秒，面板隐藏时暂停。间隔由代码设定，面板只能开关。

**恢复默认**要点「恢复默认」再点「保存」，只重置上表三项。偏好保存在面板本地。宿主禁止存储时仅本次打开有效。

## 让 AI 调整会话和等待方式

> 只改这一次。向 DSH 提问最多等 60 秒，超时告诉我，审批仍按默认规则处理。

| 设置 | 默认值 | 可以怎么改 |
| --- | --- | --- |
| 新 DSH 会话的写入范围 | `workspace-write`（工作区内写入） | 创建时传 `permissionMode`。可用 `inherit` 保留宿主预设，其他预设以宿主支持为准 |
| 新 DSH 会话的审批策略 | `ask`（按需询问） | 创建时传 `approvalPolicy`。可选 `inherit` 保留当前策略，或 `never` 跳过该层询问。后者会减少人工检查 |
| 向 DSH 提问或请求审批 | `dsh_ask` 和 `dsh_approve` 均为 `wait=true`，等 240 秒 | 单次传 `timeoutSec`（1–300 秒），或传 `wait=false` 发出后先返回。未收到批准前不能视作同意 |

前两项可在 `dsh_create_session` 中单次指定。想长期调整，在当前 DSH profile 的桥插件配置中改 `defaultSessionPermissionMode` 和 `defaultSessionApprovalPolicy`。已有会话不会随默认值一起改。

## 其他常用插件配置

| 设置 | 默认值 | 可以怎么改 |
| --- | --- | --- |
| AGY 对话里的 Token 统计条 `tokenUsageMode` | `both`（全部显示） | 可选 `both`（单步 + 本轮汇总）/ `turn`（仅本轮汇总）/ `step`（仅单步）/ `off`（关闭）。DSH 变更后会同步写入 `~/.dsh/dsh-agy-bridge-settings.json` 供 AGY `PostInvocation` 钩子读取；若显式设置了 `DSH_BRIDGE_TOKEN_USAGE_MODE` 环境变量，则以环境变量优先 |
| 本机连接 `host` / `port` | `127.0.0.1` / `47821` | 可指定端口，保留本机地址 |
| 端口冲突时自动换端口 `portFallback` | 开 `true` | 设为 `false` 后，端口被占用会启动失败 |
| 将桥收件箱加入 DSH 提示词 `injectPromptContext` | 开 `true` | 设为 `false` 后停用这项上下文注入 |
| 用额外模型判断任务分工 `routerLlm` | 关 `false`，只用本地规则 | 设为 `true` 并配置模型后可用。可能发送任务片段和文件名并产生费用 |
| 模型分类时机 `routerLlmMode` | `ambiguous`，规则拿不准时才问 | 开启模型分类后可选 `always` 或 `off`。单次可传 `llmMode`，详见[路由规则](routing-rules.md) |

## 如果只是想少点几次允许

> 先查哪些请求触发了确认。如果是面板查额度和用量，只关这两项查询。保留 DSH 审批，不加全局授权。

AGY 的工具授权、DSH 的执行审批和桥发出的提问各自独立。安装默认不新增全局放行规则。可在 AGY 的 **Settings → General → Global Permissions** 查看已有授权。安装参数 `--apply-perms` 会扩大所有项目的授权范围，具体见[安装与授权](install-channels.md)。

**给执行修改的 AI**：先确认双端版、当前 profile 和实际值。能操作面板时通过面板保存并重新打开核验。无法操作时给出对应点击步骤，别把改源码当成已改本机偏好。长期配置只改目标插件，保留其他字段，重载后核验。没有明确要求时不扩大权限。报告修改前后值和未能验证的项目。

核对源码：[面板偏好](../agy-plugin/ui/src/bridge-settings.mjs) · [刷新逻辑](../agy-plugin/ui/src/main.mjs) · [安装默认值](../dsh-plugin/cordis.patch.yml) · [工具参数](../agy-plugin/bin/dsh-bridge-mcp.mjs) · [路由参数](../dsh-plugin/lib/dsh-tools.mjs)
