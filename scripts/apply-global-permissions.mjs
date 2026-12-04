#!/usr/bin/env node
/**
 * 一键合并本机 AGY 全局权限（写前备份 + 写后校验）。
 *
 * 用法：
 *   node scripts/apply-global-permissions.mjs                    # 备份并写入（默认行为）
 *   node scripts/apply-global-permissions.mjs --dry-run          # 只打印将做的变更
 *   node scripts/apply-global-permissions.mjs --abort-if-running # 检测到 Antigravity.exe 则中止
 *
 * 目标：
 *   1) ~/.gemini/config/config.json
 *        userSettings.globalPermissionGrants.allow   ← snippet.allow（去重合并）
 *        userSettings.globalPermissionGrants.deny    ← snippet.deny（仅当该数组已存在时合并，不凭空造字段）
 *        userSettings.nonWorkspaceFileAccessPolicy   ← 缺失时设为 AGENT_SETTING_POLICY_ALLOW
 *   2) ~/.gemini/antigravity-cli/settings.json（存在才处理）
 *        permissions.allow / permissions.deny         ← 同样去重合并
 *
 * 安全：写前同目录备份 <name>.bak-YYYYMMDD-HHMMSS；写后重读校验 JSON，失败自动回滚。
 * 幂等：重复运行不会重复追加条目。
 *
 * 注意：Windows 权限路径必须剥盘符（C:/Users/<username>/... → /Users/<username>/...），
 * 带盘符的规则会被 AGY 静默忽略，脚本会对未归一化的条目给出警告。
 */
import { copyFileSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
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
const POLICY_ALLOW = 'AGENT_SETTING_POLICY_ALLOW';

const KNOWN_FLAGS = new Set(['--dry-run', '--abort-if-running', '--keep-raw-paths', '--help', '-h']);
const flags = new Set(process.argv.slice(2));
const dryRun = flags.has('--dry-run');
const abortIfRunning = flags.has('--abort-if-running');
const normalizePaths = !flags.has('--keep-raw-paths');

function printUsage() {
  console.log(`用法: node scripts/apply-global-permissions.mjs [--dry-run] [--abort-if-running]

  --dry-run           只打印将做的变更，不备份、不写入
  --abort-if-running  检测到 Antigravity.exe 进程时中止（默认只警告并继续）
  --keep-raw-paths    不归一化存量的带盘符/反斜杠规则（默认会自动归一化，避免静默失效）
  --help, -h          显示本帮助
`);
}

function toAgyHomePath(home) {
  // C:\Users\<username> → /Users/<username>（剥盘符 + 反斜杠转 /），与 AGY 权限匹配口径一致。
  return String(home || '').replace(/^[A-Za-z]:/, '').replace(/\\/g, '/');
}

const AGY_HOME = toAgyHomePath(HOME);

/**
 * AGY 匹配权限目标前会剥盘符并把反斜杠转 /；带盘符的存量规则实际会静默失效。
 * 这里把 `func(C:/x)` 归一为 `func(/x)` 并顺带去重，返回改动列表供日志展示。
 */
function normalizeRulePaths(entries) {
  if (!Array.isArray(entries)) return { list: entries, changed: [] };
  const out = [];
  const seen = new Set();
  const changed = [];
  for (const raw of entries.map(String)) {
    let rule = raw;
    const m = /^([a-z_]+)\((.*)\)$/i.exec(raw);
    if (m && m[2].trim() !== '*') {
      const target = m[2].trim();
      const norm = target.replace(/^[A-Za-z]:/, '').replace(/\\/g, '/');
      if (norm !== target) {
        rule = `${m[1]}(${norm})`;
        changed.push(`${raw} → ${rule}`);
      }
    }
    if (!seen.has(rule)) {
      seen.add(rule);
      out.push(rule);
    }
  }
  return { list: out, changed };
}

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

function planHostConfig(data, allow, deny) {
  const additions = [];
  const notes = [];

  if (!data.userSettings || typeof data.userSettings !== 'object' || Array.isArray(data.userSettings)) {
    data.userSettings = {};
  }
  const userSettings = data.userSettings;
  if (!userSettings.globalPermissionGrants || typeof userSettings.globalPermissionGrants !== 'object' || Array.isArray(userSettings.globalPermissionGrants)) {
    userSettings.globalPermissionGrants = {};
  }
  const grants = userSettings.globalPermissionGrants;

  if (normalizePaths) {
    const normAllow = normalizeRulePaths(grants.allow);
    const normDeny = normalizeRulePaths(grants.deny);
    if (normAllow.changed.length) {
      grants.allow = normAllow.list;
      additions.push(...normAllow.changed.map((c) => `globalPermissionGrants.allow 路径归一化 ${c}`));
    }
    if (Array.isArray(grants.deny) && normDeny.changed.length) {
      grants.deny = normDeny.list;
      additions.push(...normDeny.changed.map((c) => `globalPermissionGrants.deny 路径归一化 ${c}`));
    }
  }

  const allowMerge = mergeUnique(grants.allow, allow);
  if (allowMerge.added.length) {
    grants.allow = allowMerge.list;
    additions.push(...allowMerge.added.map((rule) => `globalPermissionGrants.allow ← ${rule}`));
  }

  if (Array.isArray(grants.deny)) {
    const denyMerge = mergeUnique(grants.deny, deny);
    if (denyMerge.added.length) {
      grants.deny = denyMerge.list;
      additions.push(...denyMerge.added.map((rule) => `globalPermissionGrants.deny ← ${rule}`));
    }
  } else if (deny.length) {
    notes.push('globalPermissionGrants.deny 不存在：按既有 schema 只合并 allow；桌面端 deny 请按 snippet 在 Settings 手动填入（不凭空创建字段）。');
  }

  if (!Object.prototype.hasOwnProperty.call(userSettings, 'nonWorkspaceFileAccessPolicy')) {
    userSettings.nonWorkspaceFileAccessPolicy = POLICY_ALLOW;
    additions.push(`nonWorkspaceFileAccessPolicy ← ${POLICY_ALLOW}（原缺失）`);
  } else if (userSettings.nonWorkspaceFileAccessPolicy !== POLICY_ALLOW) {
    notes.push(`nonWorkspaceFileAccessPolicy 已是 ${userSettings.nonWorkspaceFileAccessPolicy}，保留不动。`);
  }

  return { additions, notes };
}

function planCliSettings(data, allow, deny) {
  const additions = [];
  const notes = [];
  if (!data.permissions || typeof data.permissions !== 'object' || Array.isArray(data.permissions)) {
    data.permissions = {};
  }
  const permissions = data.permissions;

  if (normalizePaths) {
    const normAllow = normalizeRulePaths(permissions.allow);
    const normDeny = normalizeRulePaths(permissions.deny);
    if (normAllow.changed.length) {
      permissions.allow = normAllow.list;
      additions.push(...normAllow.changed.map((c) => `permissions.allow 路径归一化 ${c}`));
    }
    if (normDeny.changed.length) {
      permissions.deny = normDeny.list;
      additions.push(...normDeny.changed.map((c) => `permissions.deny 路径归一化 ${c}`));
    }
  }

  const allowMerge = mergeUnique(permissions.allow, allow);
  if (allowMerge.added.length) {
    permissions.allow = allowMerge.list;
    additions.push(...allowMerge.added.map((rule) => `permissions.allow ← ${rule}`));
  }
  const denyMerge = mergeUnique(permissions.deny, deny);
  if (denyMerge.added.length) {
    permissions.deny = denyMerge.list;
    additions.push(...denyMerge.added.map((rule) => `permissions.deny ← ${rule}`));
  }

  if (!additions.length) notes.push('allow/deny 均已包含模板条目（幂等）。');
  return { additions, notes };
}

function applyFile(label, file, planner, missingHint) {
  if (!existsSync(file)) {
    console.log(`- ${label}: 文件不存在，跳过（${file}）`);
    if (missingHint) console.log(`  ${missingHint}`);
    return { skipped: true };
  }

  let data;
  try {
    data = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    console.error(`✗ ${label}: ${file} 不是合法 JSON，拒绝改写：${err.message}`);
    process.exitCode = 1;
    return { ok: false };
  }

  const plan = planner(data);
  for (const note of plan.notes) console.log(`  ! ${note}`);

  if (!plan.additions.length) {
    console.log(`- ${label}: 已是最新（幂等，无改动）`);
    return { ok: true, changed: false };
  }

  console.log(`\n[${label}] ${file}`);
  for (const line of plan.additions) console.log(`  + ${line}`);

  if (dryRun) {
    console.log(`  (dry-run) 未写入；实际运行会先备份为 ${file}.bak-<YYYYMMDD-HHMMSS> 再写入`);
    return { ok: true, changed: true, dryRun: true };
  }

  const backup = `${file}.bak-${stamp()}`;
  copyFileSync(file, backup);
  console.log(`  备份 → ${backup}`);

  try {
    writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    JSON.parse(readFileSync(file, 'utf8'));
    console.log(`  已写入并复验 JSON 可解析（${statSync(file).size} bytes）`);
  } catch (err) {
    copyFileSync(backup, file);
    console.error(`  ✗ 写入或复验失败，已从备份回滚：${err.message}`);
    process.exitCode = 1;
    return { ok: false };
  }
  return { ok: true, changed: true };
}

function main() {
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
      process.exit(2);
    }
    console.warn('! 检测到 Antigravity.exe 正在运行：继续写入，配置将在下次启动/重载后生效。');
  } else {
    console.log('- 未检测到 Antigravity.exe');
  }

  applyFile('桌面端 config.json', CONFIG_FILE, (d) => planHostConfig(d, allow, deny));
  applyFile(
    'CLI settings.json',
    CLI_SETTINGS_FILE,
    (d) => planCliSettings(d, allow, deny),
    '  （不存在就跳过，不凭空创建可能不合 schema 的文件；需要时按 snippets/agy-global-permissions.snippet.json 手动创建）',
  );

  console.log(`\n完成${dryRun ? '（dry-run，未写入任何文件）' : ''}。`);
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
  main();
} catch (err) {
  console.error(`✗ ${err.message}`);
  process.exit(1);
}
