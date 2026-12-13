#!/usr/bin/env node
/**
 * 合并 / 回滚本机 AGY 全局权限（写前备份 + 写后校验 + 安装记录）。
 *
 * 用法：
 *   node scripts/apply-global-permissions.mjs --acknowledge # 显式合并（写前备份，并记录本次新增）
 *   node scripts/apply-global-permissions.mjs --dry-run    # 只预览：零落盘、不备份、不写记录
 *   node scripts/apply-global-permissions.mjs --revert     # 只回滚安装记录里的「本次新增」
 *   node scripts/apply-global-permissions.mjs --abort-if-running
 *
 * 目标：
 *   1) ~/.gemini/config/config.json
 *        userSettings.globalPermissionGrants.allow   ← snippet.allow（去重合并）
 *        userSettings.globalPermissionGrants.deny    ← snippet.deny（仅当该数组已存在时合并，不凭空造字段）
 *        userSettings.nonWorkspaceFileAccessPolicy   ← 缺失时才设为 AGENT_SETTING_POLICY_ALLOW
 *   2) ~/.gemini/antigravity-cli/settings.json（存在才处理）
 *        permissions.allow / permissions.deny         ← 同样去重合并
 *
 * 安装记录：<agyHome>/dsh-agy-bridge/permissions-ledger.json
 *   - 只记录「本次新增」的 allow/deny、补写的字段、新建的空容器；
 *   - --revert 只撤销记录里的新增：存量条目、用户后来编辑的条目、deny 安全规则都不动；
 *   - 冲突（结构被改成非数组、字段被用户改过）一律不覆盖，只提示，并保留记录以便重试。
 *
 * 安全：写前同目录备份 <name>.bak-YYYYMMDD-HHMMSS；写后重读校验 JSON，失败自动回滚。
 * 幂等：重复运行不会重复追加条目；无改动时不重写记录、不产生备份。
 *
 * 注意：Windows 权限路径必须剥盘符（C:/Users/<username>/... → /Users/<username>/...），
 * 带盘符的规则会被 AGY 静默忽略，脚本会对未归一化的条目给出警告。
 */
