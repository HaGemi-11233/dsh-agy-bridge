# 变更日志

## v0.4.0 — 2026-12-25

dsh-agy-bridge 0.4.0 聚焦权限边界、执行安全与运行时可观测性，并补齐回归门禁。

### 核心变更

- **AGY 多根工作区 Every-Root 最小权限鉴权**：对每个工作区根逐一进行权限裁决，修复多根场景下的漏检与越权放行。
- **`dsh_exec` 零依赖 JS 词法扫描**：以内联脚本词法扫描替代脆弱正则，修复合法代码被误杀的问题，同时保留对真实逃逸行为的拦截。
- **生产桥 `buildId`/`stale` 真检与内置 fast 薄壳探针**：运行中的生产桥通过 `/bridge/status` 暴露 `buildId` 与 `stale`，doctor 进行真实比对；同时检查内置 fast 薄壳入口、vendor 产物与配置指向。
- **PostToolUse hooks 精准窄化**：仅匹配等待与会话创建相关工具名，减少无关工具触发的 hook 开销。
- **read-guard 双发现文件探测**：同时兼容 `dsh-agy-bridge.json` 与 `dsh-agy-client.json`，任一份发现文件即可判定桥在线。
- **`/bridge/readonly/*` 只读通道**：以单一 bridge secret 鉴权，提供只读批量读取与 Worker 隔离搜索。
- **合成 `$HOME` 隔离回归门禁**：新增隔离家目录夹具与回归用例，确保测试不读写真实家目录。

### 兼容性

- 产品版本统一为 `0.4.0`：根 `package.json`、`package-lock.json`、`dsh-plugin/package.json` 与 `agy-plugin/plugin.json`。
- 内置 agy-fast 保持 `0.3.4`，本次未升级。
- Node.js 最低要求保持 20。

### 升级与校验

- 运行 `node scripts/doctor.mjs --json` 检查环境、生产桥与内置 fast 薄壳健康状态。
- 运行 `node scripts/pack-release.mjs --dry-run` 校验版本锁与发行白名单。
