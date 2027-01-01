import { DSH_MANAGE_ACTIONS, DSH_MANAGE_FIELDS, DSH_MANAGE_HELP } from './dsh-session-management.mjs';
import { mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import {
  MODEL_CATALOG,
  TIER_NAMES,
  TIERS,
  hasAgyCli,
  probeCliModelsAsync,
  resolveAgyBinary,
  runAgy,
} from './agy-driver.mjs';
import { probeAgyUsage, getCachedAgyUsage } from './usage-probe.mjs';
import { readSharedSettings, ignoresQuota } from './plugin-settings.mjs';
import { resolveAgyDispatchSelection } from './model-router.mjs';
import { cancelAcpSession, getAcpStats } from './acp-driver.mjs';
import { evaluateAcpPermission } from './permission-policy.mjs';
import { pickAutoResumeConversation, sanitizeUntrustedText, wrapUntrustedAgyInbox } from './bridge-store.mjs';
import {
  agyModelForComplexity,
  composeRoutingHint,
  formatRouteAdvice,
  routeTask,
  routeTaskAsync,
  shouldSkipRouterLlm,
} from './task-router.mjs';
import { formatBridgeStatsLine, summarizeBridgeAudit } from './audit-stats.mjs';
import { checkPluginCodeFreshness } from './code-freshness.mjs';
import { planChunks } from './chunk-planner.mjs';
// B4：异步 Job 运行时（agy_run async / agy_status / agy_wait / agy_cancel）。
import { DEFAULT_JOB_BUDGETS, getSharedRuntime, resolveJobsRoot } from './job-runtime.mjs';
import { computeEffectiveWaitBudget, normalizeWaitOutcome } from './wait-contract.mjs';

/** 插件根目录（本文件位于 `<root>/lib/dsh-tools.mjs`），供 P-03 代码新鲜度扫描。 */
const PLUGIN_ROOT = resolvePath(fileURLToPath(new URL('..', import.meta.url)));

export const DEFAULT_MAX_OUTPUT_CHARS = 12_000;
const MIN_MAX_OUTPUT_CHARS = 500;
const MAX_MAX_OUTPUT_CHARS = 100_000;
const INBOX_MSG_MAX_CHARS = 500;

const SPILL_CLEANUP_INTERVAL_MS = 10 * 60 * 1000;
const SPILL_RETAIN_COUNT = 50;
const SPILL_RETAIN_MS = 7 * 24 * 60 * 60 * 1000;
let lastSpillCleanupAt = 0;

/** 仅供测试：重置落盘清理的节流时间戳。 */
export function resetSpillCleanupThrottle() {
  lastSpillCleanupAt = 0;
}

/**
 * 清理落盘输出目录：按 mtimeMs 降序只保留最新 retainCount 个、且未超过 retainMs 的 .md 文件。
 * 删除失败静默；目录不存在视为无事可做。返回 { scanned, removed, skipped }。
 */
export function cleanupSpillOutputs(outputDir, { now = Date.now(), retainCount = SPILL_RETAIN_COUNT, retainMs = SPILL_RETAIN_MS } = {}) {
  if (!outputDir) return { scanned: 0, removed: 0, skipped: true };
  let entries;
  try {
    entries = readdirSync(outputDir, { withFileTypes: true });
  } catch {
    return { scanned: 0, removed: 0, skipped: true };
  }
  const files = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.md')) continue;
    const filePath = join(outputDir, entry.name);
    try {
      files.push({ path: filePath, mtimeMs: statSync(filePath).mtimeMs });
    } catch {
      /* 读取失败的文件不参与清理 */
    }
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  let removed = 0;
  files.forEach((file, index) => {
    const expired = now - file.mtimeMs > retainMs;
    const overLimit = index >= retainCount;
    if (!expired && !overLimit) return;
    try {
      unlinkSync(file.path);
      removed += 1;
    } catch {
      /* 删除失败静默 */
    }
  });
  return { scanned: files.length, removed, skipped: false };
}

function maybeCleanupSpillOutputs(outputDir, now) {
  if (!(now - lastSpillCleanupAt >= SPILL_CLEANUP_INTERVAL_MS)) return null;
  lastSpillCleanupAt = now;
  try {
    return cleanupSpillOutputs(outputDir, { now });
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ *
 * 回包稀疏化（默认开启）
 *
 * DSH 侧工具出口的 `data` 默认稀疏：否定布尔、零值计数、null 占位、空集合与
 * 内部路由/耗时诊断一律省略；真正承载信息（非默认值、排障字段、业务字段）全部保留。
 * `verbose: true`（或环境变量 `DSH_BRIDGE_VERBOSE_RESPONSE=1`）原样返回完整 `data`。
 *
 * 规则表与 `agy-plugin/bin/lib/sparse-response.mjs` 冻结一致：AGY 侧薄客户端会被
 * 复制到家目录独立运行，两边**严禁互相 import**，只能靠同一套规则表对齐。
 * 内核模块 `./sparse-response.mjs`（三端仓 `core/sparse-response.mjs` 的对应物）
 * 一旦落地，`loadSparseApi()` 会自动优先复用它，本地实现只作兜底。
 * ------------------------------------------------------------------ */

/** 打开完整回包的环境变量：`1` / `true`（大小写与首尾空白不敏感）。 */
export const VERBOSE_RESPONSE_ENV = 'DSH_BRIDGE_VERBOSE_RESPONSE';

/** 环境变量里视为「开启 verbose」的取值。 */
const VERBOSE_RESPONSE_VALUES = new Set(['1', 'true']);

/** 正常态下恒省略的内部诊断/路由元数据。 */
const SPARSE_ALWAYS_DROP_KEYS = new Set([
  '_timing',
  '_route',
  '_scope',
  'traceId',
  'sinceSeqUsed',
  'sinceSeqSource',
  'messagesMode',
  'roles',
  'hostMethod',
  'promptTransport',
  'transport',
  'method',
  'source',
  'waitMode',
]);

/** 默认否定布尔：只在 `=== false` 时省略，`true` 一定保留。 */
const SPARSE_FALSY_KEYS = new Set([
  'stalled',
  'timedOut',
  'degraded',
  'reused',
  'merged',
  'clamped',
  'truncated',
  'compacted',
  'isNormalTimeout',
  'duplicate',
  'queued',
  'running',
  'replyReceived',
  'promptSent',
  'accepted',
]);

/** 零值噪声计数：只在 `=== 0` 时省略。 */
const SPARSE_ZERO_KEYS = new Set([
  'pendingApprovalsCount',
  'pendingAsksCount',
  'omittedIntermediateCount',
  'omittedCount',
]);

/** null / undefined 噪声（正常态省略）。 */
const SPARSE_NULL_KEYS = new Set(['ask', 'approval', 'activeToolName', 'error', 'reason', 'clampReason', 'wakeReason']);

/** 错误态下允许省略的空值键：仅这些，且仅当值为 null/undefined。 */
const SPARSE_ERROR_NULL_KEYS = new Set(['ask', 'approval', 'activeToolName']);

/** 空串噪声（正常态省略）。 */
const SPARSE_EMPTY_STRING_KEYS = new Set(['code', 'clampReason', 'reason', 'workspaceId', 'threadOrConvId', 'taskId']);

/** 空数组噪声（正常态省略）。 */
const SPARSE_EMPTY_ARRAY_KEYS = new Set(['notes', 'promptNotes', 'warnings', 'errors']);

/** 仅当 `clamped !== true && timedOut !== true` 时才省略的预算/耗时冗余字段。 */
const SPARSE_BUDGET_KEYS = new Set([
  'requestedWaitMs',
  'effectiveWaitMs',
  'stallTimeoutMs',
  'timeoutMs',
  'maxConcurrency',
  'wakeReason',
  'elapsedMs',
]);

/** `messages[].meta` 里视为「常规记账」的键：只含这些时整块 meta 省掉。 */
const SPARSE_ROUTINE_META_KEYS = new Set([
  'source',
  'final',
  'mode',
  'role',
  'kind',
  'at',
  'seq',
  'ts',
  'index',
  'part',
  'type',
]);

/**
 * 双端仓把这三个字段当作异步 Job 契约的一部分：`agy_run` 的 handle 恒报 `reused`、
 * `agy_wait` 恒报 `clamped` / `isNormalTimeout`，即使是 `false` 也携带「没有发生」
 * 这一信息（既有契约与单测按此断言）。稀疏裁剪后必须原样回填，否则等于改变接口。
 */
const DUAL_CONTRACT_KEEP_KEYS = Object.freeze(['reused', 'clamped', 'isNormalTimeout']);

/** @param {unknown} value @returns {boolean} 是否为可裁剪的纯记录。 */
function sparseIsPlainRecord(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** @param {unknown} value @returns {boolean} */
function isVerboseLocal(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  if (opts.verbose === true) return true;
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const raw = env?.[VERBOSE_RESPONSE_ENV];
  return typeof raw === 'string' && VERBOSE_RESPONSE_VALUES.has(raw.trim().toLowerCase());
}

/** @param {unknown} meta @returns {boolean} */
function sparseIsRoutineMeta(meta) {
  if (!sparseIsPlainRecord(meta)) return false;
  return Object.keys(meta).every((key) => SPARSE_ROUTINE_META_KEYS.has(key));
}

/** @param {unknown} value @returns {unknown} */
function sparseCompactValue(value) {
  if (Array.isArray(value)) return value.map((item) => sparseCompactValue(item));
  if (sparseIsPlainRecord(value)) return sparseCompactRecord(value);
  return value;
}

/** @param {unknown[]} list @returns {unknown[]} */
function sparseCompactMessages(list) {
  return list.map((item) => {
    if (!sparseIsPlainRecord(item)) return sparseCompactValue(item);
    if (!Object.prototype.hasOwnProperty.call(item, 'meta') || !sparseIsRoutineMeta(item.meta)) {
      return sparseCompactRecord(item);
    }
    /** @type {Record<string, unknown>} */
    const rest = {};
    for (const key of Object.keys(item)) {
      if (key === 'meta') continue;
      rest[key] = item[key];
    }
    return sparseCompactRecord(rest);
  });
}

/** @param {Record<string, unknown>} record @returns {Record<string, unknown>} */
function sparseCompactRecord(record) {
  const failing = record.ok === false;
  const status = typeof record.status === 'string' ? record.status : '';
  const keepBudget = record.clamped === true || record.timedOut === true;
  /** @type {Record<string, unknown>} */
  const out = {};

  for (const key of Object.keys(record)) {
    const value = record[key];

    // 错误姿态：除明显 null 噪声与 `_timing` 外全部保留（排障优先）。
    if (failing) {
      if (key === '_timing') continue;
      if ((value === null || value === undefined) && SPARSE_ERROR_NULL_KEYS.has(key)) continue;
      out[key] = sparseCompactValue(value);
      continue;
    }

    // 正常姿态：稀疏。
    if (SPARSE_ALWAYS_DROP_KEYS.has(key)) continue;
    if (value === false && SPARSE_FALSY_KEYS.has(key)) continue;
    if (value === 0 && SPARSE_ZERO_KEYS.has(key)) continue;
    if ((value === null || value === undefined) && SPARSE_NULL_KEYS.has(key)) continue;
    if (value === '' && (SPARSE_EMPTY_STRING_KEYS.has(key) || key === 'stderr')) continue;
    if (Array.isArray(value) && value.length === 0 && SPARSE_EMPTY_ARRAY_KEYS.has(key)) continue;
    if (!keepBudget && SPARSE_BUDGET_KEYS.has(key)) continue;

    // 重复状态：只在真的分叉时保留。
    if (key === 'waitStatus' && status !== '' && (value === status || status === 'completed')) continue;
    if (key === 'taskStatus' && status !== '' && (value === status || status === 'completed')) continue;

    if (key === 'messages' && Array.isArray(value)) {
      out[key] = sparseCompactMessages(value);
      continue;
    }

    out[key] = sparseCompactValue(value);
  }

  return out;
}

/**
 * 本地兜底实现的真实入口（导出名与内核模块对齐，便于两侧互换）。
 *
 * @template T
 * @param {T} payload
 * @param {{ verbose?: boolean, env?: Record<string, unknown> }} [options]
 * @returns {T}
 */
export function compactResponseLocal(payload, options = {}) {
  if (isVerboseLocal(options)) return payload;
  return /** @type {any} */ (sparseCompactValue(payload));
}

/** 稀疏裁剪后回填双端契约字段（只补回被裁掉的，绝不覆盖已有值）。 */
function restoreContractKeys(original, compacted) {
  if (!sparseIsPlainRecord(original) || !sparseIsPlainRecord(compacted)) return compacted;
  /** @type {Record<string, unknown>} | null */
  let out = null;
  for (const key of DUAL_CONTRACT_KEEP_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(original, key)) continue;
    if (Object.prototype.hasOwnProperty.call(compacted, key)) continue;
    if (out === null) out = { ...compacted };
    out[key] = original[key];
  }
  return out === null ? compacted : out;
}

let sparseApiPromise = null;

/**
 * 回包稀疏化 API 的懒加载入口：优先复用内核 `./sparse-response.mjs`（三端仓
 * `core/sparse-response.mjs` 的对应物），模块缺失或导出不全时回退本地同规则实现。
 * 结果按进程缓存，失败只降级、绝不抛错。
 *
 * @returns {Promise<{ compactResponse: (payload: any, options?: object) => any, isVerboseResponse: (options?: object) => boolean, source: 'kernel'|'local' }>}
 */
export function loadSparseApi() {
  if (sparseApiPromise === null) {
    sparseApiPromise = (async () => {
      try {
        const mod = await import('./sparse-response.mjs');
        if (typeof mod?.compactResponse === 'function' && typeof mod?.isVerboseResponse === 'function') {
          return { compactResponse: mod.compactResponse, isVerboseResponse: mod.isVerboseResponse, source: 'kernel' };
        }
      } catch {
        /* 内核模块尚未落地：用本地同规则实现兜底 */
      }
      return { compactResponse: compactResponseLocal, isVerboseResponse: isVerboseLocal, source: 'local' };
    })();
  }
  return sparseApiPromise;
}

/**
 * 工具出口的统一裁剪：`text` 是各工具精心组织的摘要，保持原样；只裁剪 `data`，
 * 并把双端契约字段回填。`verbose` 原样放行。
 *
 * @param {unknown} result
 * @param {{ verbose?: boolean }} [options]
 * @returns {Promise<unknown>}
 */
async function shapeToolResult(result, options = {}) {
  if (!sparseIsPlainRecord(result)) return result;
  if (!Object.prototype.hasOwnProperty.call(result, 'data') || result.data === undefined) return result;
  const api = await loadSparseApi();
  if (api.isVerboseResponse({ verbose: options.verbose === true })) return result;
  const compacted = restoreContractKeys(result.data, api.compactResponse(result.data, { verbose: false }));
  if (compacted === result.data) return result;
  return { ...result, data: compacted };
}

const OUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    text: { type: 'string' },
    data: {},
  },
  required: ['text'],
};

function makeTool({ name, description, properties = {}, required = [], execute }) {
  return {
    name,
    description,
    parameters: {
      type: 'object',
      properties: {
        ...properties,
        // 传输层开关：决定 `data` 是否稀疏，不参与任何业务分支（每个工具都有）。
        verbose: {
          type: 'boolean',
          description:
            '返回未裁剪的完整 data（默认 false=稀疏；也可用环境变量 DSH_BRIDGE_VERBOSE_RESPONSE=1 全局打开）。',
        },
      },
      required,
      additionalProperties: false,
    },
    output: {
      schema: OUT_SCHEMA,
      render(_args, value) {
        return [{ type: 'text', text: String(value?.text ?? '') }];
      },
    },
    async execute(args, exec) {
      const raw = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
      // `verbose` 先摘掉：任何工具的业务参数表里都没有它，绝不能让下面的白名单校验
      // 把它判成 unknown argument。
      const input = { ...raw };
      const verboseRequested = input.verbose === true;
      delete input.verbose;
      for (const key of Object.keys(input)) {
        if (!Object.prototype.hasOwnProperty.call(properties, key)) {
          throw new Error(`${name}: unknown argument "${key}"`);
        }
      }
      for (const key of required) {
        if (input[key] === undefined || input[key] === null) {
          throw new Error(`${name}: missing required argument "${key}"`);
        }
      }
      const result = await execute(input, exec);
      return await shapeToolResult(result, { verbose: verboseRequested });
    },
  };
}

function callerSessionId(exec) {
  const s = exec?.agent?.session?.id ?? exec?.agent?.id;
  return typeof s === 'string' && s ? s : '';
}

async function resolveCallerCwd(ctx, exec, dshSessionId) {
  const direct = exec?.agent?.session?.cwd ?? exec?.session?.cwd;
  if (typeof direct === 'string' && direct.trim()) return direct.trim();
  if (!dshSessionId) return '';
  try {
    const sc = typeof ctx?.get === 'function' ? ctx.get('sessionController') : ctx?.sessionController;
    if (sc && typeof sc.list === 'function') {
      const listed = await sc.list({}, AbortSignal.timeout(1500));
      const hit = (listed?.items || []).find((item) => item?.sessionId === dshSessionId);
      if (typeof hit?.cwd === 'string' && hit.cwd.trim()) return hit.cwd.trim();
    }
  } catch {
    /* ignore */
  }
  return '';
}

export function clampMaxOutputChars(val, fallback = DEFAULT_MAX_OUTPUT_CHARS) {
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.max(MIN_MAX_OUTPUT_CHARS, Math.min(MAX_MAX_OUTPUT_CHARS, Math.floor(n)));
}

/** 提取 ACP 权限回调里的命令文本；兼容 CommandLine / Command / command / cmd。 */
export function extractToolCommand(toolCall) {
  const args = toolCall?.args || {};
  return String(args.CommandLine || args.Command || args.command || args.cmd || '');
}

/**
 * 统一 ACP camelCase 与 CLI snake_case 的 usage 字段，输出固定 camelCase。
 * 缺失字段为 null，不伪造 0。
 */
export function normalizeUsage(usage) {
  const pick = (...keys) => {
    for (const key of keys) {
      const raw = usage?.[key];
      if (raw === null || raw === undefined || raw === '') continue;
      const n = Number(raw);
      if (Number.isFinite(n)) return n;
    }
    return null;
  };
  return {
    totalTokens: pick('totalTokens', 'total_tokens'),
    inputTokens: pick('inputTokens', 'input_tokens'),
    outputTokens: pick('outputTokens', 'output_tokens'),
    cachedReadTokens: pick('cachedReadTokens', 'cached_read_tokens'),
  };
}

/**
 * T5：白名单轻量重试。
 * 只重试「瞬时」类失败（EMPTY_RESULT / UPSTREAM_ERROR）且总耗时仍小于 ceiling 的回合；
 * TIMEOUT、PERMISSION_DENIED、以及任何已耗时 >= ceiling 的失败都不重试——
 * 超时重试只会把账单与等待时间翻倍，权限拒绝重试也不会改变结论。
 */
export const RETRYABLE_AGY_CODES = Object.freeze(['EMPTY_RESULT', 'UPSTREAM_ERROR']);
export const DEFAULT_RETRY_BACKOFF_MS = 1500;
export const DEFAULT_RETRY_ELAPSED_CEILING_MS = 60_000;

const defaultRetrySleep = (ms, signal) => delay(ms, undefined, { signal });

/** 判断一次失败的 agy_run 结果是否属于白名单可重试失败（纯函数，便于单测）。 */
export function isRetryableAgyFailure(
  res,
  { elapsedCeilingMs = DEFAULT_RETRY_ELAPSED_CEILING_MS, codes = RETRYABLE_AGY_CODES } = {},
) {
  if (!res || res.ok !== false) return false;
  if (!codes.includes(String(res.code || ''))) return false;
  // 防跨层重试放大：ACP 已经失败并回退过一次 CLI（fallbackFrom === 'acp'），外层若再重试，
  // 单次 agy_run 会变成 4 次进程拉起（ACP + CLI 各两轮）。注意模型自动降级也会写
  // fallbackFrom（值是模型 id），那条路径仍应允许重试，所以只拦 'acp'。
  if (res.fallbackFrom === 'acp') return false;
  if (res.retried === true) return false;
  return Number(res.elapsedMs || 0) < Number(elapsedCeilingMs);
}

/**
 * 执行一轮 agy_run，命中白名单瞬时失败时退避后重试至多 `maxRetries` 次。
 * 返回值始终带 `retried`（是否真的发生过重试）与 `firstErrorCode`（第一次失败的 code，未重试时为空串）。
 * `sleep` 可注入，测试里传同步桩即可零等待。
 */
export async function runAgyWithRetry(
  runFn,
  {
    retryBackoffMs = DEFAULT_RETRY_BACKOFF_MS,
    sleep = defaultRetrySleep,
    signal,
    elapsedCeilingMs = DEFAULT_RETRY_ELAPSED_CEILING_MS,
    maxRetries = 1,
  } = {},
) {
  if (typeof runFn !== 'function') throw new TypeError('runAgyWithRetry: runFn 必须是函数');
  signal?.throwIfAborted();
  const first = await runFn();
  signal?.throwIfAborted();
  const retries = Math.max(0, Math.floor(Number(maxRetries) || 0));
  if (retries < 1 || !isRetryableAgyFailure(first, { elapsedCeilingMs })) {
    return { ...(first || {}), retried: false, firstErrorCode: '' };
  }
  try {
    await sleep(Math.max(0, Number(retryBackoffMs) || 0), signal);
  } catch {
    /* 退避失败也继续重试：重试本身比等待更重要 */
  }
  signal?.throwIfAborted();
  const second = await runFn();
  signal?.throwIfAborted();
  return {
    ...(second || { ok: false, code: 'RETRY_NO_RESULT' }),
    retried: true,
    firstErrorCode: String(first.code || ''),
  };
}

export function capOutputWithSpill(text, { maxChars = DEFAULT_MAX_OUTPUT_CHARS, conversationId = '', outputDir = '', now } = {}) {
  const raw = String(text ?? '');
  const dir = outputDir || join(homedir(), '.dsh', 'agy-outputs');
  const cleanupNow = Number.isFinite(now) ? now : Date.now();
  if (raw.length <= maxChars) {
    maybeCleanupSpillOutputs(dir, cleanupNow);
    return { text: raw, truncated: false, totalChars: raw.length, outputFile: '' };
  }
  const safeCid = String(conversationId || 'agy').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24) || 'agy';
  const filePath = join(dir, `${safeCid}-${Date.now()}.md`);
  let savedPath = '';
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(filePath, raw, 'utf8');
    savedPath = filePath;
  } catch {
    /* best effort */
  }
  maybeCleanupSpillOutputs(dir, cleanupNow);

  const headLen = Math.max(200, Math.floor(maxChars * 0.8));
  const tailLen = Math.max(100, maxChars - headLen);
  const head = raw.slice(0, headLen).trimEnd();
  const tail = raw.slice(-tailLen).trimStart();
  const notice = savedPath
    ? `\n\n...[已截断：原文共 ${raw.length} 字符，超出上限 ${maxChars}；完整输出已保存至 ${savedPath}]...\n\n`
    : `\n\n...[已截断：原文共 ${raw.length} 字符，超出上限 ${maxChars}]...\n\n`;

  return {
    text: head + notice + tail,
    truncated: true,
    totalChars: raw.length,
    outputFile: savedPath,
  };
}

