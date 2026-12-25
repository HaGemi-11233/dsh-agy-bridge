import { homedir } from 'node:os';
import { isAbsolute, join, posix, resolve } from 'node:path';

/**
 * 权限策略（Phase 2 P1）：从 agy-driver.mjs 原样迁出的权限纯函数，外加 ACP 权限裁决。
 * CLI `--settings` 规则与 ACP `session/request_permission` 共用同一套路径归一与黑名单，
 * 保证两条通道对同一路径给出同样结论。
 */

export const BRIDGE_TOOL_NAMES = [
  'dsh_context',
  'dsh_notify',
  'dsh_ask',
  'dsh_approve',
  'dsh_send_message',
  'dsh_cancel_turn',
  'dsh_wait',
  'dsh_cli_sessions',
  'dsh_create_session',
];

export const DEFAULT_PERMISSION_PROFILE = 'workspace';
export const PERMISSION_PROFILES = ['collab', 'full', 'workspace', 'bridge-only'];
export const DEFAULT_AGY_OUTPUT_DIR = join(homedir(), '.dsh', 'agy-outputs');

/**
 * 计费口径保护：这几个变量一旦透传给 `agy`，AGY 会静默改走「按量付费 API」
 * 而不是订阅额度，用户会在毫不知情的情况下被计费。拉起 agy 的子进程必须统一
 * 走 `sanitizeAgySpawnEnv()`，绝不直接透传 `process.env`。
 *
 * 只剥离「凭据/计费开关」，其余环境变量（PATH、代理、AGY_* 行为开关、测试注入的
 * MOCK_*）原样保留——剥太多会把正常链路一起打掉。
 */
export const AGY_BILLING_ENV_KEYS = Object.freeze([
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'AGY_ADC_AUTH',
  'DSH_AGY_LOCAL_KEY',
]);

/**
 * 返回一份剥离了计费相关环境变量的 spawn env（大小写不敏感：Windows 环境变量本就不区分大小写，
 * `Gemini_Api_Key` 与 `GEMINI_API_KEY` 是同一个变量）。
 *
 * @param {Record<string, string|undefined>} [env]
 * @returns {Record<string, string|undefined>}
 */
export function sanitizeAgySpawnEnv(env = process.env) {
  const source = env && typeof env === 'object' ? env : {};
  const blocked = new Set(AGY_BILLING_ENV_KEYS.map((key) => key.toUpperCase()));
  const out = {};
  for (const [key, value] of Object.entries(source)) {
    if (blocked.has(String(key).toUpperCase())) continue;
    out[key] = value;
  }
  return out;
}

/**
 * 插件名与 MCP server 名共同决定工具前缀：AGY 的命名是 `<plugin-name>_<server-name>`。
 * `dsh-agy-bridge_dsh` 是本版正式前缀，`dsh-bridge_dsh` 是旧版插件名
 * （`agy-plugin/plugin.json` 曾为 `dsh-bridge`）的存量前缀，保留以做平滑升级。
 */
const BRIDGE_MCP_ALLOW = [
  'mcp(dsh-agy-bridge_dsh/*)',
  'mcp(dsh-bridge_dsh/*)',
  'mcp(dsh-agy-bridge_fast/*)',
  'mcp(dsh-bridge_fast/*)',
];

const BASE_PERMISSION_ALLOW = [
  'read_file(*)',
  'command(*)',
  'read_url(*)',
  ...BRIDGE_MCP_ALLOW,
  'mcp(agy-fast_fast/*)',
];

const READ_TOOLS = ['dsh_context', 'dsh_wait', 'dsh_cli_sessions'];
const WORKSPACE_PERMISSION_ALLOW = ['dsh-agy-bridge_dsh', 'dsh-bridge_dsh'].flatMap(server =>
  READ_TOOLS.map(tool => 'mcp(' + server + '/' + tool + ')'));

/**
 * Windows 下 AGY 权限引擎先剥盘符再匹配，规则里带 `C:` 会静默失效。
 * 所有权限目标路径必须经此归一（契约 §1.1）。
 */
export function toAgyPermissionPath(targetPath) {
  const abs = resolve(String(targetPath || ''));
  return abs.replace(/^[A-Za-z]:/, '').replace(/\\/g, '/');
}

