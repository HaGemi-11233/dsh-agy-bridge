# 变更日志

## v0.4.2 — 2026-12-29

- 修复 DSH v4 消息漏读和部分 Node.js 运行时只解压首个 Zstandard 帧的问题。旧空索引会在增量同步时重新解析。
- 长 AGY 会话在完整导出时逐文件核对工作区来源。列表、搜索和引用会检查所有关联目录，来源信息不全时继续拒绝访问。用户输入和工具输出不能授予目录权限。
- 重启后按需向宿主确认已登记的目录，读取对话无需先执行命令。
- 诊断程序从已认证的当前实例读取健康状态，避免误读其他桥接实例的快照。
- 改善重叠工作区识别和 Windows 短路径兼容性。

## v0.4.1 — 2026-12-25

dsh-agy-bridge 0.4.1 是跨平台 CI 兼容性补丁版本，在保持 v0.4.0 能力不变的前提下修复测试在不同平台与 Node.js 环境下的稳定性问题。

### 修复

- **LS 超时回退测试保活事件循环**：超时场景下用可清理的定时器维持事件循环，确保请求挂起时按预期触发超时并稳定完成，且不遗留定时器。
- **隔离家目录夹具断言兼容符号链接**：比较前同时解析系统临时目录与夹具的真实路径，修复 macOS、Windows 等平台因临时目录符号链接导致的断言误报。

### 兼容性

- 产品版本统一为 `0.4.1`：根 `package.json`、`package-lock.json`、`dsh-plugin/package.json` 与 `agy-plugin/plugin.json`。
- 内置 agy-fast 保持 `0.3.4`，本次未升级。
- Node.js 最低要求保持 20。
- 功能行为与 v0.4.0 一致，无破坏性变更。

### 升级与校验

- 运行 `node --test --test-isolation=none tests/version-migration.test.mjs` 校验版本声明与隔离家目录回归。
- 运行 `node scripts/doctor.mjs --json` 检查环境、生产桥与内置 fast 薄壳健康状态。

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
