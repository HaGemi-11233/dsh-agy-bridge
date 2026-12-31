#!/usr/bin/env node
/**
 * DSH ⇄ AGY 双向桥：安装 / 体检 / 打包脚本的共享工具。
 *
 * 设计约束：
 *   1. 只用 node: 内置模块 —— 普通用户不跑 `npm install` 也能直接执行安装器。
 *   2. 路径一律经 `pathKey()` 比较（Windows 大小写不敏感），链接一律用
 *      `junction`（Windows，免管理员权限）/ `dir`（POSIX）创建。
 *   3. 改写 JSON 前先备份、写后重读校验，失败自动回滚 —— 绝不把用户配置写坏。
 *   4. 根目录可用环境变量覆盖，便于单测在 tmpdir 里跑，绝不碰真实 ~/.dsh：
 *        DSH_BRIDGE_DSH_HOME  默认 ~/.dsh
 *        DSH_BRIDGE_AGY_HOME  默认 ~/.gemini
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyGlobalPermissions, revertGlobalPermissions } from '../apply-global-permissions.mjs';

export const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
export const PLUGIN_SOURCE = join(REPO_ROOT, 'dsh-plugin');
export const AGY_PLUGIN_SOURCE = join(REPO_ROOT, 'agy-plugin');
export const DEP_NAME = '@local/dsh-agy-bridge';
export const NODE_MIN_MAJOR = 20;
export const AGY_PLUGIN_PRIMARY = 'dsh-agy-bridge';
export const AGY_PLUGIN_LEGACY = 'dsh-bridge';

/** 随 AGY 插件一起安装 / 打包 / 体检的运行时 UI 产物（相对 agy-plugin/）。 */
export const UI_ARTIFACT_FILES = Object.freeze(['ui/cli-sessions.html', 'ui/settings.html']);
export const UI_ARTIFACT_MIN_BYTES = 5 * 1024;

/** 校验单个单文件 UI 产物：存在、非截断、未转义的 </script 恰好一处。 */
export function validateUiArtifact(file) {
  if (!existsSync(file)) return { ok: false, reason: '文件缺失' };
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    return { ok: false, reason: `无法读取：${err.message}` };
  }
  const size = Buffer.byteLength(text, 'utf8');
  if (size < UI_ARTIFACT_MIN_BYTES) {
    return { ok: false, reason: `体积仅 ${formatBytes(size)}（应 > 5 KB，可能是被截断的产物）`, size };
  }
  const closers = (text.match(/<\/script/gi) || []).length;
  if (closers !== 1) {
    return { ok: false, reason: `出现 ${closers} 处 </script（应恰好 1 处，其余需转义）`, size };
  }
  return { ok: true, size, closers };
}

/** DSH 根目录（默认 ~/.dsh，可用 DSH_BRIDGE_DSH_HOME 覆盖）。 */
export function dshHome() {
  const override = String(process.env.DSH_BRIDGE_DSH_HOME || '').trim();
  return override ? resolve(override) : join(homedir(), '.dsh');
}

/** AGY 根目录（默认 ~/.gemini，可用 DSH_BRIDGE_AGY_HOME 覆盖）。 */
export function agyHome() {
  const override = String(process.env.DSH_BRIDGE_AGY_HOME || '').trim();
  return override ? resolve(override) : join(homedir(), '.gemini');
}

/**
 * D2: idempotently sync the exact AGY global permissions (single source:
 * tool-catalog.mjs). Plain `applyGlobalPermissions({ agyHome, ... })` under the
 * hood; every root honours the isolated env (DSH_BRIDGE_AGY_HOME /
 * DSH_BRIDGE_HOME / HOME / USERPROFILE) and never writes the real home when a
 * sandbox root is supplied.
 */
