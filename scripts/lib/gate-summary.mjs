/**
 * 结构化门禁汇总器（Chunk P0-B）。
 *
 * 动机：`node --test`、`doctor`、冒烟脚本的失败各有各的形态，而调用方要的只是
 * 「哪一阶段 / 哪一类失败 / 首个失败在哪一行 / 全量日志在哪」——
 *   · TAP 与 spec 报告器把断言失败打在 **stdout**，Windows 上 stderr 往往是空的；
 *   · 超时被强杀时 exitCode 是 `null`，只看 stderr 就只剩一句「失败了」；
 *   · 解释器或脚本路径不存在（ENOENT / EACCES / 跨盘符拒绝）根本没跑起来，
 *     却和「跑起来后崩了」被同等对待，排查方向完全不同。
 * 三者混在一起，主控只能通读全量日志，这正是要消灭的上下文成本。
 *
 * 本模块把「执行 + 分类 + 有界摘要 + 全量日志落盘」收成一处：
 *   - `exitCategory` 五类互斥：passed / not_started / timeout / assertion_failed / runtime_error
 *   - `firstFailure` 同时扫 stdout 与 stderr（`doctor.mjs` 的失败只打在 stdout）
 *   - stdout / stderr 各自独立的 **字节**预算（默认 head 1536B + tail 1536B），
 *     单行 100KB 也打不穿上下文
 *   - 全量输出落 `.gate-logs/<stamp>-<stage>.log`，摘要里只留路径
 *   - `candidateSnapshot`（gitHead + dirtyFiles + dirtyHash + snapshotId）
 *     让「同一份候选代码」上的多阶段结果可以互相印证
 *
 * 设计约束：runner 可注入（单测因此完全不碰 `child_process`），
 * 只有默认 runner 才真的起子进程。
 */

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

/** 阶段结论分类（互斥）。 */
export const EXIT_CATEGORY = Object.freeze({
  PASSED: 'passed',
  NOT_STARTED: 'not_started',
  TIMEOUT: 'timeout',
  ASSERTION_FAILED: 'assertion_failed',
  RUNTIME_ERROR: 'runtime_error',
});

/** 单侧（head 或 tail）默认字节预算。 */
export const DEFAULT_BYTE_BUDGET = 1536;
/** 单阶段默认超时。 */
export const DEFAULT_STAGE_TIMEOUT_MS = 240_000;
/** 默认单流最大捕获量，超出后停止累积（防止日志打爆内存）。 */
export const DEFAULT_MAX_CAPTURE_BYTES = 32 * 1024 * 1024;

/** 这些错误码一律视为「进程没起来」。 */
const NOT_STARTED_CODES = Object.freeze([
  'ENOENT',
  'EACCES',
  'EPERM',
  'ENOEXEC',
  'EXDEV',
  'ENOTDIR',
  'EINVAL',
  'UNKNOWN',
]);

/** 错误文本里出现这些片段也视为「没起来」（覆盖 Windows 跨盘符 / UNC 拒绝）。 */
const NOT_STARTED_HINTS = Object.freeze([
  'cross-drive',
  'cross drive',
  '跨盘符',
  'UNC',
  'not recognized',
  '不是内部或外部命令',
  '拒绝访问',
  'Access is denied',
]);

/** 断言型失败标记（只在退出码非 0 时用于细分 assertion_failed 与 runtime_error）。 */
const ASSERTION_HINTS = Object.freeze(['not ok ', '✖', 'AssertionError', 'ERR_ASSERTION']);

/** Node `node --test` 汇总行里通过/失败数的前缀符号 `ℹ`。 */
const INFO_MARK = String.fromCharCode(0x2139);

// --------------------------------------------------------------- 字节安全截断

function toText(value) {
  if (value == null) return '';
  if (Buffer.isBuffer(value)) return value.toString('utf8');
  return String(value);
}

