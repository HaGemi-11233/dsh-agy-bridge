/**
 * AGY → DSH 执行委派。
 *
 * 动机：AGY 自己跑复杂 shell 会触发其 Stage 2/3 风控审计税；把「文件/命令指针」
 * 交给 DSH 在本机执行，可以零模型调用地完成同一件事。
 *
 * 安全边界（必须与 `docs/routing-rules.md` 同步）：
 * - 只接受 `command` 或 `file` 二选一；`file` 走解释器直接执行，不经 shell。
 * - 内置破坏性命令拒绝清单（磁盘/系统目录/凭据目录/下载即执行）。
 * - 强制超时（默认 120s，上限 600s），超时回收整个进程树。
 * - 输出上限（默认 20000 字符，上限 100000），超出标记 truncated。
 */

import { spawn } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { basename, extname, resolve as resolvePath } from 'node:path';

import { scanInlineSource } from './inline-source-scan.mjs';
import { isSensitiveCredentialPath, isUncPath, windowsDriveLetter } from './permission-policy.mjs';

export const DEFAULT_EXEC_TIMEOUT_SEC = 120;
export const MAX_EXEC_TIMEOUT_SEC = 600;
export const DEFAULT_EXEC_MAX_OUTPUT_CHARS = 20_000;
export const MAX_EXEC_MAX_OUTPUT_CHARS = 100_000;

const UTF8_FATAL_DECODER = new TextDecoder('utf-8', { fatal: true });
const UTF8_LOSSY_DECODER = new TextDecoder('utf-8', { fatal: false });
let cachedGbDecoder;
function getGbDecoder() {
  if (cachedGbDecoder !== undefined) return cachedGbDecoder;
  try {
    cachedGbDecoder = new TextDecoder('gb18030', { fatal: false });
  } catch {
    cachedGbDecoder = null;
  }
  return cachedGbDecoder;
}

/** 字节流因上限被硬截断时，剥除末尾可能只收了一半的 UTF-8 多字节序列（1~3 字节）。 */
function trimIncompleteUtf8Tail(buf) {
  const len = buf.length;
  if (len === 0) return buf;
  let i = len - 1;
  while (i >= 0 && len - i <= 3 && (buf[i] & 0xc0) === 0x80) i -= 1;
  if (i < 0 || len - i > 4) return buf;
  const lead = buf[i];
  const expected =
    (lead & 0x80) === 0 ? 1 : (lead & 0xe0) === 0xc0 ? 2 : (lead & 0xf0) === 0xe0 ? 3 : (lead & 0xf8) === 0xf0 ? 4 : 1;
  return len - i < expected ? buf.subarray(0, i) : buf;
}

/**
 * 解码子进程输出字节流：
 * 1) 优先按严格 UTF-8 整块解码（同时消除跨 chunk 多字节字符拆半乱码）；
 * 2) 若含非 UTF-8 字节且运行在 Windows 上（如中文 cmd.exe / taskkill 默认 CP936/GBK），自动回退 GB18030。
 */
export function decodeProcessOutput(buffer, { platform = process.platform, byteTruncated = false } = {}) {
  if (!buffer || buffer.length === 0) return '';
  const candidate = byteTruncated ? trimIncompleteUtf8Tail(buffer) : buffer;
  try {
    return UTF8_FATAL_DECODER.decode(candidate);
  } catch {
    if (platform === 'win32') {
      const gb = getGbDecoder();
      if (gb) return gb.decode(buffer);
    }
    return UTF8_LOSSY_DECODER.decode(buffer);
  }
}

/** 结构化失败码对应的可读提示（中文、单行、≤120 字；调用方直接转述给 AGY）。 */
const EXEC_HINTS = Object.freeze({
  timeout: 'timeoutSec 内未结束，已回收进程树；可提高 timeoutSec 或把长任务拆小/后台化',
  interpreterMissing: '解释器或可执行文件未找到；检查命令名与 PATH，或改用绝对路径确认 node/bash/python 已安装',
  spawnFailed: '进程无法启动；检查文件权限、路径与系统资源限制（EACCES/EPERM 等）',
  denied: '命中破坏性或凭据目录拒绝清单；请改用具体路径或换一种做法',
  badRequest: '参数不合法；command 与 file 二选一，且 cwd 与脚本文件必须真实存在',
  failed: '进程已执行但退出码非 0；查看 stderr 定位具体失败原因',
});

