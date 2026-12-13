# 双端独立安装与授权

适用于同一台电脑、同一用户的 DSH 和 AGY。需要 Node.js 20+，使用 DSH 调用 AGY 时还需已登录的 agy CLI。版本必须匹配。当前验证范围是本地组合包和插件目录，尚未发布市场条目。

## 不用一行命令

1. DSH 端在插件管理的「发现」中选择可信索引，找到 @local/dsh-agy-bridge，核对版本、仓库、提交和目录 dsh-plugin 后安装并启用。仅在索引收录后可用。索引维护者按 [DSH 规范](https://deepseek-harness.github.io/deepseek-harness/guide/plugin-market) 用 Git 源、完整 40 位发布提交和 path 为 dsh-plugin 的条目。根目录是私有工作区。也可解开独立 DSH tar.gz，在测试 profile 按[本地组合包方式](https://deepseek-harness.github.io/deepseek-harness/develop/basic/publish.html)安装。
2. AGY 端在插件管理中选择本地目录，指向独立 ZIP 解压后含 plugin.json 的那层，或源码的 agy-plugin。若已收录也可直接从市场安装。需要 GitHub 链接时提供清单位于根的独立插件仓库。参见 [AGY 插件指南](https://antigravity.google/docs/plugins/)。同一个仓库根链接不能保证两端都识别。
3. 重启 DSH，重载 AGY 后开新会话。调用 dsh_context 核对工作区，创建空会话检查 permissionConfirmed，再发送无写入探针，用 dsh_wait 复核回复。两端通过回环地址和本机发现文件配对。不要复制密钥或同时加载旧桥和三端桥。
4. 同时提供完整 tar.gz，包含安装脚本、测试和本文。三个归档均可用 SHA256SUMS.txt 比对。内测三端升级预览另需同级 dsh-agy-codex 源码和 Node.js 22+。不要对外宣称三端已发布或双市场已经上架。

## 推荐权限

- 本地安装先运行 `node scripts/install.mjs --dry-run`。交互确认 YES，无人值守用 --acknowledge 或显式 --skip-perms。市场安装不会运行此脚本，须在两端分别确认来源和授权。首次派发核对项目、写入范围、审批方式和发送到对端的任务、文件与公开回复。
- AGY 钩子仅预授权本桥上下文、等待和会话查询。创建、发消息、执行、取消、审批、续接、其他 MCP 和 AGY 原生工具交给宿主。检查旧的 Always Allow 和全局通配，已有放行仍可能生效。
- DSH 新会话默认 workspace-write + ask。可信项目可按单个会话明确选择 never 来减少确认。DSH 调 AGY 默认 workspace，ACP 对授权目录内文件按策略处理，命令和越界请求走审批。CLI 保留宿主审批。collab 和 full 会放宽命令、跨区读取或写入。
- 默认不写全局授权。--apply-perms 需要 GLOBAL 或 --acknowledge，会影响所有项目，包括 command(*)、read_file(*)、read_url(*)、桥与 agy-fast MCP 通配、缺失时的跨区访问策略。先用 --apply-perms --dry-run 查看完整计划。普通卸载保留全局配置。--uninstall --restore-perms 只撤销 ~/.gemini/dsh-agy-bridge/permissions-ledger.json 记录的新增放行和未修改的策略，保留 deny、用户后续修改和配置旁的 .bak-* 备份。
- 默认 routerLlm=false，仅按规则分类。显式开启会向配置的首选供应商发送最多 1000 字符任务片段、至多 8 个文件名样本及文件和目录计数，可能计费。agy_route 还需 useLlm:true。routerLlmAllowDefaultFallback=true 单独允许使用 DSH 默认供应商，显式 deny 优先。实际派发任务与分类费用分开。
- 内置 progress-rules 默认启用，独立版优先，可用 progressRules:false 关闭。公开里程碑与流心跳分开。AGY dsh_wait 默认 120 秒，上限 150 秒，0 为快照。运行中 liveTextPreview 最多保留 512 个 UTF-16 单元，结束清空。心跳计数包括推理和参数长度，不返回原文。running 为真时继续等，结束后核对产物和门禁。