/** 丢掉尾部不完整的 UTF-8 序列（避免切出一个替换字符）。 */
function trimIncompleteUtf8Tail(buf) {
  if (buf.length === 0) return buf;
  let i = buf.length - 1;
  while (i >= 0 && (buf[i] & 0xc0) === 0x80) i -= 1;
  if (i < 0) return buf;
  const lead = buf[i];
  let need = 1;
  if ((lead & 0xe0) === 0xc0) need = 2;
  else if ((lead & 0xf0) === 0xe0) need = 3;
  else if ((lead & 0xf8) === 0xf0) need = 4;
  return buf.length - i < need ? buf.subarray(0, i) : buf;
}

/** 丢掉头部不完整的 UTF-8 续字节（从下一个字符起点开始）。 */
function trimIncompleteUtf8Head(buf) {
  let i = 0;
  while (i < buf.length && (buf[i] & 0xc0) === 0x80) i += 1;
  return i === 0 ? buf : buf.subarray(i);
}

/**
 * 按**字节**把文本截成 head / tail 两段，而不是按行数。
 *
 * 为什么必须按字节：一行 100KB 的压缩输出或超长断言消息，按行数截取时
 * 「取最后 40 行」等于原样吞下整个 100KB，上下文照样被打穿。
 */
export function truncateOutput(text, budget = DEFAULT_BYTE_BUDGET) {
  const source = Buffer.isBuffer(text) ? text : Buffer.from(toText(text), 'utf8');
  const totalBytes = source.length;
  const limit = Number.isInteger(budget) && budget > 0 ? budget : DEFAULT_BYTE_BUDGET;
  if (totalBytes <= limit) {
    const whole = source.toString('utf8');
    return { head: whole, tail: whole, bytes: totalBytes, truncated: false };
  }
  const head = trimIncompleteUtf8Tail(source.subarray(0, limit)).toString('utf8');
  const tail = trimIncompleteUtf8Head(source.subarray(totalBytes - limit)).toString('utf8');
  return { head, tail, bytes: totalBytes, truncated: true };
}

// ------------------------------------------------------------------- 快照绑定

/**
 * 生成 `candidateSnapshot`：同一份候选代码上的多阶段结果必须能互相印证。
 *
 * `dirtyFiles` 可传变更行数组（做内容摘要）或直接传数量；
 * `snapshotId` 可由 `--snapshot-id` 显式钉住，否则由 `gitHead + dirtyHash` 派生。
 */
export function buildCandidateSnapshot({ gitHead = null, dirtyFiles = [], dirtyHash = null, snapshotId = null } = {}) {
  const list = Array.isArray(dirtyFiles) ? dirtyFiles.map((line) => String(line).trimEnd()).filter(Boolean).sort() : [];
  const count = Array.isArray(dirtyFiles) ? list.length : Number.isInteger(dirtyFiles) ? dirtyFiles : 0;
  const hash =
    dirtyHash ||
    createHash('sha256')
      .update(`${gitHead || 'nogit'}\n${count}\n${list.join('\n')}`, 'utf8')
      .digest('hex')
      .slice(0, 12);
  const head = gitHead || 'nogit';
  return {
    gitHead: gitHead || null,
    dirtyFiles: count,
    dirtyHash: String(hash),
    snapshotId: snapshotId || `${head.slice(0, 7)}-${hash}`,
  };
}

/** 默认 git 探针：短 sha + porcelain 变更行。 */
export function createGitProbe({ cwd = process.cwd(), gitBinary = 'git', timeoutMs = 15_000 } = {}) {
  return (args) => {
    try {
      const res = spawnSync(gitBinary, args, {
        cwd,
        encoding: 'utf8',
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 8 * 1024 * 1024,
      });
      return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '', error: res.error || null };
    } catch (error) {
      return { status: null, stdout: '', stderr: '', error };
    }
  };
}

/**
 * 读真实仓库的候选快照。git 缺失 / 非 git 仓库时不抛错，
 * 只把 `gitHead` 留空——门禁本身不该因为探针失败而中断。
 */
export function readCandidateSnapshot({ cwd = process.cwd(), snapshotId = null, git = null } = {}) {
  const probe = git || createGitProbe({ cwd });
  let gitHead = null;
  let dirtyFiles = [];
  try {
    const head = probe(['rev-parse', '--short', 'HEAD']);
    if (head && head.status === 0) gitHead = String(head.stdout || '').trim() || null;
  } catch {
    /* 非 git 仓库 */
  }
  try {
    const status = probe(['status', '--porcelain']);
    if (status && status.status === 0) {
      dirtyFiles = String(status.stdout || '')
        .split('\n')
        .map((line) => line.trimEnd())
        .filter(Boolean);
    }
  } catch {
    /* 忽略探针异常 */
  }
  return buildCandidateSnapshot({ gitHead, dirtyFiles, snapshotId });
}