const CREDENTIAL_DIR_RE = /[\\/]\.(ssh|aws|gnupg|dsh)([\\/]|$)/i;

const DENY_RULES = [
  { re: /(^|[;&|]\s*)rm\s+-[a-z]*[rf][a-z]*\s+(\/|~|\$HOME)(\s|$)/i, reason: '拒绝递归删除根目录/家目录' },
  { re: /\bmkfs(\.\w+)?\s/i, reason: '拒绝格式化文件系统' },
  { re: /\bformat\s+[a-z]:/i, reason: '拒绝格式化驱动器' },
  { re: /\bdiskpart\b/i, reason: '拒绝磁盘分区操作' },
  { re: /\b(shutdown|reboot)\b/i, reason: '拒绝关机/重启' },
  { re: /\bbcdedit\b/i, reason: '拒绝修改启动配置' },
  { re: /\breg\s+delete\s+(hklm|hkey_local_machine)\b/i, reason: '拒绝删除 HKLM 注册表' },
  { re: /\bdel\s+\/[a-z]*[sq][a-z]*\s+[a-z]:\\/i, reason: '拒绝静默递归删除盘符根' },
  { re: /\bremove-item\b[^\n]*-recurse[^\n]*-force\s+[a-z]:\\/i, reason: '拒绝递归强删盘符根' },
  { re: /:\s*\(\s*\)\s*\{/, reason: '拒绝 fork bomb' },
  { re: /\b(curl|wget)\b[^\n|]*\|\s*(sudo\s+)?(ba|z)?sh\b/i, reason: '拒绝下载即执行' },
  { re: /\b(iwr|invoke-webrequest)\b[^\n]*\|\s*iex\b/i, reason: '拒绝下载即执行' },
];

const EXT_INTERPRETER = Object.freeze({
  '.sh': 'bash',
  '.bash': 'bash',
  '.ps1': 'pwsh',
  '.mjs': 'node',
  '.js': 'node',
  '.cjs': 'node',
  '.py': 'python',
  '.cmd': 'cmd',
  '.bat': 'cmd',
});

const SUPPORTED_INTERPRETERS = new Set(['auto', 'bash', 'pwsh', 'node', 'python', 'cmd']);

function clampNumber(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

export function normalizeExecOptions(input = {}) {
  const command = typeof input.command === 'string' ? input.command.trim() : '';
  const file = typeof input.file === 'string' ? input.file.trim() : '';
  const interpreterRaw = typeof input.interpreter === 'string' ? input.interpreter.trim().toLowerCase() : 'auto';
  const interpreter = SUPPORTED_INTERPRETERS.has(interpreterRaw) ? interpreterRaw : 'auto';
  const cwd = typeof input.cwd === 'string' && input.cwd.trim() ? resolvePath(input.cwd.trim()) : process.cwd();
  const args = Array.isArray(input.args) ? input.args.map((a) => String(a)) : [];
  const timeoutSec = clampNumber(input.timeoutSec, DEFAULT_EXEC_TIMEOUT_SEC, 1, MAX_EXEC_TIMEOUT_SEC);
  const maxOutputChars = clampNumber(
    input.maxOutputChars,
    DEFAULT_EXEC_MAX_OUTPUT_CHARS,
    500,
    MAX_EXEC_MAX_OUTPUT_CHARS,
  );
  return { command, file, interpreter, cwd, args, timeoutSec, maxOutputChars };
}

/** 返回命中的拒绝规则；未命中返回 null。 */
export function findDeniedCommand(text) {
  const raw = String(text || '');
  for (const rule of DENY_RULES) {
    if (rule.re.test(raw)) return rule.reason;
  }
  if (CREDENTIAL_DIR_RE.test(raw)) return '拒绝触碰凭据目录（.ssh/.aws/.gnupg/.dsh）';
  return null;
}

/** 解析实际解释器：显式 > 扩展名 > 命令默认（Windows 用 cmd，其它平台用 bash）。 */
export function resolveInterpreter({ file = '', command = '', interpreter = 'auto', platform = process.platform } = {}) {
  if (interpreter && interpreter !== 'auto') return interpreter;
  const defaultShell = platform === 'win32' ? 'cmd' : 'bash';
  if (file) {
    const ext = extname(String(file)).toLowerCase();
    if (EXT_INTERPRETER[ext]) return EXT_INTERPRETER[ext];
    return defaultShell;
  }
  if (command) return defaultShell;
  return defaultShell;
}

/* ------------------------------------------------------------------ *
 * node 内联源码（-e / --eval / -p / --print）识别
 * ------------------------------------------------------------------ */

/** node CLI 中「选项本身需要吃掉下一个参数」的选项（值不是脚本路径）。 */
const NODE_OPTION_VALUE_FLAGS = new Set([
  '-C',
  '-r',
  '--conditions',
  '--diagnostic-dir',
  '--env-file',
  '--experimental-loader',
  '--icu-data-dir',
  '--import',
  '--input-type',
  '--inspect-port',
  '--loader',
  '--max-old-space-size',
  '--max-semi-space-size',
  '--openssl-config',
  '--redirect-warnings',
  '--report-dir',
  '--report-filename',
  '--require',
  '--stack-size',
  '--title',
  '--trace-event-categories',
  '--trace-event-file-pattern',
]);

/** @param {unknown} token @returns {boolean} */
function isNodeExecutableToken(token) {
  if (typeof token !== 'string') return false;
  const trimmed = token.trim().replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1');
  if (trimmed === '') return false;
  if (trimmed.toLowerCase() === String(process.execPath).toLowerCase()) return true;
  const base = basename(trimmed).toLowerCase();
  return base === 'node' || base === 'node.exe' || base === 'nodejs' || base === 'nodejs.exe';
}

/**
 * 只识别第一个脚本路径之前的 `-e/--eval`（以及 `-p/--print`）内联代码。
 * 一旦遇到首个非选项参数（脚本路径）或 `--`，后续 `-e` 都只是脚本参数。
 *
 * @param {string[]} argv
 * @returns {{ index: number, source: string, whole: boolean }[] | null}
 */
function findNodeInlineEvalArgv(argv) {
  if (!Array.isArray(argv)) return null;
  const inline = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = typeof argv[index] === 'string' ? argv[index] : '';
    if (arg === '--') break;
    if (!arg.startsWith('-')) break; // 首个非选项 = 脚本路径，选项解析结束
    if (arg === '-e' || arg === '--eval' || arg === '-p' || arg === '--print') {
      const next = argv[index + 1];
      if (typeof next !== 'string') return inline.length > 0 ? inline : null;
      inline.push({ index: index + 1, source: next, whole: false });
      index += 1;
      continue;
    }
    if (arg.startsWith('--eval=') || arg.startsWith('--print=')) {
      const eq = arg.indexOf('=');
      inline.push({ index, source: arg.slice(eq + 1), whole: true });
      continue;
    }
    if (arg.startsWith('-e=') || arg.startsWith('-p=')) {
      inline.push({ index, source: arg.slice(3), whole: true });
      continue;
    }
    if (NODE_OPTION_VALUE_FLAGS.has(arg)) {
      index += 1;
      continue;
    }
    // 其余以 `-` 开头的选项按布尔开关处理（未知选项若带值会退化成
    // 首个非选项 → 停止识别 → 维持原有严格扫描，属于 fail-closed）。
  }
  return inline.length > 0 ? inline : null;
}

/**
 * 极简 shell 分词：仅在不存在歧义（未加引号的 shell 元字符 / `$` / 反引号展开 /
 * 未闭合引号）时返回 token；否则返回 null，调用方维持原严格扫描。
 *
 * @param {string} command
 * @returns {{ value: string, start: number, end: number }[] | null}
 */
function splitSimpleShellCommand(command) {
  if (typeof command !== 'string') return null;
  const tokens = [];
  const length = command.length;
  let index = 0;
  while (index < length) {
    while (index < length && /\s/.test(command[index])) {
      if (command[index] === '\n' || command[index] === '\r') return null;
      index += 1;
    }
    if (index >= length) break;
    const start = index;
    let value = '';
    let quote = '';
    while (index < length) {
      const ch = command[index];
      if (quote === "'") {
        if (ch === "'") {
          quote = '';
          index += 1;
          continue;
        }
        if (ch === '\n' || ch === '\r') return null;
        value += ch;
        index += 1;
        continue;
      }
      if (quote === '"') {
        if (ch === '"') {
          quote = '';
          index += 1;
          continue;
        }
        if (ch === '\n' || ch === '\r') return null;
        if (ch === '$' || ch === '`') return null;
        if (ch === '\\') {
          const escaped = command[index + 1];
          if (escaped === undefined) return null;
          if (escaped === '\n' || escaped === '\r') {
            index += 2;
            continue;
          }
          if (escaped === '"' || escaped === '\\' || escaped === '$' || escaped === '`') {
            value += escaped;
            index += 2;
            continue;
          }
          value += `\\${escaped}`;
          index += 2;
          continue;
        }
        value += ch;
        index += 1;
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        index += 1;
        continue;
      }
      if (/\s/.test(ch)) break;
      if (';&|<>(){}[]*?~^`$'.includes(ch)) return null;
      if (ch === '\\') {
        const escaped = command[index + 1];
        if (escaped === undefined || escaped === '\n' || escaped === '\r') return null;
        value += escaped;
        index += 2;
        continue;
      }
      value += ch;
      index += 1;
    }
    if (quote !== '') return null;
    tokens.push({ value, start, end: index });
  }
  return tokens.length > 0 ? tokens : null;
}

/**
 * 检测本次 exec 是否通过 node 执行内联源码，并返回需要用词法扫描器处理的
 * 内联源码片段、args[] 中已被覆盖的下标，以及剥掉内联代码后的命令文本。
 *
 * @param {{ file: string, command: string, interpreter: string, args: string[] }} input
 * @returns {{ inline: { source: string }[], skipArgIndexes: Set<number>, commandForScan: string } | null}
 */
function detectNodeInlineEval({ file, command, interpreter, args }) {
  const lowered = typeof interpreter === 'string' ? interpreter.trim().toLowerCase() : '';
  const inline = [];
  const skipArgIndexes = new Set();
  const commandForScan = command;

  // 显式 node 解释器 + command：spawn 计划为 `node -e <command>`，整段即内联源码。
  if (file === '' && (lowered === 'node' || lowered === 'nodejs') && command !== '') {
    inline.push({ source: command });
    return { inline, skipArgIndexes, commandForScan: '' };
  }

  if (file !== '') {
    if (lowered === 'node' || lowered === 'nodejs') {
      // spawn 计划为 node <file> <args...>：file 是脚本路径，首个位置参数之前才有选项。
      const argv = [file, ...args];
      const hints = findNodeInlineEvalArgv(argv);
      if (!hints) return null;
      for (const hint of hints) {
        const argIndex = hint.index - 1;
        if (argIndex < 0 || argIndex >= args.length) continue;
        inline.push({ source: hint.source });
        skipArgIndexes.add(argIndex);
      }
      return inline.length > 0 ? { inline, skipArgIndexes, commandForScan } : null;
    }
    if (!isNodeExecutableToken(file)) return null;
    const hints = findNodeInlineEvalArgv(args);
    if (!hints) return null;
    for (const hint of hints) {
      inline.push({ source: hint.source });
      skipArgIndexes.add(hint.index);
    }
    return inline.length > 0 ? { inline, skipArgIndexes, commandForScan } : null;
  }

  if (command === '') return null;
  if (isNodeExecutableToken(command)) {
    const hints = findNodeInlineEvalArgv(args);
    if (!hints) return null;
    for (const hint of hints) {
      inline.push({ source: hint.source });
      skipArgIndexes.add(hint.index);
    }
    return inline.length > 0 ? { inline, skipArgIndexes, commandForScan } : null;
  }

  // shell 命令串：`node -e "..."` / `node --eval=...` 等。
  const tokens = splitSimpleShellCommand(command);
  if (!tokens || !isNodeExecutableToken(tokens[0].value)) return null;
  const commandArgv = tokens.slice(1).map((token) => token.value);
  const argv = [...commandArgv, ...args];
  const hints = findNodeInlineEvalArgv(argv);
  if (!hints) return null;

  const scrubRanges = [];
  let scrubbed = command;
  for (const hint of hints) {
    if (hint.index < commandArgv.length) {
      const token = tokens[hint.index + 1];
      inline.push({ source: hint.source });
      scrubRanges.push([token.start, token.end]);
      continue;
    }
    const argIndex = hint.index - commandArgv.length;
    if (argIndex < 0 || argIndex >= args.length) continue;
    inline.push({ source: hint.source });
    skipArgIndexes.add(argIndex);
  }
  if (inline.length === 0) return null;
  if (scrubRanges.length > 0) {
    const chars = command.split('');
    for (const [start, end] of scrubRanges) {
      for (let i = start; i < end; i += 1) chars[i] = ' ';
    }
    scrubbed = chars.join('');
  }
  return { inline, skipArgIndexes, commandForScan: scrubbed };
}

/** 与内联扫描相同的参数切分口径。 */
const ARG_TOKEN_DELIMITER_RE = /[\s"'`;|&<>()=,\[\]]+/;

/**
 * 把文本按路径 token 切分，只查 UNC 与凭据路径黑名单（不做工作区前缀比较）。
 *
 * @param {string} text
 * @param {{ baseDir?: string }} [options]
 * @returns {{ code: 'UNC_PATH_DENIED' | 'CREDENTIAL_PATH_DENIED', token: string } | null}
 */
function scanDeniedTokens(text, options = {}) {
  if (typeof text !== 'string' || text.trim() === '') return null;
  const opts = options && typeof options === 'object' ? options : {};
  const scanOptions = typeof opts.baseDir === 'string' && opts.baseDir.trim() !== ''
    ? { baseDir: opts.baseDir.trim() }
    : {};
  const parts = [text, ...text.split(ARG_TOKEN_DELIMITER_RE).filter((part) => part !== '')];
  for (const rawPart of parts) {
    const part = rawPart.trim();
    if (part === '') continue;
    if (isUncPath(part)) return { code: 'UNC_PATH_DENIED', token: part };
    if (isSensitiveCredentialPath(part, undefined, scanOptions)) {
      return { code: 'CREDENTIAL_PATH_DENIED', token: part };
    }
  }
  return null;
}

export function validateExecInput(input = {}) {
  const normalized = normalizeExecOptions(input);
  const { command, file, cwd } = normalized;
  if (!command && !file) {
    return { ok: false, code: 'EXEC_BAD_REQUEST', error: 'command 与 file 必须二选一' };
  }
  if (command && file) {
    return { ok: false, code: 'EXEC_BAD_REQUEST', error: 'command 与 file 不能同时提供' };
  }
  // UNC / 跨盘符 fail-closed：必须排在 existsSync/statSync 之前——对 SMB 共享做存在性
  // 探测会阻塞到网络超时，且 UNC 归一后与本地路径无法可靠比较前缀（安全边界失效）。
  const rawFile = typeof input.file === 'string' ? input.file.trim() : '';
  const rawCwd = typeof input.cwd === 'string' ? input.cwd.trim() : '';
  const uncPath = [rawFile, rawCwd, normalized.file, normalized.cwd].find((value) => isUncPath(value));
  if (uncPath) {
    return {
      ok: false,
      code: 'EXEC_DENIED',
      error: `UNC 路径 fail-closed，拒绝作为工作目录或脚本路径: ${uncPath}`,
    };
  }

  // node 内联源码（-e/--eval/-p/--print）走词法状态机扫描；其余参数 token 才按
  // 路径规则严格扫描（UNC / 凭据），避免把闭合正则字面量误杀成 UNC。
  const interpreter = resolveInterpreter(normalized);
  const inline = detectNodeInlineEval({ file, command, interpreter, args: normalized.args });
  let strictArgs = normalized.args;
  let commandForScan = command;
  if (inline) {
    for (const entry of inline.inline) {
      const inlineScan = scanInlineSource(entry.source, { baseDir: normalized.cwd });
      if (!inlineScan.ok) {
        return {
          ok: false,
          code: 'EXEC_DENIED',
          scanCode: inlineScan.code,
          error: `内联源码安全扫描拒绝（${inlineScan.code}）：${inlineScan.reason}`,
          ...(inlineScan.token ? { token: inlineScan.token } : {}),
        };
      }
    }
    if (inline.skipArgIndexes.size > 0) {
      strictArgs = normalized.args.filter((_, index) => !inline.skipArgIndexes.has(index));
    }
    commandForScan = inline.commandForScan;
  }
  for (const arg of strictArgs) {
    const argScan = scanDeniedTokens(arg, { baseDir: normalized.cwd });
    if (argScan !== null) {
      return {
        ok: false,
        code: 'EXEC_DENIED',
        scanCode: argScan.code,
        error:
          argScan.code === 'UNC_PATH_DENIED'
            ? `UNC 路径 fail-closed，拒绝作为参数: ${argScan.token}`
            : `参数触碰受保护的凭据路径: ${argScan.token}`,
        token: argScan.token,
      };
    }
  }
  if (commandForScan !== '') {
    const commandScan = scanDeniedTokens(commandForScan, { baseDir: normalized.cwd });
    if (commandScan !== null) {
      return {
        ok: false,
        code: 'EXEC_DENIED',
        scanCode: commandScan.code,
        error:
          commandScan.code === 'UNC_PATH_DENIED'
            ? `UNC 路径 fail-closed，拒绝命令中的路径: ${commandScan.token}`
            : `命令触碰受保护的凭据路径: ${commandScan.token}`,
        token: commandScan.token,
      };
    }
  }

  const scriptDrive = windowsDriveLetter(file ? resolvePath(file) : '');
  const cwdDrive = rawCwd ? windowsDriveLetter(normalized.cwd) : '';
  if (scriptDrive && cwdDrive && scriptDrive !== cwdDrive) {
    return {
      ok: false,
      code: 'EXEC_DENIED',
      error: `跨盘符 fail-closed：脚本位于 ${scriptDrive}:，工作目录位于 ${cwdDrive}:`,
    };
  }
  if (file) {
    const abs = resolvePath(file);
    if (!existsSync(abs)) {
      return { ok: false, code: 'EXEC_BAD_REQUEST', error: `文件不存在: ${abs}` };
    }
    if (!statSync(abs).isFile()) {
      return { ok: false, code: 'EXEC_BAD_REQUEST', error: `不是文件: ${abs}` };
    }
    normalized.file = abs;
  }
  if (!existsSync(cwd) || !statSync(cwd).isDirectory()) {
    return { ok: false, code: 'EXEC_BAD_REQUEST', error: `工作目录不存在: ${cwd}` };
  }
  const denied = findDeniedCommand(file || commandForScan);
  if (denied) {
    return { ok: false, code: 'EXEC_DENIED', error: denied };
  }
  return { ok: true, options: normalized };
}

function buildSpawnArgs({ interpreter, command, file, args }) {
  switch (interpreter) {
    case 'bash':
      return command ? ['bash', ['-lc', command]] : ['bash', [file, ...args]];
    case 'pwsh':
      return command
        ? ['pwsh', ['-NoProfile', '-NonInteractive', '-Command', command]]
        : ['pwsh', ['-NoProfile', '-NonInteractive', '-File', file, ...args]];
    case 'node':
      return command ? ['node', ['-e', command]] : ['node', [file, ...args]];
    case 'python':
      return command ? ['python', ['-c', command]] : ['python', [file, ...args]];
    case 'cmd':
      return command ? ['cmd', ['/d', '/s', '/c', command]] : ['cmd', ['/d', '/s', '/c', file, ...args]];
    default:
      return command ? ['bash', ['-lc', command]] : ['bash', [file, ...args]];
  }
}

/**
 * 回收进程树。
 *
 * Windows 上 `taskkill /T /F` 必须先发：它要枚举整棵树，子进程还活着才枚举得到；
 * 旧实现先 `child.kill('SIGKILL')` 打死直系子进程，会让 taskkill 找不到树而漏掉孙进程。
 * 现在只有 taskkill 自身启动失败（或 3s 内不退出）时才回退到 `child.kill('SIGKILL')`，
 * 且仅杀本进程自己 spawn 出来的那个 PID，绝不按进程名批量杀。
 */
function killTree(child) {
  if (process.platform === 'win32' && child.pid) {
    let handedOff = false;
    const fallback = () => {
      if (handedOff) return;
      handedOff = true;
      try {
        child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
    };
    const fallbackTimer = setTimeout(fallback, 3000);
    fallbackTimer.unref?.();
    try {
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      killer.on('error', () => {
        clearTimeout(fallbackTimer);
        fallback();
      });
      killer.on('exit', (killerCode) => {
        clearTimeout(fallbackTimer);
        // taskkill 成功（0）说明树已被它收掉；非 0 说明没能收（PID 已消失/权限不足），交回直系兜底。
        if (killerCode === 0) handedOff = true;
        else fallback();
      });
      killer.unref?.();
    } catch {
      clearTimeout(fallbackTimer);
      fallback();
    }
    return;
  }
  try {
    child.kill('SIGKILL');
  } catch {
    /* ignore */
  }
}

function runProcess({ command, args, cwd, timeoutSec, maxOutputChars }) {
  return new Promise((done) => {
    const startedAt = Date.now();
    let child;
    try {
      child = spawn(command, args, { cwd, windowsHide: true, env: process.env });
    } catch (err) {
      const spawnErrorCode = String(err?.code || '');
      const missing = spawnErrorCode === 'ENOENT';
      done({
        ok: false,
        code: missing ? 'EXEC_INTERPRETER_MISSING' : 'EXEC_SPAWN_ERROR',
        error: err?.message || String(err),
        exitCode: null,
        signal: '',
        spawnErrorCode,
        missingBinary: missing,
        hint: missing ? EXEC_HINTS.interpreterMissing : EXEC_HINTS.spawnFailed,
        elapsedMs: 0,
      });
      return;
    }
    const maxBytes = maxOutputChars * 4 + 16;
    const outChunks = [];
    const errChunks = [];
    let outBytes = 0;
    let errBytes = 0;
    let outByteTruncated = false;
    let errByteTruncated = false;
    let timedOut = false;
    let settled = false;
    const append = (stream) => (buf) => {
      const chunk = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
      if (stream === 'out') {
        if (outBytes < maxBytes) {
          const remain = maxBytes - outBytes;
          if (chunk.length <= remain) {
            outChunks.push(chunk);
            outBytes += chunk.length;
          } else {
            outChunks.push(chunk.subarray(0, remain));
            outBytes += remain;
            outByteTruncated = true;
          }
        } else {
          outByteTruncated = true;
        }
      } else if (errBytes < maxBytes) {
        const remain = maxBytes - errBytes;
        if (chunk.length <= remain) {
          errChunks.push(chunk);
          errBytes += chunk.length;
        } else {
          errChunks.push(chunk.subarray(0, remain));
          errBytes += remain;
          errByteTruncated = true;
        }
      } else {
        errByteTruncated = true;
      }
    };
    child.stdout?.on('data', append('out'));
    child.stderr?.on('data', append('err'));
    let timer = null;
    let watchdog = null;

    const finish = (payload) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (watchdog) clearTimeout(watchdog);
      let stdout = decodeProcessOutput(Buffer.concat(outChunks), { byteTruncated: outByteTruncated });
      let stderr = decodeProcessOutput(Buffer.concat(errChunks), { byteTruncated: errByteTruncated });
      let truncated = outByteTruncated || errByteTruncated;
      if (stdout.length > maxOutputChars) {
        stdout = stdout.slice(0, maxOutputChars);
        truncated = true;
      }
      if (stderr.length > maxOutputChars) {
        stderr = stderr.slice(0, maxOutputChars);
        truncated = true;
      }
      done({ ...payload, stdout, stderr, truncated, timedOut, elapsedMs: Date.now() - startedAt });
    };

    timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
      // 兜底：强杀后 close 仍不触发（kill 失败等极端情况）时也必须结束本次执行，避免 dsh_exec 永久挂起。
      watchdog = setTimeout(() => {
        finish({
          ok: false,
          code: 'EXEC_TIMEOUT',
          exitCode: null,
          signal: 'SIGKILL',
          spawnErrorCode: '',
          error: `执行超时（>${timeoutSec}s），进程树回收未确认`,
          hint: EXEC_HINTS.timeout,
        });
      }, 5000);
      watchdog.unref?.();
    }, timeoutSec * 1000);

    child.on('error', (err) => {
      const spawnErrorCode = String(err?.code || '');
      const missing = spawnErrorCode === 'ENOENT';
      finish({
        ok: false,
        code: missing ? 'EXEC_INTERPRETER_MISSING' : 'EXEC_SPAWN_ERROR',
        error: err?.message || String(err),
        exitCode: null,
        signal: '',
        spawnErrorCode,
        missingBinary: missing,
        hint: missing ? EXEC_HINTS.interpreterMissing : EXEC_HINTS.spawnFailed,
      });
    });
    child.on('close', (code, signal) => {
      finish({
        ok: code === 0 && !timedOut,
        code: timedOut ? 'EXEC_TIMEOUT' : code === 0 ? 'OK' : 'EXEC_FAILED',
        // 超时分支是被我们强杀的：Windows taskkill 会回填 TerminateProcess 的 1，那不是程序真实退出码，
        // 契约要求超时保持 exitCode=null（timedOut=true 才是判读依据），这里统一归一化。
        exitCode: timedOut ? null : code,
        signal: signal || '',
        spawnErrorCode: '',
        error: timedOut ? `执行超时（>${timeoutSec}s），已回收进程树` : code === 0 ? '' : `退出码 ${code}`,
        hint: timedOut ? EXEC_HINTS.timeout : code === 0 ? '' : EXEC_HINTS.failed,
      });
    });
  });
}

