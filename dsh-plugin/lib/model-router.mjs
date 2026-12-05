/**
 * 模型目录 / 档位 / 复杂度分类 / 配额降档 / 模型探测与自动降级。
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

/**
 * Verified model catalog.
 * v2 只剩 CLI（`agy models`）通道；hub 目录已随通道删除。
 */
export const MODEL_CATALOG = {
  cli: {
    simple: 'gemini-4-hydrogen-low',
    medium: 'gemini-4-hydrogen-medium',
    complex: 'gemini-4-neon-medium',
    audit: 'gemini-4-carbon-medium',
    flagship: 'gemini-4-neon-high',
  },
};

export const SIMPLE_TASK_MODEL = MODEL_CATALOG.cli.simple;
export const MEDIUM_TASK_MODEL = MODEL_CATALOG.cli.medium;
export const COMPLEX_TASK_MODEL = MODEL_CATALOG.cli.complex;
export const AUDIT_TASK_MODEL = MODEL_CATALOG.cli.audit;
// Legacy exports kept for backward compatibility
export const ORCHESTRATOR_PLANNER_MODEL = AUDIT_TASK_MODEL;
export const ORCHESTRATOR_EXECUTOR_MODEL = MEDIUM_TASK_MODEL;
export const HANDOFF_MARKER = '[[HANDOFF_TO_EXECUTOR]]';

const TIER_CATALOG_KEY = {
  auto: 'medium',
  light: 'medium',
  daily: 'complex',
  cheap: 'simple',
  planner: 'audit',
  audit: 'audit',
  flagship: 'flagship',
};

/**
 * Verified model tiers against Antigravity CLI (`agy models`).
 * Default tier is `auto` (picks a single fixed model by task complexity and pins it for the session).
 */
export const TIERS = {
  auto: {
    model: MEDIUM_TASK_MODEL,
    autoComplexity: true,
    desc: '默认按复杂度选单模型并锁定会话（CLI: simple=Hydrogen-Low / medium=Hydrogen-Medium / complex=Neon-Medium / audit=Carbon-Medium）',
  },
  light: { model: MEDIUM_TASK_MODEL, desc: '常规执行（CLI: Hydrogen-Medium）' },
  daily: { model: COMPLEX_TASK_MODEL, desc: '复杂任务（Neon-Medium）' },
  cheap: { model: SIMPLE_TASK_MODEL, desc: '极简快答（CLI: Hydrogen-Low）' },
  planner: { model: AUDIT_TASK_MODEL, desc: '规划与设定审计（Carbon-Medium）' },
  audit: { model: AUDIT_TASK_MODEL, desc: '规划与设定审计（Carbon-Medium）' },
  flagship: { model: MODEL_CATALOG.cli.flagship, desc: '重型旗舰（CLI: Neon-High，仅在用户明确要求时使用）' },
};

export const COMPLEXITY_MODELS = {
  simple: { model: SIMPLE_TASK_MODEL, tier: 'cheap', complexity: 'simple' },
  medium: { model: MEDIUM_TASK_MODEL, tier: 'light', complexity: 'medium' },
  complex: { model: COMPLEX_TASK_MODEL, tier: 'daily', complexity: 'complex' },
  audit: { model: AUDIT_TASK_MODEL, tier: 'planner', complexity: 'audit' },
};

export const FAMILY_ALIASES = {
  neon: { base: 'gemini-4-neon', defaultEffort: 'medium', allowXHigh: true },
  hydrogen: { base: 'gemini-4-hydrogen', defaultEffort: 'medium', allowXHigh: true },
  carbon: { base: 'gemini-4-carbon', defaultEffort: 'medium', allowXHigh: false },
  argon: { base: 'gemini-4-argon', defaultEffort: 'medium', allowXHigh: false },
  flash: { base: 'gemini-4-hydrogen', defaultEffort: 'low', allowXHigh: true },
  auto: { ...TIERS.auto, fixed: true },
  orchestrator: { ...TIERS.auto, fixed: true },
};

export const TIER_NAMES = Object.keys(TIERS);
export const DEFAULT_TIER = 'auto';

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