/**
 * 判定 UNC / 网络命名空间路径。
 *
 * 拦截范围（全部 fail-closed，不允许充当工作区、权限目标或脚本路径）：
 *   \\server\share\...、//server/share/...、\\?\UNC\server\share\...。
 * `\\?\C:\...` 这类扩展长度**本地**盘符路径不是 UNC，但它同样绕过硬编码的
 * 盘符归一，故由 `windowsDriveLetter` 单独兜底（取不到盘符即视为可疑，不当作本地路径）。
 *
 * 必须显式拦下 UNC：`resolve()` 之后它仍以双斜杠开头，而 `toAgyPermissionPath()`
 * 会把它压成 `/server/share/...` 这种「看起来像本地绝对路径」的形态，一旦参与
 * 前缀比较就可能与本地区域混淆，属于典型的「归一化吃掉安全语义」。
 */
export function isUncPath(input) {
  const raw = String(input ?? '').trim();
  if (!raw) return false;
  // \\?\UNC\server\share 与 //?/UNC/server/share
  if (/^[\\/]{2}[?][\\/]UNC[\\/]/i.test(raw)) return true;
  // \\?\C:\... 是扩展长度本地盘符路径，不是 UNC
  if (/^[\\/]{2}[?][\\/]/i.test(raw)) return false;
  // \\server\share 与 //server/share（恰好两个前导斜杠，其后不是分隔符也不是问号）
  return /^[\\/]{2}[^\\/?]/.test(raw);
}

/**
 * 取 Windows 盘符（大写）；非盘符路径（相对路径、POSIX 绝对路径）返回空串。
 *
 * 用于「跨盘符」比较：Windows 下 `C:` 与 `E:` 是两个独立命名空间，而
 * `toAgyPermissionPath()` 会剥掉盘符，使 `C:\repo\x` 与 `E:\repo\x` 归一成
 * 同一个键。因此盘符必须在剥盘符**之前**先比一次。
 */
export function windowsDriveLetter(input) {
  const match = /^([A-Za-z]):/.exec(String(input ?? '').trim());
  return match ? match[1].toUpperCase() : '';
}

/** 目标与根是否位于不同盘符（任一方没有盘符时不算跨盘，交给前缀比较）。 */
export function isCrossDrivePath(targetPath, rootPath) {
  const targetDrive = windowsDriveLetter(targetPath);
  const rootDrive = windowsDriveLetter(rootPath);
  return Boolean(targetDrive) && Boolean(rootDrive) && targetDrive !== rootDrive;
}

/**
 * 默认高敏保护黑名单（路径已归一）。
 * readWrite: 读写双禁；writeOnly: 只禁写（宿主配置防篡改）。
 */
export function buildDefaultPermissionDeny(home = homedir()) {
  const base = String(home || homedir());
  const readWrite = [
    join(base, '.ssh'),
    join(base, '.aws'),
    join(base, '.gnupg'),
    join(base, '.dsh', '.credentials.yaml'),
    join(base, '.dsh', 'dsh-agy-bridge.json'),
    join(base, '.dsh', 'agy-token.json'),
    join(base, '.dsh', 'gemini-keys.txt'),
  ].map(toAgyPermissionPath);
  const writeOnly = [
    join(base, '.gemini', 'antigravity', 'mcp_config.json'),
    join(base, '.gemini', 'antigravity-cli', 'settings.json'),
    join(base, '.gemini', 'config', 'plugins'),
    join(base, '.dsh', 'profiles'),
  ].map(toAgyPermissionPath);
  return { readWrite, writeOnly };
}

/** 由黑名单生成 `permissions.deny` 规则串：readWrite 出读+写，writeOnly 只出写。 */
export function buildPermissionDenyRules(home = homedir()) {
  const { readWrite, writeOnly } = buildDefaultPermissionDeny(home);
  const deny = [];
  for (const p of readWrite) {
    deny.push(`read_file(${p})`, `write_file(${p})`);
  }
  for (const p of writeOnly) {
    deny.push(`write_file(${p})`);
  }
  return deny;
}

function collectScopedWriteDirs({ cwd = '', addDirs = [], outputDir = DEFAULT_AGY_OUTPUT_DIR } = {}) {
  const dirs = new Set();
  const push = (v) => {
    const text = String(v ?? '').trim();
    if (text) dirs.add(resolve(text));
  };
  push(cwd);
  for (const d of Array.isArray(addDirs) ? addDirs : []) push(d);
  push(outputDir);
  return [...dirs];
}

/** collab/full 档位的受控写入白名单：仅 cwd、addDirs、outputDir。 */
export function buildScopedWriteRules(options = {}) {
  return collectScopedWriteDirs(options).map((d) => `write_file(${toAgyPermissionPath(d)})`);
}

