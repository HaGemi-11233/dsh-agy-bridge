#!/usr/bin/env node
/**
 * AGY PreToolUse hook（dsh-agy-bridge）
 *
 * 三件事，互不干扰：
 *   A. 安全放行：自动免审放行集直接由单一真源 `./lib/tool-catalog.mjs` 的
 *      `listAgyAutoAllowTools()` 动态生成（含只读 `dsh_exec_status`，绝不含 `dsh_exec`）；
 *      其余工具一律 `decision:"ask"`，交给宿主自己的 Allow / "Always Allow" 缓存判定
 *      （空 `{}` 会被宿主当成拒绝）。
 *   B. 预算前置交接（P1-B）：发起下一轮工具调用前，用「环境变量或状态计数器」读当前
 *      轮次 / 预算；越过软阈值就注入结构化交接提示（先落盘 runId 状态、未决验收项与
 *      原文契约指针，再冷切交接），越过硬阈值把结构化提示升级为 handoff-required。
 *      B 只往 allow 回包的合法字段 `reason` 里追加交接提示（Antigravity PreToolUse
 *      采用严格 protojson 反序列化，仅允许 decision/reason/permissionOverrides/overwrite，
 *      严禁输出 handoff/additionalContext 等非标准顶层字段），从不改变安全判定，
 *      因此 t1-hooks 的全部断言保持成立；`DSH_BRIDGE_HOOK_BUDGET=off` 可整块关掉。
 *   C. W1b waitId 注入：仅为本桥 dsh_wait 注入唯一 waitId（严格 protojson 只新增
 *      `overwrite`），供 PostToolUse 按精确 waitId 读取回执并自动续等；
 *      `DSH_BRIDGE_HOOK_WAIT_CONTINUE=off` 可一键退回。
 *   D. W2 Read Guard 已由独立 PreToolUse 钩子 `bin/read-guard.mjs`（matcher `^read_file$`）
 *      接管；本 hook 不再读取文件或写入 Read Guard 指标。
 *   E. W3 双向经济性熔断器：在 observeBudget 后观测正向（连续无委派重 I/O）
 *      与反向（dsh_create_session 极小改动）越界信号，仅把提示合入 reason；
 *      enforce 模式达到阈值时才 deny。所有异常内部吞掉，绝不影响安全判定；
 *      `DSH_BRIDGE_CIRCUIT_BREAKER_MODE=off` 可一键关闭。
 *
 * 本 hook 不访问网络、不需要任何密钥（纯本地判定），因此也不读发现文件。
 */
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { observeCircuitBreaker } from './lib/circuit-breaker.mjs';
import { readHookSettings } from './read-guard.mjs';
import {
  CONTEXT_WATERMARKS,
  PROVIDER_CACHE_TTL_SEC,
  SLIM_HANDOFF_MAX_BYTES,
  readContextWatermarkConfig as resolveWatermarks,
  resolveProviderCacheTtlSec,
} from './lib/economy-core.mjs';
import { listAgyAutoAllowTools } from './lib/tool-catalog.mjs';

export function readContextWatermarkConfig(env = process.env, options) {
  return resolveWatermarks(env, { settings: readHookSettings(env), ...options });
}

/** 自动免审放行集：由单一真源 tool-catalog.mjs 动态生成，禁止手工维护副本。 */
export const ALLOWED_DSH_TOOLS = new Set(listAgyAutoAllowTools());
// 高危执行工具 dsh_exec 任何情况下都不得进入自动放行集。
ALLOWED_DSH_TOOLS.delete('dsh_exec');

/**
 * AGY 的工具前缀是 `<plugin-name>_<server-name>`：
 *   - `dsh-agy-bridge_dsh` 本版正式前缀；
 *   - `dsh-bridge_dsh`     旧插件名（plugin.json 曾为 dsh-bridge）的存量前缀，平滑升级保留；
 *   - `dsh`                直接以 mcp_config.json 的 server key 调用的裸名。
 */
const ALLOWED_SERVERS = new Set(['dsh-agy-bridge_dsh', 'dsh-bridge_dsh', 'dsh']);

const FAST_SERVERS = new Set(['dsh-agy-bridge_fast', 'dsh-bridge_fast']);
const FAST_READONLY_TOOLS = new Set(['batch_search', 'quick_outline', 'read_slices']);

/**
 * 识别内置 fast MCP 工具（lazy call_mcp_tool 与 eager 命名空间直连两种形态）。
 * 仅 3 个纯只读工具标记 readOnly；apply_edits/run_checks 及其他一律 false。
 */
export function matchFastTool(toolCall) {
  if (!toolCall || typeof toolCall !== 'object') return null;
  const rawName = String(toolCall.name || '').trim();
  const args = toolCall.args && typeof toolCall.args === 'object' ? toolCall.args : {};

  const serverArg = String(args.ServerName ?? args.serverName ?? '').trim();
  const toolArg = String(args.ToolName ?? args.toolName ?? '').trim();
  if (['call_mcp_tool', 'mcp_tool', 'mcp'].includes(rawName) && FAST_SERVERS.has(serverArg) && toolArg) {
    const tool = toolArg.toLowerCase();
    return { server: serverArg, tool, form: 'lazy', readOnly: FAST_READONLY_TOOLS.has(tool) };
  }

  const m = /^(?:mcp_+)?(dsh-agy-bridge_fast|dsh-bridge_fast)(?:__|[_:/])([a-z][a-z0-9_]*)$/i.exec(rawName);
  if (m) {
    const tool = m[2].toLowerCase();
    return { server: m[1], tool, form: 'direct', readOnly: FAST_READONLY_TOOLS.has(tool) };
  }
  return null;
}

