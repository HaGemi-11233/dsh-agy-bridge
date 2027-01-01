/**
 * AGY 驱动门面（Phase 3）。
 *
 * 职责只剩三件：`runAgy`、`resolveDispatchEngine`，以及向后兼容的 re-export。
 * - 模型目录 / 档位 / 复杂度 / 配额降档 / 模型探测 → `./model-router.mjs`
 * - CLI 短进程通道（二进制解析、stream-json、--add-dir 准备）→ `./cli-driver.mjs`
 * - 权限纯函数 → `./permission-policy.mjs`
 * - ACP 通道 → `./acp-driver.mjs`
 *
 * hub（桌面可见会话）通道已在 v2 移除：命中时返回 `HUB_REMOVED`，不抛异常。
 */
import { getCachedAgyUsage, probeAgyUsage } from './usage-probe.mjs';

import { runViaAcp } from './acp-driver.mjs';
import { prepareWorkspaceAndPrompt, runViaCli } from './cli-driver.mjs';
import { getPinnedModel, rememberPinnedModel } from './model-pins.mjs';
import { isAutoRouteAlias, selectModelForTask } from './model-router.mjs';

export {
  BRIDGE_TOOL_NAMES,
  DEFAULT_AGY_OUTPUT_DIR,
  DEFAULT_PERMISSION_PROFILE,
  PERMISSION_PROFILES,
  bridgePermissionArgs,
  buildCliPermissionArgs,
  buildDefaultPermissionDeny,
  buildPermissionDenyRules,
  buildScopedWriteRules,
  toAgyPermissionPath,
} from './permission-policy.mjs';

export {
  AUDIT_TASK_MODEL,
  COMPLEXITY_MODELS,
  COMPLEX_TASK_MODEL,
  DEFAULT_TIER,
  FAMILY_ALIASES,
  HANDOFF_MARKER,
  MEDIUM_TASK_MODEL,
  MODEL_CATALOG,
  ORCHESTRATOR_EXECUTOR_MODEL,
  ORCHESTRATOR_PLANNER_MODEL,
  SIMPLE_TASK_MODEL,
  TIERS,
  TIER_NAMES,
  classifyTaskComplexity,
  displayNameToCliModelId,
  getCatalogForEngine,
  isInvalidModelSelectionError,
  parseAgyModelsOutput,
  parseAvailableModelsFromError,
  pickCliFallbackModel,
  probeCliModels,
  probeCliModelsAsync,
  clearCliModelsCache,
  resolveModel,
  resolveModelAndEffort,
  selectModelForTask,
  stripCustomAgentArgs,
} from './model-router.mjs';

export {
  DEFAULT_TIMEOUT_SEC,
  TITLE_PREFIX,
  closeAllCliSessions,
  hasAgyCli,
  inspectCliTranscriptError,
  parseAgyStreamJson,
  prepareWorkspaceAndPrompt,
  resolveAgyBinary,
  runViaCli,
} from './cli-driver.mjs';

export async function runAgy(opts = {}) {
  const result = await runAgyDispatch(opts);
  // A rejected or failed turn must not start another CLI (and potentially OAuth).
  if (!result.ok) return result;
  // Phase 1：回合结束后非阻塞刷新配额快照，供下一次路由降档使用（失败静默）。
  try {
    void probeAgyUsage(opts.agyBin).catch(() => {});
  } catch {
    /* ignore */
  }
  return result;
}

/**
 * 纯函数：选择传输通道（便于单测）。
 * - `visible:true` / `engine:'hub'` → `hub`（通道已移除，由 `runAgy` 返回 HUB_REMOVED）。
 * - `visible:false` 强制 CLI（保持既有语义）。
 * - `engine:'auto'` → `defaultEngine === 'acp'` 走 ACP（Phase 3 默认），否则 CLI。
 * - ACP 不接受 `jsonSchema` / 显式 `--settings`，命中时回退 CLI。
 */
export function resolveDispatchEngine({
  engine = 'auto',
  visible,
  defaultEngine = 'acp',
  jsonSchema = '',
  extraArgs = [],
} = {}) {
  if (visible === true) return { engine: 'hub', reason: 'hub-removed', requested: 'hub' };
  if (visible === false) return { engine: 'cli', reason: 'visible-false', requested: 'cli' };
  const requested = String(engine || 'auto').trim().toLowerCase() || 'auto';
  if (requested === 'hub') return { engine: 'hub', reason: 'hub-removed', requested: 'hub' };
  let effective = requested;
  if (requested === 'auto') {
    effective = String(defaultEngine || 'acp').trim().toLowerCase() === 'acp' ? 'acp' : 'cli';
  }
  if (
    effective === 'acp' &&
    (jsonSchema || (Array.isArray(extraArgs) && extraArgs.includes('--settings')))
  ) {
    return { engine: 'cli', reason: 'acp-incompatible-flags', requested };
  }
  return {
    engine: effective,
    reason: requested === 'auto' ? 'auto-default' : 'explicit',
    requested,
  };
}

/**
 * 构造 `runViaAcp` 的入参：
 * - `task` 必须用 `prep.task`（含文件清单注入），不能用原始 opts.task；
 * - `addDirs` 用 `prep.addDirs`（实际存在的目录），不用 `--add-dir` argv；
 * - `preserveSessionModel` 为 true 时不传 model，让 ACP 保留既有 session.model，
 *   避免续接时 `session/set_model` 打穿 Prompt Cache。
 */
