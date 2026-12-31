/**
 * 模型目录 / 档位 / 复杂度分类 / 配额策略 / 模型探测与自动降级。
 *
 * 统一的家族/强度解析与选型算法位于 `model-catalog.mjs`；本模块只做兼容性包装、
 * CLI 探测与错误回退，确保 `selectModelForTask` 与模型目录适配器使用同一套规则。
 *
 * Phase 3 起桌面 hub 通道已移除：目录只剩 `cli`，`normalizeEngine` 固定归一为 `cli`。
 */
import { execFile, execFileSync } from 'node:child_process';

import {
  DEFAULT_FIVE_HOUR_QUOTA_THRESHOLD,
  DEFAULT_LOW_QUOTA_THRESHOLD,
  DEFAULT_WEEKLY_QUOTA_THRESHOLD,
} from './usage-probe.mjs';
// 与 cli-driver 的循环引用是刻意的：cli-driver 需要 selectModelForTask，本文件需要
// resolveAgyBinary。两边都只在函数体内取对方绑定，模块求值期不读取，故 ESM 循环安全。
import { resolveAgyBinary } from './cli-driver.mjs';
import { sanitizeAgySpawnEnv } from './permission-policy.mjs';
import { readSharedSettings } from './plugin-settings.mjs';
import {
  MODEL_CATALOG,
  resolveSavedDispatchModel,
  classifyTaskComplexity,
  displayNameToCliModelId,
  isAutoRouteAlias,
  isKnownCliModelId,
  modelEffort,
  modelFamilyKey,
  rankCliModelCandidates,
  resolveModel,
  resolveModelAndEffort,
  selectAgyModel,
} from './model-catalog.mjs';

export {
  AGY_MODEL_CATALOG,
  AUDIT_TASK_MODEL,
  COMPLEXITY_MODELS,
  COMPLEX_TASK_MODEL,
  DEFAULT_TIER,
  EFFORT_RANK,
  FAMILY_ALIASES,
  MEDIUM_TASK_MODEL,
  MODEL_CATALOG,
  ORCHESTRATOR_EXECUTOR_MODEL,
  ORCHESTRATOR_PLANNER_MODEL,
  SIMPLE_TASK_MODEL,
  TIERS,
  TIER_NAMES,
  buildAgyModelCatalog,
  classifyTaskComplexity,
  clearQuotaAlertDedup,
  createAgyModelCatalog,
  displayNameToCliModelId,
  evaluateQuota,
  evaluateQuotaSnapshot,
  isAutoRouteAlias,
  isKnownCliModelId,
  modelBaseId,
  modelEffort,
  modelFamilyKey,
  normalizeAvailableModels,
  normalizeModelCatalog,
  parseAgyModelCatalog,
  quotaRemainingPct,
  rankCliModelCandidates,
  resetQuotaAlertDedup,
  resolveAgyModel,
  resolveAgyModelSelection,
  resolveModel,
  resolveModelAndEffort,
  selectAgyModel,
  selectAgyModelForTask,
} from './model-catalog.mjs';

export const HANDOFF_MARKER = '[[HANDOFF_TO_EXECUTOR]]';

/**
 * Strips `--agent` / `--agent=<name>` from CLI extraArgs by default so calls stay on the
 * 1x Default Agent rate (Issue #1890) unless `allowCustomAgent === true`.
 */
export function stripCustomAgentArgs(extraArgs = [], allowCustomAgent = false) {
  if (!Array.isArray(extraArgs)) return [];
  if (allowCustomAgent === true) return [...extraArgs];

  const filtered = [];
  for (let i = 0; i < extraArgs.length; i += 1) {
    const arg = String(extraArgs[i]);
    if (arg === '--agent') {
      if (i + 1 < extraArgs.length && !String(extraArgs[i + 1]).startsWith('-')) {
        i += 1;
      }
      continue;
    }
    if (/^--agent=/i.test(arg)) {
      continue;
    }
    filtered.push(extraArgs[i]);
  }
  return filtered;
}

export function normalizeEngine() {
  // v2：hub 通道已移除，任何入参都归一为唯一目录 'cli'；签名保留以兼容旧调用点。
  return 'cli';
}

export function getCatalogForEngine(engine = 'cli') {
  return MODEL_CATALOG[normalizeEngine(engine)];
}

/** Keep the existing automatic router for calls with no stored preference. */
export function resolveAgyDispatchSelection({ model, settings, settingsPath, settingsFile } = {}) {
  const document = settings ?? (typeof model === 'string' && model.trim()
    ? null
    : readSharedSettings({ settingsFile: settingsFile || settingsPath }).settings);
  return resolveSavedDispatchModel({ model, settings: document, defaultModel: 'auto' });
}