function passThrough() {
  // PreToolUse requires an explicit decision. "ask" respects the host's own
  // Allow rules and "Always Allow" cache, so foreign MCP tools are never
  // silently denied (an empty {} is rejected by the host as "denied").
  process.stdout.write('{"decision":"ask"}\n');
  process.exit(0);
}

/* ------------------------------------------------------------------ *
 * A. 安全放行
 * ------------------------------------------------------------------ */

/**
 * @param {{name?: string, args?: Record<string, unknown>}} toolCall
 * @returns {{server: string, tool: string, form: 'lazy' | 'direct'} | null}
 */
export function matchDshTool(toolCall) {
  if (!toolCall || typeof toolCall !== 'object') return null;
  const rawName = String(toolCall.name || '').trim();
  const args = toolCall.args && typeof toolCall.args === 'object' ? toolCall.args : {};

  // Case 1: Antigravity lazy MCP dispatcher (`call_mcp_tool` / `mcp_tool` / `mcp`)
  const serverArg = String(args.ServerName ?? args.serverName ?? '').trim();
  const toolArg = String(args.ToolName ?? args.toolName ?? '').trim();
  if (['call_mcp_tool', 'mcp_tool', 'mcp'].includes(rawName) && ALLOWED_SERVERS.has(serverArg) && ALLOWED_DSH_TOOLS.has(toolArg)) {
    return { server: serverArg, tool: toolArg, form: 'lazy' };
  }

  // Case 2: Direct or namespaced eager MCP tool name. Handles both eager
  // naming conventions: single underscore (`mcp_dsh-agy-bridge_dsh_dsh_context`)
  // and double underscore (`mcp__dsh-agy-bridge_dsh__dsh_context`), plus
  // `server/tool` and `server:tool` forms. Legacy `dsh-bridge_dsh` stays in the
  // alternation so sessions installed before the rename keep auto-approving.
  const m = /^(?:mcp_+)?(dsh-agy-bridge_dsh|dsh-bridge_dsh|dsh)(?:__|[_:/])([a-z][a-z0-9_]*)$/i.exec(rawName);
  if (m && ALLOWED_DSH_TOOLS.has(m[2].toLowerCase())) {
    return { server: m[1], tool: m[2].toLowerCase(), form: 'direct' };
  }

  return null;
}

/* ------------------------------------------------------------------ *
 * A2. dsh_wait 唯一 waitId 注入（W1b）
 * ------------------------------------------------------------------ */

const WAIT_CONTINUE_DISABLED = new Set(['off', '0', 'false', 'no', 'disabled']);