/**
 * `agy_steer` 目标解析（纯函数，便于单测）：
 * - 具体 conversationId（非空且非 '*'）→ 定向；
 * - conversationId === '*' 或 broadcast === true → 广播，仅 user/system 允许（terminate 必须拒绝）；
 * - 省略目标 → 回落到当前 DSH 会话绑定的 AGY 会话，未命中返回清晰错误。
 */
export function resolveSteerTarget({ conversationId = '', broadcast = false, mode = 'user', boundConversationId = '' } = {}) {
  const cid = typeof conversationId === 'string' ? conversationId.trim() : '';
  const bound = typeof boundConversationId === 'string' ? boundConversationId.trim() : '';
  const effectiveMode = mode === 'system' || mode === 'terminate' ? mode : 'user';
  if (cid && cid !== '*') {
    return { ok: true, conversationId: cid, mode: effectiveMode, broadcast: false, source: 'explicit' };
  }
  if (cid === '*' || broadcast === true) {
    if (effectiveMode === 'terminate') {
      return {
        ok: false,
        error:
          'agy_steer: mode="terminate" 禁止广播（conversationId="*" 或 broadcast:true 会中止所有工作区的 AGY 会话）；请传入具体 conversationId 定向中止目标会话。',
      };
    }
    return {
      ok: true,
      conversationId: '*',
      mode: effectiveMode,
      broadcast: true,
      source: cid === '*' ? 'explicit-star' : 'broadcast-flag',
    };
  }
  if (bound) {
    return { ok: true, conversationId: bound, mode: effectiveMode, broadcast: false, source: 'bound' };
  }
  return {
    ok: false,
    error:
      'agy_steer: 未指定 conversationId，且当前 DSH 会话未绑定任何 AGY 会话。请传入目标 conversationId，或显式传 broadcast: true 广播（terminate 模式禁止广播）。',
  };
}