/**
 * 任务入口：显式接收并下传 `availableModels`、配额策略与强度回退开关到统一选型算法。
 * 不传 `availableModels` 时保持既有静态目录行为；其余新字段默认遵循安全策略
 * （`autoQuotaDowngrade: false`，显式点名不可用不静默替换）。
 */
export function selectModelForTask(options = {}) {
  const {
    model,
    effort,
    complexity,
    engine = 'cli',
    task = '',
    files = [],
    addDirs = [],
    mode = '',
    conversationId = '',
    pinnedModel = null,
    quotaSnapshot = null,
    lowQuotaThreshold = DEFAULT_LOW_QUOTA_THRESHOLD,
    fiveHourThreshold = DEFAULT_FIVE_HOUR_QUOTA_THRESHOLD,
    weeklyThreshold = null,
    autoQuotaDowngrade = false,
    availableModels,
    ...rest
  } = options || {};
  void engine;
  const selection = resolveAgyDispatchSelection({ model, ...rest });
  if (!selection.passModel) {
    return {
      ok: true, unavailable: false, mode: 'inherit', inherit: true, pinned: false,
      requestedModel: '', model: '', selectedModel: '', complexity: null, tier: null, cliEffort: '',
    };
  }
  return selectAgyModel({
    ...rest,
    model: selection.model,
    effort,
    complexity,
    task,
    files,
    addDirs,
    mode,
    conversationId,
    pinnedModel,
    quotaSnapshot,
    lowQuotaThreshold,
    fiveHourThreshold,
    weeklyThreshold,
    autoQuotaDowngrade: autoQuotaDowngrade === true,
    availableModels,
  });
}

// ---------------------------------------------------------------------------
// Model capability probing & automatic fallback helpers (P1 + P2)
// ---------------------------------------------------------------------------

const INVALID_MODEL_RE = /invalid model selection|is not recognized as a known model|unknown model|model .* not found/i;

export function isInvalidModelSelectionError(errorText) {
  return INVALID_MODEL_RE.test(String(errorText || ''));
}

/**
 * Parses `Available models:` lines from an `agy` invalid-model error message
 * into deduplicated CLI model IDs.
 */
export function parseAvailableModelsFromError(errorText) {
  const raw = String(errorText || '');
  const idx = raw.search(/Available models\s*:/i);
  if (idx < 0) return [];
  const tail = raw.slice(idx).split(/\r?\n/).slice(1);
  const ids = [];
  const seen = new Set();
  for (const line of tail) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('{') || /^error:/i.test(trimmed)) break;
    // Handle `id\tDisplay Name` or `Display Name`
    const firstCol = trimmed.split('\t')[0].trim();
    const id = displayNameToCliModelId(firstCol);
    if (id && !seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}

/**
 * Picks the next fallback CLI model after an `invalid model selection` error:
 * - attempt 1: 精确同族（家族 + 系列一致）候选里按档位距离排第一；
 * - attempt >= 1（无同族时）: 跨族候选按「同档优先 + 固定家族序」稳定排序取第一；
 * - 没有可用列表时退回目录 `medium`（历史兼容）。
 * 不接受 `per-` / `expert-` 等未验证前缀，也不把 orchestrator 当生成模型。
 */
export function pickCliFallbackModel(failedModel, availableModels = [], triedModels = new Set(), attempt = 1) {
  const tried = triedModels instanceof Set ? triedModels : new Set(triedModels || []);
  const seen = new Set();
  const candidates = [];
  for (const raw of Array.isArray(availableModels) ? availableModels : []) {
    const id = String(raw || '').trim().toLowerCase();
    if (!id || seen.has(id) || tried.has(id)) continue;
    if (!isKnownCliModelId(id)) continue;
    if (/^gemini-pro-orchestrator/i.test(id)) continue;
    seen.add(id);
    candidates.push(id);
  }

  const failedFamily = modelFamilyKey(failedModel);
  if (candidates.length > 0) {
    if (attempt === 1 && failedFamily) {
      const sameFamily = candidates.filter((id) => modelFamilyKey(id) === failedFamily);
      if (sameFamily.length > 0) return rankCliModelCandidates(sameFamily, failedModel)[0];
    }
    return rankCliModelCandidates(candidates, failedModel)[0];
  }

  const mediumFallback = MODEL_CATALOG.cli.medium;
  if (!tried.has(mediumFallback)) return mediumFallback;
  return '';
}