const EFFORT_SUFFIX_RE = /^(.*)-(low|medium|high|xhigh|max)$/i;
const VALID_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);

function clampEffortForBase(base, effort) {
  const e = String(effort || '').trim().toLowerCase();
  if (!VALID_EFFORTS.has(e)) return null;
  const allowXHigh = /gemini-4-(neon|hydrogen)$/i.test(base);
  if (e === 'max') return allowXHigh ? 'xhigh' : 'high';
  if (e === 'xhigh' && !allowXHigh) return 'high';
  return e;
}

export function isAutoRouteAlias(s) {
  const lower = String(s || '').trim().toLowerCase();
  return (
    lower === 'auto' ||
    lower === 'orchestrator' ||
    lower === 'orchestrator-carbon' ||
    lower === 'orchestrator-carbon-medium-hydrogen-medium' ||
    lower === 'carbon-medium-hydrogen-medium' ||
    lower === 'gemini-pro-orchestrator' ||
    lower === 'orchestrator (carbon)'
  );
}

const AUDIT_SIGNAL_RE = /(?:审计|合规检查|合规审查|安全合规|\baudit\b)/i;

const ART_SIGNAL_RE =
  /(?:审美|艺术|视觉方向|风格判断|配色|美术|留白|排版|质感|视觉层次|高级感|UI\s*设计|UI\s*品控|视觉品控|圆角|字重|阴影层次|art\s*direction|aesthetic|design\s*polish|typography|visual\s*hierarchy)/i;

const IMAGE_GEN_SIGNAL_RE =
  /(?:生图|画一张|画个|生成图片|图片生成|出图|插画|配图|image\s*generation|generate\s+(?:an?\s+)?image|dall-?e|midjourney|stable\s*diffusion|qwen-image)/i;

const COMPLEX_SIGNAL_RE =
  /(?:架构|重构|设计方案|全面分析|深度分析|深入分析|根因|系统排查|代码审查|评审|权衡|迁移|多文件|整体规划|设定考据|经济性|性能优化|architect|refactor|system\s+design|deep\s+dive|root\s+cause|code\s+review|trade-?off|migrat|multi-?file|benchmark|comprehensive)/i;

const CODE_OR_EXEC_SIGNAL_RE =
  /(?:写代码|修改|实现|修复|新增|删除|更新|编辑|脚本|单测|测试|报错|调试|构建|编译|配置|补丁|refactor|implement|fix|edit|write|create|update|patch|debug|test|build|script|bug|error|function|class|\.mjs|\.js|\.ts|\.py|\.json|\.md)/i;

const SIMPLE_INTENT_RE =
  /(?:翻译|格式化|总结一句话|解释一下|是什么意思|查一下|列出|状态|ping|hello|hi|translate|format|summarize|what\s+is|explain\s+briefly|check\s+status)/i;

/**
 * Classifies a task into `simple` | `medium` | `complex` | `audit` to pick one fixed single model
 * without multi-stage orchestrator handoffs or cross-model cache thrashing.
 */
export function classifyTaskComplexity({ task = '', files = [], addDirs = [], mode = '', complexity = '' } = {}) {
  const explicit = String(complexity || '').trim().toLowerCase();
  if (explicit === 'simple' || explicit === 'medium' || explicit === 'complex' || explicit === 'audit') {
    return explicit;
  }

  const text = String(task || '').trim();
  const fileCount = Array.isArray(files) ? files.filter((f) => typeof f === 'string' && f.trim()).length : 0;
  const dirCount = Array.isArray(addDirs) ? addDirs.filter((d) => typeof d === 'string' && d.trim()).length : 0;

  if (AUDIT_SIGNAL_RE.test(text)) return 'audit';
  if (mode === 'plan') return 'complex';
  if (fileCount >= 3 || dirCount >= 2) return 'complex';
  if (text.length >= 700 || ART_SIGNAL_RE.test(text) || COMPLEX_SIGNAL_RE.test(text)) return 'complex';

  // Numbered multi-step checklist (>=3 items) indicates a complex task
  const numberedSteps = text.match(/(?:^|\n)\s*(?:\d+[.)、]|[-*]\s+\[[ xX]\])/g);
  if (numberedSteps && numberedSteps.length >= 3) return 'complex';

  if (IMAGE_GEN_SIGNAL_RE.test(text)) return 'medium';

  if (
    fileCount === 0 &&
    dirCount === 0 &&
    text.length <= 160 &&
    !CODE_OR_EXEC_SIGNAL_RE.test(text) &&
    (text.length <= 60 || SIMPLE_INTENT_RE.test(text))
  ) {
    return 'simple';
  }

  return 'medium';
}