// --------------------------------------------------------------- 首个失败抽取

function limitText(text, max = 300) {
  const value = toText(text).trim();
  return value.length <= max ? value : `${value.slice(0, max)}…`;
}

/** 去掉 spec 报告器行尾的耗时 `(2.3ms)`。 */
function stripDuration(text) {
  const value = toText(text).trim();
  if (!value.endsWith(')')) return value;
  const open = value.lastIndexOf('(');
  if (open < 0) return value;
  const inner = value.slice(open + 1, -1).trim();
  return /^[0-9]+([.][0-9]+)?(ms|s|m|h)$/.test(inner) ? value.slice(0, open).trim() : value;
}

/** 从一个文件路径锚点里剥掉 `file://`、`./` 与仓库前缀，统一成 `path:line`。 */
function normalizeAnchor(raw, cwd) {
  let value = toText(raw).trim();
  if (!value) return null;
  value = value.split('\\').join('/');
  if (value.startsWith('file://')) {
    value = value.slice('file://'.length);
    if (value.startsWith('/')) value = value.slice(1);
  }
  while (value.startsWith('./')) value = value.slice(2);
  if (cwd) {
    const base = toText(cwd).split('\\').join('/').replace(/\/+$/, '');
    if (base && value.startsWith(`${base}/`)) value = value.slice(base.length + 1);
  }
  return value || null;
}

/**
 * 在文本里找 `path:line` 锚点。
 * 优先看 `location: '...'`（`node --test` TAP 的标准位置），再退回全文扫描。
 */