const cliModelsCache = new Map(); // bin -> { models: string[], probedAt: number, error?: string }
const cliModelsInflight = new Map(); // bin -> Promise（异步非阻塞刷新的并发合并）

/** 测试辅助：清空模型探测缓存与并发表。 */
export function clearCliModelsCache() {
  cliModelsCache.clear();
  cliModelsInflight.clear();
}

export function parseAgyModelsOutput(stdout) {
  const lines = String(stdout || '').split(/\r?\n/);
  const ids = [];
  const seen = new Set();
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || /^fetching available models/i.test(trimmed)) continue;
    const tabIdx = trimmed.indexOf('\t');
    const id = (tabIdx >= 0 ? trimmed.slice(0, tabIdx) : trimmed.split(/\s+/)[0]).trim().toLowerCase();
    // 只收已验证家族；`per-` / `expert-` 等未证实条目故意丢弃（见 isKnownCliModelId 注释）。
    if (isKnownCliModelId(id) && !seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}

/** The dispatch catalog owns TTL, refresh and cancellation for this read-only probe. */
export function listAgyModels({ agyBin, timeoutMs = 3000, signal } = {}) {
  return new Promise((resolve, reject) => {
    execFile(resolveAgyBinary(agyBin), ['models'], {
      encoding: 'utf8', timeout: timeoutMs, signal, windowsHide: true, env: sanitizeAgySpawnEnv(),
    }, (error, stdout, stderr) => {
      const models = parseAgyModelsOutput(stdout);
      if (error || !models.length) {
        reject({ code: error?.killed ? 'timeout' : error?.code || 'unsupported', message: stderr || stdout });
        return;
      }
      resolve(models);
    });
  });
}

/**
 * Probes `agy models` once per binary and caches the result for `agy_bridge_status`
 * and CLI fallback resolution.
 */
export function probeCliModels(
  customBin,
  { force = false, timeoutMs = 15_000, ttlMs = 10 * 60 * 1000 } = {},
) {
  const bin = resolveAgyBinary(customBin);
  const cached = cliModelsCache.get(bin);
  // 关键修复：失败结果也走 TTL，不再永久缓存「一次冷启超时 = 永远失败」。
  if (cached && !force && Date.now() - (cached.probedAt || 0) < ttlMs) {
    return cached;
  }
  try {
    const out = execFileSync(bin, ['models'], {
      encoding: 'utf8',
      timeout: timeoutMs,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: sanitizeAgySpawnEnv(),
    });
    const models = parseAgyModelsOutput(out);
    const entry = { models, probedAt: Date.now(), error: '' };
    cliModelsCache.set(bin, entry);
    return entry;
  } catch (err) {
    const entry = {
      models: cached?.models || [],
      probedAt: Date.now(),
      error: err?.message || String(err),
      stale: true,
    };
    cliModelsCache.set(bin, entry);
    return entry;
  }
}

export function getCliModelsCache(customBin) {
  const bin = resolveAgyBinary(customBin);
  return cliModelsCache.get(bin) || null;
}

/**
 * 异步非阻塞探测（`agy_bridge_status` 用）：TTL 内直接返回缓存；
 * 过期时后台刷新并在本次返回旧值（标注 `stale`），绝不把状态页拖到超时。
 */
export async function probeCliModelsAsync(
  customBin,
  { force = false, timeoutMs = 15_000, ttlMs = 10 * 60 * 1000 } = {},
) {
  const bin = resolveAgyBinary(customBin);
  const cached = cliModelsCache.get(bin);
  const fresh = cached && Date.now() - (cached.probedAt || 0) < ttlMs;
  if (fresh && !force) return { ...cached, stale: false };

  if (!cliModelsInflight.has(bin)) {
    const task = new Promise((resolve) => {
      execFile(
        bin,
        ['models'],
        { encoding: 'utf8', timeout: timeoutMs, windowsHide: true, env: sanitizeAgySpawnEnv() },
        (err, stdout) => {
          if (err) {
            const entry = {
              models: cached?.models || [],
              probedAt: Date.now(),
              error: err?.message || String(err),
              stale: true,
            };
            cliModelsCache.set(bin, entry);
            resolve(entry);
            return;
          }
          const entry = { models: parseAgyModelsOutput(stdout), probedAt: Date.now(), error: '', stale: false };
          cliModelsCache.set(bin, entry);
          resolve(entry);
        },
      );
    }).finally(() => cliModelsInflight.delete(bin));
    cliModelsInflight.set(bin, task);
  }

  if (cached) return { ...cached, stale: true, refreshing: true };
  return { models: [], probedAt: 0, error: '刷新中', stale: true, refreshing: true };
}