export function buildAcpRunOptions({ opts = {}, prep = {}, resolved = {}, preserveSessionModel = false } = {}) {
  const resolvedModel = String(resolved.model || '').trim();
  const inherit = resolved.inherit === true || resolved.mode === 'inherit' ||
    String(opts.model || '').trim().toLowerCase() === 'inherit';
  return {
    ...opts,
    task: prep.task ?? opts.task,
    cwd: prep.cwd || opts.cwd,
    addDirs: Array.isArray(prep.addDirs)
      ? prep.addDirs
      : Array.isArray(opts.addDirs)
        ? opts.addDirs
        : [],
    model: inherit || preserveSessionModel ? '' : resolvedModel || opts.model || '',
    preserveSessionModel: inherit || preserveSessionModel === true,
  };
}

/**
 * 只有协议确认过的模型才允许参与会话锁定（Issue #1）。
 * 请求值、未知模型、切换失败的模型一律不写 pin，否则下一轮会把错的模型当既定事实续接。
 */
export function resolvePinnableModel(res) {
  const model = String(res?.model || '').trim();
  if (!model) return '';
  if (res?.modelConfirmed === false) return '';
  return model;
}

/**
 * ACP → CLI 通道回退的合并语义：
 * - `fallbackFrom` 保持 'acp'（通道回退，T16 白名单重试依赖它停止放大）；
 * - CLI 内部发生过的模型级回退单列到 `modelFallbackFrom`，模型来源不丢；
 * - `requestedModel` 保留最初的请求模型，便于区分「请求 / 已确认 / 模型回退 / 通道回退」。
 */
export function mergeAcpCliFallback(fallback, acpFailure = {}) {
  const cliModelFallback = String(fallback?.fallbackFrom || '').trim();
  const requestedModel = String(fallback?.requestedModel || cliModelFallback || '').trim();
  return {
    ...fallback,
    fallbackFrom: 'acp',
    fallbackReason: String(acpFailure?.error || ''),
    requestedModel,
    ...(cliModelFallback ? { modelFallbackFrom: cliModelFallback } : {}),
  };
}

async function runAgyDispatch(opts = {}) {
  opts.signal?.throwIfAborted();
  const { engine } = resolveDispatchEngine({
    engine: opts.engine,
    visible: opts.visible,
    defaultEngine: opts.defaultEngine,
    jsonSchema: opts.jsonSchema,
    extraArgs: opts.extraArgs,
  });

  if (engine === 'hub') {
    return {
      ok: false,
      code: 'HUB_REMOVED',
      engine: 'hub',
      visible: true,
      text: '',
      error:
        '桌面 hub 通道已在 v2 移除；请用 engine:"acp"（后台静默）或 “CLI 会话 (DSH)” MCP App 面板查看。',
    };
  }
  if (engine === 'acp') {
    // ACP 没有 CLI 的 --model 参数；首轮用路由结果，续接时优先保留 session.model。
    const prep = prepareWorkspaceAndPrompt({
      task: opts.task,
      cwd: opts.cwd,
      files: opts.files,
      addDirs: opts.addDirs,
    });
    const pinned = getPinnedModel(opts.conversationId);
    const resolved = selectModelForTask({
      model: opts.inheritModel ? 'inherit' : opts.model,
      effort: opts.effort,
      complexity: opts.complexity,
      engine: 'cli',
      task: opts.task,
      files: opts.files,
      addDirs: opts.addDirs,
      mode: opts.mode,
      conversationId: opts.conversationId,
      pinnedModel: pinned,
      quotaSnapshot: opts.ignoreQuota ? null : getCachedAgyUsage(opts.agyBin),
    });
    const rawModel = String(opts.model || '').trim();
    const explicitComplexity = String(opts.complexity || '').trim().toLowerCase();
    const hasExplicitModel = rawModel !== '' && !isAutoRouteAlias(rawModel);
    const hasExplicitComplexity = ['simple', 'medium', 'complex', 'audit'].includes(explicitComplexity);
    const preserveSessionModel =
      Boolean(String(opts.conversationId || '').trim()) && !hasExplicitModel && !hasExplicitComplexity;

    let res;
    try {
      res = await runViaAcp(buildAcpRunOptions({ opts, prep, resolved, preserveSessionModel }));
    } catch (err) {
      // 驱动层已把流前失败标为 PRE_STREAM_ERROR；这里兜底同语义。
      res = {
        ok: false,
        code: err?.code || 'PRE_STREAM_ERROR',
        engine: 'acp',
        visible: false,
        text: '',
        error: err?.message || String(err),
      };
    }
    if (res && res.ok) {
      const cid = res.conversationId || opts.conversationId;
      const confirmedModel = resolvePinnableModel(res);
      // 未知模型 / 切换失败的请求值不锁定：宁可下一轮重新路由，也不把错的模型固化。
      if (cid && confirmedModel) {
        rememberPinnedModel(cid, {
          model: confirmedModel,
          tier: resolved.tier,
          complexity: res.complexity || resolved.complexity,
        });
      }
    }
    if (res && res.ok === false && res.code === 'PRE_STREAM_ERROR') {
      opts.signal?.throwIfAborted();
      const fallback = await runViaCli(opts);
      return mergeAcpCliFallback(fallback, res);
    }
    if (res && resolved.quotaDowngraded) {
      return {
        ...res,
        ...(res.requestedModel ? {} : { requestedModel: String(resolved.model || '') }),
        quotaDowngraded: true,
        quotaDowngradeFrom: resolved.quotaDowngradeFrom,
        quotaDowngradeReason: resolved.quotaDowngradeReason || '',
      };
    }
    return res;
  }
  return await runViaCli(opts);
}