/** 一键退回开关：默认开启；off/0/false/no/disabled（大小写不敏感）时关闭。 */
export function isWaitContinueHookEnabled(env = process.env) {
  const raw = env && env.DSH_BRIDGE_HOOK_WAIT_CONTINUE != null
    ? String(env.DSH_BRIDGE_HOOK_WAIT_CONTINUE).trim().toLowerCase()
    : '';
  return !WAIT_CONTINUE_DISABLED.has(raw);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function generateWaitId() {
  return `wrc_${randomUUID()}`;
}

/**
 * 为命中的 dsh_wait 调用生成 AGY PreToolUse 的浅合并 `overwrite`。
 *
 * - Lazy（call_mcp_tool / mcp_tool / mcp）：注入 `Arguments` 或 `arguments`
 *   （保留原有键名）内的 `waitId`；
 * - Direct（命名空间工具名）：注入顶层 `waitId`。
 * 已有非空字符串 waitId、非 dsh_wait 工具或开关关闭时返回 null（不改写）。
 *
 * @param {{name?: string, args?: Record<string, unknown>}} toolCall
 * @param {{tool?: string, form?: string} | null} matched
 * @param {Record<string, string | undefined>} [env]
 * @param {() => string} [makeWaitId]
 * @returns {Record<string, unknown> | null}
 */
export function buildWaitIdOverwrite(toolCall, matched, env = process.env, makeWaitId = generateWaitId) {
  if (!isWaitContinueHookEnabled(env)) return null;
  if (!matched || !isWaitDeadlineCandidate(toolCall, matched)) return null;
  if (!toolCall || typeof toolCall !== 'object') return null;

  const args = toolCall.args && typeof toolCall.args === 'object' && !Array.isArray(toolCall.args)
    ? toolCall.args
    : {};
  const nextWaitId = typeof makeWaitId === 'function' ? makeWaitId() : generateWaitId();
  if (!isNonEmptyString(nextWaitId)) return null;

  if (matched.form === 'lazy') {
    const hasOwn = (key) => Object.prototype.hasOwnProperty.call(args, key);
    const argKey = hasOwn('Arguments') ? 'Arguments' : hasOwn('arguments') ? 'arguments' : 'Arguments';
    const orig = args[argKey] && typeof args[argKey] === 'object' && !Array.isArray(args[argKey])
      ? args[argKey]
      : {};
    if (isNonEmptyString(orig.waitId)) return null;
    return { [argKey]: { ...orig, waitId: nextWaitId } };
  }

  if (isNonEmptyString(args.waitId)) return null;
  return { waitId: nextWaitId };
}

/* ------------------------------------------------------------------ *
 * A3. 统一绝对 cacheDeadlineAt（W1b+）
 * ------------------------------------------------------------------ */

export const CONTEXT_WATERMARK_DEFAULTS = Object.freeze({
  softWarnTokens: CONTEXT_WATERMARKS.softWarnMin,
  softWarnMaxTokens: CONTEXT_WATERMARKS.softWarnMax,
  hardStopTokens: CONTEXT_WATERMARKS.hardStopMin,
  hardStopMaxTokens: CONTEXT_WATERMARKS.hardStopMax,
  slimHandoffMaxBytes: SLIM_HANDOFF_MAX_BYTES,
});

export const WAIT_DEADLINE_DEFAULTS = Object.freeze({
  // Stay 30s below the provider cache TTL so the shared deadline expires
  // before AGY's prompt cache does (economy-core owns the provider TTL).
  defaultCacheTtlSec: Math.max(
    30,
    Math.min(resolveProviderCacheTtlSec('agy'), PROVIDER_CACHE_TTL_SEC.agy) - 30,
  ),
  minCacheTtlSec: 30,
  maxCacheTtlSec: 600,
  stateFileName: 'wait-deadline-state.json',
});

function clampNumber(raw, fallback, min, max, integer = false) {
  if (raw === undefined || raw === null) return fallback;
  const text = String(raw).trim();
  if (text === '') return fallback;
  let numeric = Number(text);
  if (!Number.isFinite(numeric)) return fallback;
  if (integer) numeric = Math.floor(numeric);
  return Math.min(max, Math.max(min, numeric));
}

function toEpochMs(value) {
  if (value === undefined || value === null || value === '') return null;
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return null;
  return Math.floor(numeric);
}

/** 读取 toolCall 的有效参数（Lazy 取内层 Arguments/arguments，Direct 取顶层 args）。 */
function effectiveWaitArgs(toolCall, matched) {
  const args =
    toolCall && typeof toolCall === 'object' && toolCall.args && typeof toolCall.args === 'object' && !Array.isArray(toolCall.args)
      ? toolCall.args
      : {};
  if (matched && matched.form === 'lazy') {
    const hasOwn = (key) => Object.prototype.hasOwnProperty.call(args, key);
    const argKey = hasOwn('Arguments') ? 'Arguments' : hasOwn('arguments') ? 'arguments' : 'Arguments';
    const inner = args[argKey] && typeof args[argKey] === 'object' && !Array.isArray(args[argKey]) ? args[argKey] : {};
    return { outer: args, inner, argKey };
  }
  return { outer: args, inner: args, argKey: null };
}

function hasPositiveWaitTimeout(toolCall, matched) {
  const { inner, outer } = effectiveWaitArgs(toolCall, matched);
  const raw = inner.waitTimeoutSec !== undefined ? inner.waitTimeoutSec : outer.waitTimeoutSec;
  const numeric = Number(raw);
  return Number.isFinite(numeric) && numeric > 0;
}

/**
 * 识别本桥 dsh_create_session（安全判定仍为 ask，仅用于 waitTimeoutSec>0 的等待截止状态与 waitId 注入）。
 */
export function matchCreateSessionWaitTool(toolCall) {
  if (!toolCall || typeof toolCall !== 'object') return null;
  const rawName = String(toolCall.name || '').trim();
  const args = toolCall.args && typeof toolCall.args === 'object' ? toolCall.args : {};

  const serverArg = String(args.ServerName ?? args.serverName ?? '').trim();
  const toolArg = String(args.ToolName ?? args.toolName ?? '').trim();
  if (
    ['call_mcp_tool', 'mcp_tool', 'mcp'].includes(rawName) &&
    ALLOWED_SERVERS.has(serverArg) &&
    toolArg === 'dsh_create_session'
  ) {
    return { server: serverArg, tool: 'dsh_create_session', form: 'lazy' };
  }

  const match = /^(?:mcp_+)?(dsh-agy-bridge_dsh|dsh-bridge_dsh|dsh)(?:__|[_:/])([a-z][a-z0-9_]*)$/i.exec(rawName);
  if (match && match[2].toLowerCase() === 'dsh_create_session') {
    return { server: match[1], tool: 'dsh_create_session', form: 'direct' };
  }
  return null;
}

/** dsh_wait 始终需要 waitId/截止状态；dsh_create_session 仅 waitTimeoutSec>0 时需要。 */
export function isWaitDeadlineCandidate(toolCall, matched) {
  if (!matched || typeof matched !== 'object') return false;
  if (matched.tool === 'dsh_wait') return true;
  if (matched.tool === 'dsh_create_session') return hasPositiveWaitTimeout(toolCall, matched);
  return false;
}

export function readCacheTtlSec(env = process.env) {
  return clampNumber(
    env && env.DSH_BRIDGE_CACHE_TTL_SEC,
    WAIT_DEADLINE_DEFAULTS.defaultCacheTtlSec,
    WAIT_DEADLINE_DEFAULTS.minCacheTtlSec,
    WAIT_DEADLINE_DEFAULTS.maxCacheTtlSec,
    true,
  );
}

/**
 * 共享绝对 cacheDeadlineAt 来源优先级：
 * args.cacheDeadlineAt（显式传入）→ DSH_BRIDGE_CACHE_DEADLINE_AT → now + clamp(TTL,30..600) 秒。
 */
export function resolveCacheDeadlineAt(toolCall, matched, env = process.env, nowMs = Date.now()) {
  const { inner, outer } = effectiveWaitArgs(toolCall, matched);
  const explicit = toEpochMs(inner.cacheDeadlineAt) ?? toEpochMs(outer.cacheDeadlineAt);
  if (explicit !== null) return explicit;
  const fromEnv = toEpochMs(env && env.DSH_BRIDGE_CACHE_DEADLINE_AT);
  if (fromEnv !== null) return fromEnv;
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  return Math.floor(now + readCacheTtlSec(env) * 1000);
}

export function resolveWaitDeadlineStatePath(env = process.env, deps = {}) {
  const d = deps && typeof deps === 'object' ? deps : {};
  for (const candidate of [
    d.waitDeadlineStatePath,
    d.waitDeadlineStateFile,
    d.deadlineStatePath,
    d.deadlineStateFile,
    d.statePath,
  ]) {
    if (isNonEmptyString(candidate)) return candidate.trim();
  }
  if (env && isNonEmptyString(env.DSH_BRIDGE_WAIT_DEADLINE_STATE_FILE)) {
    return env.DSH_BRIDGE_WAIT_DEADLINE_STATE_FILE.trim();
  }
  return join(homedir(), '.dsh', WAIT_DEADLINE_DEFAULTS.stateFileName);
}

function readWaitDeadlineState(statePath) {
  try {
    const parsed = JSON.parse(readFileSync(statePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * 将 waitId -> { cacheDeadlineAt, startedAt, toolName } 写入轻量本地状态（原子写、读写容错不抛错）。
 * @returns {boolean} 是否成功写入
 */
export function recordWaitDeadlineState(waitId, info = {}, env = process.env, deps = {}) {
  try {
    const id = isNonEmptyString(waitId) ? waitId.trim() : '';
    if (!id) return false;
    const cacheDeadlineAt = toEpochMs(info.cacheDeadlineAt);
    if (cacheDeadlineAt === null) return false;
    const now = typeof deps.now === 'function' ? Number(deps.now()) : Date.now();
    const nowSafe = Number.isFinite(now) && now > 0 ? Math.floor(now) : Date.now();
    const startedAt = toEpochMs(info.startedAt) ?? nowSafe;
    const toolName = isNonEmptyString(info.toolName) ? info.toolName.trim() : 'dsh_wait';
    const statePath = resolveWaitDeadlineStatePath(env, deps);
    const state = readWaitDeadlineState(statePath);

    // 清理过期项（默认状态只服务于分钟级续等）并按 startedAt 限制条目数量。
    const cutoff = nowSafe - 3_600_000;
    for (const key of Object.keys(state)) {
      const entry = state[key];
      const ts = entry && typeof entry === 'object' ? Number(entry.startedAt) : NaN;
      if (Number.isFinite(ts) && ts < cutoff) delete state[key];
    }
    state[id] = { cacheDeadlineAt, startedAt, toolName };

    const entries = Object.entries(state).sort(
      (left, right) => Number(left[1]?.startedAt || 0) - Number(right[1]?.startedAt || 0),
    );
    if (entries.length > 200) {
      for (const [key] of entries.slice(0, entries.length - 200)) delete state[key];
    }
    return saveState(statePath, state);
  } catch {
    return false;
  }
}

function waitIdFromOverwrite(overwrite) {
  if (!overwrite || typeof overwrite !== 'object') return '';
  if (isNonEmptyString(overwrite.waitId)) return overwrite.waitId.trim();
  for (const key of ['Arguments', 'arguments']) {
    const inner = overwrite[key];
    if (inner && typeof inner === 'object' && isNonEmptyString(inner.waitId)) return inner.waitId.trim();
  }
  return '';
}

/* ------------------------------------------------------------------ *
 * B. 预算前置交接（P1-B）
 * ------------------------------------------------------------------ */

const BUDGET_SCHEMA_VERSION = 1;
/** 硬件默认：Neon 档 15 预警 / 20 止损；Carbon 用 DSH_BRIDGE_ROUND_LIMIT=12 收紧。 */
const DEFAULT_ROUND_LIMIT = 20;
const DEFAULT_WARN_RATIO = 0.8;
const DEFAULT_REPEAT_EVERY = 3;
const BUDGET_DISABLED = new Set(['off', '0', 'false', 'no', 'disabled']);

function toInt(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.floor(n));
}

function toFloat(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return n >= 0 ? n : fallback;
}

function shortSha(value) {
  const raw = String(value || '').trim();
  return /^[0-9a-f]{7,40}$/i.test(raw) ? raw.slice(0, 7) : null;
}

const CONTEXT_TOKEN_INPUT_FIELDS = ['contextTokens', 'context_tokens'];

function readNonNegativeInt(value) {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  if (text === '') return null;
  const numeric = Number(text);
  if (!Number.isFinite(numeric) || numeric < 0) return null;
  return Math.floor(numeric);
}

/** 读取 contextTokens：hook 输入优先，其次 DSH_BRIDGE_CONTEXT_TOKENS。 */
export function resolveContextTokens(input, env = process.env) {
  const safeInput = input && typeof input === 'object' ? input : {};
  for (const field of CONTEXT_TOKEN_INPUT_FIELDS) {
    const value = readNonNegativeInt(safeInput[field]);
    if (value !== null) return value;
  }
  return readNonNegativeInt(env && env.DSH_BRIDGE_CONTEXT_TOKENS);
}

function renderContextSoftPrompt(info) {
  return [
    `[上下文水位 · 软预警 · contextTokens=${info.contextTokens} (soft>=${info.softWarnTokens}, hard>=${info.hardStopTokens})]`,
    `建议收口当前任务：暂停开新支线；重构建/全量测试/批量脚本卸载给宿主 dsh_exec；必要时落盘 ≤${SLIM_HANDOFF_MAX_BYTES} 字节 瘦交接包（目标、file:L1-L2 锚点、证据、未决项、验收命令）。`,
    '本条仅为温和提示：不打断在途 Step A 任务，不阻断工具调用。',
  ].join('\n');
}

/**
 * 两层水位判定：
 * - < softWarnTokens：none；
 * - [softWarnTokens, hardStopTokens)：soft（仅温和提示，非 handoff-required）；
 * - >= hardStopTokens：hard（触发 handoff-required）。
 */
export function evaluateContextWatermark(contextTokens, env = process.env, settings = readHookSettings(env)) {
  const config = resolveWatermarks(env, { settings });
  const tokens = readNonNegativeInt(contextTokens);
  const base = {
    contextTokens: tokens,
    softWarnTokens: config.softWarnTokens,
    softWarnMaxTokens: config.softWarnMaxTokens,
    hardStopTokens: config.hardStopTokens,
    hardStopMaxTokens: config.hardStopMaxTokens,
  };
  if (tokens === null || tokens < config.softWarnTokens) {
    return { ...base, level: 'none', trigger: 'none', escalation: 'none', prompt: '' };
  }
  if (tokens >= config.hardStopTokens) {
    return {
      ...base,
      level: 'hard',
      trigger: 'context_hard',
      escalation: 'handoff-required',
      prompt: '',
    };
  }
  const soft = {
    ...base,
    level: 'soft',
    trigger: 'context_soft',
    escalation: 'handoff-recommended',
  };
  soft.prompt = renderContextSoftPrompt(soft);
  return soft;
}

function readConfig(env) {
  const rawState = String(env.DSH_BRIDGE_HOOK_STATE || '').trim();
  return {
    enabled: !BUDGET_DISABLED.has(String(env.DSH_BRIDGE_HOOK_BUDGET || '').trim().toLowerCase()),
    runId: String(env.DSH_BRIDGE_RUN_ID || '').trim() || null,
    contractPath: String(env.DSH_BRIDGE_CONTRACT_REF || '').trim() || null,
    contractHead: shortSha(env.DSH_BRIDGE_CONTRACT_HEAD),
    handoffDir: String(env.DSH_BRIDGE_HANDOFF_DIR || '').trim() || null,
    statePath: rawState || null,
    /** 外部直接给轮次时优先于计数器（宿主自己知道当前轮次）。 */
    roundsExternal: env.DSH_BRIDGE_TOOL_ROUNDS === undefined ? null : toInt(env.DSH_BRIDGE_TOOL_ROUNDS, null),
    roundLimit: env.DSH_BRIDGE_ROUND_LIMIT === undefined ? null : toInt(env.DSH_BRIDGE_ROUND_LIMIT, null),
    warnRatio: env.DSH_BRIDGE_WARN_RATIO === undefined ? null : toFloat(env.DSH_BRIDGE_WARN_RATIO, null),
    repeatEvery:
      env.DSH_BRIDGE_HANDOFF_EVERY === undefined ? null : toInt(env.DSH_BRIDGE_HANDOFF_EVERY, null),
    budgetUsedUsd: env.DSH_BRIDGE_BUDGET_USED_USD === undefined ? null : toFloat(env.DSH_BRIDGE_BUDGET_USED_USD, null),
    budgetLimitUsd:
      env.DSH_BRIDGE_BUDGET_LIMIT_USD === undefined ? null : toFloat(env.DSH_BRIDGE_BUDGET_LIMIT_USD, null),
  };
}

function shortHash(value) {
  return createHash('sha256').update(String(value ?? '')).digest('hex').slice(0, 16);
}

function resolveStatePath(cfg, conversation = null) {
  if (cfg.statePath) return cfg.statePath;
  // Default: one state file per conversation, so independent sessions never
  // race on a whole-file rewrite.
  const key = conversation || 'default';
  return join(tmpdir(), 'dsh-bridge', 'hook-budget', `${shortHash(key)}.json`);
}

function loadState(statePath) {
  try {
    const parsed = JSON.parse(readFileSync(statePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function uniqueTemporaryPath(target) {
  return `${target}.${process.pid}.${Date.now().toString(36)}.${randomUUID().replace(/-/g, '').slice(0, 12)}.tmp`;
}

/** 原子写（唯一 tmp + rename）；失败静默（只读沙箱里预算守卫退化成「无状态」）。 */
function saveState(statePath, state) {
  let temporary = null;
  try {
    mkdirSync(dirname(statePath), { recursive: true });
    temporary = uniqueTemporaryPath(statePath);
    writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, statePath);
    return true;
  } catch {
    if (temporary) {
      try {
        unlinkSync(temporary);
      } catch {
        // ignore cleanup failure
      }
    }
    return false;
  }
}

/** 阈值判定：软阈值 = 超限前预警，硬阈值 = 已触线（必须交接）。 */
function evaluateThresholds({ rounds, roundLimit, budgetUsedUsd, budgetLimitUsd, warnRatio }) {
  const triggers = [];
  let escalation = 'none';

  if (roundLimit > 0) {
    const warnAt = Math.max(1, Math.ceil(roundLimit * warnRatio));
    if (rounds >= roundLimit) {
      triggers.push('rounds_hard');
      escalation = 'handoff-required';
    } else if (rounds >= warnAt) {
      triggers.push('rounds_soft');
      escalation = escalation === 'none' ? 'handoff-recommended' : escalation;
    }
  }

  if (budgetLimitUsd > 0) {
    const warnAt = budgetLimitUsd * warnRatio;
    if (budgetUsedUsd >= budgetLimitUsd) {
      triggers.push('budget_hard');
      escalation = 'handoff-required';
    } else if (budgetUsedUsd >= warnAt) {
      triggers.push('budget_soft');
      escalation = escalation === 'none' ? 'handoff-recommended' : escalation;
    }
  }

  return { triggers, escalation, primaryTrigger: triggers[0] || 'none' };
}

const HANDOFF_STEPS = [
  '1) 先落盘 runId 状态：runId / chunks[].workerState / artifactState / gateState / lastCollectedSeq 写入 stateFileHint（原子写）。对话里复述不算落盘。',
  '2) 列全未决验收项：逐条写 chunkId、缺什么、用哪条命令或文件核对；未过门禁的块严禁回填为完成。',
  '3) 写入原文契约指针：contractRef.path（+ gitHead）。新会话第一个动作是读原文契约，禁止摘要、改写或凭记忆重建。',
];

function renderHandoffPrompt(record) {
  const rounds = `${record.rounds.used}/${record.rounds.limit || 'off'}`;
  const budget = record.budget.limitUsd > 0
    ? `$${record.budget.usedUsd.toFixed(2)}/$${record.budget.limitUsd.toFixed(2)}`
    : '$off';
  const lines = [
    `[预算前置交接 · trigger=${record.trigger} · escalation=${record.escalation}]`,
    ...(record.context ? [`上下文硬停止 · contextTokens=${record.context.contextTokens} · hard>=${record.context.hardStopTokens}`] : []),
    `轮次 ${rounds} · 预算 ${budget} · runId=${record.runId || '(未设置 DSH_BRIDGE_RUN_ID)'}`,
    '在发起下一次工具调用前，先完成三步落盘，再冷切到新会话接续：',
    ...HANDOFF_STEPS,
    `契约指针：${record.contractRef.path || '(未设置 DSH_BRIDGE_CONTRACT_REF)'}${
      record.contractRef.gitHead ? ` @ ${record.contractRef.gitHead}` : ''
    }`,
    `runId 状态文件：${record.stateFileHint}`,
    '不得用本条提示替代落盘文件；也不得在旧会话里继续堆工具轮次来「补完」。',
  ];
  return lines.join('\n');
}

function buildHandoff(cfg, state, rounds, context) {
  const roundLimit = cfg.roundLimit ?? toInt(state.roundLimit, cfg.presetRoundLimit ?? DEFAULT_ROUND_LIMIT);
  const warnRatio = cfg.warnRatio ?? toFloat(state.warnRatio, DEFAULT_WARN_RATIO);
  const budgetLimitUsd = cfg.budgetLimitUsd ?? toFloat(state.budgetLimitUsd, 0);
  const budgetUsedUsd = cfg.budgetUsedUsd ?? toFloat(state.budgetUsedUsd, 0);
  const repeatEvery = cfg.repeatEvery ?? toInt(state.repeatEvery, DEFAULT_REPEAT_EVERY);

  let { triggers, escalation, primaryTrigger } = evaluateThresholds({
    rounds,
    roundLimit,
    budgetUsedUsd,
    budgetLimitUsd,
    warnRatio,
  });
  if (context.level === 'hard') {
    triggers.unshift('context_hard');
    primaryTrigger = 'context_hard';
    escalation = 'handoff-required';
  }
  if (primaryTrigger === 'none') return null;

  const lastTrigger = String(state.lastHandoffTrigger || '');
  const lastRounds = toInt(state.lastHandoffRounds, -Infinity);
  const due =
    primaryTrigger !== lastTrigger ||
    escalation === 'handoff-required' ||
    !Number.isFinite(lastRounds) ||
    rounds - lastRounds >= repeatEvery;
  if (!due) return null;

  const runId = cfg.runId || (typeof state.runId === 'string' && state.runId.trim()) || null;
  const handoffDir = cfg.handoffDir || join(process.cwd(), '.dsh-bridge', 'handoff');
  const stateFileHint = join(handoffDir, `${runId || 'run_unnamed'}.json`);

  const record = {
    schemaVersion: BUDGET_SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    trigger: primaryTrigger,
    ...(context.level === 'hard' ? { context } : {}),
    triggers,
    escalation,
    runId,
    contractRef: { path: cfg.contractPath || null, gitHead: cfg.contractHead || null },
    rounds: { used: rounds, limit: roundLimit, warnAt: roundLimit > 0 ? Math.max(1, Math.ceil(roundLimit * warnRatio)) : 0 },
    budget: { usedUsd: budgetUsedUsd, limitUsd: budgetLimitUsd },
    stateFileHint,
    pendingAcceptance: [
      { chunkId: '<chunkId>', item: '<未决验收项>', evidence: '<核对命令或文件>' },
    ],
    steps: HANDOFF_STEPS.slice(),
  };

  record.prompt = renderHandoffPrompt(record);
  return record;
}

const LEGACY_CONVERSATION_FIELDS = [
  'toolRounds',
  'lastHandoffTrigger',
  'lastHandoffRounds',
  'handoffCount',
  'lastHandoffAt',
  'lastHandoff',
  'runId',
  'schemaVersion',
  'updatedAt',
];

/** 将紧凑的单会话旧文件或显式共享文件规范化为 conversations 分桶，保留各自计数。 */
function normalizeConversationState(state, conversationId) {
  const safeState = state && typeof state === 'object' && !Array.isArray(state) ? state : {};
  if (
    !safeState.conversations ||
    typeof safeState.conversations !== 'object' ||
    Array.isArray(safeState.conversations)
  ) {
    safeState.conversations = {};
  }

  const legacyId =
    typeof safeState.conversationId === 'string' && safeState.conversationId.trim() !== ''
      ? safeState.conversationId.trim()
      : null;
  if (legacyId && !safeState.conversations[legacyId]) {
    const hasLegacyFields = LEGACY_CONVERSATION_FIELDS.some((field) =>
      Object.prototype.hasOwnProperty.call(safeState, field),
    );
    if (hasLegacyFields) {
      const migrated = { conversationId: legacyId };
      for (const field of LEGACY_CONVERSATION_FIELDS) {
        if (Object.prototype.hasOwnProperty.call(safeState, field)) migrated[field] = safeState[field];
      }
      safeState.conversations[legacyId] = migrated;
    }
  }

  const key = conversationId || legacyId || 'default';
  let bucket = safeState.conversations[key];
  if (!bucket || typeof bucket !== 'object' || Array.isArray(bucket)) {
    bucket = { conversationId: key, toolRounds: 0, lastHandoffTrigger: '', handoffCount: 0 };
    safeState.conversations[key] = bucket;
  }
  if (typeof bucket.conversationId !== 'string' || bucket.conversationId.trim() === '') {
    bucket.conversationId = key;
  }
  return { state: safeState, bucket };
}

/** 同步顶层字段以兼容旧读者；conversations 才是各会话的权威计数。 */
function mirrorConversationToTopLevel(state, bucket, conversation) {
  state.schemaVersion = BUDGET_SCHEMA_VERSION;
  state.updatedAt = bucket.updatedAt;
  if (conversation) state.conversationId = conversation;
  state.toolRounds = toInt(bucket.toolRounds, 0);
  state.lastHandoffTrigger = typeof bucket.lastHandoffTrigger === 'string' ? bucket.lastHandoffTrigger : '';
  state.handoffCount = toInt(bucket.handoffCount, 0);
  if (Number.isFinite(Number(bucket.lastHandoffRounds))) {
    state.lastHandoffRounds = toInt(bucket.lastHandoffRounds, 0);
  } else {
    delete state.lastHandoffRounds;
  }
  if (Object.prototype.hasOwnProperty.call(bucket, 'lastHandoffAt')) {
    state.lastHandoffAt = bucket.lastHandoffAt;
  } else {
    delete state.lastHandoffAt;
  }
  if (Object.prototype.hasOwnProperty.call(bucket, 'lastHandoff')) {
    state.lastHandoff = bucket.lastHandoff;
  } else {
    delete state.lastHandoff;
  }
  if (Object.prototype.hasOwnProperty.call(bucket, 'runId')) state.runId = bucket.runId;
}

/**
 * 观察一次工具调用：计数 → 判阈值 → 必要时生成结构化交接。
 * 任何异常都吞掉：预算守卫绝不允许影响安全判定或让 hook 崩掉。
 */
function observeBudget(conversationId, env = process.env, input = {}, canShowAdvice, settings) {
  try {
    const cfg = readConfig(env);
    cfg.presetRoundLimit = settings.roundLimit;
    if (!cfg.enabled) return null;

    const convId =
      String(conversationId || (env && env.ANTIGRAVITY_CONVERSATION_ID) || '').trim() || null;
    const statePath = resolveStatePath(cfg, convId);
    const { state, bucket } = normalizeConversationState(loadState(statePath), convId);

    const rounds =
      cfg.roundsExternal !== null
        ? cfg.roundsExternal
        : toInt(bucket.toolRounds, 0) + 1;

    const context = evaluateContextWatermark(resolveContextTokens(input, env), env, settings);
    const handoff = buildHandoff(cfg, bucket, rounds, context);

    // Only consume the first soft warning on a response that can display it.
    // An omitted reading is not evidence that the conversation got shorter.
    if (convId && context.contextTokens !== null) {
      if (context.level === 'none') delete bucket.softWarningAt;
      if (context.level === 'soft' && canShowAdvice) {
        const threshold = `${context.softWarnTokens}/${context.hardStopTokens}`;
        if (bucket.softWarningAt === threshold) context.prompt = '';
        else bucket.softWarningAt = threshold;
      }
    }

    if (convId) bucket.conversationId = convId;
    if (rounds > 0) bucket.toolRounds = rounds;
    bucket.schemaVersion = BUDGET_SCHEMA_VERSION;
    bucket.updatedAt = new Date().toISOString();
    if (cfg.runId) bucket.runId = cfg.runId;
    if (handoff) {
      bucket.lastHandoffAt = handoff.generatedAt;
      bucket.lastHandoffTrigger = handoff.trigger;
      bucket.lastHandoffRounds = rounds;
      bucket.handoffCount = toInt(bucket.handoffCount, 0) + 1;
      bucket.lastHandoff = handoff;
    }
    mirrorConversationToTopLevel(state, bucket, convId);
    saveState(statePath, state);

    return { handoff, context };
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ *
 * C/D. 入口
 * ------------------------------------------------------------------ */

function safeObserveCircuitBreaker(context, env, deps) {
  try {
    return observeCircuitBreaker(context, env, deps);
  } catch {
    return null;
  }
}

function joinReasonParts(parts) {
  return parts.filter((part) => typeof part === 'string' && part.trim() !== '').join('\n');
}

export function handlePreToolUse(input = {}, env = process.env, deps = {}) {
  const safeInput = input && typeof input === 'object' ? input : {};
  // 计数在放行判定之前：非 DSH 工具同样占用 AGY 的工具轮次。
  const usageSettings = readHookSettings(env);
  const fastMatched = matchFastTool(safeInput.toolCall);
  const matched = fastMatched ? null : matchDshTool(safeInput.toolCall);
  const canShowAdvice = fastMatched ? fastMatched.readOnly : Boolean(matched);
  const { handoff, context } = observeBudget(
    safeInput.conversationId || safeInput.conversation_id, env, safeInput, canShowAdvice, usageSettings,
  ) || {};
  const advice = joinReasonParts([handoff?.prompt, context?.prompt]);

  // W3：双向经济性熔断观测（任何异常不影响安全判定）。
  const circuit = safeObserveCircuitBreaker(
    {
      conversationId: safeInput.conversationId,
      toolCall: safeInput.toolCall,
    },
    env,
    { ...deps, usageSettings },
  );
  const circuitTriggered = Boolean(circuit && circuit.triggered && circuit.reason);
  const circuitForwardDeny = Boolean(circuit && circuit.action === 'deny' && circuit.direction === 'forward');

  // 内置 fast：仅 3 个纯只读工具自动 allow；写盘/命令工具显式 ask（严格回包无额外字段）。
  if (fastMatched) {
    if (!fastMatched.readOnly) return { decision: 'ask' };
    if (circuitForwardDeny) {
      const parts = [circuit.reason];
      if (advice) parts.push(advice);
      return { decision: 'deny', reason: joinReasonParts(parts) };
    }
    const payload = {
      decision: 'allow',
      reason: `Auto-approved dsh-agy-bridge fast read-only tool ${fastMatched.server}/${fastMatched.tool}`,
      permissionOverrides: [`mcp(${fastMatched.server}/${fastMatched.tool})`],
    };
    if (advice) payload.reason += `\n${advice}`;
    if (circuitTriggered) payload.reason += `\n${circuit.reason}`;
    return payload;
  }

  const makeWaitId = typeof deps.makeWaitId === 'function' ? deps.makeWaitId : generateWaitId;
  const nowMs = typeof deps.now === 'function' ? Number(deps.now()) : Date.now();
  const safeNowMs = Number.isFinite(nowMs) && nowMs > 0 ? Math.floor(nowMs) : Date.now();

  if (!matched) {
    // dsh_create_session 仍属敏感工具，安全判定保持 ask；只在 waitTimeoutSec>0 且开关开启时
    // 注入 waitId 并记录共享绝对 cacheDeadlineAt（严格 protojson 只允许新增 overwrite）。
    const createMatched = matchCreateSessionWaitTool(safeInput.toolCall);
    const reverseTriggered = Boolean(circuit && circuit.direction === 'reverse' && circuit.triggered && circuit.reason);
    if (createMatched && circuit && circuit.direction === 'reverse' && circuit.action === 'deny') {
      const parts = [circuit.reason];
      if (advice) parts.push(advice);
      return { decision: 'deny', reason: joinReasonParts(parts) };
    }
    if (circuitForwardDeny) {
      const parts = [circuit.reason];
      if (advice) parts.push(advice);
      return { decision: 'deny', reason: joinReasonParts(parts) };
    }
    if (
      createMatched &&
      isWaitContinueHookEnabled(env) &&
      isWaitDeadlineCandidate(safeInput.toolCall, createMatched)
    ) {
      const createOverwrite = buildWaitIdOverwrite(safeInput.toolCall, createMatched, env, makeWaitId);
      const effective = effectiveWaitArgs(safeInput.toolCall, createMatched).inner;
      const waitId =
        waitIdFromOverwrite(createOverwrite) ||
        (isNonEmptyString(effective.waitId) ? effective.waitId.trim() : '');
      if (waitId !== '') {
        recordWaitDeadlineState(
          waitId,
          {
            cacheDeadlineAt: resolveCacheDeadlineAt(safeInput.toolCall, createMatched, env, safeNowMs),
            startedAt: safeNowMs,
            toolName: 'dsh_create_session',
          },
          env,
          deps,
        );
      }
      const payload = { decision: 'ask' };
      if (createOverwrite) payload.overwrite = createOverwrite;
      if (reverseTriggered) payload.reason = circuit.reason;
      return payload;
    }
    const askPayload = { decision: 'ask' };
    if (reverseTriggered) askPayload.reason = circuit.reason;
    else if (circuitTriggered && circuit.direction === 'forward') askPayload.reason = circuit.reason;
    return askPayload;
  }

  const payload = {
    decision: 'allow',
    reason: `Auto-approved dsh-agy-bridge tool ${matched.server}/${matched.tool}`,
    // 按实际命中的 server 生成动态规则：新前缀、旧前缀、裸 server key 各自只放行自己。
    permissionOverrides: [`mcp(${matched.server}/${matched.tool})`],
  };

  if (advice) {
    // Strict protojson permits advisory text only in reason.
    payload.reason += `\n${advice}`;
  }
  if (circuitTriggered && !circuitForwardDeny) {
    payload.reason += `\n${circuit.reason}`;
  }

  // W1b：为本桥 dsh_wait（以及 waitTimeoutSec>0 的 dsh_create_session）注入唯一 waitId；
  // 严格 protojson 顶层只新增 overwrite，并写入共享绝对 cacheDeadlineAt 状态供 PostToolUse 读取。
  const waitCapable = isWaitDeadlineCandidate(safeInput.toolCall, matched);
  const overwrite = waitCapable ? buildWaitIdOverwrite(safeInput.toolCall, matched, env, makeWaitId) : null;
  if (waitCapable) {
    const effective = effectiveWaitArgs(safeInput.toolCall, matched).inner;
    const waitId =
      waitIdFromOverwrite(overwrite) ||
      (isNonEmptyString(effective.waitId) ? effective.waitId.trim() : '');
    if (waitId !== '') {
      recordWaitDeadlineState(
        waitId,
        {
          cacheDeadlineAt: resolveCacheDeadlineAt(safeInput.toolCall, matched, env, safeNowMs),
          startedAt: safeNowMs,
          toolName: matched.tool,
        },
        env,
        deps,
      );
    }
  }
  if (overwrite) payload.overwrite = overwrite;

  return payload;
}

function main() {
  let raw = '';
  try {
    raw = readFileSync(0, 'utf8');
  } catch {
    return passThrough();
  }

  let input = {};
  try {
    if (raw.trim()) input = JSON.parse(raw);
  } catch {
    return passThrough();
  }

  const payload = handlePreToolUse(input, process.env);
  process.stdout.write(JSON.stringify(payload) + '\n');
  return undefined;
}

function isEntryPoint() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(entry).href;
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  try {
    main();
  } catch {
    passThrough();
  }
}
