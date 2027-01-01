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

function probedEffortsForBase(base, availableModels = []) {
  if (!base || !Array.isArray(availableModels) || availableModels.length === 0) return [];
  const lowerBase = String(base).trim().toLowerCase();
  const found = new Set();
  for (const raw of availableModels) {
    const id = String(raw || '').trim().toLowerCase();
    const m = EFFORT_SUFFIX_RE.exec(id);
    if (m && m[1] === lowerBase && VALID_EFFORTS.has(m[2])) {
      found.add(m[2]);
    }
  }
  const order = ['low', 'medium', 'high', 'xhigh', 'max'];
  return order.filter((e) => found.has(e));
}

function clampEffortForBase(base, effort, availableModels = []) {
  const e = String(effort || '').trim().toLowerCase();
  if (!VALID_EFFORTS.has(e)) return null;
  const probed = probedEffortsForBase(base, availableModels);
  if (probed.length > 0) {
    if (probed.includes(e)) return e;
    if (e === 'max') return probed[probed.length - 1];
    if (e === 'xhigh') return probed.includes('high') ? 'high' : probed[probed.length - 1];
    return probed[0];
  }
  const allowXHigh = /gemini-4-(neon|hydrogen)$/i.test(base);
  if (e === 'max') return allowXHigh ? 'xhigh' : 'high';
  if (e === 'xhigh' && !allowXHigh) return 'high';
  return e;
}

/**
 * Dynamically matches a short family alias (e.g. `helium`) against probed CLI
 * model IDs (`gemini-4-helium-medium`, etc.) so new Google/third-party models
 * work without hardcoding aliases in `FAMILY_ALIASES`.
 * Returns `null` when missing or ambiguous across multiple families.
 */
