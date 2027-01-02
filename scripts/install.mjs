#!/usr/bin/env node
/**
 * 一键安装 / 卸载 DSH ⇄ AGY 双向桥（零依赖：只跑 Node 内置模块，无需 npm install）。
 *
 * 做四件事：
 *   1) DSH 侧：把依赖与 bundle 幂等写进 <profile>/package.json（写前备份、写后重读校验）；
 *   2) DSH 侧：在 <profile>/node_modules/@local/dsh-agy-bridge 建目录链接（Windows junction /
 *      POSIX symlink），免联网、免重装整个 profile；
 *   3) AGY 侧：保留全局权限（宽权限另选），并按 copy / mount 两种方式装插件；
 *   4) 打印生效动作与自检口令。
 *
 * 用法与选项见 --help。所有路径都尊重 DSH_BRIDGE_DSH_HOME / DSH_BRIDGE_AGY_HOME 覆盖，
 * 便于单测在 tmpdir 里跑而完全不碰真实 ~/.dsh 与 ~/.gemini。
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmdirSync,
  rmSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  AGY_PLUGIN_LEGACY,
  AGY_PLUGIN_PRIMARY,
  AGY_PLUGIN_SOURCE,
  DEP_NAME,
  NODE_MIN_MAJOR,
  PLUGIN_SOURCE,
  REPO_ROOT,
  UI_ARTIFACT_FILES,
  agyHome,
  collectFiles,
  describeProfileFailure,
  dshHome,
  ensureDirLink,
  isDirLink,
  lstatOrNull,
  nodeMajor,
  pathKey,
  printChanges,
  readJsonSafe,
  realpathOrNull,
  removeDirLink,
  resolveProfile,
  sameContent,
  syncGlobalPermissions,
  toPosix,
  validateUiArtifact,
  writeJsonVerified,
} from './lib/bridge-install.mjs';
import { syncInstalledAgyPlugin } from './sync-installed-agy-plugin.mjs';

const HELP = `用法:
  node scripts/install.mjs [选项]

选项:
  --dry-run              仅预览将修改的文件与链接，零落盘
  --profile=<name>       指定 DSH profile（默认自动探测；存在多个可用 profile 时拒绝盲改）
  --agy-mode=copy|mount  AGY 侧安装方式（默认 copy：拷入 plugins/dsh-agy-bridge；
                         mount：写 plugins.json 原地挂载）
  --skip-permissions     跳过 AGY 全局权限精确同步（零写入；与 --skip-sync 同义）
  --skip-sync            跳过自动权限同步（与 --skip-permissions 同义）
  --revert-permissions   按 permissions-ledger.json 回滚本工具记录过的权限改动
  --skip-perms           兼容旧参数，等同 --skip-permissions
  --apply-perms          兼容旧参数（精确同步已是默认，绝不写宽泛规则）
  --restore-perms        卸载时撤销记录中的新增放行，保留 deny 与用户编辑
  --acknowledge          兼容旧参数（默认精确同步无需额外确认）
  --uninstall            对称卸载（保留 * 备份与安全 deny 规则）
  --help, -h             显示本帮助
注意: 默认按 tool-catalog.mjs 精确同步 AGY 全局权限（D2），绝不写入
      command(*) / read_file(*) / read_url(*) / mcp(*) 等宽泛规则。

环境变量:
  DSH_BRIDGE_DSH_HOME    覆盖 DSH 根目录（默认 ~/.dsh）
  DSH_BRIDGE_AGY_HOME    覆盖 AGY 根目录（默认 ~/.gemini）

退出码:
  0  成功（含幂等空操作）
  1  某一步执行失败（其余步骤仍会尽量完成并汇总）
  2  参数 / 前置条件不满足（profile 歧义、缺少 UI 产物等），未写入任何文件
`;

function parseArgs(argv) {
  const opts = {
    dryRun: false,
    uninstall: false,
    skipPermissions: false,
    applyPerms: false,
    restorePerms: false,
    revertPermissions: false,
    acknowledge: false,
    help: false,
    profile: '',
    agyMode: 'copy',
  };
  const errors = [];
  for (const arg of argv) {
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--uninstall') opts.uninstall = true;
    else if (arg === '--apply-perms') opts.applyPerms = true;
    else if (arg === '--restore-perms') opts.restorePerms = true;
    else if (arg === '--revert-permissions' || arg === '--revert') opts.revertPermissions = true;
    else if (arg === '--acknowledge') opts.acknowledge = true;
    else if (arg === '--skip-permissions' || arg === '--skip-perms' || arg === '--skip-sync') opts.skipPermissions = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg.startsWith('--profile=')) opts.profile = arg.slice('--profile='.length).trim();
    else if (arg.startsWith('--agy-mode=')) opts.agyMode = arg.slice('--agy-mode='.length).trim().toLowerCase();
    else errors.push(`未知参数：${arg}`);
  }
  if (!['copy', 'mount'].includes(opts.agyMode)) {
    errors.push(`--agy-mode 只支持 copy 或 mount（收到 "${opts.agyMode}"）`);
  }
  if (opts.applyPerms && (opts.skipPermissions || opts.uninstall)) {
    errors.push('--apply-perms 与 --skip-permissions / --uninstall 互斥');
  }
  if (opts.skipPermissions && (opts.restorePerms || opts.revertPermissions)) {
    errors.push('--skip-permissions / --skip-sync 与 --restore-perms / --revert-permissions 互斥');
  }
  if (opts.restorePerms && !opts.uninstall) {
    errors.push('--restore-perms 仅用于 --uninstall');
  }
  return { opts, errors };
}

function detectAgyCli() {
  const res = spawnSync('agy', ['--version'], { encoding: 'utf8', timeout: 10000, windowsHide: true });
  if (res.error) {
    return { ok: false, detail: res.error.code === 'ENOENT' ? 'PATH 上找不到 agy' : res.error.message };
  }
  if (res.status !== 0) return { ok: false, detail: `agy --version 退出码 ${res.status}` };
  const version = `${res.stdout || ''}${res.stderr || ''}`.trim().split(/\r?\n/)[0] || '未知版本';
  return { ok: true, version };
}

/** 前置检查：Node 版本 + UI 产物存在（卸载时不需要 UI）。 */
function preflight({ requireUi }) {
  const problems = [];
  if (nodeMajor() < NODE_MIN_MAJOR) {
    problems.push(`Node.js 版本过低：${process.versions.node}（需要 >= ${NODE_MIN_MAJOR}）`);
  }
  if (requireUi) {
    for (const rel of UI_ARTIFACT_FILES) {
      const html = join(AGY_PLUGIN_SOURCE, ...rel.split('/'));
      const checked = validateUiArtifact(html);
      if (!checked.ok) {
        problems.push(
          `UI 产物检查失败：${html}（${checked.reason}）\n  → 在仓库根目录运行 npm run build:ui（仅贡献者需要；发行包已内置）`,
        );
      }
    }
  }
  return problems;
}