/**
 * Per-session (never persisted) CLI `--settings` payload.
 * 规则优先级 Deny > Ask > Allow；`write_file` 隐含读，`read_file` 不隐含写。
 * collab 默认档：跨区只读零弹框，写入限定 cwd/addDirs/agy-outputs，凭据走 deny 硬拦截。
 */
export function buildCliPermissionArgs(
  extraArgs = [],
  enabled = true,
  permissionProfile = DEFAULT_PERMISSION_PROFILE,
  options = {},
) {
  if (!enabled) return [];
  if (Array.isArray(extraArgs) && extraArgs.includes('--settings')) return [];

  const profile = PERMISSION_PROFILES.includes(permissionProfile)
    ? permissionProfile
    : DEFAULT_PERMISSION_PROFILE;
  const deny = buildPermissionDenyRules();

  let settingsObj;
  if (profile === 'bridge-only' || profile === 'workspace') {
    settingsObj = {
      allowNonWorkspaceAccess: false,
      permissions: { allow: [...WORKSPACE_PERMISSION_ALLOW], deny },
    };
  } else {
    const allow = [...BASE_PERMISSION_ALLOW, ...buildScopedWriteRules(options)];
    if (profile === 'full') allow.push('write_file(*)');
    settingsObj = {
      toolPermission: 'always-proceed',
      allowNonWorkspaceAccess: true,
      artifactReviewPolicy: 'always-proceed',
      permissions: { allow, deny },
    };
  }
  return ['--settings', JSON.stringify(settingsObj)];
}

export function bridgePermissionArgs(
  extraArgs = [],
  enabled = true,
  permissionProfile = DEFAULT_PERMISSION_PROFILE,
  options = {},
) {
  return buildCliPermissionArgs(extraArgs, enabled, permissionProfile, options);
}


const READ_TOOL_RE = /^(read|read_file|list|list_dir|glob|grep|search)/i;
const WRITE_TOOL_RE = /^(write|write_file|edit|create|delete|remove|move|rename|mkdir)/i;
const COMMAND_TOOL_RE = /^(run_command|command|shell|terminal|exec)/i;

/**
 * 高危命令模式（契约 §3 第 5 条）。`command` 由 ACP 调用方传入（tool_call.args.CommandLine 等）；
 * 若调用方把原始命令行塞进 `toolName`，这里也一并扫描，避免漏判。
 */
const HIGH_RISK_COMMAND_PATTERNS = [
  /\brm\s+(?:-[a-z]*[rf][a-z]*\s+){1,}/i,
  /\bdel\s+\/[fsq]/i,
  /\bformat\s+[a-z]:/i,
  /\bshutdown\b/i,
  /\breboot\b/i,
  /\breg\s+delete\b/i,
  /\bcurl\b[^|\n]*\|\s*(?:bash|sh|zsh)\b/i,
  /\bpowershell\b[^\n]*\s-(?:enc|encodedcommand)\b/i,
  /\bremove-item\b(?=[^\n]*-recurse)(?=[^\n]*-force)/i,
  /\bdd\s+if=/i,
];

const CASE_INSENSITIVE_PATHS = process.platform === 'win32';