export function resolveDynamicFamilyAlias(alias, availableModels = []) {
  const lower = String(alias || '').trim().toLowerCase();
  if (!lower || !/^[a-z][a-z0-9]*$/.test(lower)) return null;
  if (!Array.isArray(availableModels) || availableModels.length === 0) return null;

  const byBase = new Map();
  for (const raw of availableModels) {
    const id = String(raw || '').trim().toLowerCase();
    if (!id || !isKnownCliModelId(id) || /^gemini-pro-orchestrator/i.test(id)) continue;
    const m = EFFORT_SUFFIX_RE.exec(id);
    const base = m ? m[1] : id;
    const eff = m ? m[2] : '';
    const parts = base.split('-');
    // Match trailing family segment (e.g. `gemini-4-helium` -> `helium`)
    if (parts[parts.length - 1] !== lower) continue;
    if (!byBase.has(base)) byBase.set(base, new Set());
    if (eff && VALID_EFFORTS.has(eff)) byBase.get(base).add(eff);
  }

  if (byBase.size !== 1) return null;
  const [[base, effSet]] = [...byBase.entries()];
  const order = ['low', 'medium', 'high', 'xhigh', 'max'];
  const efforts = order.filter((e) => effSet.has(e));
  const defaultEffort = efforts.includes('medium')
    ? 'medium'
    : (efforts[0] || 'medium');
  return {
    base,
    defaultEffort,
    efforts,
    allowXHigh: efforts.includes('xhigh'),
  };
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
 * Optional `opts.availableModels` enables dynamic family alias matching (e.g. `helium`).
 */
export function resolveModel(model, engine = 'cli', opts = {}) {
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
  const availableModels = Array.isArray(opts?.availableModels) ? opts.availableModels : [];
  const dynamicFam = resolveDynamicFamilyAlias(lower, availableModels);
  if (dynamicFam) {
    return {
      model: dynamicFam.efforts.length > 0 ? `${dynamicFam.base}-${dynamicFam.defaultEffort}` : dynamicFam.base,
      tier: lower,
      dynamicFamily: true,
    };
  }
  if (/^(gemini|claude|gpt|o\d)[-.]/i.test(s)) {
    return { model: s, tier: null };
  }
  return { model: s, tier: null, unknownTier: true };
}

/**
 * Resolves `(model, effort)` without triggering CLI `--model ... conflicts with --effort`.
 * When `auto` (or legacy `orchestrator`) is selected, `effort` is ignored so small tasks do not get bumped to High.
 * Optional `opts.availableModels` validates efforts against real probed models when available.
 */
export function resolveModelAndEffort(model, effort, engine = 'cli', opts = {}) {
  const eng = normalizeEngine(engine);
  const availableModels = Array.isArray(opts?.availableModels) ? opts.availableModels : [];
  const baseRes = resolveModel(model, eng, { availableModels });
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
    const mapped = clampEffortForBase(prefix, rawEffort, availableModels);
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

/**
 * 已验证（可直接传给 `agy --model`）的模型 id 前缀。
 * `agy models` 还会列出 `per-...` / `expert-...` 这类条目，但没有任何证据证明它们可作为
 * 直线生成模型直接传给 `--model`；在拿到真实样本前一律不猜、不参与自动降级。
 */
const KNOWN_CLI_MODEL_BASE_RE = /^(gemini|claude|gpt|o\d)[a-z0-9._-]*$/i;

export function isKnownCliModelId(modelId) {
  const s = String(modelId || '').trim().toLowerCase();
  return Boolean(s) && KNOWN_CLI_MODEL_BASE_RE.test(s);
}

const MODEL_EFFORT_RE = /-(low|medium|high|xhigh|max)$/i;
const EFFORT_RANK = Object.freeze({ low: 0, medium: 1, high: 2, xhigh: 3, max: 4 });

/** 去掉 effort 后缀的模型基名（`gemini-4-neon-high` → `gemini-4-neon`）。 */
export function modelBaseId(modelId) {
  const s = String(modelId || '').trim().toLowerCase();
  return s ? s.replace(MODEL_EFFORT_RE, '') : '';
}

/** 取 effort 后缀，没有则返回空串。 */
export function modelEffort(modelId) {
  const m = MODEL_EFFORT_RE.exec(String(modelId || '').trim().toLowerCase());
  return m ? m[1].toLowerCase() : '';
}

/**
 * 同族键：家族名 + 该家族内的具体系列，而不是任意公共前缀。
 * - `gemini-4-neon-high` → `gemini-4-neon`
 * - `claude-opus-5-5-low` → `claude-opus`
 * 这样 `gemini-4` / `gemini` 不会再被当成同族键，避免把任意 gemini 模型误判成同族。
 */
export function modelFamilyKey(modelId) {
  const base = modelBaseId(modelId);
  if (!base) return '';
  const gem = /^(gemini)-(\d+)-([a-z0-9]+)(?:-|$)/.exec(base);
  if (gem) return `${gem[1]}-${gem[2]}-${gem[3]}`;
  const claude = /^(claude)-([a-z]+)(?:-|$)/.exec(base);
  if (claude) return `${claude[1]}-${claude[2]}`;
  const gpt = /^(gpt)-(\d+)(?:-|$)/.exec(base);
  if (gpt) return `${gpt[1]}-${gpt[2]}`;
  const oSeries = /^(o\d+)(?:-|$)/.exec(base);
  if (oSeries) return oSeries[1];
  return base.split('-')[0] || '';
}

/**
 * 跨族稳定排序用的固定家族偏好：先小模型，再按体积/成本递进。
 * 这里的顺序与 `agy models` 的输出顺序无关，只用于打平局时确定性地选一个。
 */
const CLI_FAMILY_PREFERENCE = Object.freeze([
  'gemini-4-hydrogen',
  'gemini-4-carbon',
  'gemini-4-neon',
  'gemini-4-argon',
]);

function modelFamilyRank(family) {
  const idx = CLI_FAMILY_PREFERENCE.indexOf(family);
  if (idx >= 0) return idx;
  if (family.startsWith('gemini-')) return 50;
  if (family.startsWith('claude-')) return 60;
  if (family.startsWith('gpt-')) return 70;
  if (/^o\d/.test(family)) return 80;
  return 90;
}

/**
 * 候选排序（纯函数，不受输入列表顺序影响）：
 * 1. effort 档位距离（同档优先）
 * 2. 不降档优先（同距离时升档优于降档，避免只因列表顺序把任务降档）
 * 3. 固定家族偏好
 * 4. effort 从低到高
 * 5. 模型 id 字典序
 */
function rankCliModelCandidates(candidates, failedModel) {
  const failedRank = EFFORT_RANK[modelEffort(failedModel)];
  const targetRank = failedRank === undefined ? EFFORT_RANK.medium : failedRank;
  return candidates
    .map((id) => {
      const family = modelFamilyKey(id);
      const effortRank = EFFORT_RANK[modelEffort(id)];
      const rank = effortRank === undefined ? EFFORT_RANK.medium : effortRank;
      return {
        id,
        distance: Math.abs(rank - targetRank),
        downgrade: rank < targetRank ? 1 : 0,
        familyRank: modelFamilyRank(family),
        effortRank: rank,
      };
    })
    .sort(
      (a, b) =>
        a.distance - b.distance ||
        a.downgrade - b.downgrade ||
        a.familyRank - b.familyRank ||
        a.effortRank - b.effortRank ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    )
    .map((entry) => entry.id);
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