/** 幂等合并 DSH profile 注册项，返回变更清单（就地修改传入对象）。 */
function planDshRegistration(pkg) {
  if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) throw new Error('package.json 顶层必须是对象');
  if (pkg.dsh !== undefined && (pkg.dsh === null || typeof pkg.dsh !== 'object' || Array.isArray(pkg.dsh))) {
    throw new Error('package.json 的 dsh 字段结构异常（应为对象）');
  }
  const changes = [];
  if (!pkg.dependencies || typeof pkg.dependencies !== 'object' || Array.isArray(pkg.dependencies)) pkg.dependencies = {};

  const desired = `link:${toPosix(PLUGIN_SOURCE)}`;
  if (pkg.dependencies[DEP_NAME] !== desired) {
    changes.push(`dependencies["${DEP_NAME}"] ← ${desired}`);
    pkg.dependencies[DEP_NAME] = desired;
  }

  if (!pkg.dsh) pkg.dsh = {};
  if (!pkg.dsh.profile || typeof pkg.dsh.profile !== 'object' || Array.isArray(pkg.dsh.profile)) pkg.dsh.profile = {};
  const profile = pkg.dsh.profile;

  if (Array.isArray(profile.bundles)) {
    if (!profile.bundles.includes(DEP_NAME)) {
      profile.bundles.push(DEP_NAME);
      changes.push(`dsh.profile.bundles += ${DEP_NAME}`);
    }
  } else {
    if (!Array.isArray(profile.bundles_append)) profile.bundles_append = [];
    if (!profile.bundles_append.includes(DEP_NAME)) {
      profile.bundles_append.push(DEP_NAME);
      changes.push(`dsh.profile.bundles_append += ${DEP_NAME}`);
    }
  }
  return changes;
}