function findAnchor(text, cwd) {
  const source = toText(text);
  if (!source) return null;
  const chunks = [];
  const at = source.indexOf('location:');
  if (at >= 0) chunks.push(source.slice(at + 'location:'.length, at + 320));
  chunks.push(source);
  for (const chunk of chunks) {
    const match = /((?:[A-Za-z]:)?[^ '"()]+[.](?:mjs|cjs|js|ts|tsx|jsx|json|ps1|py)):([0-9]+)/.exec(chunk);
    if (match) return normalizeAnchor(`${match[1]}:${match[2]}`, cwd);
  }
  return null;
}

/** 识别单行失败标记；返回 `{ assertion, kind }` 或 null。 */
function matchFailureMarker(line) {
  const value = toText(line).trim();
  if (!value) return null;
  if (value.startsWith('not ok')) {
    const rest = value.slice('not ok'.length).trim();
    const digits = /^[0-9]+/.exec(rest);
    let body = digits ? rest.slice(digits[0].length).trim() : rest;
    while (body.length && '-–—:'.includes(body[0])) body = body.slice(1).trim();
    return { assertion: body, kind: 'tap' };
  }
  if (value.startsWith('✖')) return { assertion: stripDuration(value.slice(1)), kind: 'spec' };
  if (value.startsWith('✗')) return { assertion: stripDuration(value.slice(1)), kind: 'check' };
  if (value.startsWith('AssertionError')) return { assertion: value, kind: 'assert' };
  if (value.startsWith('ERR_ASSERTION')) return { assertion: value, kind: 'assert' };
  if (value.startsWith('Error:')) return { assertion: value, kind: 'error' };
  return null;
}

/**
 * 抽取首个失败。
 *
 * **必须同时扫 stdout 与 stderr**：`node --test` 把断言失败打在 stdout，
 * `doctor.mjs` 的 `✗ [项] 说明` 也只打在 stdout；只看 stderr 会得到空结论。
 */
export function extractFirstFailure({ stdout = '', stderr = '', cwd = null } = {}) {
  const streams = [
    { stream: 'stdout', text: toText(stdout) },
    { stream: 'stderr', text: toText(stderr) },
  ];

  for (const item of streams) {
    const lines = item.text.split('\n');
    for (let index = 0; index < lines.length; index += 1) {
      const marker = matchFailureMarker(lines[index]);
      if (!marker) continue;
      const after = lines.slice(index).join('\n');
      const anchor = findAnchor(after, cwd) || findAnchor(item.text, cwd);
      return {
        assertion: limitText(marker.assertion) || null,
        sourceAnchor: anchor,
        stream: item.stream,
      };
    }
  }

  for (const item of streams) {
    const line = item.text.split('\n').map((entry) => entry.trim()).find(Boolean);
    if (!line) continue;
    return { assertion: limitText(line), sourceAnchor: findAnchor(item.text, cwd), stream: item.stream };
  }

  return { assertion: null, sourceAnchor: null, stream: null };
}

// --------------------------------------------------------------------- 分类

function looksNotStarted(error) {
  const code = error && error.code ? String(error.code) : '';
  if (code && NOT_STARTED_CODES.includes(code)) return true;
  const message = toText(error && error.message);
  return NOT_STARTED_HINTS.some((hint) => message.includes(hint));
}

function hasAssertionMarker(stdout, stderr) {
  const text = `${toText(stdout)}\n${toText(stderr)}`;
  return ASSERTION_HINTS.some((hint) => text.includes(hint));
}

/**
 * 五类互斥分类。
 *
 * 关键边界：
 *   - 没起来（ENOENT / EACCES / 跨盘符拒绝）→ `not_started`，不是 `runtime_error`；
 *   - 超时强杀（`exitCode === null` 且无信号、stderr 为空）→ `timeout`，不是模糊报错；
 *   - 退出码非 0 且带断言标记 → `assertion_failed`。
 */
export function classifyStage({
  started = true,
  timedOut = false,
  exitCode = null,
  signal = null,
  stdout = '',
  stderr = '',
} = {}) {
  if (!started) return EXIT_CATEGORY.NOT_STARTED;
  if (timedOut) return EXIT_CATEGORY.TIMEOUT;
  if (exitCode === 0) return EXIT_CATEGORY.PASSED;
  if (exitCode === null) {
    if (signal) return EXIT_CATEGORY.TIMEOUT;
    if (!toText(stderr).trim()) return EXIT_CATEGORY.TIMEOUT;
    return EXIT_CATEGORY.RUNTIME_ERROR;
  }
  if (hasAssertionMarker(stdout, stderr)) return EXIT_CATEGORY.ASSERTION_FAILED;
  return EXIT_CATEGORY.RUNTIME_ERROR;
}

// -------------------------------------------------------------------- runner

/**
 * 默认 runner：真的起子进程，自己管超时与强杀。
 *
 * 契约（可注入的 runner 只需照此返回）：
 *   `{ started, exitCode, signal, stdout, stderr, timedOut, error }`
 *   - `started: false` + `error.code = 'ENOENT'` 表示没起来；
 *   - `timedOut: true` 表示被超时强杀。
 */
export function createSpawnRunner({ maxCaptureBytes = DEFAULT_MAX_CAPTURE_BYTES, killGraceMs = 3000 } = {}) {
  return function spawnRunner(stage, context = {}) {
    const timeoutMs =
      Number.isInteger(stage && stage.timeoutMs) && stage.timeoutMs > 0
        ? stage.timeoutMs
        : Number.isInteger(context.timeoutMs) && context.timeoutMs > 0
          ? context.timeoutMs
          : DEFAULT_STAGE_TIMEOUT_MS;
    const cwd = (stage && stage.cwd) || context.cwd || process.cwd();
    const args = (stage && Array.isArray(stage.args) && stage.args) || [];
    const env = (stage && stage.env) || process.env;

    return new Promise((settle) => {
      let child;
      try {
        child = spawn(stage && stage.cmd ? stage.cmd : '', args, {
          cwd,
          env,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (error) {
        settle({ started: false, exitCode: null, signal: null, stdout: '', stderr: '', timedOut: false, error });
        return;
      }

      const chunks = { stdout: [], stderr: [] };
      const sizes = { stdout: 0, stderr: 0 };
      let settled = false;
      let timedOut = false;
      let killTimer = null;

      const collect = (key) => (buffer) => {
        sizes[key] += buffer.length;
        if (sizes[key] <= maxCaptureBytes) chunks[key].push(buffer);
      };
      if (child.stdout) child.stdout.on('data', collect('stdout'));
      if (child.stderr) child.stderr.on('data', collect('stderr'));

      const finish = (patch) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        settle({
          stdout: Buffer.concat(chunks.stdout).toString('utf8'),
          stderr: Buffer.concat(chunks.stderr).toString('utf8'),
          ...patch,
        });
      };

      const timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill('SIGTERM');
        } catch {
          /* 已退出 */
        }
        killTimer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            /* 已退出 */
          }
        }, killGraceMs);
      }, timeoutMs);

      child.on('error', (error) => {
        finish({ started: false, exitCode: null, signal: null, timedOut, error });
      });
      child.on('close', (code, signal) => {
        finish({ started: true, exitCode: Number.isInteger(code) ? code : null, signal: signal || null, timedOut, error: null });
      });
    });
  };
}