function stringifyCommandArgs(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/** 归一后的比较键：剥盘符 + 反斜杠转 `/`（Windows 大小写不敏感）。 */
function permissionPathKey(targetPath) {
  const normalized = toAgyPermissionPath(targetPath);
  return CASE_INSENSITIVE_PATHS ? normalized.toLowerCase() : normalized;
}

/** 前缀匹配必须带目录边界：`/a/b` 不得误匹配 `/a/bc`。UNC 与跨盘符一律不视为「在范围内」。 */
function isWithinPermissionPath(targetPath, rootPath) {
  if (isUncPath(targetPath) || isUncPath(rootPath)) return false;
  if (isCrossDrivePath(targetPath, rootPath)) return false;
  const target = permissionPathKey(targetPath);
  const root = permissionPathKey(rootPath);
  if (target === root) return true;
  if (root.endsWith('/')) return target.startsWith(root);
  return target.startsWith(`${root}/`);
}

/**
 * ACP `session/request_permission` 的裁决核心（契约 §3）。
 *
 * 优先级（严格）：黑名单硬拒绝 → MCP 白名单/未知 MCP → 读 → 写 → 命令 → 未知工具。
 * `command` 为契约签名之外的**可选**补充：高危命令检测需要命令正文，契约参数里没有承载位置。
 */
export function evaluateAcpPermission({
  toolName,
  targetPaths = [],
  permissionProfile = DEFAULT_PERMISSION_PROFILE,
  cwd = '',
  addDirs = [],
  outputDir = DEFAULT_AGY_OUTPUT_DIR,
  home = homedir(),
  command = '',
} = {}) {
  const name = String(toolName || '').trim();
  const requestedProfile = String(permissionProfile || '').trim().toLowerCase();
  const profile = PERMISSION_PROFILES.includes(requestedProfile)
    ? requestedProfile
    : DEFAULT_PERMISSION_PROFILE;
  const targets = (Array.isArray(targetPaths) ? targetPaths : [targetPaths]).filter(
    (value) => value !== null && value !== undefined,
  );
  const commandText = stringifyCommandArgs(command);

  const isWriteTool = WRITE_TOOL_RE.test(name);
  const isReadTool = !isWriteTool && READ_TOOL_RE.test(name);
  const isCommandTool = !isWriteTool && !isReadTool && COMMAND_TOOL_RE.test(name);

  // 0. UNC fail-closed：网络共享既可能是他人机器，也无法参与本地前缀比较，任何档位都拒绝。
  for (const target of targets) {
    if (isUncPath(target)) {
      return { decision: 'deny', reason: `UNC 路径 fail-closed（禁止作为权限目标）：${target}` };
    }
  }

  // 1. 硬黑名单：readWrite 读写双禁；writeOnly 仅禁写。任何档位（含 full）都拒绝。
  if (targets.length > 0) {
    const deny = buildDefaultPermissionDeny(home);
    for (const target of targets) {
      if (deny.readWrite.some((root) => isWithinPermissionPath(target, root))) {
        return { decision: 'deny', reason: `命中凭据黑名单（读写双禁，任何档位都拒绝）：${target}` };
      }
    }
    if (isWriteTool) {
      for (const target of targets) {
        if (deny.writeOnly.some((root) => isWithinPermissionPath(target, root))) {
          return { decision: 'deny', reason: `命中宿主配置黑名单（写禁，任何档位都拒绝）：${target}` };
        }
      }
    }
  }

  // 2. MCP 工具：桥接白名单放行，其余 MCP 一律问人。
  if (WORKSPACE_PERMISSION_ALLOW.includes(name) ||
      /^mcp_+(?:dsh-agy-bridge_dsh|dsh-bridge_dsh)_+(?:dsh_context|dsh_wait|dsh_cli_sessions)$/.test(name)) {
    return { decision: 'allow', reason: '桥接 MCP 白名单工具' };
  }
  if (/^mcp/i.test(name)) {
    return { decision: 'ask', reason: '未登记的 MCP 工具，需人工审批' };
  }

  // bridge-only 档位只放行桥接 MCP，其余工具不自动放行。
  if (profile === 'bridge-only') {
    return { decision: 'ask', reason: 'bridge-only 档位仅放行桥接 MCP 工具' };
  }

  const scopeDirs = collectScopedWriteDirs({ cwd, addDirs, outputDir });
  const withinScope =
    targets.length > 0 &&
    targets.every((target) => scopeDirs.some((root) => isWithinPermissionPath(target, root)));

  // 3. 读工具：collab/full 跨区只读；workspace 仅 cwd/addDirs/outputDir 内。
  if (isReadTool) {
    if (profile === 'workspace') {
      return withinScope
        ? { decision: 'allow', reason: '读取目标在 cwd/addDirs/outputDir 内' }
        : { decision: 'ask', reason: '读取目标越出 cwd/addDirs/outputDir，需人工审批' };
    }
    return { decision: 'allow', reason: `${profile} 档位允许跨区只读（未命中黑名单）` };
  }

  // 4. 写工具：范围内放行；full 越界也放行；collab/workspace 越界问人。
  if (isWriteTool) {
    if (withinScope) {
      return { decision: 'allow', reason: '写入目标在 cwd/addDirs/outputDir 内' };
    }
    if (profile === 'full') {
      return { decision: 'allow', reason: 'full 档位允许越界写入' };
    }
    return { decision: 'ask', reason: '写入目标越出 cwd/addDirs/outputDir，需人工审批' };
  }

  // 5. 命令工具：高危一律问人；workspace 档位非高危也问人。
  if (isCommandTool) {
    const highRisk = HIGH_RISK_COMMAND_PATTERNS.some(
      (pattern) => pattern.test(commandText) || pattern.test(name),
    );
    if (highRisk) {
      return { decision: 'ask', reason: '命令命中高危模式，需人工审批' };
    }
    if (profile === 'workspace') {
      return { decision: 'ask', reason: 'workspace 档位命令需人工审批' };
    }
    return { decision: 'allow', reason: `${profile} 档位允许非高危命令` };
  }

  // 6. 未知工具：默认转人工，不静默放行。
  return { decision: 'ask', reason: '未知工具，默认转人工审批' };
}

/* ------------------------------------------------------------------ *
 * 凭据路径判定（供内联源码扫描复用；不改变上面的 UNC 拦截语义）
 * ------------------------------------------------------------------ */

/** 命中任意路径段即视为凭据目录。 */
const SENSITIVE_CREDENTIAL_SEGMENTS = new Set(['.dsh', '.ssh', '.aws', '.gnupg']);

/**
 * `true` 表示路径触碰受保护的凭据位置（UNC 同样视为受保护）。
 * 相对路径绝不按宿主 process.cwd() 展开，避免把内联源码片段误判为凭据路径。
 *
 * @param {unknown} targetPath
 * @param {string} [home]
 * @param {{ baseDir?: string }} [options]
 * @returns {boolean}
 */
export function isSensitiveCredentialPath(targetPath, home = homedir(), options = {}) {
  if (typeof targetPath !== 'string') return false;
  const trimmed = targetPath.trim();
  if (trimmed === '') return false;
  if (isUncPath(trimmed)) return true;

  const opts = options && typeof options === 'object' ? options : {};
  const baseDir = typeof opts.baseDir === 'string' && opts.baseDir.trim() !== '' ? opts.baseDir.trim() : '';

  const expanded = expandHomeDir(trimmed, typeof home === 'string' && home !== '' ? home : homedir());
  const variants = new Set();
  addCredentialVariant(variants, expanded);
  addCredentialVariant(variants, toPosixPath(expanded));

  if (isAbsolute(expanded) || windowsDriveLetter(expanded) !== '') {
    const resolved = safeResolvePath(expanded);
    if (resolved !== '') addCredentialVariant(variants, resolved);
  } else {
    addCredentialVariant(variants, posix.normalize(toPosixPath(expanded)));
    if (baseDir !== '') {
      const resolvedFromBase = safeResolvePathFromBase(baseDir, expanded);
      if (resolvedFromBase !== '') addCredentialVariant(variants, resolvedFromBase);
    }
  }

  for (const variant of variants) {
    if (matchesSensitiveCredentialSegments(variant.toLowerCase())) return true;
  }
  return false;
}

function safeResolvePath(value) {
  if (typeof value !== 'string' || value.trim() === '') return '';
  try {
    return resolve(value.trim());
  } catch {
    return '';
  }
}

function safeResolvePathFromBase(baseDir, relativePath) {
  try {
    return resolve(baseDir, relativePath);
  } catch {
    return '';
  }
}

function canonicalCredentialPath(input) {
  if (typeof input !== 'string' || input.trim() === '') return '';
  let normalized = stripExtendedPrefix(normalizeCredentialSlashes(input.trim()));
  if (normalized.length > 1) normalized = normalized.replace(/\/+$/, '');
  const segments = normalized.split('/').map((segment) => {
    if (segment === '' || segment === '.' || segment === '..') return segment;
    return segment.replace(/[. ]+$/, '');
  });
  return segments.join('/');
}

function addCredentialVariant(variants, candidate) {
  const canonical = canonicalCredentialPath(candidate);
  if (canonical !== '') variants.add(canonical);
}

function matchesSensitiveCredentialSegments(lowerPath) {
  const segments = lowerPath.split('/').filter((segment) => segment !== '');
  return segments.some((segment) => SENSITIVE_CREDENTIAL_SEGMENTS.has(segment));
}

function expandHomeDir(input, home) {
  if (typeof home !== 'string' || home === '') return input;
  if (input === '~') return home;
  if (input.startsWith('~/') || input.startsWith('~\\')) return `${home}/${input.slice(2)}`;
  return input;
}

function toPosixPath(input) {
  return String(input).replace(/\\/g, '/');
}

function stripExtendedPrefix(input) {
  return /^\/\/[?.]\//.test(input) ? input.slice(4) : input;
}

function normalizeCredentialSlashes(input) {
  const original = String(input).replace(/\\/g, '/');
  const hasLeadingDoubleSlash = original.startsWith('//');
  const collapsed = original.replace(/\/{2,}/g, '/');
  return hasLeadingDoubleSlash ? `/${collapsed}` : collapsed;
}
