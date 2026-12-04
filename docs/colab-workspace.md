# CoLab 工作区（AGY 侧主导的临时会话）

本工作区默认落在 `~/.dsh/colab`（`colabWorkspacePath` 可覆盖），专门放“由 AGY 发起 / 由 AGY 主导”的临时协同会话，
用于隔离测试、并行试验和一次性任务，避免误触正在运行的生产会话。

- 由 `@local/dsh-agy-bridge` 的 `dsh_create_session` 在不指定 `workspaceId`/`cwd` 时自动使用；
  首次调用会 `mkdir` 并通过 DSH `workspaceRegistry.create(path, 'CoLab')` 登记，桌面端左侧出现 “CoLab” 分组。
- `bind` 默认 `true`：当前 AGY 对话后续不带 `sessionId` 的 `dsh_send_message` / `dsh_ask` / `dsh_wait` 自动路由到该新会话。
- 标题用 `colabWorkspaceTitle` 覆盖；显式传 `workspaceId` 或 `cwd` 时以调用方为准（`dsh_create_session` 不强制 CoLab）。
- 这里不存放生产正文、定稿或任何真值文档；需要长期保留的成果请移入对应项目工作区。