import { randomUUID } from 'node:crypto';
import { constants, renameSync, lstatSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const SNIPPET_FILE = join(REPO_ROOT, 'snippets', 'agy-global-permissions.snippet.json');
const HOME = homedir();
// AGY 配置根目录可用 DSH_BRIDGE_AGY_HOME 覆盖（默认 ~/.gemini），供安装器与沙箱单测隔离；
// 权限模板里的 ${AGY_HOME} 仍按真实 home 归一化，避免把沙箱临时路径写进长期规则。
const AGY_ROOT = process.env.DSH_BRIDGE_AGY_HOME ? resolve(process.env.DSH_BRIDGE_AGY_HOME) : join(HOME, '.gemini');
const CONFIG_FILE = join(AGY_ROOT, 'config', 'config.json');
const CLI_SETTINGS_FILE = join(AGY_ROOT, 'antigravity-cli', 'settings.json');
/** 安装记录：只存「本工具新增了什么」，回滚据此只撤销自己的改动。 */
const LEDGER_FILE = join(AGY_ROOT, 'dsh-agy-bridge', 'permissions-ledger.json');
const POLICY_ALLOW = 'AGENT_SETTING_POLICY_ALLOW';
const LEDGER_SCHEMA = 1;

const KNOWN_FLAGS = new Set(['--acknowledge', '--dry-run', '--abort-if-running', '--keep-raw-paths', '--revert', '--help', '-h']);
const flags = new Set(process.argv.slice(2));
const dryRun = flags.has('--dry-run');
const abortIfRunning = flags.has('--abort-if-running');

const revertMode = flags.has('--revert');

function printUsage() {
  console.log(`用法: node scripts/apply-global-permissions.mjs [--dry-run] [--revert] [--abort-if-running]

  --dry-run           只打印将做的变更，不备份、不写入、不记录（零落盘）
  --revert            只回滚安装记录里的「本次新增」；存量、用户后续编辑、deny 安全规则保留
  --abort-if-running  检测到 Antigravity.exe 进程时中止（默认只警告并继续）
  --keep-raw-paths    兼容参数，始终保留存量规则原文
  --acknowledge       必须显式确认才会合并全局权限
  --help, -h          显示本帮助
`);
}

function pathKey(value) {
  const posix = String(value).replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? posix.toLowerCase() : posix;
}

function toAgyHomePath(home) {
  // C:\Users\<username> → /Users/<username>（剥盘符 + 反斜杠转 /），与 AGY 权限匹配口径一致。
  return String(home || '').replace(/^[A-Za-z]:/, '').replace(/\\/g, '/');
}

const AGY_HOME = toAgyHomePath(HOME);

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function mergeUnique(existing, additions) {
  const list = Array.isArray(existing) ? existing.map(String) : [];
  const seen = new Set(list);
  const added = [];
  for (const item of additions) {
    const value = String(item);
    if (!seen.has(value)) {
      seen.add(value);
      list.push(value);
      added.push(value);
    }
  }
  return { list, added };
}

function loadSnippet() {
  if (!existsSync(SNIPPET_FILE)) {
    throw new Error(`找不到权限模板：${SNIPPET_FILE}`);
  }
  let data;
  try {
    data = JSON.parse(readFileSync(SNIPPET_FILE, 'utf8'));
  } catch (err) {
    throw new Error(`权限模板不是合法 JSON：${err.message}`);
  }
  // 模板占位符 → 本机实际值（${AGY_HOME} 已剥盘符），换机器无需手改 snippet。
  const expand = (value) => String(value).replaceAll('${AGY_HOME}', AGY_HOME);
  const allow = Array.isArray(data.allow) ? data.allow.map(expand) : [];
  const deny = Array.isArray(data.deny) ? data.deny.map(expand) : [];
  if (!allow.length) throw new Error('权限模板缺少 allow 数组（或为空）');
  return { data, allow, deny };
}

function nonNormalizedRules(entries) {
  const problems = [];
  for (const rule of entries) {
    const m = /^([a-z_]+)\((.*)\)$/i.exec(rule);
    if (!m) continue;
    const target = m[2];
    if (target === '*') continue;
    if (/^[A-Za-z]:/.test(target)) {
      problems.push(`${rule}（带盘符：AGY 会剥离盘符，写成 C:/... 会静默失效）`);
    } else if (target.includes('\\')) {
      problems.push(`${rule}（含反斜杠：AGY 会转成 /，规则可能失效）`);
    }
  }
  return problems;
}

function detectAntigravity() {
  if (process.platform !== 'win32') return { supported: false, running: false };
  const res = spawnSync('tasklist', ['/FI', 'IMAGENAME eq Antigravity.exe', '/NH'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  if (res.error || res.status !== 0) {
    return { supported: true, running: false, error: res.error ? res.error.message : `tasklist exit ${res.status}` };
  }
  const out = String(res.stdout || '');
  return { supported: true, running: /Antigravity\.exe/i.test(out) };
}

/* ------------------------------------------------------------------ 安装记录 */

function emptyLedger() {
  return { schema: LEDGER_SCHEMA, entries: [] };
}

function readLedger() {
  if (!existsSync(LEDGER_FILE)) return emptyLedger();
  const ledger = JSON.parse(readFileSync(LEDGER_FILE, 'utf8'));
  if (ledger.schema !== LEDGER_SCHEMA || !Array.isArray(ledger.entries)) throw Error('安装记录格式错误');
  const seen = new Set();
  for (const e of ledger.entries) {
    const desktop = e.file === CONFIG_FILE;
    if ((!desktop && e.file !== CLI_SETTINGS_FILE) || seen.has(e.file) ||
        !Array.isArray(e.allowAdded) || !e.allowAdded.every(x => typeof x === 'string') ||
        !Array.isArray(e.createdFields) || !e.createdFields.every(x => desktop &&
          x.path === 'userSettings.nonWorkspaceFileAccessPolicy' && x.value === POLICY_ALLOW) ||
        !Array.isArray(e.createdContainers) || !e.createdContainers.every(x =>
          x === (desktop ? 'userSettings.globalPermissionGrants' : 'permissions'))) {
      throw Error('非法安装记录，拒绝修改');
    }
    seen.add(e.file);
  }
  return ledger;
}

function writeLedger({ entries }) {
  mkdirSync(dirname(LEDGER_FILE), { recursive: true });
  const tmp = LEDGER_FILE + '.' + randomUUID();
  try {
    writeFileSync(tmp, JSON.stringify({ schema: LEDGER_SCHEMA, entries }, null, 2), { flag: 'wx', mode: 0o600 });
    renameSync(tmp, LEDGER_FILE);
  } finally { rmSync(tmp, { force: true }); }
}

function validateConfig(file, data) {
  const obj = x => x && typeof x === 'object' && !Array.isArray(x);
  const desktop = file === CONFIG_FILE;
  const grants = desktop ? data?.userSettings?.globalPermissionGrants : data?.permissions;
  if (!lstatSync(file).isFile() || !obj(data) ||
      (desktop && data.userSettings !== undefined && !obj(data.userSettings)) ||
      (grants !== undefined && !obj(grants)) ||
      ['allow', 'deny'].some(k => grants?.[k] !== undefined &&
        (!Array.isArray(grants[k]) || grants[k].some(r => typeof r !== 'string')))) {
    throw Error('配置结构冲突，拒绝改写 ' + file);
  }
}

function unionList(existing, additions) {
  const list = Array.isArray(existing) ? existing.map(String) : [];
  const seen = new Set(list);
  let changed = false;
  for (const item of additions) {
    const value = String(item);
    if (!seen.has(value)) {
      seen.add(value);
      list.push(value);
      changed = true;
    }
  }
  return { list, changed };
}

/** 把本次新增并入记录；返回是否新增了记录内容（没有新增就不重写文件）。 */
function upsertEntry(ledger, { file, allowAdded = [], denyAdded = [], createdFields = [], createdContainers = [] }) {
  let entry = ledger.entries.find((item) => pathKey(item.file) === pathKey(file));
  let changed = false;
  if (!entry) {
    entry = { file, allowAdded: [], denyAdded: [], createdFields: [], createdContainers: [] };
    ledger.entries.push(entry);
    changed = true;
  }
  for (const key of ['allowAdded', 'denyAdded', 'createdContainers']) {
    const merged = unionList(entry[key], key === 'allowAdded' ? allowAdded : key === 'denyAdded' ? denyAdded : createdContainers);
    if (merged.changed || !Array.isArray(entry[key])) {
      entry[key] = merged.list;
      changed = true;
    }
  }
  const known = new Map((Array.isArray(entry.createdFields) ? entry.createdFields : []).map((item) => [item.path, item]));
  for (const field of createdFields) {
    if (!known.has(field.path)) {
      known.set(field.path, field);
      changed = true;
    }
  }
  entry.createdFields = [...known.values()];
  return changed;
}

function getPath(root, path) {
  return String(path)
    .split('.')
    .reduce((node, key) => (node && typeof node === 'object' ? node[key] : undefined), root);
}

function parentAt(root, path) {
  const keys = String(path).split('.');
  const parent = keys.slice(0, -1).reduce((node, key) => (node && typeof node === 'object' ? node[key] : undefined), root);
  return { parent, key: keys[keys.length - 1] };
}

function setPath(root, path, value) {
  const { parent, key } = parentAt(root, path);
  if (parent && typeof parent === 'object') parent[key] = value;
}

function deletePath(root, path) {
  const { parent, key } = parentAt(root, path);
  if (parent && typeof parent === 'object') delete parent[key];
}

/* ------------------------------------------------------------ 合并计划 */

function planHostConfig(data, allow, deny) {
  const additions = [];
  const notes = [];
  const allowAdded = [];
  const denyAdded = [];
  const createdFields = [];
  const createdContainers = [];

  const hadUserSettings =
    data.userSettings && typeof data.userSettings === 'object' && !Array.isArray(data.userSettings);
  const hadGrants =
    hadUserSettings &&
    data.userSettings.globalPermissionGrants &&
    typeof data.userSettings.globalPermissionGrants === 'object' &&
    !Array.isArray(data.userSettings.globalPermissionGrants);

  if (!hadUserSettings) data.userSettings = {};
  const userSettings = data.userSettings;
  if (!hadGrants) userSettings.globalPermissionGrants = {};
  const grants = userSettings.globalPermissionGrants;
  if (!hadGrants) createdContainers.push('userSettings.globalPermissionGrants');

  const allowMerge = mergeUnique(grants.allow, allow);
  if (allowMerge.added.length) {
    grants.allow = allowMerge.list;
    allowAdded.push(...allowMerge.added);
    additions.push(...allowMerge.added.map((rule) => `globalPermissionGrants.allow ← ${rule}`));
  }

  if (Array.isArray(grants.deny)) {
    const denyMerge = mergeUnique(grants.deny, deny);
    if (denyMerge.added.length) {
      grants.deny = denyMerge.list;
      denyAdded.push(...denyMerge.added);
      additions.push(...denyMerge.added.map((rule) => `globalPermissionGrants.deny ← ${rule}`));
    }
  } else if (deny.length) {
    notes.push('globalPermissionGrants.deny 不存在：按既有 schema 只合并 allow；桌面端 deny 请按 snippet 在 Settings 手动填入（不凭空创建字段）。');
  }

  if (!Object.prototype.hasOwnProperty.call(userSettings, 'nonWorkspaceFileAccessPolicy')) {
    userSettings.nonWorkspaceFileAccessPolicy = POLICY_ALLOW;
    additions.push(`nonWorkspaceFileAccessPolicy ← ${POLICY_ALLOW}（原缺失）`);
    createdFields.push({ path: 'userSettings.nonWorkspaceFileAccessPolicy', value: POLICY_ALLOW });
  } else if (userSettings.nonWorkspaceFileAccessPolicy !== POLICY_ALLOW) {
    notes.push(`nonWorkspaceFileAccessPolicy 已是 ${userSettings.nonWorkspaceFileAccessPolicy}，保留不动。`);
  }

  return { additions, notes, allowAdded, denyAdded, createdFields, createdContainers };
}

function planCliSettings(data, allow, deny) {
  const additions = [];
  const notes = [];
  const allowAdded = [];
  const denyAdded = [];
  const createdContainers = [];

  const hadPermissions = data.permissions && typeof data.permissions === 'object' && !Array.isArray(data.permissions);
  if (!hadPermissions) data.permissions = {};
  if (!hadPermissions) createdContainers.push('permissions');
  const permissions = data.permissions;

  const allowMerge = mergeUnique(permissions.allow, allow);
  if (allowMerge.added.length) {
    permissions.allow = allowMerge.list;
    allowAdded.push(...allowMerge.added);
    additions.push(...allowMerge.added.map((rule) => `permissions.allow ← ${rule}`));
  }
  const denyMerge = mergeUnique(permissions.deny, deny);
  if (denyMerge.added.length) {
    permissions.deny = denyMerge.list;
    denyAdded.push(...denyMerge.added);
    additions.push(...denyMerge.added.map((rule) => `permissions.deny ← ${rule}`));
  }

  if (!additions.length) notes.push('allow/deny 均已包含模板条目（幂等）。');
  return { additions, notes, allowAdded, denyAdded, createdFields: [], createdContainers };
}

/** 宽权限说明：让「显式 --apply-perms」的人清楚自己放行了什么。 */
const WIDE_RULES = [
  [/^command\(\*\)$/i, '执行任意本机命令'],
  [/^read_file\(\*\)$/i, '读取任意文件'],
  [/^write_file\(\*\)$/i, '写入任意文件'],
  [/^read_url\(\*\)$/i, '读取任意 URL'],
  [/^mcp\(/i, '放行对应 MCP 工具'],
];

function describeRule(rule) {
  for (const [pattern, text] of WIDE_RULES) {
    if (pattern.test(rule)) return text;
  }
  return '普通放行规则';
}

function printPermissionPlan(allow) {
  console.log('\n[宽权限] 本次将合并到 AGY 全局权限（只新增，不改存量）');
  for (const rule of allow) console.log(`  + ${rule.padEnd(32)} ← ${describeRule(rule)}`);
  console.log('涉及文件：');
  console.log(`  - ${CONFIG_FILE}`);
  console.log(`  - ${CLI_SETTINGS_FILE}（不存在则跳过）`);
  console.log(`写前备份：<文件>.bak-YYYYMMDD-HHMMSS`);
  console.log(`安装记录：${LEDGER_FILE}（--revert 只回滚这里记录的新增）`);
}

/* ------------------------------------------------------------ 写入执行 */

function applyFile(label, file, planner, missingHint) {
  if (!existsSync(file)) {
    console.log(`- ${label}: 文件不存在，跳过（${file}）`);
    if (missingHint) console.log(`  ${missingHint}`);
    return { skipped: true, plan: null };
  }

  let data;
  try {
    data = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    console.error(`✗ ${label}: ${file} 不是合法 JSON，拒绝改写：${err.message}`);
    process.exitCode = 1;
    return { ok: false, plan: null };
  }

  validateConfig(file, data);
  const plan = planner(data);
  for (const note of plan.notes) console.log(`  ! ${note}`);

  if (!plan.additions.length) {
    console.log(`- ${label}: 已是最新（幂等，无改动）`);
    return { ok: true, changed: false, plan };
  }

  console.log(`\n[${label}] ${file}`);
  for (const line of plan.additions) console.log(`  + ${line}`);

  if (dryRun) {
    console.log(`  (dry-run) 未写入；实际运行会先备份为 ${file}.bak-<YYYYMMDD-HHMMSS> 再写入`);
    return { ok: true, changed: true, dryRun: true, plan };
  }

  const backup = `${file}.bak-${stamp()}-${randomUUID()}`;
  copyFileSync(file, backup, constants.COPYFILE_EXCL);
  console.log(`  备份 → ${backup}`);

  try {
    writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    JSON.parse(readFileSync(file, 'utf8'));
    console.log(`  已写入并复验 JSON 可解析（${statSync(file).size} bytes）`);
  } catch (err) {
    copyFileSync(backup, file);
    console.error(`  ✗ 写入或复验失败，已从备份回滚：${err.message}`);
    process.exitCode = 1;
    return { ok: false, plan };
  }
  return { ok: true, changed: true, plan, backup };
}

/* ------------------------------------------------------------ 回滚执行 */

function revertDescriptor(file) {
  if (pathKey(file) === pathKey(CONFIG_FILE)) {
    return { label: '桌面端 config.json', allowPath: 'userSettings.globalPermissionGrants.allow' };
  }
  if (pathKey(file) === pathKey(CLI_SETTINGS_FILE)) {
    return { label: 'CLI settings.json', allowPath: 'permissions.allow' };
  }
  // 记录来自别的 home / 路径形态变化时按文件名兜底。
  throw Error('非法配置路径');
}

function revertFile(entry) {
  const file = entry.file;
  const { label, allowPath } = revertDescriptor(file);
  if (!existsSync(file)) {
    console.log(`- ${label}: 文件不存在，无需回滚（${file}）`);
    return { status: 'absent', keepEntry: false };
  }

  let data;
  try {
    data = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    console.error(`✗ ${label}: ${file} 不是合法 JSON；冲突不覆盖，保留安装记录。${err.message}`);
    return { status: 'conflict', keepEntry: true, hard: true };
  }

  validateConfig(file, data);
  const changes = [];
  const warnings = [];
  let conflict = false;

  const rules = (Array.isArray(entry.allowAdded) ? entry.allowAdded : []).map(String);
  const current = getPath(data, allowPath);
  if (current === undefined) {
    if (rules.length) warnings.push(`${allowPath} 已不存在：视为用户后来删除，保留现状`);
  } else if (!Array.isArray(current)) {
    warnings.push(`${allowPath} 已不是数组：冲突不覆盖，保留现状`);
    conflict = true;
  } else if (rules.length) {
    const owned = new Set(rules.map((rule) => ruleKey(rule)));
    const present = current.map((rule) => String(rule));
    const remaining = present.filter((rule) => !owned.has(ruleKey(rule)));
    const removed = present.filter((rule) => owned.has(ruleKey(rule)));
    const gone = rules.filter((rule) => !present.some((item) => ruleKey(item) === ruleKey(rule)));
    if (gone.length) warnings.push(`${allowPath} 中 ${gone.length} 条本次新增已提前不存在（用户已删），跳过`);
    if (removed.length) {
      setPath(data, allowPath, remaining);
      changes.push(`${allowPath} 撤销本次新增 ${removed.length} 条：${removed.join(', ')}`);
    }
  }

  for (const field of Array.isArray(entry.createdFields) ? entry.createdFields : []) {
    if (!field || typeof field.path !== 'string') continue;
    const value = getPath(data, field.path);
    if (value === undefined) continue;
    if (value === field.value) {
      deletePath(data, field.path);
      changes.push(`${field.path} 移除本安装补的默认值 ${field.value}`);
    } else {
      warnings.push(`${field.path} 已被改为 ${value}（用户后来编辑）：冲突不覆盖，保留`);
      conflict = true;
    }
  }

  for (const container of Array.isArray(entry.createdContainers) ? entry.createdContainers : []) {
    const value = getPath(data, container);
    if (value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 0) {
      deletePath(data, container);
      changes.push(`${container} 移除本安装创建的空容器`);
    }
  }

  if (Array.isArray(entry.denyAdded) && entry.denyAdded.length) {
    warnings.push(`deny 安全规则保留 ${entry.denyAdded.length} 条（安全底线，不随回滚删除）`);
  }

  for (const line of warnings) console.log(`  ! ${line}`);

  if (!changes.length) {
    console.log(`- ${label}: 无需回滚`);
    return { status: conflict ? 'conflict' : 'noop', keepEntry: conflict };
  }

  console.log(`\n[${label}] ${file}`);
  for (const line of changes) console.log(`  - ${line}`);

  if (dryRun) {
    console.log(`  (dry-run) 未写入；实际运行会先备份为 ${file}.bak-<YYYYMMDD-HHMMSS> 再写入`);
    return { status: 'would-change', keepEntry: true };
  }

  const backup = `${file}.bak-${stamp()}-${randomUUID()}`;
  copyFileSync(file, backup, constants.COPYFILE_EXCL);
  try {
    writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    JSON.parse(readFileSync(file, 'utf8'));
    console.log(`  备份 → ${backup}`);
    console.log(`  ✓ 已回滚并复验 JSON 可解析（${statSync(file).size} bytes）`);
  } catch (err) {
    copyFileSync(backup, file);
    console.error(`  ✗ 写入或复验失败，已从备份回滚：${err.message}`);
    return { status: 'error', keepEntry: true, hard: true };
  }
  return { status: 'changed', keepEntry: conflict };
}

function ruleKey(rule) {
  return String(rule);
}

function revertMain() {
  console.log(`${dryRun ? '[dry-run] ' : ''}AGY 全局权限回滚（只撤销本工具记录过的新增）`);
  console.log(`记录文件: ${LEDGER_FILE}`);

  const ledger = readLedger();
  if (!ledger.entries.length) {
    console.log('- 没有安装记录（或记录为空）：不改动任何全局权限');
    return 0;
  }

  let exitCode = 0;
  const survivors = [];
  for (const entry of ledger.entries) {
    const result = revertFile(entry);
    if (result.hard || result.status === 'conflict') exitCode = 1;
    if (result.keepEntry) survivors.push(entry);
  }

  if (dryRun) {
    console.log('\n(dry-run) 未写入任何文件，也未删除安装记录。');
    return exitCode;
  }

  if (survivors.length) {
    writeLedger({ entries: survivors });
    console.log(`\n! 保留 ${survivors.length} 处未回滚条目（冲突或失败），安装记录已更新，修正后可重试 --revert。`);
  } else {
    rmSync(LEDGER_FILE, { force: true });
    console.log('\n✓ 本次新增已全部回滚，安装记录已清空。');
  }
  return exitCode;
}

/* ------------------------------------------------------------ 主流程 */

function applyMain() {
  console.log(`${dryRun ? '[dry-run] ' : ''}AGY 全局权限合并`);
  console.log(`home: ${HOME} → AGY 归一化 home: ${AGY_HOME}`);

  const { data: snippet, allow, deny } = loadSnippet();

  const snippetHome = String(snippet._home || '').replaceAll('${AGY_HOME}', AGY_HOME);
  if (snippetHome && snippetHome !== AGY_HOME) {
    console.warn(`! snippet._home=${snippetHome} 与本机 ${AGY_HOME} 不一致：路径规则可能不生效，请先改 snippets/agy-global-permissions.snippet.json。`);
  }
  const badRules = [...nonNormalizedRules(allow), ...nonNormalizedRules(deny)];
  for (const rule of badRules) console.warn(`! 路径未归一化：${rule}`);

  const proc = detectAntigravity();
  if (!proc.supported) {
    console.log('- 进程检测：非 Windows 平台，跳过');
  } else if (proc.error) {
    console.log(`- 进程检测不可用（${proc.error}），按未运行处理`);
  } else if (proc.running) {
    if (abortIfRunning) {
      console.error('✗ 检测到 Antigravity.exe 正在运行，--abort-if-running 要求中止。请完全退出 AGY 后重试。');
      return 2;
    }
    console.warn('! 检测到 Antigravity.exe 正在运行：继续写入，配置将在下次启动/重载后生效。');
  } else {
    console.log('- 未检测到 Antigravity.exe');
  }

  printPermissionPlan(allow);

  const ledger = readLedger();
  const backups = [];
  try {
    for (const [label, file, planner] of [
      ['桌面端 config.json', CONFIG_FILE, planHostConfig],
      ['CLI settings.json', CLI_SETTINGS_FILE, planCliSettings],
    ]) {
      const result = applyFile(label, file, data => planner(data, allow, deny));
      if (result.ok === false) throw Error('权限配置写入失败');
      if (result.backup) {
        backups.push([file, result.backup]);
        upsertEntry(ledger, { file, ...result.plan });
      }
    }
    if (backups.length) writeLedger(ledger);
  } catch (err) {
    for (const [file, backup] of backups) copyFileSync(backup, file);
    throw err;
  }
  console.log(`\n完成${dryRun ? '（dry-run，未写入任何文件）' : ''}。`);
  return process.exitCode || 0;
}

function main() {
  if (!revertMode && !dryRun && !flags.has('--acknowledge')) throw Error('合并全局权限需 --acknowledge');
  return revertMode ? revertMain() : applyMain();
}

if (flags.has('--help') || flags.has('-h')) {
  printUsage();
  process.exit(0);
}
const unknownFlags = [...flags].filter((flag) => !KNOWN_FLAGS.has(flag));
if (unknownFlags.length) {
  console.error(`未知参数：${unknownFlags.join(', ')}`);
  printUsage();
  process.exit(1);
}

try {
  const code = main();
  if (typeof code === 'number') process.exitCode = code;
} catch (err) {
  console.error(`✗ ${err.message}`);
  process.exit(1);
}