/** 模块级默认 runner 实例。 */
export const defaultSpawnRunner = createSpawnRunner();

// ------------------------------------------------------------------- 日志落盘

/** `20261208-221700`（本地时间）。 */
export function formatStamp(date = new Date()) {
  const pad = (value, width = 2) => String(value).padStart(width, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function safeStageName(name, index) {
  const value = toText(name)
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return value || `stage-${index + 1}`;
}

function writeStageLog({ logDir, stageName, index, stamp, stage, cwd, record, stdout, stderr }) {
  if (!logDir) return null;
  try {
    mkdirSync(logDir, { recursive: true });
    const file = join(logDir, `${stamp}-${safeStageName(stageName, index)}.log`);
    const args = (stage && Array.isArray(stage.args) && stage.args) || [];
    const header = [
      `# stage: ${stageName || `stage-${index + 1}`}`,
      `# cmd: ${(stage && stage.cmd) || '(none)'} ${args.join(' ')}`.trimEnd(),
      `# cwd: ${cwd}`,
      `# snapshotId: ${record.snapshotId || '(none)'}`,
      `# exitCategory: ${record.exitCategory}`,
      `# exitCode: ${record.exitCode === null ? 'null' : record.exitCode}`,
      `# signal: ${record.signal || '-'}`,
      `# elapsedMs: ${record.elapsedMs}`,
      `# startedAt: ${new Date(record.startedAtMs).toISOString()}`,
    ].join('\n');
    const body = [
      header,
      `# ----- stdout (${Buffer.byteLength(stdout, 'utf8')} B) -----`,
      stdout,
      `# ----- stderr (${Buffer.byteLength(stderr, 'utf8')} B) -----`,
      stderr,
      '',
    ].join('\n');
    writeFileSync(file, body, 'utf8');
    return file.split('\\').join('/');
  } catch {
    return null;
  }
}

// --------------------------------------------------------------------- 执行

/**
 * 跑单个阶段并产出结构化记录。
 *
 * @returns {Promise<{ record: object, raw: { stdout: string, stderr: string } }>}
 */
export async function runGateStage(stage, options = {}) {
  const {
    cwd = process.cwd(),
    logDir = null,
    byteBudget = DEFAULT_BYTE_BUDGET,
    runner = defaultSpawnRunner,
    stamp = null,
    index = 0,
    snapshotId = null,
  } = options;

  const stageCwd = stage && stage.cwd ? resolve(cwd, stage.cwd) : cwd;
  const startedAtMs = Date.now();
  let outcome;
  try {
    outcome = await runner(stage || {}, { cwd: stageCwd, timeoutMs: (stage && stage.timeoutMs) || DEFAULT_STAGE_TIMEOUT_MS });
  } catch (error) {
    outcome = { started: false, error };
  }
  const elapsedMs = Math.max(0, Date.now() - startedAtMs);

  const error = (outcome && outcome.error) || null;
  const started = !outcome || outcome.started !== false ? true : false;
  const exitCode = outcome && Number.isInteger(outcome.exitCode) ? outcome.exitCode : null;
  const signal = outcome && typeof outcome.signal === 'string' ? outcome.signal : null;
  const timedOut = Boolean(outcome && outcome.timedOut === true);
  const stdout = toText(outcome && outcome.stdout);
  const stderr = toText(outcome && outcome.stderr);

  const effectiveStarted = started && !(error && looksNotStarted(error) && exitCode === null);
  const exitCategory = classifyStage({ started: effectiveStarted, timedOut, exitCode, signal, stdout, stderr });

  const firstFailure = exitCategory === EXIT_CATEGORY.PASSED
    ? null
    : extractFirstFailure({ stdout, stderr, cwd: stageCwd });
  if (firstFailure && !firstFailure.assertion && error) {
    const code = error.code ? String(error.code) : 'spawn';
    firstFailure.assertion = limitText(`${code}：${toText(error.message) || String(error)}`);
  }

  const out = truncateOutput(stdout, byteBudget);
  const err = truncateOutput(stderr, byteBudget);

  const record = {
    name: (stage && stage.name) || `stage-${index + 1}`,
    exitCategory,
    exitCode,
    signal,
    elapsedMs,
    firstFailure,
    stdoutHead: out.head,
    stdoutTail: out.tail,
    stderrHead: err.head,
    stderrTail: err.tail,
    truncated: {
      stdoutBytes: out.bytes,
      stderrBytes: err.bytes,
      stdoutTruncated: out.truncated,
      stderrTruncated: err.truncated,
    },
    fullLogPath: null,
  };

  record.fullLogPath = writeStageLog({
    logDir,
    stageName: record.name,
    index,
    stamp: stamp || formatStamp(new Date(startedAtMs)),
    stage,
    cwd: stageCwd,
    record: { ...record, snapshotId, startedAtMs },
    stdout,
    stderr,
  });

  return { record, raw: { stdout, stderr } };
}

/**
 * 顺序执行多个阶段，汇总成一份结构化报告。
 *
 * 默认 fail-fast（与 `gate-and-sync.mjs` 原语义一致：一步失败立即停下）。
 * `onStageStart` / `onStage` 供调用方做流式输出；`onStage` 能拿到**全量**
 * 原始输出用于解析计数（摘要里永远只放有界片段）。
 *
 * @returns {Promise<{ candidateSnapshot: object, overallPassed: boolean, stages: object[] }>}
 */
export async function runGateStages({
  stages = [],
  cwd = process.cwd(),
  logDir = null,
  snapshot = null,
  runner = defaultSpawnRunner,
  byteBudget = DEFAULT_BYTE_BUDGET,
  stopOnFailure = true,
  stamp = null,
  onStageStart = null,
  onStage = null,
} = {}) {
  const candidateSnapshot = snapshot || buildCandidateSnapshot({});
  const runStamp = stamp || formatStamp(new Date());
  const total = stages.length;
  const records = [];

  for (let index = 0; index < total; index += 1) {
    const stage = stages[index];
    if (typeof onStageStart === 'function') onStageStart({ index, total, stage });
    const { record, raw } = await runGateStage(stage, {
      cwd,
      logDir,
      byteBudget,
      runner,
      stamp: runStamp,
      index,
      snapshotId: candidateSnapshot.snapshotId,
    });
    records.push(record);
    if (typeof onStage === 'function') onStage(record, { index, total, stage, stdout: raw.stdout, stderr: raw.stderr });
    if (stopOnFailure && record.exitCategory !== EXIT_CATEGORY.PASSED) break;
  }

  return {
    candidateSnapshot,
    overallPassed: records.every((record) => record.exitCategory === EXIT_CATEGORY.PASSED),
    stages: records,
  };
}

/** 供调用方复用的 `ℹ pass N` 解析（`node --test` 汇总行）。 */
export function parseTestSummary(stdout) {
  const text = toText(stdout);
  const pick = (label) => {
    const prefix = `${INFO_MARK} ${label} `;
    const line = text
      .split('\n')
      .map((entry) => entry.trim())
      .find((entry) => entry.startsWith(prefix));
    if (!line) return null;
    const digits = line.match(/[0-9]+/g);
    return digits && digits.length ? Number(digits[0]) : null;
  };
  return { pass: pick('pass'), fail: pick('fail') };
}