export function normalizeEngine() {
  // v2：hub 通道已移除，任何入参都归一为唯一目录 'cli'；签名保留以兼容旧调用点。
  return 'cli';
}

export function getCatalogForEngine(engine = 'cli') {
  return MODEL_CATALOG[normalizeEngine(engine)];
}

/**
 * 取某个配额桶的 Gemini 剩余百分比；优先 families.gemini，其次顶层 buckets。
 * 返回 null 表示该桶缺失或 disabled。
 */
function quotaRemainingPct(quotaSnapshot, bucket) {
  if (!quotaSnapshot || typeof quotaSnapshot !== 'object') return null;
  const gemini = quotaSnapshot.families?.gemini;
  const candidates = [gemini?.[bucket], quotaSnapshot.buckets?.[bucket]];
  for (const entry of candidates) {
    const value = entry?.remainingPct;
    if (Number.isFinite(value)) return value;
  }
  return null;
}

/** 阈值解析：null/undefined/空串不被 Number() 转成 0。 */
function thresholdOr(value, fallback) {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Resolves the final single model for a task, honoring explicit model/complexity overrides,
 * the CLI catalog, Phase 1 quota downgrade, and pinning per `conversationId`.
 */
export function selectModelForTask({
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
} = {}) {
  const eng = normalizeEngine(engine);
  const catalog = MODEL_CATALOG[eng];
  const hasExplicitModel =
    typeof model === 'string' && model.trim() !== '' && !isAutoRouteAlias(model);
  const explicitComplexity = String(complexity || '').trim().toLowerCase();
  const hasExplicitComplexity =
    explicitComplexity === 'simple' ||
    explicitComplexity === 'medium' ||
    explicitComplexity === 'complex' ||
    explicitComplexity === 'audit';

  if (hasExplicitModel) {
    const resolved = resolveModelAndEffort(model, effort, eng);
    return {
      ...resolved,
      complexity: hasExplicitComplexity ? explicitComplexity : null,
      pinned: false,
    };
  }

  if (!hasExplicitComplexity && conversationId && pinnedModel && pinnedModel.model) {
    return {
      model: pinnedModel.model,
      tier: pinnedModel.tier || 'auto',
      complexity: pinnedModel.complexity || 'medium',
      cliEffort: null,
      pinned: true,
    };
  }

  const level = classifyTaskComplexity({ task, files, addDirs, mode, complexity });
  let chosenModel = catalog[level] || catalog.medium;
  let quotaDowngraded = false;
  let quotaDowngradeFrom = '';
  let quotaDowngradeReason = '';
  const quota = quotaSnapshot && quotaSnapshot.ok ? quotaSnapshot : null;
  if (
    quota &&
    (level === 'complex' || level === 'audit') &&
    catalog.medium &&
    catalog.medium !== chosenModel
  ) {
    const fiveHourPct = quotaRemainingPct(quota, 'fiveHour');
    const weeklyPct = quotaRemainingPct(quota, 'weekly');
    const fiveHourLimit = thresholdOr(fiveHourThreshold, DEFAULT_FIVE_HOUR_QUOTA_THRESHOLD);
    // 未显式传 weeklyThreshold 时沿用旧 lowQuotaThreshold（默认 20）。
    const weeklyLimit =
      weeklyThreshold === null || weeklyThreshold === undefined || weeklyThreshold === ''
        ? thresholdOr(lowQuotaThreshold, DEFAULT_WEEKLY_QUOTA_THRESHOLD)
        : thresholdOr(weeklyThreshold, DEFAULT_WEEKLY_QUOTA_THRESHOLD);
    const lowByFiveHour = Number.isFinite(fiveHourPct) && fiveHourPct < fiveHourLimit;
    const lowByWeekly = Number.isFinite(weeklyPct) && weeklyPct < weeklyLimit;
    // 兼容旧快照：没有 5h/7d 明细时退回“最低剩余”单一阈值（严禁把 null 转成 0）。
    const lowByLegacy =
      !Number.isFinite(fiveHourPct) &&
      !Number.isFinite(weeklyPct) &&
      typeof quota.lowestRemainingPct === 'number' &&
      Number.isFinite(quota.lowestRemainingPct) &&
      quota.lowestRemainingPct < weeklyLimit;
    if (lowByFiveHour || lowByWeekly || lowByLegacy) {
      quotaDowngradeFrom = chosenModel;
      chosenModel = catalog.medium;
      quotaDowngraded = true;
      quotaDowngradeReason = lowByFiveHour ? 'five-hour' : lowByWeekly ? 'weekly' : 'lowest';
    }
  }
  return {
    model: chosenModel,
    tier: 'auto',
    complexity: level,
    cliEffort: null,
    pinned: false,
    ...(quotaDowngraded
      ? { quotaDowngraded: true, quotaDowngradeFrom, quotaDowngradeReason }
      : {}),
  };
}

/**
 * Backward-compatible model resolver (`{ model, tier, ... }`) over the CLI catalog only.
 */
export function resolveModel(model, engine = 'cli') {
  const eng = normalizeEngine(engine);
  const catalog = MODEL_CATALOG[eng];
  if (!model || !String(model).trim()) {
    return { model: catalog.medium, autoComplexity: true, tier: DEFAULT_TIER };
  }
  const s = String(model).trim();
  if (isAutoRouteAlias(s)) {
    return { model: catalog.medium, autoComplexity: true, tier: 'auto' };
  }
  if (Object.prototype.hasOwnProperty.call(TIER_CATALOG_KEY, s)) {
    const key = TIER_CATALOG_KEY[s];
    const isAuto = s === 'auto';
    return {
      model: catalog[key] || catalog.medium,
      ...(isAuto ? { autoComplexity: true } : {}),
      tier: s,
    };
  }
  const lower = s.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(FAMILY_ALIASES, lower)) {
    const fam = FAMILY_ALIASES[lower];
    if (fam.autoComplexity) {
      return { model: catalog.medium, autoComplexity: true, tier: 'auto' };
    }
    return { model: fam.fixed ? fam.model : `${fam.base}-${fam.defaultEffort}`, tier: lower };
  }
  if (/^(gemini|claude|gpt|o\d)[-.]/i.test(s)) {
    return { model: s, tier: null };
  }
  return { model: s, tier: null, unknownTier: true };
}