/** 对称摘除 DSH profile 注册项，返回变更清单（就地修改传入对象）。 */
function planDshUnregistration(pkg) {
  if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) throw new Error('package.json 顶层必须是对象');
  const changes = [];
  if (pkg.dependencies && typeof pkg.dependencies === 'object' && !Array.isArray(pkg.dependencies)) {
    if (Object.prototype.hasOwnProperty.call(pkg.dependencies, DEP_NAME)) {
      delete pkg.dependencies[DEP_NAME];
      changes.push(`dependencies["${DEP_NAME}"] 已移除`);
    }
  }
  const profile = pkg.dsh && typeof pkg.dsh === 'object' && !Array.isArray(pkg.dsh) ? pkg.dsh.profile : null;
  if (profile && typeof profile === 'object' && !Array.isArray(profile)) {
    for (const key of ['bundles', 'bundles_append']) {
      if (!Array.isArray(profile[key])) continue;
      const next = profile[key].filter((item) => item !== DEP_NAME);
      if (next.length !== profile[key].length) {
        profile[key] = next;
        changes.push(`dsh.profile.${key} 中已移除 ${DEP_NAME}`);
      }
    }
  }
  return changes;
}

function linkPathFor(profileDir) {
  return join(profileDir, 'node_modules', ...DEP_NAME.split('/'));
}

/* ------------------------------------------------------------------ *
 * 已安装 AGY 客户端漂移检测（只读，SHA-256 逐文件比对）
 * ------------------------------------------------------------------ */

/** AGY 侧定义调用契约的关键文件；存在即比对，缺一侧不计为漂移。 */
export const AGY_CLIENT_KEY_FILES = Object.freeze([
  'rules/AGENTS.md',
  'bin/dsh-bridge-mcp.mjs',
  'bin/lib/bridge-client.mjs',
  'mcp_config.json',
]);

/** 三端桥（dsh-agy-codex）安装目录的指纹：命中即整体跳过，绝不覆盖。 */
const TRI_BRIDGE_MARKERS = Object.freeze(['bin/tri-agy-mcp.mjs', 'bin/tri-codex-mcp.mjs']);

function sha256OrNull(file) {
  try {
    return createHash('sha256').update(readFileSync(file)).digest('hex');
  } catch {
    return null;
  }
}

function statOrNull(target) {
  try {
    return statSync(target);
  } catch {
    return null;
  }
}

/** 识别目录是否为三端桥（dsh-agy-codex）安装；返回跳过原因或空串。 */
function detectTriBridgeInstall(dir) {
  for (const rel of TRI_BRIDGE_MARKERS) {
    if (existsSync(join(dir, ...rel.split('/')))) return 'tri-bridge-install';
  }
  const pkg = readJsonSafe(join(dir, 'package.json'));
  if (pkg.ok && pkg.value && typeof pkg.value === 'object' && pkg.value.name === '@local/dsh-agy-codex') {
    return 'tri-bridge-install';
  }
  const mcp = readJsonSafe(join(dir, 'mcp_config.json'));
  if (mcp.ok && JSON.stringify(mcp.value ?? '').includes('dsh-agy-codex')) return 'tri-bridge-install';
  return '';
}

/**
 * 比对「仓库 agy-plugin」与「已安装 AGY 插件目录」关键文件的 SHA-256。
 *
 * 纯函数：只读不写，供单测与状态输出共用。目标目录不存在、不是目录、或识别为
 * 三端桥（dsh-agy-codex）安装时整体安全跳过（`skipped: true` + `reason`），
 * 既不误报漂移，也不会被安装流程覆盖。
 *
 * @param {{ repoRoot?: string, agyTargetDir?: string }} [options]
 * @returns {{
 *   ok: boolean, skipped: boolean, reason: string,
 *   targetDir: string, repoDir: string, files: string[],
 *   checkedCount: number,
 *   drifted: Array<{ relPath: string, repoSha: string|null, installedSha: string|null,
 *                    installedPath: string, repoPath: string, reason: string }>,
 * }}
 */
export function checkInstalledAgyDrift({ repoRoot = REPO_ROOT, agyTargetDir = '' } = {}) {
  const repoBase = String(repoRoot || '').trim() !== '' ? resolve(String(repoRoot)) : REPO_ROOT;
  const repoDir = join(repoBase, 'agy-plugin');
  const targetDir =
    String(agyTargetDir || '').trim() !== ''
      ? resolve(String(agyTargetDir))
      : join(agyHome(), 'config', 'plugins', AGY_PLUGIN_PRIMARY);
  const base = {
    targetDir,
    repoDir,
    files: [...AGY_CLIENT_KEY_FILES],
    checkedCount: 0,
    drifted: [],
  };

  const stat = statOrNull(targetDir);
  if (!stat) return { ...base, ok: true, skipped: true, reason: 'not-installed' };
  if (!stat.isDirectory()) return { ...base, ok: true, skipped: true, reason: 'not-a-directory' };
  const triReason = detectTriBridgeInstall(targetDir);
  if (triReason) return { ...base, ok: true, skipped: true, reason: triReason };

  const drifted = [];
  let checkedCount = 0;
  for (const relPath of AGY_CLIENT_KEY_FILES) {
    const installedPath = join(targetDir, ...relPath.split('/'));
    const repoPath = join(repoDir, ...relPath.split('/'));
    const installedSha = sha256OrNull(installedPath);
    const repoSha = sha256OrNull(repoPath);
    checkedCount += 1;
    if (installedSha !== null && repoSha !== null && installedSha === repoSha) continue;
    drifted.push({
      relPath,
      repoSha,
      installedSha,
      installedPath,
      repoPath,
      reason:
        repoSha === null ? 'repo-source-missing' : installedSha === null ? 'installed-missing' : 'content-mismatch',
    });
  }
  return { ...base, ok: drifted.length === 0, skipped: false, reason: '', checkedCount, drifted };
}

