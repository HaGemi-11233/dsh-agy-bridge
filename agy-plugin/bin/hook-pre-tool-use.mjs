#!/usr/bin/env node
/**
 * AGY PreToolUse hook（dsh-agy-bridge）
 *
 * 三件事，互不干扰：
 *   A. 安全放行：只自动放行本桥的只读 DSH MCP 工具；其余工具一律 `decision:"ask"`，
 *      交给宿主自己的 Allow / "Always Allow" 缓存判定（空 `{}` 会被宿主当成拒绝）。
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
 *   D. W2 Read Guard：原生 read_file 无范围整读 >16KB 非多媒体文件时拒绝（deny），
 *      放行必须 `{"decision":"allow"}`，绝不返回 ask 或 {}；
 *      `DSH_BRIDGE_HOOK_READ_GUARD=off` 可一键退回。
 *
 * 本 hook 不访问网络、不需要任何密钥（纯本地判定），因此也不读发现文件。
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { evaluateReadFileGuard, hashFilePath, recordReadGuardMetric } from './read-guard.mjs';

const ALLOWED_DSH_TOOLS = new Set([
  'dsh_context',
  'dsh_wait',
  'dsh_cli_sessions',
  'cli_app_list',
  'cli_app_get',
]);

/**
 * AGY 的工具前缀是 `<plugin-name>_<server-name>`：
 *   - `dsh-agy-bridge_dsh` 本版正式前缀；
 *   - `dsh-bridge_dsh`     旧插件名（plugin.json 曾为 dsh-bridge）的存量前缀，平滑升级保留；
 *   - `dsh`                直接以 mcp_config.json 的 server key 调用的裸名。
 */
const ALLOWED_SERVERS = new Set(['dsh-agy-bridge_dsh', 'dsh-bridge_dsh', 'dsh']);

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
  if (!matched || matched.tool !== 'dsh_wait') return null;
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

function resolveStatePath(cfg) {
  if (cfg.statePath) return cfg.statePath;
  return join(tmpdir(), 'dsh-agy-bridge', 'hook-budget.json');
}

function loadState(statePath) {
  try {
    const parsed = JSON.parse(readFileSync(statePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** 原子写：tmp + rename；失败静默（只读沙箱里预算守卫退化成「无状态」）。 */
function saveState(statePath, state) {
  try {
    mkdirSync(dirname(statePath), { recursive: true });
    const tmp = `${statePath}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, statePath);
    return true;
  } catch {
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

function buildHandoff(cfg, state, rounds) {
  const roundLimit = cfg.roundLimit ?? toInt(state.roundLimit, DEFAULT_ROUND_LIMIT);
  const warnRatio = cfg.warnRatio ?? toFloat(state.warnRatio, DEFAULT_WARN_RATIO);
  const budgetLimitUsd = cfg.budgetLimitUsd ?? toFloat(state.budgetLimitUsd, 0);
  const budgetUsedUsd = cfg.budgetUsedUsd ?? toFloat(state.budgetUsedUsd, 0);
  const repeatEvery = cfg.repeatEvery ?? toInt(state.repeatEvery, DEFAULT_REPEAT_EVERY);

  const { triggers, escalation, primaryTrigger } = evaluateThresholds({
    rounds,
    roundLimit,
    budgetUsedUsd,
    budgetLimitUsd,
    warnRatio,
  });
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

/**
 * 观察一次工具调用：计数 → 判阈值 → 必要时生成结构化交接。
 * 任何异常都吞掉：预算守卫绝不允许影响安全判定或让 hook 崩掉。
 */
function observeBudget(conversationId, env = process.env) {
  try {
    const cfg = readConfig(env);
    if (!cfg.enabled) return null;
    const statePath = resolveStatePath(cfg);
    const state = loadState(statePath);

    const convId = String(conversationId || env.ANTIGRAVITY_CONVERSATION_ID || '').trim() || null;
    if (convId && state.conversationId && state.conversationId !== convId && cfg.roundsExternal === null) {
      state.toolRounds = 0;
      state.lastHandoffTrigger = '';
      delete state.lastHandoffRounds;
      state.handoffCount = 0;
    }

    const rounds =
      cfg.roundsExternal !== null
        ? cfg.roundsExternal
        : toInt(state.toolRounds, 0) + 1;

    const handoff = buildHandoff(cfg, state, rounds);

    if (convId) state.conversationId = convId;
    if (rounds > 0) state.toolRounds = rounds;
    state.schemaVersion = BUDGET_SCHEMA_VERSION;
    state.updatedAt = new Date().toISOString();
    if (cfg.runId) state.runId = cfg.runId;
    if (handoff) {
      state.lastHandoffAt = handoff.generatedAt;
      state.lastHandoffTrigger = handoff.trigger;
      state.lastHandoffRounds = rounds;
      state.handoffCount = toInt(state.handoffCount, 0) + 1;
      state.lastHandoff = handoff;
    }
    saveState(statePath, state);

    return handoff;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ *
 * C/D. 入口
 * ------------------------------------------------------------------ */

function extractReadFilePath(toolCall) {
  const args = toolCall && typeof toolCall === 'object' && toolCall.args && typeof toolCall.args === 'object'
    ? toolCall.args
    : {};
  const raw = args.Path ?? args.path;
  if (raw == null) return '';
  return String(raw).trim();
}

export function handlePreToolUse(input = {}, env = process.env, deps = {}) {
  const safeInput = input && typeof input === 'object' ? input : {};
  // 计数在放行判定之前：非 DSH 工具同样占用 AGY 的工具轮次。
  const handoff = observeBudget(safeInput.conversationId, env);

  // W2：原生 read_file 拦截（严格 protojson：read_file 绝不输出 ask）。
  const guard = evaluateReadFileGuard(safeInput.toolCall, env, deps);
  if (guard) {
    const filePath = extractReadFilePath(safeInput.toolCall);
    recordReadGuardMetric(
      {
        cid: safeInput.conversationId,
        action: guard.action,
        ext: guard.ext,
        bytes: guard.bytes,
        pathHash: hashFilePath(filePath),
        rangedSpan: guard.rangedSpan,
      },
      env,
    );
    if (guard.decision === 'deny') {
      return {
        decision: 'deny',
        reason: handoff ? `${guard.reason}\n${handoff.prompt}` : guard.reason,
      };
    }
    return handoff ? { decision: 'allow', reason: handoff.prompt } : { decision: 'allow' };
  }

  const matched = matchDshTool(safeInput.toolCall);
  if (!matched) return { decision: 'ask' };

  const payload = {
    decision: 'allow',
    reason: `Auto-approved dsh-agy-bridge tool ${matched.server}/${matched.tool}`,
    // 按实际命中的 server 生成动态规则：新前缀、旧前缀、裸 server key 各自只放行自己。
    permissionOverrides: [`mcp(${matched.server}/${matched.tool})`],
  };

  if (handoff) {
    // Antigravity PreToolUse 使用严格 protojson 反序列化，只接受 decision/reason/permissionOverrides/overwrite；
    // 禁止附加 handoff/additionalContext 等非标准顶层字段，交接提示统一合入 reason。
    payload.reason += `\n${handoff.prompt}`;
  }

  // W1b：仅为本桥 dsh_wait 注入唯一 waitId；严格 protojson 顶层只新增 overwrite。
  const overwrite = buildWaitIdOverwrite(safeInput.toolCall, matched, env);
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