/**
 * Resolves `(model, effort)` without triggering CLI `--model ... conflicts with --effort`.
 * When `auto` (or legacy `orchestrator`) is selected, `effort` is ignored so small tasks do not get bumped to High.
 */
export function resolveModelAndEffort(model, effort, engine = 'cli') {
  const eng = normalizeEngine(engine);
  const baseRes = resolveModel(model, eng);
  if (baseRes.autoComplexity) {
    return { ...baseRes, cliEffort: null };
  }
  const rawEffort = typeof effort === 'string' && effort.trim() ? effort.trim().toLowerCase() : '';
  if (!rawEffort) {
    return { ...baseRes, cliEffort: null };
  }

  const lowerModel = String(model || '').trim().toLowerCase();
  if (Object.prototype.hasOwnProperty.call(FAMILY_ALIASES, lowerModel) && FAMILY_ALIASES[lowerModel].fixed) {
    return { ...baseRes, cliEffort: null };
  }
  if (/^gemini-pro-orchestrator/i.test(baseRes.model)) {
    return { ...baseRes, cliEffort: null };
  }

  const m = EFFORT_SUFFIX_RE.exec(baseRes.model);
  if (m) {
    const prefix = m[1];
    const mapped = clampEffortForBase(prefix, rawEffort);
    if (mapped) {
      return {
        ...baseRes,
        model: `${prefix}-${mapped}`,
        cliEffort: null,
      };
    }
    return { ...baseRes, cliEffort: null };
  }

  return {
    ...baseRes,
    cliEffort: VALID_EFFORTS.has(rawEffort) ? rawEffort : null,
  };
}