/** 把漂移检测结果渲染成一行状态（供 install / --dry-run 输出）。 */
function formatAgyDriftLine(result) {
  if (result.skipped) {
    const why =
      {
        'not-installed': '目标目录不存在，跳过',
        'not-a-directory': '目标不是目录，跳过',
        'tri-bridge-install': '检测到三端桥安装，跳过（不覆盖）',
      }[result.reason] || `跳过（${result.reason}）`;
    return `  = ${why}：${toPosix(result.targetDir)}`;
  }
  if (result.ok) return `  ✓ 与仓库一致（${result.checkedCount} 个关键文件 SHA-256 匹配）`;
  const names = result.drifted.map((item) => item.relPath).join('、');
  return `  ⚠ 出现漂移（${result.drifted.length}/${result.checkedCount} 个关键文件不一致）：${names}`;
}

function reportLinkResult(link) {
  switch (link.status) {
    case 'created':
      console.log(`  ✓ 已创建链接 → ${toPosix(PLUGIN_SOURCE)}`);
      return true;
    case 'would-create':
      console.log(`  · 将创建链接 → ${toPosix(PLUGIN_SOURCE)}`);
      return true;
    case 'unchanged':
      console.log('  = 链接已指向本仓库，跳过');
      return true;
    case 'replaced':
      console.log(`  ✓ 已改指向 ${toPosix(PLUGIN_SOURCE)}（${link.message}）`);
      return true;
    case 'would-replace':
      console.log(`  · 将改指向 ${toPosix(PLUGIN_SOURCE)}（${link.message}）`);
      return true;
    case 'conflict':
      console.error(`  ✗ ${link.message}：${toPosix(link.linkAbs)}`);
      console.error('    请先手动处理该路径（可能是别的包管理器实体化出来的副本）后重跑。');
      return false;
    default:
      console.error(`  ✗ ${link.message || link.status}`);
      return false;
  }
}

/** mount 模式：把仓库路径写进 <agyHome>/config/plugins.json 的 entries（幂等）。 */
function installMount({ dryRun, beforeWrite }) {
  const pluginsFile = join(agyHome(), 'config', 'plugins.json');
  let data = { entries: [] };
  if (existsSync(pluginsFile)) {
    const read = readJsonSafe(pluginsFile);
    if (!read.ok) {
      console.error(`  ✗ 无法解析 ${pluginsFile}：${read.error.message}`);
      return false;
    }
    data = read.value;
  }

  let entries;
  if (Array.isArray(data)) entries = data;
  else if (data && typeof data === 'object') {
    if (!Array.isArray(data.entries)) data.entries = [];
    entries = data.entries;
  } else {
    console.error(`  ✗ ${pluginsFile} 结构异常（既不是数组也不是对象）`);
    return false;
  }

  const desiredPath = toPosix(REPO_ROOT);
  const key = pathKey(desiredPath);
  const index = entries.findIndex((entry) => entry && typeof entry.path === 'string' && pathKey(entry.path) === key);
  let change = '';
  if (index === -1) {
    entries.push({ path: desiredPath, include_only: ['agy-plugin'] });
    change = `entries += ${desiredPath}`;
  } else {
    const current = entries[index];
    const sameInclude =
      Array.isArray(current.include_only) && current.include_only.length === 1 && current.include_only[0] === 'agy-plugin';
    if (!sameInclude) {
      entries[index] = { ...current, include_only: ['agy-plugin'] };
      change = `entries[${index}].include_only ← ["agy-plugin"]`;
    }
  }

  if (!change) {
    console.log(`  = ${pluginsFile} 已挂载本仓库，跳过`);
    return true;
  }
  if (dryRun) {
    console.log(`  · 将写入 ${pluginsFile}：${change}`);
    return true;
  }
  try {
    beforeWrite?.(pluginsFile);
    mkdirSync(dirname(pluginsFile), { recursive: true });
    const backup = writeJsonVerified(pluginsFile, data);
    console.log(`  ✓ ${change}`);
    if (backup) console.log(`  ↳ 已备份：${backup}`);
    return true;
  } catch (err) {
    console.error(`  ✗ 写入 ${pluginsFile} 失败：${err.message}`);
    return false;
  }
}