/**
 * 元数据行内的单行值：剥离控制字符、折叠换行/连续空白，限长防止污染正文。
 * 仅用于 `[agy/...]` 尾部遥测，不改变正文。
 */
function sanitizeMetaValue(raw, maxLen = 80) {
  const s = String(raw ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return s.length > maxLen ? s.slice(0, maxLen) : s;
}

/**
 * 组装 `agy_run` 的返回文本。
 * - 遥测一律走结构化 `data` 与尾部 `[agy/...]` 元数据行；
 * - 低配额降档只在尾部元数据行追加中性键值 `quotaDowngraded=...`，
 *   不再向正文顶部前置 banner（避免占用注意力、也不给伪造指令留位置）。
 */
export function composeAgyRunText({ text, res = {}, capped = {} } = {}) {
  const body = capped && typeof capped.text === 'string' ? capped.text : String(text ?? '');
  const usageText = res.usage
    ? ` tokens=${res.usage.totalTokens ?? '?'} (in=${res.usage.inputTokens ?? '?'}, out=${res.usage.outputTokens ?? '?'})`
    : '';
  const warmTag = res.warm ? ' [warm]' : '';
  const compTag = res.complexity ? ` complexity=${res.complexity}` : '';
  const fbTag = res.fallbackFrom ? ` fallbackFrom=${res.fallbackFrom}` : '';
  // 请求模型与已确认模型不一致时才给 requested=，避免每行都变长；模型级回退单列。
  const requestedTag =
    res.requestedModel && res.requestedModel !== res.model ? ` requested=${sanitizeMetaValue(res.requestedModel)}` : '';
  const modelFbTag = res.modelFallbackFrom
    ? ` modelFallbackFrom=${sanitizeMetaValue(res.modelFallbackFrom)}`
    : '';
  const switchTag = res.modelSwitchFailed
    ? ` modelSwitchFailed=${sanitizeMetaValue(res.modelSwitchFailureKind || 'failed')}`
    : '';
  const fileTag = capped && capped.outputFile ? ` fullOutput=${capped.outputFile}` : '';
  const downgradeTag = res.quotaDowngraded
    ? ` quotaDowngraded=${sanitizeMetaValue(res.quotaDowngradeReason || 'quota')}(${sanitizeMetaValue(res.quotaDowngradeFrom || '?')}->${res.model})`
    : '';
  const rotateTag = res.rotateReason
    ? ` rotated=${sanitizeMetaValue(res.rotateReason)}${res.rotatedFrom ? `(from=${sanitizeMetaValue(String(res.rotatedFrom).slice(0, 8))})` : ''}`
    : '';
  // F-2 尾项：显式 conversationId 绕过 turn-cap 的告警必须进 `[agy/...]` 行——
  // 调用方（DSH 模型）通常只读 text，不读结构化 data。
  const budgetTag = res.budgetWarning ? ` budgetWarn=${sanitizeMetaValue(res.budgetWarning)}` : '';
  const elapsed = Number.isFinite(res.elapsedMs) ? res.elapsedMs : 0;
  const meta = `\n\n---\n[agy/${res.engine}${warmTag}] model=${res.model}${requestedTag}${fbTag}${modelFbTag}${switchTag}${compTag}${downgradeTag} elapsed=${(elapsed / 1000).toFixed(1)}s conv=${res.conversationId}${rotateTag}${budgetTag}${usageText}${fileTag}`;
  return body + meta;
}

/** 从 AGY 回合结果里收集被触碰的文件路径（ACP 工具调用的 locations 与 Path 参数）。 */
export function collectTouchedFiles(res = {}) {
  const out = [];
  const push = (value) => {
    const path = String(value ?? '').trim();
    if (path && !out.includes(path)) out.push(path);
  };
  const toolCalls = Array.isArray(res?.toolCalls) ? res.toolCalls : [];
  for (const call of toolCalls) {
    if (Array.isArray(call?.locations)) {
      for (const loc of call.locations) push(loc?.path);
    }
    push(call?.args?.Path);
    push(call?.args?.path);
  }
  return out;
}

/**
 * T19 / P-01：换仓交接快照。
 *
 * 关键时序：轮换发生在**本轮入口**（`pickAutoResumeConversation` 判定 `turn-cap`/`idle-window` 后
 * 立刻以空 conversationId 派发）。若只把 `rotatedFrom` 回传给 DSH 让它「下一轮」补指针，
 * 本轮就已经带着失忆跑完了——所以必须在**派发前**把上一轮原文快照落成文件并挂进本轮 `files`。
 *
 * 内容红线：只搬运纯原文（上一轮输出截断 + 触达文件列表），**不做任何模型总结或改写**。
 */
export function buildRotationHandoff({ rotatedFrom = '', reason = '', priorSnapshot = null, outputDir = '' } = {}) {
  const from = String(rotatedFrom || '').trim();
  if (!from || !priorSnapshot) return null;
  const dir = outputDir || join(homedir(), '.dsh', 'agy-outputs');
  const safeId = from.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 8) || 'prev';
  const filePath = join(dir, `handoff-${safeId}.md`);
  const touchedFiles = Array.isArray(priorSnapshot.touchedFiles) ? priorSnapshot.touchedFiles : [];
  const excerpt = String(priorSnapshot.lastTextExcerpt || '').trim();
  const lines = [
    '<!-- 自动生成的换仓交接快照：纯原文搬运，未经任何模型改写 -->',
    `- 上一轮 AGY 会话: ${from}`,
    `- 换仓原因: ${reason || 'unknown'}`,
    `- 原工作目录: ${priorSnapshot.cwd || ''}`,
    `- 上一轮模型: ${priorSnapshot.model || ''}`,
  ];
  if (touchedFiles.length > 0) {
    lines.push('', '## 上一轮触达的文件', ...touchedFiles.map((file) => `- ${file}`));
  }
  if (priorSnapshot.outputFile) {
    lines.push('', '## 上一轮完整输出', `- ${priorSnapshot.outputFile}`);
  }
  lines.push('', '## 上一轮输出原文（截断）', excerpt || '(上一轮无正文输出)');
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(filePath, `${lines.join('\n')}\n`, 'utf8');
  } catch {
    return null;
  }
  return { file: filePath, rotatedFrom: from, reason: String(reason || '') };
}

/**
 * P-01 尾项：合并调用方 `addDirs` 与换仓快照所在目录。
 *
 * 快照默认落在 `~/.dsh/agy-outputs/`，而 `permissionProfile: 'workspace'` 是严格沙箱
 * （只放行 cwd 子树），不把父目录并入 `--add-dir` 时 AGY 读不到本轮交接文件。
 * 去重键统一为「正斜杠 + 去尾斜杠 + 小写」（Windows 路径大小写不敏感）。
 */
export function mergeAddDirs(primary, extra) {
  const out = [];
  const seen = new Set();
  const push = (value) => {
    const dir = String(value ?? '').trim();
    if (!dir) return;
    const key = dir.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(dir);
  };
  for (const item of Array.isArray(primary) ? primary : []) push(item);
  for (const item of Array.isArray(extra) ? extra : []) push(item);
  return out;
}

/** 同一 AGY 会话经 `agy_run` 的累计调用次数达到该值即置位结构化遥测 `data.budgetHintFired`（不向 LLM 正文追加提示句，不拦截）。 */
const AGY_RUN_BUDGET_HINT_THRESHOLD = 4;