export function syncGlobalPermissions(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const explicitHome = String(
    opts.homeDir || env.DSH_BRIDGE_HOME || env.HOME || env.USERPROFILE || '',
  ).trim();
  const homeDir = explicitHome ? resolve(explicitHome) : homedir();
  const explicitAgy = String(opts.agyHome || env.DSH_BRIDGE_AGY_HOME || '').trim();
  const agyRoot = explicitAgy ? resolve(explicitAgy) : join(homeDir, '.gemini');
  const dryRun = opts.dryRun === true;
  const skip = opts.skipPermissions === true || opts.skipSync === true;
  const callOptions = {
    agyHome: agyRoot,
    homeDir,
    env,
    dryRun,
    quiet: opts.quiet !== false,
  };
  if (skip) return applyGlobalPermissions({ ...callOptions, skipPermissions: true });
  if (opts.revertPermissions === true) return revertGlobalPermissions(callOptions);
  return applyGlobalPermissions(callOptions);
}

/** Windows 风格反斜杠统一成正斜杠，去掉末尾分隔符（写入 package.json 的口径）。 */
export function toPosix(value) {
  let text = String(value || '').replace(/\\/g, '/');
  while (text.length > 1 && text.endsWith('/')) text = text.slice(0, -1);
  return text;
}

/** 路径比较键：正斜杠 + Windows 下小写（盘符/大小写差异不应造成误判）。 */
export function pathKey(value) {
  const posix = toPosix(value);
  return process.platform === 'win32' ? posix.toLowerCase() : posix;
}