/** 只删除「与仓库同名且内容一致」的实际文件；用户自建改动一律保留。 */
function removeOwnedCopy(dir, { dryRun }) {
  const stat = lstatOrNull(dir);
  if (!stat) return { status: 'absent' };
  if (stat.isSymbolicLink()) return { status: 'symlink' };
  if (!stat.isDirectory()) return { status: 'not-directory' };

  const files = collectFiles(dir);
  const removable = [];
  const kept = [];
  for (const rel of files) {
    if (sameContent(join(AGY_PLUGIN_SOURCE, rel), join(dir, rel))) removable.push(rel);
    else kept.push(rel);
  }

  if (dryRun) return { status: 'would-remove', removable, kept };
  for (const rel of removable) rmSync(join(dir, rel), { force: true });
  pruneEmptyDirs(dir);
  return { status: existsSync(dir) ? 'partial' : 'removed', removable, kept };
}

function pruneEmptyDirs(dir) {
  let entries = [];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) pruneEmptyDirs(join(dir, entry.name));
  }
  try {
    if (readdirSync(dir).length === 0) rmSync(dir, { recursive: true, force: true });
  } catch {
    /* 目录已被并发删除等情况忽略 */
  }
}

function removeMountEntry({ dryRun }) {
  const pluginsFile = join(agyHome(), 'config', 'plugins.json');
  if (!existsSync(pluginsFile)) {
    console.log('  = 未发现 plugins.json（copy 模式安装时通常没有）');
    return true;
  }
  const read = readJsonSafe(pluginsFile);
  if (!read.ok) {
    console.error(`  ✗ 无法解析 ${pluginsFile}：${read.error.message}`);
    return false;
  }
  const data = read.value;
  const entries = Array.isArray(data) ? data : data && Array.isArray(data.entries) ? data.entries : [];
  const key = pathKey(toPosix(REPO_ROOT));
  const next = entries.filter((entry) => !(entry && typeof entry.path === 'string' && pathKey(entry.path) === key));
  if (next.length === entries.length) {
    console.log('  = plugins.json 中没有本仓库的挂载项');
    return true;
  }
  const removed = entries.length - next.length;
  if (dryRun) {
    console.log(`  · 将从 plugins.json 移除 ${removed} 条挂载项`);
    return true;
  }
  try {
    if (Array.isArray(data)) {
      data.length = 0;
      data.push(...next);
    } else {
      data.entries = next;
    }
    const backup = writeJsonVerified(pluginsFile, data);
    console.log(`  ✓ 已从 plugins.json 移除 ${removed} 条挂载项`);
    if (backup) console.log(`  ↳ 已备份：${backup}`);
    return true;
  } catch (err) {
    console.error(`  ✗ 写入 ${pluginsFile} 失败：${err.message}`);
    return false;
  }
}

// Some Windows Global junctions are reported as directories and readlink
// throws EINVAL. Only fall back to the resolved target for a verified link.
function savedLinkTarget(link) {
  try {
    return readlinkSync(link);
  } catch (error) {
    if (process.platform !== 'win32' || error.code !== 'EINVAL' ||
        !isDirLink(link, lstatOrNull(link))) throw error;
    const target = realpathOrNull(link);
    if (!target) throw error;
    return target;
  }
}

function runPermissionsStep(opts, { revert = false } = {}) {
  console.log('\n[3/4] AGY 全局权限精确同步（D2）');
  if (opts.skipPermissions) {
    console.log('  = 已跳过（--skip-permissions / --skip-sync），未写入任何权限文件');
    return true;
  }
  const doRevert = revert || opts.revertPermissions || opts.restorePerms;
  const res = syncGlobalPermissions({
    agyHome: agyHome(),
    dryRun: opts.dryRun,
    revertPermissions: doRevert,
  });
  if (!res.ok) {
    console.error(`  ✗ 全局权限处理失败：${res.error || res.code || 'unknown'}`);
    return false;
  }
  if (res.skipped) {
    console.log('  = 已跳过权限同步');
    return true;
  }
  if (doRevert) {
    console.log(`  ${opts.dryRun ? '·' : '✓'} 权限回滚${opts.dryRun ? '预案' : '完成'}（${toPosix(res.agyHome || agyHome())}）`);
    return true;
  }
  const changedFiles = (res.files || []).filter((item) => item.changed).map((item) => item.file);
  if (opts.dryRun) {
    console.log(`  · 将精确同步 ${changedFiles.length} 个权限配置（dry-run 不落盘）`);
  } else {
    console.log(
      `  ✓ ${res.changed ? '已写入精确权限规则' : '权限配置已是最新'}：` +
      `${toPosix(res.agyHome || agyHome())}（无宽泛通配）`,
    );
    if (res.ledgerFile) console.log(`    · 台账：${toPosix(res.ledgerFile)}`);
  }
  return true;
}