export function registerDshBridgeTools(ctx, { store, serverInfo, getDshSessions, config = {}, getLlm, deps = {} } = {}) {
  const disposers = [];
  // 测试接缝：允许注入 mock driver（不传时行为与旧版完全一致）。
  if (typeof getDshSessions === 'function') {
    disposers.push(ctx.tools.register(makeTool({
      name: 'bridge_sessions_manage',
      description: DSH_MANAGE_HELP,
      properties: {
        action: { type: 'string', enum: [...DSH_MANAGE_ACTIONS] },
        sessionId: { type: 'string' },
        value: { type: 'boolean' },
        ...DSH_MANAGE_FIELDS,
      },
      required: ['action'],
      async execute(args, exec) {
        const manager = getDshSessions();
        const data = !DSH_MANAGE_ACTIONS.includes(args.action)
          ? { ok: false, code: 'INVALID_ACTION', error: '未知会话操作。' }
          : manager ? await manager.fromHost(args, callerSessionId(exec), exec?.signal)
            : { ok: false, code: 'SESSION_MANAGER_UNAVAILABLE', error: '会话管理尚未启动。' };
        return { text: JSON.stringify(data), data };
      },
    })));
  }

  const runAgyFn = typeof deps?.runAgy === 'function' ? deps.runAgy : runAgy;
  const defaultMaxOutput = clampMaxOutputChars(config.maxOutputChars, DEFAULT_MAX_OUTPUT_CHARS);
  const resolveLlm = () => {
    try {
      if (typeof getLlm === 'function') {
        const provided = getLlm();
        if (provided) return provided;
      }
      if (typeof ctx?.get === 'function') {
        const fromCtx = ctx.get('llm');
        if (fromCtx) return fromCtx;
      }
      return ctx?.llm || config.llm || null;
    } catch {
      return config.llm || null;
    }
  };

  // ── B4：共享 JobRuntime ────────────────────────────────────────────────────
  // 与 `bridge-server.mjs` 必须拿到**同一个实例**（job-runtime 按 jobsRoot 做进程级缓存，
  // 两边传同一个 root 即可），否则 agy_status 看到的会是另一张 Job 表。
  // 单测可用 `deps.jobRuntime` 注入独立运行时，完全不碰磁盘。
  const jobRuntime =
    deps?.jobRuntime && typeof deps.jobRuntime === 'object'
      ? deps.jobRuntime
      : getSharedRuntime({ jobsRoot: resolveJobsRoot(config.jobsRoot) });

  /** 一条 Job 的单行摘要：`agj_xxx | completed | 12.3s | <resultPath>`。 */
  const formatJobLine = (job) => {
    const status = String(job?.status ?? 'unknown');
    const durationMs = Number(job?.durationMs);
    const duration = Number.isFinite(durationMs) ? `${(durationMs / 1000).toFixed(1)}s` : '-';
    return `${job?.jobId ?? ''} | ${status} | ${duration} | ${job?.resultPath ?? ''}`;
  };

  // 异步分支要复用同一套同步执行逻辑，所以把工具规格提成命名常量：
  // 对象字面量里的方法自引用在 ESM 下不可用（实测 `execute is not defined`）。
  const agyRunTool = {
        name: 'agy_run',
        description:
          '调用本机 Antigravity（AGY）执行任务或续接会话。默认走后台 ACP（静默免弹框、支持跨回合续接）；按复杂度自动选单模型并锁定会话（simple=Hydrogen-Low / medium=Hydrogen-Medium / complex=Neon-Medium / audit=Carbon-Medium）。engine="cli" 为按需短进程回退（ACP 不支持 jsonSchema/自定义 --settings 时自动回落）；要静默执行请用 acp/cli。非用户明确要求勿传 flagship 或 effort="high"。',
        properties: {
          task: { type: 'string', description: '任务正文或续接指令。' },
          complexity: {
            type: 'string',
            enum: ['auto', 'simple', 'medium', 'complex', 'audit'],
            description: '复杂度档位（默认 auto；audit 用于规划/审计→Carbon-Medium；续接会话自动沿用锁定模型）。',
          },
          model: {
            type: 'string',
            description: `可选显式模型覆盖：档位（${TIER_NAMES.join('/')}）、家族简称或模型 ID。`,
          },
          conversationId: {
            type: 'string',
            description:
              '续接已有 AGY 会话 ID（ACP 与 CLI 通道均支持）。**同目录追问请留空**走自动热续接（自动带上 turn-cap / idle-window 换仓桥接）；只有需要精确指定某个历史会话时才填，手抄上一轮尾部 conv= 会绕过轮次护栏。',
          },
          resume: {
            type: 'boolean',
            description:
              '是否允许自动续接同 DSH 会话最近的 AGY 会话（默认 true；仅在热缓存 5 分钟、同 cwd、同模型、<4 轮时生效）。显式传 false 强制新会话。',
          },
          llmMode: {
            type: 'string',
            enum: ['ambiguous', 'always', 'off'],
            description:
              '路由器 LLM 档位（仅在配置 routerLlm=true 时生效；默认不调用模型）。ambiguous：只有规则拿不准才问；always 无条件问；off 纯规则。续接会话或已显式锁档时自动按 off 处理。',
          },
          engine: { type: 'string', enum: ['auto', 'acp', 'cli'], description: '通道（默认 auto → acp；acp 不支持 jsonSchema/自定义 --settings，流前失败自动回退 cli；cli 为按需短进程）。' },
          mode: { type: 'string', enum: ['accept-edits', 'auto', 'plan'], description: 'CLI 模式（默认 accept-edits）。' },
          effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max'], description: '单模型推理强度（常规勿传 high）。' },
          cwd: { type: 'string', description: '工作目录（默认继承当前 DSH 会话）。' },
          files: { type: 'array', items: { type: 'string' }, description: '传入给 AGY 的文件/目录路径列表。' },
          addDirs: { type: 'array', items: { type: 'string' }, description: '额外挂载目录（--add-dir）。' },
          permissionProfile: { type: 'string', enum: ['collab', 'full', 'workspace', 'bridge-only'], description: '权限档位（默认 workspace：限项目，命令需审批；collab 显式放宽命令与跨区读取；full 显式跨区写入；bridge-only 仅桥接工具）。' },
          maxOutputChars: { type: 'number', description: `返回正文上限（默认 ${defaultMaxOutput}，超长自动落盘）。` },
          timeoutSec: { type: 'number', description: '超时秒数（默认 600）。' },
          // ── B4：异步 Job 参数（缺省时行为与旧版同步完全一致）──
          async: {
            type: 'boolean',
            description:
              '后台异步执行（默认 false=同步返回，完全兼容旧行为）。true 时立即返回 { jobId, requestId, taskStatus, reused }，随后用 agy_status 查状态、agy_wait 按预算等待（超时不取消）、agy_cancel 取消。',
          },
          requestId: {
            type: 'string',
            description: '幂等键（仅 async 模式）：同一 requestId + 同内容重复提交会复用同一个 Job，不同内容则报 IDEMPOTENCY_CONFLICT。',
          },
          executionTimeoutSec: {
            type: 'number',
            description: `异步 Job 的执行总预算秒数（默认 ${DEFAULT_JOB_BUDGETS.executionTimeoutSec}，超出判 timed_out）。`,
          },
          stallTimeoutSec: {
            type: 'number',
            description: `异步 Job 的卡死预算秒数（默认 ${DEFAULT_JOB_BUDGETS.stallTimeoutSec}，无活动超出判 timed_out）。`,
          },
          waitTimeoutSec: {
            type: 'number',
            description: `异步 Job 的默认等待预算秒数（默认 ${DEFAULT_JOB_BUDGETS.waitTimeoutSec}），agy_wait 未显式传 timeoutSec 时用它。`,
          },
          title: { type: 'string', description: '桌面可见会话标题。' },
        },
        required: ['task'],
        async execute(args, exec, jobCtx) {
          const dshSessionId = callerSessionId(exec);
          if (dshSessionId) store.noteSessionActivity(dshSessionId, true);
          const effectiveCwd = (typeof args.cwd === 'string' && args.cwd.trim())
            || await resolveCallerCwd(ctx, exec, dshSessionId) || process.cwd();

          // ── B4：异步 Job 分支 ──────────────────────────────────────────────
          // 只有显式 `async === true` 才走这里；否则一路同步，行为与旧版 100% 一致。
          if (args.async === true) {
            const submitted = jobRuntime.submitJob({
              provider: 'agy',
              action: 'run',
              workspaceRoot: effectiveCwd,
              // 同一 AGY 会话只允许一个非终态 Job（物理线程锁），避免并发续接互相踩踏。
              ...(typeof args.conversationId === 'string' && args.conversationId.trim()
                ? { threadId: args.conversationId.trim() }
                : {}),
              ...(typeof args.requestId === 'string' && args.requestId.trim()
                ? { requestId: args.requestId.trim() }
                : {}),
              prompt: typeof args.task === 'string' ? args.task : '',
              files: args.files,
              addDirs: args.addDirs,
              runOptions: {
                callerSessionId: dshSessionId || undefined,
                engine: args.engine || 'auto', mode: args.mode, effort: args.effort,
                resume: args.resume !== false, permissionProfile: args.permissionProfile,
                timeoutSec: args.timeoutSec, llmMode: args.llmMode,
              },
              metadata: {
                sessionId: dshSessionId,
                complexity: typeof args.complexity === 'string' ? args.complexity : '',
                model: typeof args.model === 'string' ? args.model : '',
                stage: 'agy_run',
              },
              budgets: {
                ...(Number.isFinite(Number(args.executionTimeoutSec))
                  ? { executionTimeoutSec: Number(args.executionTimeoutSec) }
                  : {}),
                ...(Number.isFinite(Number(args.stallTimeoutSec))
                  ? { stallTimeoutSec: Number(args.stallTimeoutSec) }
                  : {}),
                ...(Number.isFinite(Number(args.waitTimeoutSec))
                  ? { waitTimeoutSec: Number(args.waitTimeoutSec) }
                  : {}),
              },
              // 后台跑的就是同一套同步逻辑：强制 async:false，不会再进本分支。
              run: async (jobCtx) => {
                const inner = await agyRunTool.execute({ ...args, cwd: effectiveCwd, async: false }, exec, jobCtx);
                const data = inner?.data;
                return {
                  ok: data?.ok === true,
                  ...(data?.ok === true ? {} : { code: data?.code || 'RUN_FAILED', message: data?.error || inner?.text }),
                  text: inner?.text || '',
                  data: data || null,
                };
              },
            });

            if (submitted?.ok !== true) {
              const code = submitted?.code || 'SUBMIT_FAILED';
              return {
                text: [
                  `[agy_run 异步提交失败] code=${code}`,
                  submitted?.detail ? `原因: ${submitted.detail}` : '',
                  submitted?.busyJobId ? `占用中 Job: ${submitted.busyJobId}` : '',
                  submitted?.existingJobId ? `既有 Job: ${submitted.existingJobId}` : '',
                ]
                  .filter(Boolean)
                  .join('\n'),
                data: {
                  ok: false,
                  code,
                  detail: submitted?.detail || '',
                  existingJobId: submitted?.existingJobId || '',
                  busyJobId: submitted?.busyJobId || '',
                },
              };
            }

            return {
              text: [
                `[agy_run 已提交后台 Job] jobId=${submitted.jobId} taskStatus=${submitted.status}`,
                `requestId=${submitted.requestId || '(none)'}${submitted.reused === true ? '（幂等复用）' : ''}`,
                '用 agy_status 查状态、agy_wait 按预算等待（超时不取消任务）、agy_cancel 取消。',
              ].join('\n'),
              data: {
                ok: true,
                jobId: submitted.jobId,
                requestId: submitted.requestId || '',
                taskStatus: submitted.status,
                reused: submitted.reused === true,
                resultPath: submitted.resultPath || null,
                dir: submitted.dir || null,
              },
            };
          }

          if (args.conversationId && dshSessionId) {
            store.bindConversation(args.conversationId, dshSessionId);
          }

          const ignoreQuota = ignoresQuota(readSharedSettings({ settingsFile: config.settingsFile }).settings, 'agy');
          let cachedQuota = null;
          try {
            cachedQuota = ignoreQuota ? null : getCachedAgyUsage();
          } catch {
            cachedQuota = null;
          }
          const rawComplexity = typeof args.complexity === 'string' ? args.complexity.trim().toLowerCase() : '';
          const selection = resolveAgyDispatchSelection({ model: args.model, settingsPath: config.settingsFile });
          const inherit = selection.mode === 'inherit';
          const dispatchModel = selection.mode === 'auto' ? args.model : selection.model;
          const hasCallerComplexity = rawComplexity !== '' && rawComplexity !== 'auto';
          const hasResumeConv = Boolean(String(args.conversationId || '').trim());
          // P1-2：续接会话、或调用方已显式锁档/锁模型时，路由结果不再影响本次执行，
          // 直接 0 网络走确定性规则，避免白烧一次 LLM 请求（旧实现先跑 LLM 再丢弃结果）。
          const skipRouterLlm = shouldSkipRouterLlm({
            conversationId: args.conversationId,
            complexity: args.complexity,
            model: dispatchModel,
          });

          const routing = inherit ? {
            target: 'agy', steps: ['agy'], rule: 'inherit', routerSource: 'settings',
            model: '', tier: null, complexity: null, confidence: 1,
          } : await routeTaskAsync({
            task: args.task,
            files: args.files,
            addDirs: args.addDirs,
            model: dispatchModel,
            quota: cachedQuota,
            useLlm: config.routerLlm === true,
            llmMode: skipRouterLlm ? 'off' : args.llmMode || config.routerLlmMode || 'ambiguous',
            llm: resolveLlm(),
            llmClassifier: config.llmClassifier,
            llmRoutes: config.routerLlmRoutes,
            llmProviders: config.routerLlmProviders,
            llmDenyProviders: config.routerLlmDenyProviders,
            llmAllowDefaultFallback: config.routerLlmAllowDefaultFallback === true,
            llmTimeoutMs: config.routerLlmTimeoutMs,
          });

          const involvesAgy =
            routing.target === 'agy' || (Array.isArray(routing.steps) && routing.steps.includes('agy'));
          const routedComplexity =
            !hasCallerComplexity && !hasResumeConv && involvesAgy && routing.complexity
              ? routing.complexity
              : undefined;

          // Phase B：热 KV Cache 自动续接（5 条护栏见 bridge-store.pickAutoResumeConversation）。
          const explicitConversationId = String(args.conversationId || '').trim();
          const explicitModel = selection.mode === 'explicit' ? selection.model : '';
          const expectedModel = inherit ? '' :
            explicitModel ||
            (hasCallerComplexity ? agyModelForComplexity(rawComplexity) : routing.model || '');
          const autoResume = explicitConversationId
            ? { conversationId: '', reason: 'explicit' }
            : pickAutoResumeConversation({
                last: store.getLastAgyRun(dshSessionId),
                idleMs: Number.isFinite(Number(config.autoResumeIdleMs))
                  ? Number(config.autoResumeIdleMs)
                  : 300_000,
                cwd: effectiveCwd || '',
                model: explicitModel,
                expectedModel,
                maxTurns: AGY_RUN_BUDGET_HINT_THRESHOLD,
                resume: args.resume !== false,
              });
          const conversationIdForRun = explicitConversationId || autoResume.conversationId;
          const autoResumed = Boolean(!explicitConversationId && autoResume.conversationId);
          jobCtx?.signal?.throwIfAborted();
          if (autoResumed && jobCtx?.bindThreadId) {
            // The target becomes known only after routing. Share the lock used by explicit resumes.
            const bound = jobCtx.bindThreadId(conversationIdForRun);
            if (!bound.ok) {
              const error = bound.detail || bound.code;
              return { text: error, data: { ...bound, error } };
            }
          }
          const effectiveResume = Boolean(conversationIdForRun);

          // T19 / P-01：轮换发生在「本轮入口」，所以必须在派发前把上一轮原文快照挂进本轮 files，
          // 否则本轮已经带着失忆跑完，晚一轮补指针救不了本轮。
          // 换仓事实与「是否生成快照」是两件事：关掉桥接开关不代表没换仓，遥测必须照报。
          const rotation = autoResume?.rotatedFrom
            ? { rotatedFrom: autoResume.rotatedFrom, reason: String(autoResume.reason || '') }
            : null;
          const rotationHandoff =
            rotation && config.autoBridgeOnRotate !== false
              ? buildRotationHandoff({
                  rotatedFrom: rotation.rotatedFrom,
                  reason: rotation.reason,
                  priorSnapshot: autoResume.priorSnapshot,
                  outputDir: config.outputDir || '',
                })
              : null;
          const baseFiles = Array.isArray(args.files) ? args.files : [];
          const runTask = rotationHandoff
            ? `${args.task}\n\n[Context ref: rotated from ${rotationHandoff.rotatedFrom.slice(
                0,
                8,
              )} (${rotationHandoff.reason}); verbatim prior turn output in ${rotationHandoff.file}]`
            : args.task;

          // P-01 尾项：换仓快照默认落在 `~/.dsh/agy-outputs/`，workspace 严格沙箱必须显式挂载其父目录，
          // 否则 AGY 读不到本轮交接文件（同 cwd 派发，但快照在 cwd 之外）。
          const effectiveAddDirs = mergeAddDirs(
            args.addDirs,
            rotationHandoff?.file ? [dirname(rotationHandoff.file)] : [],
          );

          const runAgyArgs = {
            ignoreQuota,
            signal: jobCtx?.signal,
            registerPid: jobCtx?.registerPid,
            unregisterPid: jobCtx?.unregisterPid,
            task: runTask,
            model: dispatchModel,
            inheritModel: inherit,
            complexity: inherit ? undefined : hasCallerComplexity ? args.complexity : routedComplexity,
            conversationId: conversationIdForRun || undefined,
            engine: args.engine || 'auto',
            defaultEngine: config.defaultEngine || 'acp',
            mode: args.mode,
            effort: args.effort,
            cwd: effectiveCwd || undefined,
            files: rotationHandoff ? [...baseFiles, rotationHandoff.file] : baseFiles,
            addDirs: effectiveAddDirs,
            permissionProfile: args.permissionProfile || config.permissionProfile || 'workspace',
            timeoutSec: args.timeoutSec,
            title: args.title,
            agyBin: config.agyBin,
            autoAllowBridgeTools: config.autoAllowBridgeTools,
            onPermissionRequest: async ({ toolCall, options } = {}) => {
              // ACP `session/request_permission`：凭据黑名单/范围写/桥接工具按策略裁决；
              // 越界操作转 apr_* 审批并等待 DSH 用 agy_bridge_reply 裁决（有界超时）。
              const targetPaths = [];
              if (Array.isArray(toolCall?.locations)) {
                for (const loc of toolCall.locations) {
                  if (loc && typeof loc.path === 'string' && loc.path) targetPaths.push(loc.path);
                }
              }
              const argPath = toolCall?.args?.Path || toolCall?.args?.path;
              if (typeof argPath === 'string' && argPath) targetPaths.push(argPath);
              const command = extractToolCommand(toolCall);
              const verdict = evaluateAcpPermission({
                toolName: toolCall?.name || toolCall?.title || '',
                command,
                targetPaths,
                permissionProfile: args.permissionProfile || config.permissionProfile || 'workspace',
                cwd: effectiveCwd || process.cwd(),
                addDirs: effectiveAddDirs,
                home: homedir(),
              });
              if (verdict.decision !== 'ask') return verdict;
              const approval = store.createApproval({
                sessionId: dshSessionId,
                action: `ACP 权限请求: ${toolCall?.name || 'unknown'}`,
                detail: `${toolCall?.title || ''}${command ? ` | command: ${command}` : ''}`.slice(0, 1000),
                risk: 'high',
                timeoutMs: 180_000,
              });
              const decided = await approval.promise;
              const allowed = decided?.status === 'allowed';
              void options;
              return {
                decision: allowed ? 'allow' : 'deny',
                reason: allowed ? 'approved by DSH' : `denied by DSH (${decided?.reason || decided?.status || 'timeout'})`,
              };
            },
            onInit({ conversationId }) {
              if (!conversationId || jobCtx?.signal?.aborted) return;
              const bound = jobCtx?.bindThreadId?.(conversationId);
              if (dshSessionId && bound?.ok !== false) store.bindConversation(conversationId, dshSessionId);
            },
            // P-05：ACP 阶段心跳（thinking / tool_call）必须在生产路径上有人消费，
            // 否则「运行中心跳」只剩被动查 `agy_bridge_status`。这里转发给 DSH 的
            // exec.onProgress（纯字符串进度）与可选 `config.onAgyEvent` 宿主钩子；
            // 任何异常都吞掉——心跳是遥测，绝不能打断回合。
            onEvent(event) {
              if (!event || event.type !== 'heartbeat') return;
              jobCtx?.touchActivity?.(event.phase || 'running');
              const text = `[agy ${event.phase || 'running'}] ${Number(event.toolCount) || 0} 次工具调用${
                event.lastToolName ? ` · 最近 ${event.lastToolName}` : ''
              } · ${(Math.max(0, Number(event.elapsedMs) || 0) / 1000).toFixed(1)}s`;
              try {
                if (typeof exec?.onProgress === 'function') exec.onProgress(text);
              } catch {
                /* 进度上报失败不影响回合 */
              }
              try {
                if (typeof config.onAgyEvent === 'function') {
                  config.onAgyEvent(event, { dshSessionId, conversationId: conversationIdForRun || '' });
                }
              } catch {
                /* 宿主钩子失败不影响回合 */
              }
            },
          };

          // T5：经白名单轻量重试执行（至多 1 次；退避可由 config.retryBackoffMs 注入，测试用更短值）。
          const retryBackoffMs = Number.isFinite(Number(config.retryBackoffMs))
            ? Math.max(0, Number(config.retryBackoffMs))
            : DEFAULT_RETRY_BACKOFF_MS;
          const run = () => runAgyWithRetry(() => runAgyFn(runAgyArgs), { retryBackoffMs, signal: jobCtx?.signal });
          const res = !jobCtx && deps.bridgePanel
            ? await deps.bridgePanel.track({
              provider: 'agy', session: dshSessionId, thread: conversationIdForRun, prompt: args.task,
              cwd: effectiveCwd, model: dispatchModel,
            }, run)
            : await run();

          const usage = normalizeUsage(res.usage);
          store.recordAudit({
            type: 'agy_run',
            sessionId: dshSessionId,
            conversationId: res.conversationId || args.conversationId || '',
            engine: res.engine || args.engine || 'auto',
            warm: Boolean(res.warm),
            model: res.model || explicitModel,
            complexity: res.complexity || args.complexity || routedComplexity || '',
            ok: Boolean(res.ok),
            code: res.code || '',
            resume: effectiveResume,
            autoResumed,
            autoResumeReason: autoResume.reason || '',
            resumeFallback: Boolean(res.resumeFallback),
            llmMode: inherit || skipRouterLlm ? 'off' : args.llmMode || config.routerLlmMode || 'ambiguous',
            elapsedMs: res.elapsedMs ?? null,
            retried: Boolean(res.retried),
            firstErrorCode: res.firstErrorCode || '',
            // T13 经济性统计需要的三个字段：没有它们，「ACP 回退数 / 降档数」永远算成 0。
            fallbackFrom: res.fallbackFrom || '',
            // Issue #1：请求模型 / 已确认模型 / 模型级回退 / 切换失败分开记，互不覆盖。
            requestedModel: res.requestedModel || args.model || '',
            modelConfirmed: res.modelConfirmed === true,
            modelFallbackFrom: res.modelFallbackFrom || '',
            modelSwitchFailed: res.modelSwitchFailed === true,
            modelSwitchFailureKind: res.modelSwitchFailureKind || '',
            quotaDowngraded: Boolean(res.quotaDowngraded),
            totalTokens: usage.totalTokens,
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            cachedReadTokens: usage.cachedReadTokens,
          });

          if (res.modelUnavailableEvent) {
            // 模型级失败（含最终 INVALID_MODEL 失败）都要落统计；来源优先取模型级字段，
            // 通道回退时 fallbackFrom 是 'acp'，不能拿它当模型名。
            store.recordAudit({
              type: 'model_unavailable',
              sessionId: dshSessionId,
              engine: res.engine || args.engine || 'acp',
              model: res.modelFallbackFrom || res.requestedModel || res.fallbackFrom || '',
              fallbackModel: res.model || '',
              code: res.code || '',
            });
          }

          if (!res.ok) {
            const msg = [
              `[agy_run 失败] code=${res.code} engine=${res.engine}`,
              res.error ? `原因: ${res.error}` : '',
              res.hint ? `建议: ${res.hint}` : '',
              res.conversationId ? `conversationId: ${res.conversationId}` : '',
            ]
              .filter(Boolean)
              .join('\n');
            return {
              text: msg,
              data: {
                ok: false,
                code: res.code,
                engine: res.engine,
                conversationId: res.conversationId || '',
                error: res.error || '',
                retried: Boolean(res.retried),
                firstErrorCode: res.firstErrorCode || '',
                ...(res.fallbackFrom ? { fallbackFrom: res.fallbackFrom } : {}),
                ...(res.requestedModel ? { requestedModel: res.requestedModel } : {}),
                modelConfirmed: res.modelConfirmed === true,
                ...(res.modelFallbackFrom ? { modelFallbackFrom: res.modelFallbackFrom } : {}),
                ...(res.modelSwitchFailed
                  ? {
                      modelSwitchFailed: true,
                      modelSwitchFailureKind: res.modelSwitchFailureKind || 'rejected',
                    }
                  : {}),
                ...(res.warning && typeof res.warning === 'object' ? { warning: res.warning } : {}),
              },
            };
          }

          const maxChars = clampMaxOutputChars(args.maxOutputChars, defaultMaxOutput);
          const capped = capOutputWithSpill(res.text, {
            maxChars,
            conversationId: res.conversationId,
            outputDir: config.outputDir || '',
          });

          // T16/T19：落「上一轮快照」供下次换仓桥接使用（纯原文截断 + 触达文件，模型未改写一个字）。
          if (res.ok && res.conversationId && String(res.engine || '').toLowerCase() === 'acp') {
            store.noteAgySuccess({
              sessionId: dshSessionId,
              conversationId: res.conversationId,
              cwd: effectiveCwd || '',
              // 快照只记已确认模型：未知时留空，让下一轮续接判定跳过模型比对而不是拿错模型锁死。
              model: res.model || '',
              complexity: rawComplexity || routing.complexity || '',
              outputFile: capped.outputFile || '',
              lastTextExcerpt: res.text || '',
              touchedFiles: collectTouchedFiles(res),
            });
          }

          const routingHint = inherit ? '' : composeRoutingHint(routing);
          // P0 可观测预算遥测：同一 AGY 会话的累计 agy_run 次数达到阈值时置位 data.budgetHintFired（不拼正文、不拦截）。
          const budgetCount = res.conversationId
            ? store.noteAgyRun({ conversationId: res.conversationId, resume: effectiveResume })
            : 0;
          const budgetFired = budgetCount >= AGY_RUN_BUDGET_HINT_THRESHOLD;
          // F-2：显式 conversationId 会绕过 turn-cap / idle-window 护栏（不硬切会话，保护面板续接
          // 与 dsh_ask 长链路），但超轮必须让调用方看得见，避免「手抄 conv= 却以为有轮次保护」。
          const explicitOverCap = Boolean(explicitConversationId) && budgetCount >= 6;
          // 预算提示是「成功路径才计数」的遥测，不能塞进上面那条已经落盘的 agy_run 记录，
          // 否则要改计数语义；单独落一条事件供 T13 统计 budgetHintFiredCount。
          if (budgetFired) {
            store.recordAudit({
              type: 'agy_run_budget_hint',
              sessionId: dshSessionId,
              conversationId: res.conversationId,
              budgetCount,
            });
          }
          // 遥测尾巴：rotate 事实与 F-2 超轮告警都必须进 `[agy/...]` 元数据行（模型只看 text）。
          const telemetryRes = { ...res };
          if (rotation) {
            telemetryRes.rotateReason = rotation.reason;
            telemetryRes.rotatedFrom = rotation.rotatedFrom;
          }
          if (explicitOverCap) telemetryRes.budgetWarning = 'explicit-conversation-over-turn-cap';

          return {
            // 只返回 AGY 的产物：routing / budget 都是遥测，走结构化 data（读者是 DSH，不是 AGY）。
            text: composeAgyRunText({
              text: res.text,
              res: telemetryRes,
              capped,
            }),
            data: {
              ok: true,
              engine: res.engine,
              warm: Boolean(res.warm),
              model: res.model,
              modelConfirmed: res.modelConfirmed === true,
              modelMode: selection.mode,
              requestedModel: res.requestedModel || explicitModel,
              ...(res.fallbackFrom ? { fallbackFrom: res.fallbackFrom } : {}),
              ...(res.modelFallbackFrom ? { modelFallbackFrom: res.modelFallbackFrom } : {}),
              ...(res.modelSwitchFailed
                ? {
                    modelSwitchFailed: true,
                    modelSwitchFailureKind: res.modelSwitchFailureKind || 'rejected',
                    modelSwitchReason: res.modelSwitchReason || '',
                  }
                : {}),
              ...(res.warning && typeof res.warning === 'object' ? { warning: res.warning } : {}),
              tier: res.tier ?? null,
              complexity: res.complexity ?? null,
              conversationId: res.conversationId,
              autoResumed,
              autoResumeReason: autoResume.reason,
              ...(res.resumeFallback
                ? { resumeFallback: true, resumeFallbackReason: res.resumeFallbackReason || '' }
                : {}),
              elapsedMs: res.elapsedMs,
              retried: Boolean(res.retried),
              firstErrorCode: res.firstErrorCode || '',
              usage: res.usage ?? null,
              truncated: capped.truncated,
              totalChars: capped.totalChars,
              budgetCount,
              budgetHintFired: budgetFired,
              ...(explicitOverCap ? { budgetWarning: 'explicit-conversation-over-turn-cap' } : {}),
              ...(rotation
                ? { rotatedFromConversationId: rotation.rotatedFrom, rotateReason: rotation.reason }
                : {}),
              ...(rotationHandoff ? { handoffFile: rotationHandoff.file } : {}),
              ...(routingHint ? { routingHint } : {}),
              ...(capped.outputFile ? { outputFile: capped.outputFile } : {}),
              ...(res.quotaDowngraded
                ? {
                    quotaDowngraded: true,
                    quotaDowngradeFrom: res.quotaDowngradeFrom || '',
                    quotaDowngradeReason: res.quotaDowngradeReason || '',
                  }
                : {}),
              routing: {
                target: routing.target,
                confidence: routing.confidence,
                complexity: routing.complexity,
                tier: routing.tier,
                model: routing.model,
                rule: routing.rule,
                steps: routing.steps,
                routerSource: routing.routerSource || 'rules',
                ...(routing.llmRoute ? { llmRoute: routing.llmRoute } : {}),
                ...(routing.routerLlm ? { routerLlm: routing.routerLlm } : {}),
              },
            },
          };
        },
  };
  disposers.push(ctx.tools.register(makeTool(agyRunTool)));

  disposers.push(
    ctx.tools.register(
      makeTool({
        name: 'agy_route',
        description:
          '只读外派路由建议：按桥接 §8 分工表（默认纯规则、0 外发）评估任务该由 DSH 本地做、外派 AGY、还是合并委派，并结合当前 5h/7d 配额给出档位/模型与降档提示。仅当宿主配置 routerLlm=true 且本次显式 useLlm:true 时才调用一次小上下文语义判断（失败静默回退规则；结果标注供应商、模型、是否回退与外发数据类别）。不调用 AGY、不改任何状态。',
        properties: {
          task: { type: 'string', description: '任务正文（越具体越准）' },
          files: { type: 'array', items: { type: 'string' }, description: '涉及的本地文件（可选）' },
          addDirs: { type: 'array', items: { type: 'string' }, description: '涉及的额外目录（可选）' },
          hint: { type: 'string', enum: ['dsh', 'agy', 'merge'], description: '显式指定归属，覆盖自动判断（可选）' },
          model: { type: 'string', description: '显式模型（传了则不因低配额降档）' },
          useLlm: {
            type: 'boolean',
            description: '是否请求模型语义路由（默认 false，仅走确定性规则）。仅当宿主配置 routerLlm=true 且此处显式传 true 时才生效；传 false 永远纯规则。',
          },
          llmMode: {
            type: 'string',
            enum: ['ambiguous', 'always', 'off'],
            description:
              'LLM 档位（仅 useLlm:true 且配置 routerLlm=true 时生效；默认纯规则）。ambiguous：仅当规则 confidence != high 时才问；always 无条件问；off 等同 useLlm:false。',
          },
        },
        required: ['task'],
        async execute(args) {
          let quota = null;
          try {
            quota = ignoresQuota(readSharedSettings({ settingsFile: config.settingsFile }).settings, 'agy') ? null : getCachedAgyUsage();
          } catch {
            quota = null;
          }
          const routing = await routeTaskAsync({
            task: args.task,
            files: args.files,
            addDirs: args.addDirs,
            hint: args.hint,
            model: args.model,
            quota,
            useLlm: args.useLlm === true && config.routerLlm === true,
            llmMode: args.llmMode || config.routerLlmMode || 'ambiguous',
            llm: resolveLlm(),
            llmClassifier: config.llmClassifier,
            llmRoutes: config.routerLlmRoutes,
            llmProviders: config.routerLlmProviders,
            llmDenyProviders: config.routerLlmDenyProviders,
            llmAllowDefaultFallback: config.routerLlmAllowDefaultFallback === true,
            llmTimeoutMs: config.routerLlmTimeoutMs,
          });
          return { text: formatRouteAdvice(routing), data: routing };
        },
      }),
    ),
  );

  disposers.push(
    ctx.tools.register(
      makeTool({
        name: 'agy_steer',
        description: '向运行中的 AGY 回合注入转向或中止指令（在下次 PreInvocation 生效）。',
        properties: {
          message: { type: 'string', description: '指令内容。' },
          conversationId: { type: 'string', description: '目标 AGY 会话 ID（省略时回落到当前 DSH 会话绑定的 AGY 会话；"*" 表示广播）。' },
          broadcast: { type: 'boolean', description: '显式广播到所有 AGY 会话（默认 false；仅在省略 conversationId 时需要；terminate 模式禁止广播）。' },
          mode: { type: 'string', enum: ['user', 'system', 'terminate'], description: 'user（默认）/ system / terminate。' },
        },
        required: ['message'],
        async execute(args, exec) {
          const dshSessionId = callerSessionId(exec);
          let boundConversationId = '';
          if (typeof store.getBoundConversation === 'function') {
            try {
              const bound = store.getBoundConversation(dshSessionId);
              boundConversationId = typeof bound === 'string' ? bound : '';
            } catch {
              boundConversationId = '';
            }
          }
          const target = resolveSteerTarget({
            conversationId: args.conversationId,
            broadcast: args.broadcast === true,
            mode: args.mode,
            boundConversationId,
          });
          if (!target.ok) throw new Error(target.error);
          const item = store.enqueueSteer({
            conversationId: target.conversationId,
            message: args.message,
            mode: target.mode,
            fromSessionId: dshSessionId,
          });
          // terminate：若目标会话正跑在 ACP 上，立即 session/cancel（毫秒级），同时保留入队留痕。
          let acpCancelled = false;
          if (target.mode === 'terminate' && !target.broadcast) {
            try {
              acpCancelled = await cancelAcpSession(target.conversationId);
            } catch {
              acpCancelled = false;
            }
          }
          const targetTag = target.broadcast ? 'broadcast=*' : `target=${target.conversationId}`;
          return {
            text: `已入队 AGY 转向指令 ${item.id}（${targetTag}, mode=${target.mode}, source=${target.source}）${acpCancelled ? '；ACP 会话已即时取消' : ''}。`,
            data: { ...item, steerSource: target.source, acpCancelled },
          };
        },
      }),
    ),
  );

  disposers.push(
    ctx.tools.register(
      makeTool({
        name: 'agy_bridge_inbox',
        description: '查看来自 AGY 的通知、待答问题（ask_*）和待批请求（apr_*），默认仅当前会话未读。',
        properties: {
          unreadOnly: { type: 'boolean', description: '仅看未读通知（默认 true）。' },
          markRead: { type: 'boolean', description: '查看后标为已读（默认 true）。' },
          allSessions: { type: 'boolean', description: '是否跨会话查看全部（默认 false）。' },
          limit: { type: 'number', description: '最多返回通知条数（默认 10）。' },
        },
        required: [],
        async execute(args, exec) {
          const scopeSessionId = args.allSessions === true ? '' : callerSessionId(exec);
          const notifications = store.listNotifications({
            unreadOnly: args.unreadOnly !== false,
            markRead: args.markRead !== false,
            limit: args.limit ?? 10,
            sessionId: scopeSessionId,
          });
          const pendingAsks = store.listPendingAsks({
            sessionId: scopeSessionId,
            includeExpiredWait: true,
          });
          const pendingApprovals = store.listPendingApprovals({
            sessionId: scopeSessionId,
            includeExpiredWait: true,
          });

          const lines = [];
          lines.push(`- 待批准请求: ${pendingApprovals.length}`);
          for (const a of pendingApprovals) {
            const lateTag = a.status === 'expired_wait' && a.canLateReply !== false ? ' [迟到可批]' : '';
            const risk = sanitizeUntrustedText(a.risk, 40);
            const action = sanitizeUntrustedText(a.action, 200);
            const detail = sanitizeUntrustedText(a.detail, 200);
            lines.push(`  - [${a.id}]${lateTag} (${risk}) ${action}${detail ? ` — ${detail}` : ''}`);
          }
          lines.push(`- 待回答问题: ${pendingAsks.length}`);
          for (const q of pendingAsks) {
            const lateTag = q.status === 'expired_wait' ? ' [迟到可答]' : '';
            const question = sanitizeUntrustedText(q.question, 300);
            const options = q.options.map((o) => sanitizeUntrustedText(o, 80)).join(', ');
            lines.push(`  - [${q.id}]${lateTag} ${question}${options ? ` (选项: ${options})` : ''}`);
          }
          lines.push(`- 通知消息: ${notifications.length}`);
          for (const n of notifications) {
            const kind = sanitizeUntrustedText(n.kind, 40);
            const title = sanitizeUntrustedText(n.title, 200);
            const message = sanitizeUntrustedText(n.message, INBOX_MSG_MAX_CHARS);
            lines.push(`  - [${kind}] ${title}: ${message}`);
          }
          return {
            // 双通道对齐：显式收件箱同样走中性策略声明 + untrusted 边界，禁止代审批。
            text: wrapUntrustedAgyInbox(lines, { maxChars: Number.MAX_SAFE_INTEGER, title: '# AGY Bridge 收件箱' }),
            data: { pendingApprovals, pendingAsks, notifications },
          };
        },
      }),
    ),
  );

  disposers.push(
    ctx.tools.register(
      makeTool({
        name: 'agy_bridge_reply',
        description: '回复 AGY 的问题（ask_*）或审批请求（apr_*）。',
        properties: {
          id: { type: 'string', description: 'ask_* 或 apr_* ID。' },
          answer: { type: 'string', description: 'ask_* 的回答文本。' },
          decision: { type: 'string', enum: ['allow', 'deny'], description: 'apr_* 的审批决定。' },
          reason: { type: 'string', description: '可选审批说明。' },
        },
        required: ['id'],
        async execute(args, exec) {
          const id = String(args.id).trim();
          const responder = callerSessionId(exec) || 'dsh';
          if (id.startsWith('ask_')) {
            if (args.answer === undefined || args.answer === null) {
              throw new Error('回复 ask_* 问题必须提供 answer 参数');
            }
            const res = store.replyAsk(id, { answer: args.answer, responder });
            if (!res.found) return { text: `未找到问题 ${id}。`, data: res };
            if (res.alreadySettled) return { text: `问题 ${id} 已结束（status=${res.entry.status}）。`, data: res };
            if (res.lateReply) {
              return { text: `已迟到回复 ${id}（AGY 可用 dsh_wait(askId="${id}") 获取）。`, data: res };
            }
            return { text: `已回复 AGY 问题 ${id}。`, data: res };
          }
          if (id.startsWith('apr_')) {
            if (args.decision !== 'allow' && args.decision !== 'deny') {
              throw new Error('决定 apr_* 请求必须提供 decision: "allow" 或 "deny"');
            }
            const res = store.decideApproval(id, { decision: args.decision, reason: args.reason });
            if (!res.found) return { text: `未找到审批请求 ${id}。`, data: res };
            if (res.alreadySettled) return { text: `审批请求 ${id} 已结束（status=${res.entry.status}）。`, data: res };
            return { text: `已处理 AGY 审批 ${id} -> ${args.decision}。`, data: res };
          }
          throw new Error(`无法识别的 ID 前缀: ${id}（应为 ask_* 或 apr_*）`);
        },
      }),
    ),
  );

  disposers.push(
    ctx.tools.register(
      makeTool({
        name: 'agy_bridge_status',
        description: '查看 DSH-AGY 双边桥运行状态与队列统计。',
        properties: {},
        required: [],
        async execute() {
          const info = serverInfo();
          const counts = store.snapshotCounts();
          const cliAvailable = hasAgyCli(config.agyBin);
          // Phase D：异步非阻塞 + 10 分钟 TTL；实测 `agy models` 冷启约 8.2s，旧的同步 8s 超时必失败且被永久缓存。
          const cliProbe = cliAvailable
            ? await probeCliModelsAsync(config.agyBin)
            : { models: [], error: 'CLI not found', stale: false };
          const cliModelsText =
            cliProbe.models.length > 0
              ? `${cliProbe.models.join(', ')}${cliProbe.stale ? '（缓存，后台刷新中）' : ''}`
              : cliAvailable
                ? `探测暂不可用 (${cliProbe.error || 'unknown'})${cliProbe.refreshing ? '；已触发后台刷新' : ''}`
                : '不可用';
          const quota = await probeAgyUsage(config.agyBin);
          const acpStats = getAcpStats();
          const quotaBucketText = (bucket) => {
            if (!bucket) return '未知';
            if (bucket.disabled) return 'disabled';
            return bucket.remainingPct === null || bucket.remainingPct === undefined
              ? '未知'
              : `${bucket.remainingPct}%${bucket.resetText ? ` (重置 ${bucket.resetText})` : ''}`;
          };
          const quotaText = quota.ok
            ? `5h=${quotaBucketText(quota.buckets.fiveHour)} | 7d=${quotaBucketText(quota.buckets.weekly)} | 最低剩余=${quota.lowestRemainingPct ?? '未知'}%`
            : `不可用${quota.error ? ` (${quota.error})` : ''}`;
          let economicsLine = '审计日志不可用';
          try {
            economicsLine =
              formatBridgeStatsLine(
                summarizeBridgeAudit({ auditFile: store.auditFile || '', windowMs: 24 * 3600_000 }),
              ) || '审计日志不可用';
          } catch {
            /* 统计失败不得影响状态查询 */
          }
          // P-03：ESM 不热重载，改了代码不重启宿主就是旧代码，且无任何告警——这里做成可判定的。
          let freshness = { codeStale: false, hint: '', newestFile: '', deltaMs: 0 };
          try {
            freshness = checkPluginCodeFreshness({ pluginRoot: PLUGIN_ROOT });
          } catch {
            /* 自检失败不影响状态查询 */
          }
          const lines = [
            '# DSH-AGY Bilateral Bridge 状态',
            `- 监听地址: http://${info.host}:${info.port}`,
            `- MCP Endpoint: http://${info.host}:${info.port}/mcp`,
            `- 发现文件: ${info.discoveryFile}`,
            `- AGY CLI: ${cliAvailable ? `可用 (${resolveAgyBinary(config.agyBin)})` : '未检测到，ACP/CLI 通道不可用'}`,
            `- CLI 通道: 按需短进程（v2 已移除热池）`,
            `- cli.models: ${cliModelsText}`,
            `- AGY 配额: ${quotaText}`,
            `- 通道路由目录: cli(${Object.entries(MODEL_CATALOG.cli).map(([k, v]) => `${k}=${v}`).join(', ')})`,
            `- 模型档位: ${Object.entries(TIERS).map(([k, v]) => `${k}=${v.model}`).join(', ')}`,
            `- ACP 通道: 连接=${acpStats.connected ? 'yes' : 'no'} pid=${acpStats.pid || '-'} 活跃会话=${acpStats.activeSessions} 累计回合=${acpStats.totalTurns}`,
            `- 代码新鲜度: ${
              freshness.codeStale
                ? `⚠ ${freshness.hint}`
                : '已是最新（运行中的代码与磁盘一致）'
            }`,
            ...(Array.isArray(acpStats.activeTurnDetails) && acpStats.activeTurnDetails.length > 0
              ? [
                  `- 运行中回合: ${acpStats.activeTurnDetails
                    .map(
                      (turn) =>
                        `${turn.phase}/${turn.toolCount} 工具/${Math.round(turn.elapsedMs / 1000)}s${
                          turn.lastToolName ? `/${turn.lastToolName}` : ''
                        }`,
                    )
                    .join('; ')}`,
                ]
              : []),
            `- 队列统计: 未读通知=${counts.notificationsUnread}, 待答问题=${counts.pendingAsks}, 待审批=${counts.pendingApprovals}, 待注入转向=${counts.steerQueued}, 会话绑定=${counts.bindings}`,
            `- 近24h 经济性: ${economicsLine}`,
          ];
          return {
            text: lines.join('\n'),
            data: {
              ...info,
              counts,
              cliAvailable,
              cli: {
                available: cliAvailable,
                models: cliProbe.models,
                catalog: { ...MODEL_CATALOG.cli },
                ...(cliProbe.error ? { error: cliProbe.error } : {}),
              },
              quota,
              acp: acpStats,
              economics: economicsLine,
              freshness,
            },
          };
        },
      }),
    ),
  );

  // ── B4：Job 生命周期工具（agy_status / agy_wait / agy_cancel）──────────────
  disposers.push(
    ctx.tools.register(
      makeTool({
        name: 'agy_status',
        description:
          '查询 agy_run 后台 Job 的状态：传 jobId 查单个（内存优先，回退磁盘 meta.json，支持跨重启查询）；不传则按状态列出最近 Job。只读，不改变任何 Job。',
        properties: {
          jobId: { type: 'string', description: '要查询的 Job id（形如 agj_…）。' },
          status: {
            type: 'string',
            description:
              '列表过滤：queued/starting/running/waiting_input/completed/failed/cancelled/timed_out/orphaned，或 active/terminal。',
          },
          limit: { type: 'number', description: '列表最多返回条数（默认 20）。' },
        },
        required: [],
        async execute(args = {}) {
          const jobId = typeof args.jobId === 'string' ? args.jobId.trim() : '';
          if (jobId) {
            const found = jobRuntime.getJob(jobId, { includePrompt: false });
            if (!found || found.ok === false) {
              return {
                text: `[agy_status] 未找到 Job: ${jobId}`,
                data: { ok: false, code: found?.code || 'JOB_NOT_FOUND', jobId },
              };
            }
            const snapshot = found.job || found;
            const errorLine =
              snapshot?.error && typeof snapshot.error === 'object'
                ? `error: ${snapshot.error.code || ''} ${snapshot.error.message || ''}`.trim()
                : '';
            return {
              text: [`[agy_status] ${formatJobLine(snapshot)}`, errorLine].filter(Boolean).join('\n'),
              data: { ok: true, jobId: snapshot?.jobId || jobId, taskStatus: snapshot?.status ?? null, job: snapshot },
            };
          }
          const limit = Number.isFinite(Number(args.limit))
            ? Math.max(1, Math.min(100, Math.floor(Number(args.limit))))
            : 20;
          const listed = jobRuntime.listJobs({
            ...(typeof args.status === 'string' && args.status.trim()
              ? { status: args.status.trim() }
              : {}),
          });
          const jobs = (Array.isArray(listed) ? listed : []).slice(0, limit);
          return {
            text:
              jobs.length === 0
                ? '[agy_status] 没有匹配的 Job'
                : jobs.map((job) => `- ${formatJobLine(job)}`).join('\n'),
            data: { ok: true, count: jobs.length, jobs },
          };
        },
      }),
    ),
  );

  disposers.push(
    ctx.tools.register(
      makeTool({
        name: 'agy_wait',
        description:
          '按预算等待 agy_run 后台 Job 收口：终态立即返回；预算用尽返回 waitStatus="timeout"（taskStatus 如实反映是否仍在跑），**绝不取消 Job**。预算按「请求值 → 调用方上限 → 宿主余量」三层收敛。',
        properties: {
          jobId: { type: 'string', description: '要等待的 Job id。' },
          timeoutSec: {
            type: 'number',
            description: `本次等待预算秒数（默认取该 Job 的 waitTimeoutSec，再无则 ${DEFAULT_JOB_BUDGETS.waitTimeoutSec}s）。`,
          },
        },
        required: ['jobId'],
        async execute(args = {}) {
          const jobId = String(args.jobId || '').trim();
          const current = jobRuntime.getJob(jobId, { includePrompt: false });
          const snapshot = current && current.ok !== false ? current.job || current : null;
          const defaultWaitMs = Number.isFinite(Number(snapshot?.budgets?.waitTimeoutSec))
            ? Number(snapshot.budgets.waitTimeoutSec) * 1_000
            : DEFAULT_JOB_BUDGETS.waitTimeoutSec * 1_000;
          const budget = computeEffectiveWaitBudget({
            caller: 'dsh',
            requestedWaitMs: Number.isFinite(Number(args.timeoutSec))
              ? Math.max(0, Math.floor(Number(args.timeoutSec) * 1_000))
              : defaultWaitMs,
          });
          const waited = await jobRuntime.waitJob(jobId, { timeoutMs: budget.effectiveWaitMs });
          if (waited?.ok === false) {
            return {
              text: `[agy_wait] 失败: ${waited.code || 'WAIT_FAILED'}${waited.reason ? ` (${waited.reason})` : ''}`,
              data: { ok: false, code: waited.code || 'WAIT_FAILED', jobId, ...budget },
            };
          }
          const result = waited?.job || snapshot;
          const outcome = normalizeWaitOutcome({
            running: waited?.taskStatus === 'running' || waited?.taskStatus === 'starting',
            hasReply: waited?.taskStatus === 'completed',
            timedOut: waited?.waitStatus === 'timeout',
            ...(typeof waited?.taskStatus === 'string' ? { taskStatus: waited.taskStatus } : {}),
          });
          const waitStatus = waited?.waitStatus || outcome.waitStatus;
          const taskStatus = waited?.taskStatus ?? result?.status ?? null;
          return {
            text: [
              `[agy_wait] ${jobId} waitStatus=${waitStatus} taskStatus=${taskStatus ?? 'unknown'}`,
              outcome.isNormalTimeout === true ? '（正常超时：任务仍在后台运行，未被取消）' : '',
              `等待预算 ${budget.effectiveWaitMs}ms${budget.clamped ? `（请求 ${budget.requestedWaitMs}ms，已收敛: ${budget.clampReason}）` : ''}`,
              typeof result?.resultPath === 'string' ? `result: ${result.resultPath}` : '',
            ]
              .filter(Boolean)
              .join('\n'),
            data: {
              ok: true,
              jobId,
              waitStatus,
              taskStatus,
              isNormalTimeout: outcome.isNormalTimeout === true,
              requestedWaitMs: budget.requestedWaitMs,
              effectiveWaitMs: budget.effectiveWaitMs,
              clamped: budget.clamped === true,
              clampReason: budget.clampReason || '',
              job: result,
            },
          };
        },
      }),
    ),
  );

  disposers.push(
    ctx.tools.register(
      makeTool({
        name: 'agy_cancel',
        description:
          '取消运行中的 agy_run 后台 Job：先 abort，再只终止该 Job 自己登记的 PID，原子落盘 cancelled 并释放会话/线程锁。已终态时幂等返回 alreadyTerminal，不会重复杀进程。',
        properties: {
          jobId: { type: 'string', description: '要取消的 Job id。' },
          reason: { type: 'string', description: '取消原因（仅记录，不参与判定）。' },
        },
        required: ['jobId'],
        async execute(args = {}) {
          const jobId = String(args.jobId || '').trim();
          const cancelled = jobRuntime.cancelJob(jobId, {
            ...(typeof args.reason === 'string' && args.reason.trim() ? { reason: args.reason.trim() } : {}),
          });
          if (cancelled?.ok !== true) {
            return {
              text: `[agy_cancel] 失败: ${cancelled?.code || 'CANCEL_FAILED'} (${jobId})`,
              data: { ok: false, code: cancelled?.code || 'CANCEL_FAILED', jobId },
            };
          }
          const snapshot = cancelled.job || cancelled;
          return {
            text: [
              `[agy_cancel] ${jobId} → ${snapshot?.status ?? 'cancelled'}`,
              cancelled.alreadyTerminal === true ? '（该 Job 已是终态，幂等返回；未执行任何终止动作）' : '',
              cancelled.detached === true ? '（跨进程遗留 Job：只收口磁盘状态，不按 PID 杀进程）' : '',
            ]
              .filter(Boolean)
              .join('\n'),
            data: {
              ok: true,
              jobId,
              taskStatus: snapshot?.status ?? null,
              alreadyTerminal: cancelled.alreadyTerminal === true,
              detached: cancelled.detached === true,
              job: snapshot,
            },
          };
        },
      }),
    ),
  );

  disposers.push(
    ctx.tools.register(
      makeTool({
        name: 'bridge_plan_chunks',
        description:
          '校验多文件并行分块契约并排出并行波次：拦文件独占冲突、依赖缺失与依赖成环，' +
          '并在某块的 readOnlyRefs 命中他人独占文件时自动补一条串行依赖（避免并行读到改一半的旧接口）。',
        properties: {
          contract: {
            type: 'object',
            description:
              '分块契约，形如 {chunks:[{chunkId, ownedFiles[], readOnlyRefs[], verifyCmd, dependsOn[]}]}',
          },
          maxConcurrency: { type: 'number', description: '单波最大并发块数（默认 3）' },
        },
        required: ['contract'],
        async execute(args = {}) {
          const plan = planChunks(args?.contract, { maxConcurrency: args?.maxConcurrency });
          const head = plan.ok
            ? `分块契约通过：${plan.chunks.length} 块 / ${plan.waves.length} 波（并发上限 ${plan.maxConcurrency}）`
            : `分块契约未通过：${plan.errors.length} 个硬错误（共 ${plan.chunks.length} 块）`;
          const lines = [head];
          plan.waves.forEach((wave, index) => {
            lines.push(`- 波 ${index + 1}: ${wave.join(', ')}`);
          });
          for (const err of plan.errors) lines.push(`✗ [${err.code}] ${err.message}`);
          for (const warning of plan.warnings) lines.push(`⚠ [${warning.code}] ${warning.message}`);
          for (const rec of plan.sharedRecommendations) lines.push(`→ ${rec}`);
          return { text: lines.join('\n'), data: plan };
        },
      }),
    ),
  );

  return () => {
    for (const dispose of disposers) {
      try {
        if (typeof dispose === 'function') dispose();
      } catch {
        /* ignore */
      }
    }
  };
}