/**
 * 执行一次委派（命令或脚本文件）。
 * 返回结构化结果，不抛异常；调用方负责审计与转述。
 */
export async function runDelegatedExec(input = {}) {
  const checked = validateExecInput(input);
  if (!checked.ok) {
    return {
      ...checked,
      ok: false,
      exitCode: null,
      signal: '',
      spawnErrorCode: '',
      hint: checked.code === 'EXEC_DENIED' ? EXEC_HINTS.denied : EXEC_HINTS.badRequest,
      elapsedMs: 0,
    };
  }
  const options = checked.options;
  const interpreter = resolveInterpreter(options);
  const [command, args] = buildSpawnArgs({
    interpreter,
    command: options.command,
    file: options.file,
    args: options.args,
  });
  const result = await runProcess({
    command,
    args,
    cwd: options.cwd,
    timeoutSec: options.timeoutSec,
    maxOutputChars: options.maxOutputChars,
  });
  return {
    ...result,
    ok: Boolean(result.ok),
    signal: result.signal || '',
    spawnErrorCode: result.spawnErrorCode || '',
    hint: result.hint || (result.ok ? '' : EXEC_HINTS.failed),
    interpreter,
    cwd: options.cwd,
    subject: options.file || options.command,
    timeoutSec: options.timeoutSec,
  };
}

/** 渲染成 AGY 可读的结果文本（已含截断标记）。 */
export function formatExecResult(result = {}) {
  const signalPart = result.signal ? ` signal=${result.signal}` : '';
  const head = `[DSH exec] ok=${result.ok} code=${result.code} exit=${result.exitCode ?? '—'}${signalPart} interpreter=${result.interpreter || '—'} elapsed=${result.elapsedMs ?? 0}ms${result.truncated ? ' (输出已截断)' : ''}`;
  const parts = [head];
  if (result.error) parts.push(`error: ${result.error}`);
  if (result.hint) parts.push(`hint: ${result.hint}`);
  parts.push('--- stdout ---', result.stdout || '(empty)');
  parts.push('--- stderr ---', result.stderr || '(empty)');
  return parts.join('\n');
}