function install(opts) {
  const problems = preflight({ requireUi: true });
  if (problems.length) {
    for (const line of problems) console.error(`✗ ${line}`);
    return 2;
  }

  const resolved = resolveProfile({ name: opts.profile });
  if (!resolved.ok) {
    for (const line of describeProfileFailure(resolved)) console.error(`✗ ${line}`);
    return 2;
  }
  const profile = resolved.profile;

  console.log(`[install] DSH ⇄ AGY bridge · ${opts.dryRun ? 'dry-run（零落盘）' : '写入模式'}`);
  console.log(`  仓库    : ${toPosix(REPO_ROOT)}`);
  console.log(`  DSH     : ${toPosix(dshHome())}`);
  console.log(`  AGY     : ${toPosix(agyHome())}`);
  console.log(`  profile : ${profile.name}`);

  // 状态输出（--dry-run 同样可见）：已安装的 AGY 客户端是否仍与仓库字节一致。
  const drift = checkInstalledAgyDrift();
  console.log('\\n[check] 已安装 AGY 客户端漂移检测（SHA-256 关键文件）');
  console.log(formatAgyDriftLine(drift));

  const agy = detectAgyCli();
  if (agy.ok) console.log(`\n✓ [0/4] agy CLI ${agy.version}`);
  else console.log(`\n⚠ [0/4] 未检测到可用的 agy CLI（${agy.detail}）；AGY 侧插件暂时无法运行，但文件写入照常继续。`);

  console.log(`\n[1/4] 注册 DSH profile：${toPosix(profile.packageFile)}`);
  const pkgRead = readJsonSafe(profile.packageFile);
  if (!pkgRead.ok) {
    console.error(`✗ 无法解析 ${profile.packageFile}：${pkgRead.error.message}`);
    return 2;
  }
  let changes;
  try {
    changes = planDshRegistration(pkgRead.value);
  } catch (err) {
    console.error(`✗ ${err.message}`);
    return 2;
  }
  const linkPath = linkPathFor(profile.dir);
  const linkPlan = ensureDirLink({ linkPath, targetPath: PLUGIN_SOURCE, dryRun: true });
  if (!reportLinkResult(linkPlan)) return 1;
  const permissions = syncGlobalPermissions({
    agyHome: agyHome(), dryRun: true, skipPermissions: opts.skipPermissions, revertPermissions: opts.revertPermissions,
  });
  if (!permissions.ok) {
    console.error(`✗ 权限预检失败：${permissions.error || permissions.code}`);
    return 1;
  }
  const installClient = (dryRun, beforeWrite) => opts.agyMode === 'copy'
    ? syncInstalledAgyPlugin({ dryRun, install: true, checkOnly: dryRun && !opts.dryRun, beforeWrite }) === 0
    : installMount({ dryRun, beforeWrite });

  const undo = [];
  const createdDirs = new Set();
  function trackParents(file) {
    for (let dir = dirname(file); !existsSync(dir) && dir !== dirname(dir); dir = dirname(dir)) createdDirs.add(dir);
  }
  // Only restore paths selected for this installation. Never replace a plugin directory wholesale.
  function rememberFile(file) {
    const prior = existsSync(file) ? readFileSync(file) : null;
    if (prior === null) trackParents(file);
    undo.push(() => {
      if (prior === null) {
        if (lstatOrNull(file)?.isFile()) unlinkSync(file);
      } else if (!existsSync(file) || !prior.equals(readFileSync(file))) {
        writeFileSync(file, prior);
      }
    });
  }
  try {
    if (!installClient(true)) return 1;
    if (opts.dryRun) {
      printChanges(changes, { dryRun: true, prefix: '  ' });
      console.log(`  权限配置${permissions.changed ? '需要更新' : '无需改动'}，预检未写入文件。`);
      return 0;
    }
    if (changes.length) {
      rememberFile(profile.packageFile);
      const backup = writeJsonVerified(profile.packageFile, pkgRead.value);
      printChanges(changes, { prefix: '  ' });
      if (backup) console.log(`  ↳ 已备份：${backup}`);
    }
    console.log(`\n[2/4] 创建免联网链接（node_modules/${DEP_NAME}）`);
    if (linkPlan.status !== 'unchanged') {
      const prior = linkPlan.status === 'would-replace' ? savedLinkTarget(linkPath) : null;
      trackParents(linkPath);
      undo.push(() => {
        if (lstatOrNull(linkPath)) {
          if (prior && savedLinkTarget(linkPath) === prior) return;
          const current = realpathOrNull(linkPath);
          if (!current || pathKey(current) !== pathKey(realpathSync.native(PLUGIN_SOURCE))) throw new Error('链接已被外部修改');
          if (removeDirLink(linkPath).status !== 'removed') throw new Error('未能恢复插件链接');
        }
        if (prior) symlinkSync(prior, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
      });
      if (!reportLinkResult(ensureDirLink({ linkPath, targetPath: PLUGIN_SOURCE }))) throw new Error('链接安装失败');
    }
    if (!opts.skipPermissions) {
      for (const file of permissions.files || []) {
        if (file.changed || file.status === 'would-change') rememberFile(file.file);
      }
      if (permissions.ledgerFile) rememberFile(permissions.ledgerFile);
    }
    if (!runPermissionsStep(opts)) throw new Error('权限同步失败');
    console.log(`\n[4/4] 安装 AGY 插件（${opts.agyMode} 模式）`);
    if (!installClient(false, rememberFile)) throw new Error('AGY 插件同步失败');
  } catch (error) {
    console.error(`✗ 安装失败，正在回滚本次改动：${error.message}`);
    for (const restore of undo.reverse()) {
      try { restore(); } catch (failure) { console.error(`✗ 回滚失败：${failure.message}`); }
    }
    for (const dir of [...createdDirs].sort((a, b) => b.length - a.length)) {
      try { rmdirSync(dir); } catch (failure) {
        if (!['ENOENT', 'ENOTEMPTY'].includes(failure.code)) console.error(`✗ 清理空目录失败：${failure.message}`);
      }
    }
    return 1;
  }
  console.log('\n[install] 完成');
  console.log('  生效动作：');
  console.log('    1) 重启 DeepSeek Harness（桌面端退出后重新打开）');
  console.log('    2) 重载 Antigravity 窗口 / 新开一轮对话，让插件与 hooks 重新加载');
  console.log('    3) node scripts/doctor.mjs');
  return 0;
}

function uninstall(opts) {
  const problems = preflight({ requireUi: false });
  if (problems.length) {
    for (const line of problems) console.error(`✗ ${line}`);
    return 2;
  }

  const resolved = resolveProfile({ name: opts.profile });
  if (!resolved.ok) {
    for (const line of describeProfileFailure(resolved)) console.error(`✗ ${line}`);
    return 2;
  }
  const profile = resolved.profile;

  console.log(`[uninstall] DSH ⇄ AGY bridge · ${opts.dryRun ? 'dry-run（零落盘）' : '写入模式'}`);
  console.log(`  profile : ${profile.name}`);
  let exitCode = 0;

  console.log(`\n[1/4] 移除 DSH profile 注册：${toPosix(profile.packageFile)}`);
  const pkgRead = readJsonSafe(profile.packageFile);
  if (!pkgRead.ok) {
    console.error(`✗ 无法解析 ${profile.packageFile}：${pkgRead.error.message}`);
    return 2;
  }
  let changes;
  try {
    changes = planDshUnregistration(pkgRead.value);
  } catch (err) {
    console.error(`✗ ${err.message}`);
    return 2;
  }
  if (changes.length === 0) {
    console.log('  = 未发现注册项，跳过');
  } else if (opts.dryRun) {
    printChanges(changes, { dryRun: true, prefix: '  ' });
  } else {
    try {
      const backup = writeJsonVerified(profile.packageFile, pkgRead.value);
      printChanges(changes, { prefix: '  ' });
      if (backup) console.log(`  ↳ 已备份：${backup}`);
    } catch (err) {
      console.error(`  ✗ 写入 ${profile.packageFile} 失败：${err.message}`);
      return 1;
    }
  }

  console.log(`\n[2/4] 移除免联网链接（node_modules/${DEP_NAME}）`);
  const link = removeDirLink(linkPathFor(profile.dir), { dryRun: opts.dryRun });
  if (link.status === 'removed') console.log(`  ✓ 已移除链接：${toPosix(link.linkAbs)}`);
  else if (link.status === 'would-remove') console.log(`  · 将移除链接：${toPosix(link.linkAbs)}`);
  else if (link.status === 'absent') console.log('  = 链接不存在，跳过');
  else {
    console.error(`  ✗ ${link.message}：${toPosix(link.linkAbs)}`);
    exitCode = 1;
  }

  console.log('\n[3/4] 移除 AGY 插件副本');
  const pluginsRoot = join(agyHome(), 'config', 'plugins');
  let foundAny = false;
  for (const name of [AGY_PLUGIN_PRIMARY, AGY_PLUGIN_LEGACY]) {
    const dir = join(pluginsRoot, name);
    if (!existsSync(dir)) continue;
    foundAny = true;
    const result = removeOwnedCopy(dir, { dryRun: opts.dryRun });
    if (result.status === 'would-remove') {
      console.log(`  · 将从 ${toPosix(dir)} 移除 ${result.removable.length} 个本仓库文件`);
    } else if (result.status === 'removed') {
      console.log(`  ✓ 已移除插件副本：${toPosix(dir)}（${result.removable.length} 个文件）`);
    } else if (result.status === 'partial') {
      console.log(`  ✓ 已移除 ${result.removable.length} 个本仓库文件；保留 ${result.kept.length} 个非本仓库文件（目录未删）`);
      for (const rel of result.kept.slice(0, 10)) console.log(`      - ${rel}`);
    } else if (result.status === 'symlink') {
      console.log(`  = ${toPosix(dir)} 是符号链接（仓库原位挂载），无需删除`);
    } else {
      console.error(`  ✗ ${toPosix(dir)} 状态异常（${result.status}），未处理`);
      exitCode = 1;
    }
  }
  if (!foundAny) console.log('  = 未发现 AGY 插件副本，跳过');

  console.log('\n[4/4] 清理 plugins.json 挂载项');
  if (!removeMountEntry({ dryRun: opts.dryRun })) exitCode = 1;
  if ((opts.restorePerms || opts.revertPermissions) && !runPermissionsStep(opts, { revert: true })) exitCode = 1;
  if (!opts.restorePerms && !opts.revertPermissions) {
    console.log('保留现有全局设置。若要回滚本桥记录过的精确权限改动，可运行 node scripts/apply-global-permissions.mjs --revert');
  }

  console.log(`\n[uninstall] ${exitCode === 0 ? '完成' : '部分步骤失败（见上方 ✗）'}`);
  console.log('  说明：');
  console.log('    - 原配置旁保留 *.bak-*。跨版本恢复前先比对后续编辑。');
  console.log('    - 权限记录位置 ' + join(agyHome(), 'dsh-agy-bridge', 'permissions-ledger.json'));
  console.log('    - globalPermissionGrants.deny 中的高敏凭据拒绝规则未剥离（安全底线，不随卸载删除）');
  console.log('    - 生效动作：重启 DeepSeek Harness，并重载 Antigravity 窗口');
  if (opts.dryRun) console.log('  （本次为 dry-run，以上文件均未真正删除）');
  return exitCode;
}

async function main() {
  const { opts, errors } = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(HELP);
    return 0;
  }
  if (errors.length) {
    for (const err of errors) console.error(`✗ ${err}`);
    console.error('');
    process.stdout.write(HELP);
    return 2;
  }
  if (!opts.uninstall) {
    console.log('权限说明（D2 精确同步，默认自动执行）');
    console.log('仅按 tool-catalog.mjs 精确放行只读/会话类 MCP 工具；AGY 原生工具、其他 MCP 与敏感操作沿用宿主审批。');
    console.log('绝不写入 command(*) / read_file(*) / read_url(*) / mcp(*) 等宽泛规则；dsh_exec 等执行工具保持审批。');
    console.log('--skip-permissions / --skip-sync 可完全跳过权限写入；--revert-permissions 可回滚记录过的改动。');
    if (opts.applyPerms) console.log('· --apply-perms 为兼容参数：精确同步已是默认行为，不再写宽权限模板。');
  }
  return opts.uninstall ? uninstall(opts) : install(opts);
}

/** 仅当本文件被当作脚本直接执行时才跑 main()；被单测 import 时保持零副作用。 */
function isDirectRun() {
  const entry = process.argv[1];
  if (!entry) return false;
  const candidates = [];
  try {
    candidates.push(pathToFileURL(entry).href);
  } catch {
    /* 非法入口路径：当作不是直接执行 */
  }
  try {
    candidates.push(pathToFileURL(realpathSync(entry)).href);
  } catch {
    /* 入口不存在（极少见）：只依赖第一候选 */
  }
  return candidates.includes(import.meta.url);
}

if (isDirectRun()) process.exitCode = await main();