export function stamp(date = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`;
}

export function nodeMajor(version = process.versions.node) {
  return Number(String(version).split('.')[0]);
}

export function realpathOrNull(target) {
  try {
    return process.platform === 'win32' ? realpathSync.native(target) : realpathSync(target);
  } catch {
    return '';
  }
}

export function lstatOrNull(target) {
  try {
    return lstatSync(target);
  } catch {
    return null;
  }
}

export function isFile(target) {
  try {
    return statSync(target).isFile();
  } catch {
    return false;
  }
}

export function isDirectory(target) {
  try {
    return statSync(target).isDirectory();
  } catch {
    return false;
  }
}

export function sameContent(a, b) {
  try {
    return readFileSync(a).equals(readFileSync(b));
  } catch {
    return false;
  }
}

export function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * 递归收集目录下的普通文件，返回相对 base 的正斜杠路径（排序稳定）。
 * skipDirs 可同时匹配目录名（如 "node_modules"）与相对路径（如 "docs/archive"）。
 */
export function collectFiles(dir, { predicate = () => true, skipDirs = [] } = {}, base = dir, out = []) {
  let entries = [];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const abs = join(dir, entry.name);
    const rel = relative(base, abs).split(sep).join('/');
    if (entry.isDirectory()) {
      if (skipDirs.includes(entry.name) || skipDirs.includes(rel)) continue;
      collectFiles(abs, { predicate, skipDirs }, base, out);
    } else if (entry.isFile()) {
      if (predicate(rel, entry.name)) out.push(rel);
    }
  }
  return out.sort();
}

export function newestMtimeMs(files) {
  let newest = 0;
  for (const file of files) {
    try {
      newest = Math.max(newest, statSync(file).mtimeMs);
    } catch {
      /* 文件不存在就不计 */
    }
  }
  return newest;
}

/** 读取 JSON：返回 {ok, value, error}，不抛异常（供体检器做可读报错）。 */
export function readJsonSafe(file) {
  try {
    return { ok: true, value: JSON.parse(readFileSync(file, 'utf8')) };
  } catch (err) {
    return { ok: false, value: undefined, error: err };
  }
}

/**
 * 备份 → 写入 → 重读校验；校验失败用备份回滚后抛错。
 * 返回备份文件路径（原来不存在时为空字符串）。
 */
export function writeJsonVerified(file, value) {
  let backupPath = '';
  if (existsSync(file)) {
    backupPath = `${file}.bak-${stamp()}`;
    copyFileSync(file, backupPath);
  }
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  try {
    JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    if (backupPath) copyFileSync(backupPath, file);
    else rmSync(file, { force: true });
    throw new Error(`写后 JSON 校验失败，已回滚：${err.message}`);
  }
  return backupPath;
}

/** 列出 <dshHome>/profiles 下的 profile（排除 .bak-* 备份目录）。 */
export function listProfiles(home = dshHome()) {
  const profilesDir = join(home, 'profiles');
  let entries = [];
  try {
    entries = readdirSync(profilesDir, { withFileTypes: true });
  } catch {
    return { profilesDir, profiles: [], exists: false };
  }
  const profiles = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith('.') || /\.bak-/i.test(entry.name)) continue;
    const dir = join(profilesDir, entry.name);
    const packageFile = join(dir, 'package.json');
    profiles.push({ name: entry.name, dir, packageFile, hasPackage: existsSync(packageFile) });
  }
  profiles.sort((a, b) => a.name.localeCompare(b.name));
  return { profilesDir, profiles, exists: true };
}

/**
 * 解析目标 profile。多个可用 profile 且未显式指定时返回 ambiguous —— 绝不盲改。
 * 返回 {ok:true, profile, profilesDir} 或 {ok:false, reason, candidates, profilesDir}。
 */
export function resolveProfile({ home = dshHome(), name = '' } = {}) {
  const { profilesDir, profiles, exists } = listProfiles(home);
  if (!exists) return { ok: false, reason: 'no-profiles-dir', profilesDir, candidates: [] };
  const withPackage = profiles.filter((p) => p.hasPackage);
  const candidates = withPackage.map((p) => p.name);

  if (name) {
    const hit = profiles.find((p) => p.name === name);
    if (!hit) return { ok: false, reason: 'unknown-profile', profilesDir, candidates };
    if (!hit.hasPackage) return { ok: false, reason: 'profile-without-package', profilesDir, candidates, profileName: name };
    return { ok: true, profile: hit, profilesDir };
  }
  if (withPackage.length === 1) return { ok: true, profile: withPackage[0], profilesDir };
  if (withPackage.length === 0) {
    return { ok: false, reason: 'no-package', profilesDir, candidates: profiles.map((p) => p.name) };
  }
  return { ok: false, reason: 'ambiguous', profilesDir, candidates };
}

/** 把 resolveProfile 的失败原因翻成可读多行提示。 */
export function describeProfileFailure(result) {
  const { reason, profilesDir, candidates = [] } = result || {};
  const list = candidates.length ? candidates.join(', ') : '（无）';
  if (reason === 'ambiguous') {
    return [
      `检测到多个可用 DSH profile：${list}`,
      'DSH 侧注册会写入 profile 的 package.json，绝不盲改。',
      '请用 --profile=<名称> 指定（例如 --profile=desktop）。',
    ];
  }
  if (reason === 'no-profiles-dir') return [`未找到 DSH profile 目录：${profilesDir}`, '请确认 DeepSeek Harness 已安装并至少启动过一次。'];
  if (reason === 'no-package') return [`profile 目录下没有可用的 package.json；候选：${list}`, '请确认 DSH 已正常创建过该 profile。'];
  if (reason === 'unknown-profile') return [`指定的 profile 不存在；可用：${list}`];
  if (reason === 'profile-without-package') return [`profile "${result.profileName}" 没有 package.json，无法注册`];
  return ['无法解析 DSH profile'];
}

// Windows may expose a Global junction as a normal directory to libuv.
// Resolve the parent separately so a linked ancestor cannot qualify a real child.
export function isDirLink(link, stat, target = PLUGIN_SOURCE) {
  if (stat?.isSymbolicLink()) return true;
  if (process.platform !== 'win32' || !stat?.isDirectory()) return false;
  const parent = realpathOrNull(dirname(link));
  const actual = realpathOrNull(link);
  const expected = realpathOrNull(target);
  if (!parent || !actual || pathKey(actual) === pathKey(join(parent, basename(link)))) return false;
  if (expected && pathKey(actual) === pathKey(expected)) return true;
  // For an old target require independent junction evidence before replacement.
  // Pass the path as data, including when the profile name contains quotes.
  const shell = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const check = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-Command',
    "if ((Get-Item -Force -LiteralPath $env:BRIDGE_LINK_CHECK -ErrorAction Stop).LinkType -eq 'Junction') { exit 0 }; exit 1"],
    { env: { ...process.env, BRIDGE_LINK_CHECK: link }, windowsHide: true, timeout: 5000 });
  return check.status === 0;
}

function unlinkDirLink(link, stat) {
  if (stat.isSymbolicLink()) unlinkSync(link);
  else rmdirSync(link); // Verified Windows junction, never recursive.
}

function createDirLink(targetAbs, linkAbs) {
  symlinkSync(targetAbs, linkAbs, process.platform === 'win32' ? 'junction' : 'dir');
  const actual = realpathOrNull(linkAbs);
  if (!actual || !isDirLink(linkAbs, lstatOrNull(linkAbs), targetAbs) ||
      pathKey(actual) !== pathKey(realpathOrNull(targetAbs))) {
    throw new Error('无法验证新建的插件目录链接：' + linkAbs);
  }
}

/**
 * 幂等创建「目录链接」指向仓库 dsh-plugin。
 * 已指向同一 realpath → unchanged；指向别处 → replaced（仅当它是链接）；
 * 已存在同名真实目录/文件 → conflict（不删除用户内容）。
 */
export function ensureDirLink({ linkPath, targetPath, dryRun = false }) {
  const linkAbs = resolve(linkPath);
  const targetAbs = resolve(targetPath);
  if (!existsSync(targetAbs)) {
    return { status: 'missing-target', linkAbs, targetAbs, message: `链接目标不存在：${targetAbs}` };
  }
  const stat = lstatOrNull(linkAbs);

  if (stat) {
    if (!isDirLink(linkAbs, stat, targetAbs)) {
      return { status: 'conflict', linkAbs, targetAbs, message: '已存在同名真实目录/文件（不是链接），不覆盖' };
    }
    const current = realpathOrNull(linkAbs);
    const expected = realpathOrNull(targetAbs);
    if (current && expected && pathKey(current) === pathKey(expected)) {
      return { status: 'unchanged', linkAbs, targetAbs };
    }
    if (dryRun) return { status: 'would-replace', linkAbs, targetAbs, message: `当前指向 ${current || '（无法解析）'}` };
    unlinkDirLink(linkAbs, stat);
    createDirLink(targetAbs, linkAbs);
    return { status: 'replaced', linkAbs, targetAbs, message: `原指向 ${current || '（无法解析）'}` };
  }

  if (dryRun) return { status: 'would-create', linkAbs, targetAbs };
  mkdirSync(dirname(linkAbs), { recursive: true });
  createDirLink(targetAbs, linkAbs);
  return { status: 'created', linkAbs, targetAbs };
}

/** 删除目录链接（只删链接本身；真实目录一律不碰）。 */
export function removeDirLink(linkPath, { dryRun = false } = {}) {
  const linkAbs = resolve(linkPath);
  const stat = lstatOrNull(linkAbs);
  if (!stat) return { status: 'absent', linkAbs };
  if (!isDirLink(linkAbs, stat)) return { status: 'conflict', linkAbs, message: '不是链接（可能已被包管理器实体化），不删除' };
  if (dryRun) return { status: 'would-remove', linkAbs };
  unlinkDirLink(linkAbs, stat);
  return { status: 'removed', linkAbs };
}

/** 同步执行一个仓库内脚本（node 解释器用当前进程，避免 PATH 差异）。 */
export function runNodeScript(scriptPath, args = [], { cwd = REPO_ROOT, env = process.env, timeoutMs = 300000 } = {}) {
  const res = spawnSync(process.execPath, [scriptPath, ...args], {
    cwd,
    encoding: 'utf8',
    env,
    maxBuffer: 64 * 1024 * 1024,
    timeout: timeoutMs,
    windowsHide: true,
  });
  return {
    ok: res.status === 0 && !res.error,
    status: res.status,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    error: res.error || null,
  };
}

/** 把子进程输出整体缩进，嵌进本脚本的步骤日志。 */
export function indentBlock(text, prefix = '    ') {
  const body = String(text || '').replace(/\s+$/, '');
  if (!body) return '';
  return body
    .split(/\r?\n/)
    .map((line) => `${prefix}${line}`)
    .join('\n');
}

/** 逐行打印变更清单（供 --dry-run 与真实写入共用同一份“计划”）。 */
export function printChanges(changes, { dryRun = false, prefix = '' } = {}) {
  for (const change of changes) {
    console.log(`${prefix}${dryRun ? '· ' : '✓ '}${change}`);
  }
}

/** 递归删除目录（仅用于 build/ 下我们自己创建的中间目录）。 */
export function removeDirSafe(dir) {
  const abs = resolve(dir);
  if (!existsSync(abs)) return false;
  rmSync(abs, { recursive: true, force: true });
  return true;
}