// ---------------------------------------------------------------------------
// Model capability probing & automatic fallback helpers (P1 + P2)
// ---------------------------------------------------------------------------

const INVALID_MODEL_RE = /invalid model selection|is not recognized as a known model|unknown model|model .* not found/i;

export function isInvalidModelSelectionError(errorText) {
  return INVALID_MODEL_RE.test(String(errorText || ''));
}

/**
 * Converts a CLI display name (e.g. `Gemini 4 Neon (Medium)`, `Claude Opus 5.5 (Low)`,
 * `Orchestrator (Carbon)`) into its canonical CLI model ID, or returns an already-valid ID.
 */
export function displayNameToCliModelId(rawName) {
  const s = String(rawName || '').trim();
  if (!s) return '';
  if (/^(gemini|claude|gpt|o\d)[a-z0-9._-]*$/i.test(s) && !/\s/.test(s)) {
    return s.toLowerCase();
  }
  const orch = /^Orchestrator\s*\(([^)]+)\)$/i.exec(s);
  if (orch) {
    const variant = orch[1].trim().toLowerCase();
    if (variant === 'carbon') return 'gemini-pro-orchestrator';
    return `gemini-pro-orchestrator-${variant}`;
  }
  const withEffort = /^(.+?)\s*\((Low|Medium|High|XHigh|Max)\)$/i.exec(s);
  if (withEffort) {
    const base = withEffort[1]
      .trim()
      .toLowerCase()
      .replace(/[.\s]+/g, '-')
      .replace(/[^a-z0-9-]/g, '')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '');
    const eff = withEffort[2].trim().toLowerCase();
    return base ? `${base}-${eff}` : '';
  }
  return s
    .toLowerCase()
    .replace(/[.\s]+/g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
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

function extractModelFamilyKeys(modelId) {
  const s = String(modelId || '').trim().toLowerCase();
  if (!s) return [];
  const stripped = s.replace(/-(low|medium|high|xhigh|max|lite|tiered)$/i, '');
  const parts = stripped.split('-').filter(Boolean);
  const keys = [];
  if (stripped) keys.push(stripped);
  // e.g. gemini-4-neon -> neon, claude-opus-5-5 -> claude-opus
  if (parts.length >= 2) keys.push(parts.slice(0, 2).join('-'));
  if (parts.length >= 1) keys.push(parts[0]);
  return keys;
}

/**
 * Picks the next fallback CLI model after an `invalid model selection` error:
 * - attempt 1: first same-family model from `availableModels` not yet tried
 * - attempt 2: channel `medium` fallback (`MODEL_CATALOG.cli.medium`), or first untried non-orchestrator model
 */
export function pickCliFallbackModel(failedModel, availableModels = [], triedModels = new Set(), attempt = 1) {
  const tried = triedModels instanceof Set ? triedModels : new Set(triedModels);
  const candidates = (Array.isArray(availableModels) ? availableModels : []).filter(
    (m) => m && !tried.has(m) && !/^gemini-pro-orchestrator/i.test(m),
  );

  if (attempt === 1 && candidates.length > 0) {
    const familyKeys = extractModelFamilyKeys(failedModel);
    for (const key of familyKeys) {
      const hit = candidates.find((c) => c === key || c.startsWith(`${key}-`) || c.includes(`-${key}-`));
      if (hit) return hit;
    }
  }

  const mediumFallback = MODEL_CATALOG.cli.medium;
  if (!tried.has(mediumFallback) && (candidates.length === 0 || candidates.includes(mediumFallback))) {
    return mediumFallback;
  }

  if (candidates.length > 0) {
    return candidates[0];
  }

  if (!tried.has(mediumFallback)) {
    return mediumFallback;
  }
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
    if (/^(gemini|claude|gpt|o\d)[a-z0-9._-]*$/i.test(id) && !seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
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
