/**
 * AGY 模型目录适配器 + 统一模型选择算法。
 *
 * 本模块是 `model-router.mjs` 与 `model-catalog.mjs` 两个入口的唯一选型来源：
 * - 动态家族 / 别名 / 强度解析（不局限于硬编码旧家族）；
 * - availableModels 目录归一化（去重、过期/空目录识别、异常输入容错）；
 * - 显式点名型号不可用时返回结构化结果，不静默替换无关家族或硬编码默认型号；
 * - 配额策略：默认 `autoQuotaDowngrade: false`，只告警不降档；缺失/过期配额不得当零处理。
 *
 * 约束：选型算法保持纯函数、零 I/O；文件末尾的“外派模型目录按需探测”只调用
 * 注入的只读适配器，不依赖 `node:child_process` 或驱动层，避免循环引用。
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

export const AGY_MODEL_CATALOG = MODEL_CATALOG;

export const SIMPLE_TASK_MODEL = MODEL_CATALOG.cli.simple;
export const MEDIUM_TASK_MODEL = MODEL_CATALOG.cli.medium;
export const COMPLEX_TASK_MODEL = MODEL_CATALOG.cli.complex;
export const AUDIT_TASK_MODEL = MODEL_CATALOG.cli.audit;
// Legacy exports kept for backward compatibility
export const ORCHESTRATOR_PLANNER_MODEL = AUDIT_TASK_MODEL;
export const ORCHESTRATOR_EXECUTOR_MODEL = MEDIUM_TASK_MODEL;

const TIER_CATALOG_KEY = Object.freeze({
  auto: 'medium',
  light: 'medium',
  daily: 'complex',
  cheap: 'simple',
  planner: 'audit',
  audit: 'audit',
  flagship: 'flagship',
});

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

const EFFORT_ORDER = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);
export const EFFORT_RANK = Object.freeze(
  Object.fromEntries(EFFORT_ORDER.map((effort, index) => [effort, index])),
);
const VALID_EFFORTS = new Set(EFFORT_ORDER);
const EFFORT_SUFFIX_RE = /^(.*)-(low|medium|high|xhigh|max)$/i;

export function normalizeEffort(value) {
  const effort = String(value || '').trim().toLowerCase();
  return VALID_EFFORTS.has(effort) ? effort : '';
}

/**
 * 旧碳/氩通道不支持 xhigh：与其保持历史钳制；动态家族默认允许 xhigh。
 */
function clampEffortForBase(base, effort) {
  const e = normalizeEffort(effort);
  if (!e) return '';
  const allowXHigh = !/^gemini-4-(carbon|argon)$/i.test(String(base || ''));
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

const MODEL_EFFORT_RE = /-(low|medium|high|xhigh|max)$/i;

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
 * 动态家族键：去掉 effort 后按“家族 + 系列”归组。
 * - `gemini-4-neon-high` → `gemini-4-neon`
 * - `gemini-3.5-pro-high` → `gemini-3.5-pro`（新版本号/点号动态家族）
 * - `claude-opus-5-5-low` → `claude-opus`（保持旧分组语义）
 * - 任意其他动态家族（如 `qwen3-coder`）退化为去掉 effort 的完整基名，不再只取首段。
 */
export function modelFamilyKey(modelId) {
  const base = modelBaseId(modelId);
  if (!base) return '';
  const gem = /^(gemini)-(\d+(?:\.\d+)?)-([a-z][a-z0-9]*)(?:-|$)/.exec(base);
  if (gem) return `${gem[1]}-${gem[2]}-${gem[3]}`;
  const claude = /^(claude)-([a-z]+)(?:-|$)/.exec(base);
  if (claude) return `${claude[1]}-${claude[2]}`;
  const gpt = /^(gpt)-(\d+)(?:-|$)/.exec(base);
  if (gpt) return `${gpt[1]}-${gpt[2]}`;
  const oSeries = /^(o\d+)(?:-|$)/.exec(base);
  if (oSeries) return oSeries[1];
  return base;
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
export function rankCliModelCandidates(candidates, failedModel) {
  const failedRank = EFFORT_RANK[modelEffort(failedModel)];
  const targetRank = failedRank === undefined ? EFFORT_RANK.medium : failedRank;
  return (Array.isArray(candidates) ? candidates : [])
    .map((raw) => {
      const id = String(raw || '').trim().toLowerCase();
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

// ---------------------------------------------------------------------------
// Available-model catalog adapter
// ---------------------------------------------------------------------------

export const DEFAULT_MODEL_CATALOG_TTL_MS = 10 * 60 * 1000;

function toEpochMs(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (value instanceof Date) {
    const t = value.getTime();
    return Number.isFinite(t) ? t : null;
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function isSelectableCatalogModelId(id) {
  const s = String(id || '').trim().toLowerCase();
  if (!s) return false;
  if (/^(per-|expert-)/i.test(s)) return false;
  if (/^gemini-pro-orchestrator/i.test(s)) return false;
  if (isAutoRouteAlias(s)) return false;
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(s)) return false;
  return /[a-z]/.test(s);
}

function normalizeCatalogItem(raw) {
  let value = raw;
  if (value && typeof value === 'object') {
    value =
      value.id ??
      value.model ??
      value.modelId ??
      value.value ??
      value.name ??
      value.displayName ??
      value.label ??
      '';
  }
  const s = String(value ?? '').trim();
  if (!s) return '';
  if (/\s/.test(s) || /[()]/.test(s)) {
    return displayNameToCliModelId(s).trim().toLowerCase();
  }
  return s.toLowerCase();
}

function extractModelList(input) {
  if (typeof input === 'string') return [input];
  if (Array.isArray(input)) return input;
  if (input && typeof input === 'object') {
    for (const key of ['models', 'availableModels', 'catalog', 'items']) {
      if (Array.isArray(input[key])) return input[key];
    }
    if (input.id || input.model || input.modelId || input.name) return [input];
  }
  return [];
}

/**
 * 把多种 availableModels 输入形状归一成目录对象：
 * - 字符串/对象数组（支持 `id` / `model` / `modelId` / `name` / `displayName`）；
 * - `agy models` / ACP 探测结果 `{ models, probedAt, stale }`；
 * - 去重（大小写归一后），过滤未验证前缀与自动路由别名；
 * - 识别空目录、`stale:true`、`expired:true`、`ok:false`、`expiresAt`/`validUntil`
 *   以及 `probedAt` 超过 `ttlMs` 的过期目录。
 */
export function createAgyModelCatalog(
  input,
  { now = Date.now(), ttlMs = DEFAULT_MODEL_CATALOG_TTL_MS, stale = false } = {},
) {
  const provided = input !== undefined && input !== null;
  const rawList = provided ? extractModelList(input) : [];
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  let staleFlag = stale === true;
  let explicitTtlMs = Number.isFinite(Number(ttlMs)) && Number(ttlMs) >= 0 ? Number(ttlMs) : DEFAULT_MODEL_CATALOG_TTL_MS;

  if (provided && !Array.isArray(input) && typeof input === 'object' && input !== null) {
    if (input.stale === true || input.expired === true || input.status === 'stale' || input.status === 'expired') {
      staleFlag = true;
    }
    if (input.fresh === false) staleFlag = true;
    if (input.ttlMs !== undefined && Number.isFinite(Number(input.ttlMs)) && Number(input.ttlMs) >= 0) {
      explicitTtlMs = Number(input.ttlMs);
    }
    const expiryRaw = input.expiresAt ?? input.validUntil ?? input.expiredAt;
    if (expiryRaw !== undefined && expiryRaw !== null) {
      const expiry = toEpochMs(expiryRaw);
      if (expiry !== null && expiry <= nowMs) staleFlag = true;
    }
    const probedRaw = input.probedAt ?? input.fetchedAt ?? input.updatedAt;
    if (probedRaw !== undefined && probedRaw !== null) {
      const probedAt = toEpochMs(probedRaw);
      if (probedAt !== null && explicitTtlMs > 0 && nowMs - probedAt > explicitTtlMs) staleFlag = true;
    }
    if (input.ok === false) {
      // 失败探测：若仍带旧候选列表，只能按 stale 使用；空列表会归为 empty。
      staleFlag = true;
    } else if (input.error && Array.isArray(input.models) && input.models.length > 0) {
      staleFlag = true;
    }
  }

  const models = [];
  const duplicates = [];
  const seen = new Set();
  let rawCount = 0;
  let droppedCount = 0;
  for (const item of rawList) {
    const id = normalizeCatalogItem(item);
    if (!id) continue;
    rawCount += 1;
    if (!isSelectableCatalogModelId(id)) {
      droppedCount += 1;
      continue;
    }
    if (seen.has(id)) {
      duplicates.push(id);
      continue;
    }
    seen.add(id);
    models.push(id);
  }

  const status = !provided ? 'absent' : models.length === 0 ? 'empty' : staleFlag ? 'stale' : 'fresh';
  return {
    provided,
    status,
    stale: Boolean(staleFlag && provided),
    models,
    duplicates,
    rawCount,
    droppedCount,
  };
}

export function normalizeAvailableModels(input, options = {}) {
  return createAgyModelCatalog(input, options).models;
}

export const normalizeModelCatalog = createAgyModelCatalog;
export const parseAgyModelCatalog = createAgyModelCatalog;
export const buildAgyModelCatalog = createAgyModelCatalog;

// ---------------------------------------------------------------------------
// Quota policy
// ---------------------------------------------------------------------------

export const DEFAULT_FIVE_HOUR_QUOTA_THRESHOLD = 35;
export const DEFAULT_WEEKLY_QUOTA_THRESHOLD = 20;
/** 兼容旧调用点：原单一“最低剩余”阈值，等价于 weekly 阈值。 */
export const DEFAULT_LOW_QUOTA_THRESHOLD = DEFAULT_WEEKLY_QUOTA_THRESHOLD;
export const DEFAULT_QUOTA_TTL_MS = 60_000;

/** 阈值解析：null/undefined/空串不被 Number() 转成 0。 */
function thresholdOr(value, fallback) {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function quotaBucketEntry(quotaSnapshot, bucket) {
  if (!quotaSnapshot || typeof quotaSnapshot !== 'object') return null;
  const gemini = quotaSnapshot.families?.gemini;
  const candidates = [gemini?.[bucket], quotaSnapshot.buckets?.[bucket]];
  for (const entry of candidates) {
    if (entry && typeof entry === 'object' && Number.isFinite(entry.remainingPct)) return entry;
  }
  return null;
}

/**
 * 取某个配额桶的 Gemini 剩余百分比；优先 families.gemini，其次顶层 buckets。
 * 返回 null 表示该桶缺失、disabled 或非有限数值（绝不当 0）。
 */
export function quotaRemainingPct(quotaSnapshot, bucket) {
  const entry = quotaBucketEntry(quotaSnapshot, bucket);
  return entry ? entry.remainingPct : null;
}

function quotaPeriod(quotaSnapshot, entry, bucket) {
  const candidates = [
    entry?.resetText,
    entry?.resetAt,
    quotaSnapshot?.period,
    quotaSnapshot?.periodKey,
    quotaSnapshot?.window,
    quotaSnapshot?.resetAt,
    quotaSnapshot?.probedAt,
  ];
  for (const candidate of candidates) {
    if ((typeof candidate === 'string' && candidate.trim()) || typeof candidate === 'number') {
      return String(candidate);
    }
  }
  return `bucket:${bucket}:unknown`;
}

function buildQuotaAlert(bucket, remainingPct, threshold, period) {
  const label = bucket === 'fiveHour' ? '5h' : bucket === 'weekly' ? '7d' : '最低剩余';
  const reason = bucket === 'fiveHour' ? 'five-hour' : bucket === 'weekly' ? 'weekly' : 'lowest';
  return {
    id: `gemini:${bucket}:${period}`,
    family: 'gemini',
    bucket,
    remainingPct,
    threshold,
    period,
    reason,
    message: `Gemini ${label} 配额剩余 ${remainingPct}%（阈值 ${threshold}%）`,
  };
}

/**
 * 评估配额快照：
 * - 缺失 / `ok:false` / `stale:true` / 过期（`expiresAt` 或 `probedAt` 超 TTL）→ 无效，绝不降档、绝不告警；
 * - `remainingPct` 为 null/undefined/NaN 等非有限值时视为未知，不当 0；
 * - 只有数值有效且严格低于阈值时 `low` 才为 true。
 */
export function evaluateQuotaSnapshot(
  quotaSnapshot,
  {
    now = Date.now(),
    quotaTtlMs = DEFAULT_QUOTA_TTL_MS,
    lowQuotaThreshold = DEFAULT_LOW_QUOTA_THRESHOLD,
    fiveHourThreshold = DEFAULT_FIVE_HOUR_QUOTA_THRESHOLD,
    weeklyThreshold = null,
  } = {},
) {
  const base = {
    status: 'absent',
    valid: false,
    stale: false,
    low: false,
    fiveHourPct: null,
    weeklyPct: null,
    lowestRemainingPct: null,
    lowByFiveHour: false,
    lowByWeekly: false,
    lowByLegacy: false,
    reason: '',
    alerts: [],
    quotaUnknown: true,
  };
  if (!quotaSnapshot || typeof quotaSnapshot !== 'object' || Array.isArray(quotaSnapshot)) return base;

  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  if (quotaSnapshot.stale === true || quotaSnapshot.expired === true || quotaSnapshot.ok === false) {
    return { ...base, status: 'stale', stale: true };
  }

  const expiryRaw = quotaSnapshot.expiresAt ?? quotaSnapshot.validUntil ?? quotaSnapshot.expiredAt;
  if (expiryRaw !== undefined && expiryRaw !== null) {
    const expiry = toEpochMs(expiryRaw);
    if (expiry !== null && expiry <= nowMs) {
      return { ...base, status: 'stale', stale: true };
    }
  }

  const ttlMs = Number.isFinite(Number(quotaTtlMs)) && Number(quotaTtlMs) >= 0
    ? Number(quotaTtlMs)
    : DEFAULT_QUOTA_TTL_MS;
  const probedRaw = quotaSnapshot.probedAt;
  if (probedRaw !== undefined && probedRaw !== null) {
    const probedAt = toEpochMs(probedRaw);
    if (probedAt !== null && ttlMs > 0 && nowMs - probedAt > ttlMs) {
      return { ...base, status: 'stale', stale: true };
    }
  }

  const fiveEntry = quotaBucketEntry(quotaSnapshot, 'fiveHour');
  const weeklyEntry = quotaBucketEntry(quotaSnapshot, 'weekly');
  const fiveHourPct = fiveEntry ? fiveEntry.remainingPct : null;
  const weeklyPct = weeklyEntry ? weeklyEntry.remainingPct : null;
  const lowestRaw = quotaSnapshot.lowestRemainingPct;
  const lowestRemainingPct =
    typeof lowestRaw === 'number' && Number.isFinite(lowestRaw) ? lowestRaw : null;

  if (!Number.isFinite(fiveHourPct) && !Number.isFinite(weeklyPct) && lowestRemainingPct === null) {
    return { ...base, status: 'unknown', quotaUnknown: true };
  }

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
    lowestRemainingPct !== null &&
    lowestRemainingPct < weeklyLimit;

  const alerts = [];
  if (lowByFiveHour) {
    alerts.push(buildQuotaAlert('fiveHour', fiveHourPct, fiveHourLimit, quotaPeriod(quotaSnapshot, fiveEntry, 'fiveHour')));
  }
  if (lowByWeekly) {
    alerts.push(buildQuotaAlert('weekly', weeklyPct, weeklyLimit, quotaPeriod(quotaSnapshot, weeklyEntry, 'weekly')));
  }
  if (lowByLegacy) {
    alerts.push(buildQuotaAlert('lowest', lowestRemainingPct, weeklyLimit, quotaPeriod(quotaSnapshot, null, 'lowest')));
  }

  const low = lowByFiveHour || lowByWeekly || lowByLegacy;
  return {
    status: 'valid',
    valid: true,
    stale: false,
    low,
    fiveHourPct: Number.isFinite(fiveHourPct) ? fiveHourPct : null,
    weeklyPct: Number.isFinite(weeklyPct) ? weeklyPct : null,
    lowestRemainingPct,
    lowByFiveHour,
    lowByWeekly,
    lowByLegacy,
    reason: lowByFiveHour ? 'five-hour' : lowByWeekly ? 'weekly' : lowByLegacy ? 'lowest' : '',
    alerts,
    quotaUnknown: false,
  };
}

export const evaluateQuota = evaluateQuotaSnapshot;

// 同一周期 / 同桶告警跨调用去重。测试可用 clearQuotaAlertDedup() 重置。
const quotaAlertDedup = new Map();

export function clearQuotaAlertDedup() {
  quotaAlertDedup.clear();
}

export const resetQuotaAlertDedup = clearQuotaAlertDedup;

function emitQuotaAlerts(alerts, { quotaAlertState, dedupeQuotaAlerts = true } = {}) {
  const list = Array.isArray(alerts) ? alerts : [];
  if (dedupeQuotaAlerts === false) return { emitted: list.slice(), suppressed: 0 };
  const store =
    quotaAlertState instanceof Map || quotaAlertState instanceof Set ? quotaAlertState : quotaAlertDedup;
  const isSet = store instanceof Set;
  const emitted = [];
  let suppressed = 0;
  for (const alert of list) {
    const key = `${alert.family || 'gemini'}:${alert.bucket}:${alert.period}`;
    if (store.has(key)) {
      suppressed += 1;
      continue;
    }
    if (isSet) store.add(key);
    else store.set(key, Date.now());
    emitted.push(alert);
  }
  // 有界化，避免长期运行无限增长。
  if (!isSet && store.size > 1000) {
    const keys = [...store.keys()];
    for (const key of keys.slice(0, store.size - 1000)) store.delete(key);
  }
  return { emitted, suppressed };
}

function applyQuotaWarnings(result, quotaState, { quotaAlertState, dedupeQuotaAlerts } = {}) {
  if (!quotaState || quotaState.status === 'absent') return result;
  if (!quotaState.valid) {
    return {
      ...result,
      quotaStatus: quotaState.status,
      ...(quotaState.stale ? { quotaStale: true } : {}),
    };
  }
  if (!quotaState.low) {
    return { ...result, quotaStatus: 'valid', quotaLow: false };
  }
  const { emitted, suppressed } = emitQuotaAlerts(quotaState.alerts, { quotaAlertState, dedupeQuotaAlerts });
  const out = {
    ...result,
    quotaStatus: 'valid',
    quotaLow: true,
    quotaAlerts: emitted,
  };
  if (emitted.length > 0) out.quotaWarning = emitted.map((alert) => alert.message).join('；');
  if (suppressed > 0) out.quotaAlertDeduped = true;
  return out;
}

// ---------------------------------------------------------------------------
// Legacy model/effort resolution (no catalog provided)
// ---------------------------------------------------------------------------

function resolveModelLegacy(model) {
  const catalog = MODEL_CATALOG.cli;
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

function resolveModelAndEffortLegacy(model, effort) {
  const baseRes = resolveModelLegacy(model);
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

export function resolveModel(model, engine = 'cli', options = {}) {
  void engine;
  if (options && options.availableModels !== undefined) {
    const catalog = createAgyModelCatalog(options.availableModels, options);
    return selectExplicitFromCatalog({
      rawModel: String(model ?? ''),
      effort: options.effort || '',
      catalog,
      allowEffortFallback: options.allowEffortFallback === true,
      explicitComplexity: normalizeExplicitComplexity(options.complexity),
      quotaSnapshot: null,
      quotaOptions: {},
    });
  }
  return resolveModelLegacy(model);
}

export function resolveModelAndEffort(model, effort, engine = 'cli', options = {}) {
  void engine;
  if (options && options.availableModels !== undefined) {
    const catalog = createAgyModelCatalog(options.availableModels, options);
    return selectExplicitFromCatalog({
      rawModel: String(model ?? ''),
      effort,
      catalog,
      allowEffortFallback: options.allowEffortFallback === true,
      explicitComplexity: normalizeExplicitComplexity(options.complexity),
      quotaSnapshot: null,
      quotaOptions: {},
    });
  }
  return resolveModelAndEffortLegacy(model, effort);
}

// ---------------------------------------------------------------------------
// Unified selection algorithm
// ---------------------------------------------------------------------------

function normalizeExplicitComplexity(complexity) {
  const value = String(complexity || '').trim().toLowerCase();
  return value === 'simple' || value === 'medium' || value === 'complex' || value === 'audit' ? value : '';
}

function allowEffortFallbackOption(options = {}) {
  return (
    options.allowEffortFallback === true ||
    options.allowStrengthFallback === true ||
    options.fallbackPolicy === 'nearest-lower' ||
    options.fallbackPolicy === 'nearest-no-escalation'
  );
}

function normalizeExplicitRequest(rawModel, effort) {
  const raw = String(rawModel || '').trim();
  const lower = raw.toLowerCase();
  const explicitEffort = normalizeEffort(effort);
  const rawEffort = modelEffort(lower);
  let tier = null;
  let base = '';
  let fixedModel = '';
  let requestedEffort = '';
  let targetId = '';

  if (Object.prototype.hasOwnProperty.call(TIER_CATALOG_KEY, lower)) {
    tier = lower;
    fixedModel = MODEL_CATALOG.cli[TIER_CATALOG_KEY[lower]] || MODEL_CATALOG.cli.medium;
    base = modelBaseId(fixedModel);
    requestedEffort = explicitEffort ? clampEffortForBase(base, explicitEffort) : modelEffort(fixedModel);
    targetId = explicitEffort ? `${base}-${requestedEffort}` : fixedModel;
  } else if (Object.prototype.hasOwnProperty.call(FAMILY_ALIASES, lower)) {
    tier = lower;
    const fam = FAMILY_ALIASES[lower];
    if (fam.fixed) {
      fixedModel = fam.model || MODEL_CATALOG.cli.medium;
      base = modelBaseId(fixedModel);
      requestedEffort = explicitEffort ? clampEffortForBase(base, explicitEffort) : modelEffort(fixedModel);
      targetId = explicitEffort ? `${base}-${requestedEffort}` : fixedModel;
    } else {
      base = String(fam.base || '').toLowerCase();
      requestedEffort = clampEffortForBase(base, explicitEffort || fam.defaultEffort || 'medium');
      targetId = `${base}-${requestedEffort}`;
    }
  } else {
    base = modelBaseId(lower) || lower;
    if (rawEffort) {
      requestedEffort = explicitEffort ? clampEffortForBase(base, explicitEffort) : rawEffort;
      targetId = `${base}-${requestedEffort}`;
    } else if (explicitEffort) {
      requestedEffort = clampEffortForBase(base, explicitEffort);
      targetId = `${base}-${requestedEffort}`;
    } else {
      requestedEffort = '';
      targetId = '';
    }
  }

  return {
    raw,
    lower,
    tier,
    base,
    fixedModel,
    rawEffort,
    explicitEffort,
    requestedEffort,
    requestedTarget: targetId,
    exactId: targetId || lower,
  };
}

function catalogTrace(catalog) {
  if (!catalog || !catalog.provided) return {};
  return {
    catalogStatus: catalog.status,
    ...(catalog.status === 'stale' ? { catalogStale: true } : {}),
    availableModels: catalog.models.slice(),
  };
}

function explicitUnavailable({
  req,
  catalog,
  reason,
  alternatives,
  explicitComplexity,
}) {
  return {
    ok: false,
    unavailable: true,
    needsConfirmation: true,
    message: `请求的模型/强度不可用：${req.raw || req.base || 'unknown'}（${reason}）`,
    reason,
    requestedModel: req.raw || req.lower,
    requestedTarget: req.requestedTarget || req.exactId || null,
    requestedFamily: req.base || '',
    ...(req.requestedEffort ? { requestedEffort: req.requestedEffort } : {}),
    selectedModel: null,
    model: null,
    tier: req.tier,
    complexity: explicitComplexity || null,
    cliEffort: null,
    pinned: false,
    availableAlternatives: Array.isArray(alternatives) ? alternatives.slice() : [],
    availableModels: catalog.models.slice(),
    catalogStatus: catalog.status,
    ...(catalog.status === 'stale' ? { catalogStale: true } : {}),
  };
}

function explicitSuccess({
  req,
  catalog,
  selectedModel,
  substitutionReason,
  explicitComplexity,
  selectedEffort,
}) {
  return {
    ok: true,
    unavailable: false,
    model: selectedModel,
    selectedModel,
    requestedModel: req.raw || req.lower,
    requestedTarget: req.requestedTarget || req.exactId || selectedModel,
    requestedFamily: req.base || '',
    ...(req.requestedEffort ? { requestedEffort: req.requestedEffort } : {}),
    ...(selectedEffort ? { selectedEffort } : {}),
    ...(substitutionReason
      ? { substitutionReason, substituted: true }
      : {}),
    tier: req.tier,
    complexity: explicitComplexity || null,
    cliEffort: null,
    pinned: false,
    ...catalogTrace(catalog),
  };
}

function selectExplicitFromCatalog({
  rawModel,
  effort,
  catalog,
  allowEffortFallback = false,
  explicitComplexity = '',
  quotaSnapshot = null,
  quotaOptions = {},
}) {
  const req = normalizeExplicitRequest(rawModel, effort);
  const models = catalog.models;

  if (models.includes(req.exactId)) {
    return explicitSuccess({
      req,
      catalog,
      selectedModel: req.exactId,
      explicitComplexity,
      selectedEffort: modelEffort(req.exactId),
    });
  }

  const familyKey = modelFamilyKey(req.base || req.exactId);
  const family = [];
  for (const id of models) {
    if (id === req.base || modelBaseId(id) === req.base) {
      family.push(id);
      continue;
    }
    if (familyKey && modelFamilyKey(id) === familyKey) family.push(id);
  }

  if (family.length === 0) {
    return explicitUnavailable({
      req,
      catalog,
      reason:
        catalog.status === 'empty'
          ? 'empty-catalog'
          : catalog.status === 'stale'
            ? 'catalog-stale'
            : 'model-unavailable',
      alternatives: models,
      explicitComplexity,
    });
  }

  // 过期目录不能作为“替换/回退”的依据；只有精确命中（上面）才允许继续。
  if (catalog.status === 'stale') {
    return explicitUnavailable({
      req,
      catalog,
      reason: 'catalog-stale',
      alternatives: family,
      explicitComplexity,
    });
  }

  if (req.requestedEffort) {
    const sameEffort = family.find((id) => modelEffort(id) === req.requestedEffort);
    if (sameEffort) {
      return explicitSuccess({
        req,
        catalog,
        selectedModel: sameEffort,
        explicitComplexity,
        selectedEffort: req.requestedEffort,
      });
    }
    if (allowEffortFallback) {
      const targetRank = EFFORT_RANK[req.requestedEffort] ?? EFFORT_RANK.medium;
      const lower = family.filter((id) => {
        const rank = EFFORT_RANK[modelEffort(id)];
        return rank !== undefined && rank <= targetRank;
      });
      if (lower.length > 0) {
        const ranked = rankCliModelCandidates(lower, `${req.base}-${req.requestedEffort}`);
        const selected = ranked[0];
        return explicitSuccess({
          req,
          catalog,
          selectedModel: selected,
          substitutionReason: `effort-fallback:${req.requestedEffort}->${modelEffort(selected)}`,
          explicitComplexity,
          selectedEffort: modelEffort(selected),
        });
      }
      return explicitUnavailable({
        req,
        catalog,
        reason: 'effort-unavailable',
        alternatives: family,
        explicitComplexity,
      });
    }
    return explicitUnavailable({
      req,
      catalog,
      reason: 'effort-unavailable',
      alternatives: family,
      explicitComplexity,
    });
  }

  // 只点名家族、未指定强度：优先同族 medium，其次 low（不越级升档），再考虑其余同族候选。
  const preferredEfforts = ['medium', 'low', 'high', 'xhigh', 'max'];
  let selected = '';
  for (const effortName of preferredEfforts) {
    const found = family.find((id) => modelEffort(id) === effortName);
    if (found) {
      selected = found;
      break;
    }
  }
  if (!selected) selected = family[0];
  const selectedEffort = modelEffort(selected);
  return explicitSuccess({
    req,
    catalog,
    selectedModel: selected,
    substitutionReason:
      selected === req.exactId ? undefined : `default-effort:${selectedEffort || 'none'}`,
    explicitComplexity,
    selectedEffort,
  });
}

function chooseQuotaDowngradeTarget(catalog) {
  const staticTarget = MODEL_CATALOG.cli.medium;
  if (!catalog || !catalog.provided) return staticTarget;
  if (catalog.models.length === 0) return '';
  if (catalog.models.includes(staticTarget)) return staticTarget;
  const notHigherThanMedium = catalog.models.filter((id) => {
    const rank = EFFORT_RANK[modelEffort(id)];
    return rank === undefined || rank <= EFFORT_RANK.medium;
  });
  if (notHigherThanMedium.length === 0) return '';
  return rankCliModelCandidates(notHigherThanMedium, staticTarget)[0] || '';
}

function selectAutoFromCatalog(catalog, level) {
  const legacyTarget = MODEL_CATALOG.cli[level] || MODEL_CATALOG.cli.medium;
  if (!catalog || !catalog.provided) {
    return { ok: true, selected: legacyTarget, requested: legacyTarget };
  }
  if (catalog.status === 'empty') {
    return {
      ok: false,
      unavailable: true,
      reason: 'empty-catalog',
      requested: legacyTarget,
      alternatives: [],
    };
  }
  if (catalog.models.includes(legacyTarget)) {
    return { ok: true, selected: legacyTarget, requested: legacyTarget };
  }
  const selected = rankCliModelCandidates(catalog.models, legacyTarget)[0] || '';
  if (!selected) {
    return {
      ok: false,
      unavailable: true,
      reason: 'no-available-model',
      requested: legacyTarget,
      alternatives: catalog.models.slice(),
    };
  }
  return {
    ok: true,
    selected,
    requested: legacyTarget,
    substitutionReason: `catalog-fallback:${legacyTarget}->${selected}`,
  };
}

/**
 * 统一选型入口。
 *
 * 默认策略（与旧调用兼容）：
 * - 未传 `availableModels` 时沿用既有静态目录行为；
 * - `autoQuotaDowngrade` 默认 `false`，低配额只告警不降档；
 * - 显式 model 且未提供 availableModels 时保持既有直通行为；
 * - 提供 availableModels 时严格按目录校验，显式点名不可用不静默替换。
 */
export function selectAgyModel(options = {}) {
  const {
    model,
    effort,
    complexity,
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
    now = Date.now(),
    quotaTtlMs = DEFAULT_QUOTA_TTL_MS,
    quotaAlertState,
    dedupeQuotaAlerts = true,
    availableModels,
    modelCatalog,
  } = options;

  const rawCatalogInput = availableModels !== undefined ? availableModels : modelCatalog;
  const catalogPresent = rawCatalogInput !== undefined && rawCatalogInput !== null;
  const catalog = catalogPresent
    ? createAgyModelCatalog(rawCatalogInput, {
        now,
        ...(options.catalogTtlMs !== undefined ? { ttlMs: options.catalogTtlMs } : {}),
      })
    : { provided: false, status: 'absent', stale: false, models: [], duplicates: [], rawCount: 0, droppedCount: 0 };
  const trace = catalogTrace(catalog);

  const explicitComplexity = normalizeExplicitComplexity(complexity);
  const rawModel = typeof model === 'string' ? model.trim() : '';
  const hasExplicitModel = rawModel !== '' && !isAutoRouteAlias(rawModel);
  const allowFallback = allowEffortFallbackOption(options);
  const quotaOptions = { now, quotaTtlMs, lowQuotaThreshold, fiveHourThreshold, weeklyThreshold };

  if (hasExplicitModel) {
    let result;
    if (!catalogPresent) {
      const resolved = resolveModelAndEffortLegacy(rawModel, effort);
      result = {
        ok: true,
        unavailable: false,
        ...resolved,
        model: resolved.model,
        selectedModel: resolved.model,
        requestedModel: rawModel,
        requestedTarget: resolved.model,
        complexity: explicitComplexity || null,
        pinned: false,
      };
    } else {
      result = selectExplicitFromCatalog({
        rawModel,
        effort,
        catalog,
        allowEffortFallback: allowFallback,
        explicitComplexity,
      });
    }
    if (result.ok === false) return result;
    const quotaState = evaluateQuotaSnapshot(quotaSnapshot, quotaOptions);
    return applyQuotaWarnings(result, quotaState, { quotaAlertState, dedupeQuotaAlerts });
  }

  if (!explicitComplexity && conversationId && pinnedModel && pinnedModel.model) {
    const pinned = String(pinnedModel.model);
    const result = {
      ok: true,
      unavailable: false,
      model: pinned,
      selectedModel: pinned,
      requestedModel: pinned,
      tier: pinnedModel.tier || 'auto',
      complexity: pinnedModel.complexity || 'medium',
      cliEffort: null,
      pinned: true,
      ...trace,
    };
    const quotaState = evaluateQuotaSnapshot(quotaSnapshot, quotaOptions);
    return applyQuotaWarnings(result, quotaState, { quotaAlertState, dedupeQuotaAlerts });
  }

  const level = classifyTaskComplexity({ task, files, addDirs, mode, complexity });
  const auto = selectAutoFromCatalog(catalog, level);
  if (auto.ok === false) {
    return {
      ok: false,
      unavailable: true,
      needsConfirmation: true,
      message: `没有可用的 AGY 模型目录候选（${auto.reason}）`,
      reason: auto.reason,
      requestedModel: auto.requested,
      requestedTarget: auto.requested,
      selectedModel: null,
      model: null,
      tier: 'auto',
      complexity: level,
      cliEffort: null,
      pinned: false,
      availableAlternatives: Array.isArray(auto.alternatives) ? auto.alternatives.slice() : [],
      ...trace,
    };
  }

  let selectedModel = auto.selected;
  let requestedModel = auto.requested;
  let substitutionReason = auto.substitutionReason || '';
  let quotaDowngraded = false;
  let quotaDowngradeFrom = '';
  let quotaDowngradeReason = '';
  const priorSubstitutionReason = substitutionReason;

  const quotaState = evaluateQuotaSnapshot(quotaSnapshot, quotaOptions);
  if (
    autoQuotaDowngrade === true &&
    quotaState.valid &&
    quotaState.low &&
    (level === 'complex' || level === 'audit')
  ) {
    const downgradeTarget = chooseQuotaDowngradeTarget(catalog);
    if (downgradeTarget && downgradeTarget !== selectedModel) {
      requestedModel = selectedModel;
      selectedModel = downgradeTarget;
      quotaDowngraded = true;
      quotaDowngradeFrom = auto.selected;
      quotaDowngradeReason = quotaState.reason || 'low';
      substitutionReason = `quota-downgrade:${quotaDowngradeReason}`;
    }
  }

  const result = {
    ok: true,
    unavailable: false,
    model: selectedModel,
    selectedModel,
    requestedModel,
    requestedTarget: auto.requested,
    tier: 'auto',
    complexity: level,
    cliEffort: null,
    pinned: false,
    ...(substitutionReason
      ? { substitutionReason, substituted: true }
      : {}),
    ...(quotaDowngraded
      ? {
          quotaDowngraded: true,
          quotaDowngradeFrom,
          quotaDowngradeReason,
          ...(priorSubstitutionReason
            ? { priorSubstitutionReason }
            : {}),
        }
      : {}),
    ...trace,
  };
  const withWarnings = applyQuotaWarnings(result, quotaState, { quotaAlertState, dedupeQuotaAlerts });
  if (quotaDowngraded) return withWarnings;
  if (quotaState.valid && quotaState.low && autoQuotaDowngrade !== true) {
    return { ...withWarnings, quotaDowngradeSuppressed: true };
  }
  return withWarnings;
}

export const selectAgyModelForTask = selectAgyModel;
export const resolveAgyModelSelection = selectAgyModel;
export const resolveAgyModel = selectAgyModel;
export const selectModelForTask = selectAgyModel;
export const selectModel = selectAgyModel;

// ---------------------------------------------------------------------------
// Dispatch model catalog — on-demand probe (P1-C, dual product)
// ---------------------------------------------------------------------------
//
// 核心原则（机器可读副本见 DISPATCH_MODEL_POLICY）：
// - DSH 自己的模型由 DSH 决定；Bridge 不接管、不覆盖 DSH 默认模型；
// - Bridge 只管理主动外派的跨端请求；双端仓仅 `dsh->agy`；
// - 默认选择 inherit（不传模型参数，跟随目标端当前配置），auto 只由用户显式选择，
//   不做默认自动跨端降级；
// - 选项首两项固定为 inherit / auto，其后才是动态探测到的具体型号；
// - 探测仅按需发生：调用本函数本身就是“用户展开下拉/显式 refresh”的信号，import 期零探测；
// - 只读适配器按需读取目标端元数据（驱动或 CLI models），不发起推理；
// - 按 `target:endpointVersion` 缓存（默认 TTL 5 分钟）；适配器不可用、超时或报错时返回
//   degraded:true + fallbackReason，models 始终保留 inherit+auto 与可用静态目录，
//   失败不写缓存，前端下拉永不崩溃。

export const DISPATCH_MODEL_INHERIT = 'inherit';
export const DISPATCH_MODEL_AUTO = 'auto';
export const DISPATCH_MODEL_DEFAULT = DISPATCH_MODEL_INHERIT;
export const DISPATCH_MODEL_FIXED_HEAD = Object.freeze([DISPATCH_MODEL_INHERIT, DISPATCH_MODEL_AUTO]);
export const DEFAULT_DISPATCH_MODEL_CATALOG_TTL_MS = 5 * 60 * 1000;
// A cold CLI model listing can take several seconds. Leave time for the
// bridge response before the settings client's 15 s transport deadline.
export const DEFAULT_DISPATCH_MODEL_PROBE_TIMEOUT_MS = 12_000;
export const DISPATCH_MODEL_CATALOG_CACHE_LIMIT = 256;

export const DISPATCH_MODEL_POLICY = Object.freeze({
  dshModelOwner: 'dsh',
  bridgeManagesOnlyDispatchedRequests: true,
  defaultSelection: DISPATCH_MODEL_INHERIT,
  automaticCrossEndpointFallback: false,
  fixedHead: DISPATCH_MODEL_FIXED_HEAD,
});

export const DISPATCH_MODEL_HEAD_OPTIONS = Object.freeze([
  Object.freeze({ value: DISPATCH_MODEL_INHERIT, label: 'inherit（跟随目标端默认）', kind: 'inherit' }),
  Object.freeze({ value: DISPATCH_MODEL_AUTO, label: 'auto（沿用现有自动路由）', kind: 'auto' }),
]);

export const DUAL_DISPATCH_MODEL_ROUTES = Object.freeze(['dsh->agy']);
export const DUAL_DISPATCH_MODEL_TARGETS = Object.freeze(['agy']);
export const DISPATCH_MODEL_ROUTES = DUAL_DISPATCH_MODEL_ROUTES;
export const DISPATCH_MODEL_TARGETS = DUAL_DISPATCH_MODEL_TARGETS;

const DISPATCH_PROBE_TIMEOUT_CODE = 'DISPATCH_MODEL_PROBE_TIMEOUT';
const dispatchModelCatalogCache = new Map();

// A handle per cache/key serves as its generation token. Old completions cannot
// publish over a refresh, even after the newer promise has already settled.
const dispatchFlights = new WeakMap();

function probeFailureReason(error) {
  const detail = [error?.code, error?.fallbackReason, error?.reason, error?.error, error?.message].join(' ');
  if (/not[-_ ]?logged[-_ ]?in|login required|sign in|unauthenticated|unauthorized|401|authentication required/i.test(detail)) return 'not-logged-in';
  if (/timeout|timed?\s*out|ETIMEDOUT|ABORT_ERR/i.test(detail)) return 'timeout';
  if (/unsupported|not supported|not found|ENOENT|unknown command|unrecognized subcommand|ENOSYS/i.test(detail)) return 'unsupported';
  return 'adapter-error';
}

function productionAdapter(staticModels, list) {
  return {
    staticModels,
    async listModels(context) {
      try {
        const raw = await list(context);
        if (raw?.ok === false || raw?.degraded || raw?.error) {
          return { ok: false, reason: probeFailureReason(raw) };
        }
        const models = (normalizeDispatchModelList(raw) || [])
          .filter((id) => /^[a-z0-9][a-z0-9._-]{0,127}$/i.test(id))
          .slice(0, DISPATCH_MODEL_CATALOG_CACHE_LIMIT);
        if (!models.length) return { ok: false, reason: 'unsupported' };
        return { models, endpointVersion: raw?.endpointVersion || raw?.version || '' };
      } catch (error) {
        return { ok: false, reason: probeFailureReason(error) };
      }
    },
  };
}

// Only invoked on demand. No inference, session creation or configuration writes.
export function createProductionModelAdapters({ agyDriver, agyBin } = {}) {
  return {
    agy: productionAdapter(['gemini-4-hydrogen-low', 'gemini-4-hydrogen-medium', 'gemini-4-neon-medium'], async (ctx) => {
      if (typeof agyDriver?.listModels === 'function') return agyDriver.listModels(ctx);
      const { listAgyModels } = await import('./model-router.mjs');
      return listAgyModels({ ...ctx, agyBin });
    }),
  };
}

// A stored endpoint override takes precedence over a generic default. Neither
// a missing value nor a preset's default can mask an explicit saved selection.
export function resolveSavedDispatchModel({ model, target = 'agy', settings, defaultModel = 'inherit' } = {}) {
  if (typeof model === 'string' && model.trim()) return resolveDispatchModelSelection(model);
  for (const name of [target + 'Model', 'defaultModel']) {
    for (const doc of [settings?.overrides, settings?.presetOverrides, settings]) {
      const value = doc?.['modelScene.' + name] ?? doc?.modelScene?.[name];
      if (typeof value === 'string' && value.trim()) return resolveDispatchModelSelection(value);
    }
  }
  return resolveDispatchModelSelection(defaultModel);
}

function isDispatchCatalogCache(value) {
  return Boolean(value) && typeof value.get === 'function' && typeof value.set === 'function';
}

function extractDispatchModelList(input) {
  if (typeof input === 'string') {
    return input
      .split(/[\r\n,]+/)
      .map((entry) => entry.trim())
      .filter(Boolean);
  }
  if (Array.isArray(input)) return input;
  if (input && typeof input === 'object') {
    for (const key of ['models', 'availableModels', 'catalog', 'items', 'data']) {
      if (Array.isArray(input[key])) return input[key];
    }
  }
  return null;
}

function normalizeDispatchModelId(raw) {
  let value = raw;
  if (value && typeof value === 'object') {
    value =
      value.id ??
      value.model ??
      value.modelId ??
      value.value ??
      value.name ??
      value.displayName ??
      value.label ??
      '';
  }
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed) return '';
  const converted = /[\s()]/.test(trimmed) ? displayNameToCliModelId(trimmed) : trimmed;
  const id = converted.trim().toLowerCase();
  if (!id) return '';
  if (id === DISPATCH_MODEL_INHERIT || id === DISPATCH_MODEL_AUTO) return '';
  if (!/^[a-z0-9][a-z0-9._:@/+~-]*$/i.test(id)) return '';
  return id;
}

function normalizeDispatchModelList(input) {
  const list = extractDispatchModelList(input);
  if (list === null) return null;
  const models = [];
  const seen = new Set();
  for (const item of list) {
    const id = normalizeDispatchModelId(item);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    models.push(id);
  }
  return models;
}

function resolveDispatchAdapterInvoker(adapter) {
  if (typeof adapter === 'function') return (context) => adapter(context);
  if (Array.isArray(adapter)) return () => adapter;
  if (adapter && typeof adapter === 'object') {
    for (const method of ['listModels', 'probe', 'list', 'read', 'getModels']) {
      if (typeof adapter[method] === 'function') return (context) => adapter[method](context);
    }
    if (Array.isArray(adapter.models)) return () => adapter.models;
  }
  return null;
}

function parseDispatchProbeResult(raw) {
  if (raw === null || raw === undefined) return { ok: false, reason: 'invalid-adapter-result' };
  const isRecord = typeof raw === 'object' && !Array.isArray(raw);
  const list = extractDispatchModelList(raw);
  if (list === null) {
    if (isRecord && (raw.ok === false || raw.degraded === true || raw.error)) {
      return {
        ok: false,
        reason: String(raw.fallbackReason || raw.reason || raw.error || 'adapter-unavailable'),
      };
    }
    return { ok: false, reason: 'invalid-adapter-result' };
  }
  const models = normalizeDispatchModelList(list) || [];
  let degraded = false;
  let fallbackReason = '';
  let endpointVersion = '';
  if (isRecord) {
    endpointVersion = String(raw.endpointVersion ?? raw.version ?? '').trim();
    if (raw.degraded === true) {
      degraded = true;
      fallbackReason = String(raw.fallbackReason || raw.reason || 'adapter-degraded');
    } else if (raw.ok === false) {
      degraded = true;
      fallbackReason = String(raw.fallbackReason || raw.reason || 'adapter-unavailable');
    } else if (raw.error) {
      degraded = true;
      fallbackReason = String(raw.fallbackReason || raw.reason || raw.error || 'adapter-error');
    }
  }
  return { ok: true, models, endpointVersion, degraded, fallbackReason };
}

function awaitWithDispatchTimeout(work, timeoutMs, controller) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      try {
        controller?.abort?.();
      } catch {
        // abort 失败不影响超时回退
      }
      const error = new Error('dispatch model probe timed out');
      error.code = DISPATCH_PROBE_TIMEOUT_CODE;
      reject(error);
    }, timeoutMs);
  });
  return Promise.race([Promise.resolve(work), timeout]).finally(() => clearTimeout(timer));
}

function setDispatchCatalogEntry(store, cacheKey, entry) {
  if (
    typeof store.delete === 'function' &&
    typeof store.keys === 'function' &&
    Number.isFinite(store.size) &&
    store.size >= DISPATCH_MODEL_CATALOG_CACHE_LIMIT &&
    !store.has(cacheKey)
  ) {
    const oldest = store.keys().next().value;
    if (oldest !== undefined) store.delete(oldest);
  }
  store.set(cacheKey, entry);
}

function buildDispatchProbeResult({
  target,
  source,
  route,
  endpointVersion,
  cacheKey,
  dynamicModels,
  staticModels,
  degraded,
  fallbackReason,
  cacheHit,
  probedAt,
  ttlMs,
  detectedEndpointVersion,
}) {
  const models = [];
  const seen = new Set();
  const push = (raw) => {
    const id = normalizeDispatchModelId(raw);
    if (!id || seen.has(id)) return;
    seen.add(id);
    models.push(id);
  };
  for (const id of DISPATCH_MODEL_FIXED_HEAD) {
    if (seen.has(id)) continue;
    seen.add(id);
    models.push(id);
  }

  const dynamic = [];
  for (const id of normalizeDispatchModelList(dynamicModels) || []) {
    if (!dynamic.includes(id)) dynamic.push(id);
    push(id);
  }

  const staticList = [];
  for (const id of normalizeDispatchModelList(staticModels) || []) {
    if (!staticList.includes(id)) staticList.push(id);
    push(id);
  }

  const options = models.map((value) => {
    if (value === DISPATCH_MODEL_INHERIT) return { ...DISPATCH_MODEL_HEAD_OPTIONS[0] };
    if (value === DISPATCH_MODEL_AUTO) return { ...DISPATCH_MODEL_HEAD_OPTIONS[1] };
    return { value, label: value, kind: 'model' };
  });

  return {
    target,
    source,
    route,
    endpointVersion,
    cacheKey,
    models,
    options,
    dynamicModels: dynamic,
    staticModels: staticList,
    degraded: degraded === true,
    fallbackReason: degraded === true ? String(fallbackReason || 'probe-failed') : '',
    cacheHit: cacheHit === true,
    status: cacheHit ? 'cache-hit' : degraded ? fallbackReason : 'live',
    probedAt,
    ttlMs,
    expiresAt: probedAt + ttlMs,
    ...(detectedEndpointVersion ? { detectedEndpointVersion: String(detectedEndpointVersion) } : {}),
  };
}

/**
 * 按需探测外派模型目录。
 *
 * 调用本身即为“按需”信号：模块 import 期间不会触发任何探测；适配器只在调用此函数、
 * 且缓存未命中（或显式 `refresh: true` / `forceRefresh: true`）时被调用。适配器应只读
 * 本地配置或目标端只读元数据；本函数不会调用任何 LLM、子进程或网络。
 *
 * @param {object} [options]
 * @param {'agy'} [options.target='agy'] 目标端；双端仓仅支持 agy
 * @param {'dsh'} [options.source='dsh'] 请求来源端；双端仓仅支持 dsh（即 `dsh->agy`）
 * @param {string} [options.endpointVersion=''] 目标端版本；缓存键为 `${target}:${version || 'default'}`
 * @param {Record<string, Function|object|string[]>} [options.adapters] 只读适配器，按 target 索引
 * @param {Function|object|string[]} [options.adapter] 单适配器快捷方式（adapters[target] 优先）
 * @param {string[]} [options.staticModels] 已有静态目录，动态探测失败时兜底
 * @param {number} [options.ttlMs=300000] 缓存 TTL（毫秒）
 * @param {boolean} [options.refresh=false] 显式刷新（等价于 forceRefresh）
 * @param {boolean} [options.forceRefresh=false] 绕过缓存强制重新探测
 * @param {number} [options.timeoutMs=12000] 适配器超时（毫秒）
 * @param {number} [options.now=Date.now()] 可注入时钟（测试用）
 * @param {Map} [options.cache] 可注入缓存（默认使用模块级缓存）
 * @returns {Promise<{
 *   target: string, source: string, route: string, endpointVersion: string, cacheKey: string,
 *   models: string[], options: Array<{value:string,label:string,kind:string}>,
 *   dynamicModels: string[], staticModels: string[], degraded: boolean, fallbackReason: string,
 *   cacheHit: boolean, probedAt: number, ttlMs: number, expiresAt: number
 * }>}
 */
export async function probeDispatchModelCatalog(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const target = String(opts.target ?? 'agy').trim().toLowerCase() || 'agy';
  const source = String(opts.source ?? 'dsh').trim().toLowerCase() || 'dsh';
  const route = `${source}->${target}`;
  const rawVersion = opts.endpointVersion ?? opts.version ?? '';
  const endpointVersion = rawVersion === null || rawVersion === undefined ? '' : String(rawVersion).trim();
  const cacheKey = `${target}:${endpointVersion || 'default'}`;
  const nowValue = Number(opts.now);
  const now = Number.isFinite(nowValue) ? nowValue : Date.now();
  const rawTtl = Number(opts.ttlMs);
  const ttlMs = Number.isFinite(rawTtl) && rawTtl >= 0 ? rawTtl : DEFAULT_DISPATCH_MODEL_CATALOG_TTL_MS;
  const rawTimeout = Number(opts.timeoutMs);
  const timeoutMs =
    Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : DEFAULT_DISPATCH_MODEL_PROBE_TIMEOUT_MS;
  const forceRefresh = opts.forceRefresh === true || opts.refresh === true || opts.force === true;
  const staticModels = normalizeDispatchModelList(opts.staticModels ?? opts.adapters?.[target]?.staticModels) || [];
  const base = {
    target,
    source,
    route,
    endpointVersion,
    cacheKey,
    dynamicModels: [],
    staticModels,
    degraded: true,
    fallbackReason: 'probe-failed',
    cacheHit: false,
    probedAt: now,
    ttlMs,
  };
  const degrade = (fallbackReason, extra = {}) =>
    buildDispatchProbeResult({ ...base, ...extra, degraded: true, fallbackReason, cacheHit: false });

  if (!DISPATCH_MODEL_ROUTES.includes(route)) {
    return degrade('unsupported-route');
  }

  const store = isDispatchCatalogCache(opts.cache) ? opts.cache : dispatchModelCatalogCache;
  let flights = dispatchFlights.get(store);
  if (!flights) dispatchFlights.set(store, (flights = new Map()));
  const pending = flights.get(cacheKey);
  if (!forceRefresh && pending) {
    const shared = await pending;
    return buildDispatchProbeResult({
      ...shared, target, source, route, staticModels, ttlMs,
    });
  }
  if (!forceRefresh && ttlMs > 0) {
    const cached = store.get(cacheKey);
    if (
      cached &&
      Array.isArray(cached.models) &&
      Number.isFinite(cached.probedAt) &&
      now - cached.probedAt >= 0 &&
      now - cached.probedAt < ttlMs
    ) {
      return buildDispatchProbeResult({
        ...base,
        dynamicModels: cached.models,
        degraded: false,
        fallbackReason: '',
        cacheHit: true,
        probedAt: cached.probedAt,
        detectedEndpointVersion: cached.detectedEndpointVersion || '',
      });
    }
  }

  let adapter;
  if (
    opts.adapters &&
    typeof opts.adapters === 'object' &&
    Object.prototype.hasOwnProperty.call(opts.adapters, target)
  ) {
    adapter = opts.adapters[target];
  } else if (opts.adapter !== undefined) {
    adapter = opts.adapter;
  }
  const invoker = resolveDispatchAdapterInvoker(adapter);
  if (!invoker) {
    return degrade('adapter-unavailable');
  }

  const generation = runProbe();
  flights.set(cacheKey, generation);
  try {
    return await generation;
  } finally {
    if (flights.get(cacheKey) === generation) flights.delete(cacheKey);
  }

  async function runProbe() {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const context = {
      timeoutMs,
      target,
      source,
      route,
      endpointVersion,
      cacheKey,
      reason: forceRefresh ? 'refresh' : 'on-demand',
      signal: controller ? controller.signal : undefined,
    };

    let rawResult;
    try {
      rawResult = await awaitWithDispatchTimeout(
        Promise.resolve().then(() => invoker(context)),
        timeoutMs,
        controller,
      );
    } catch (error) {
      return degrade(error && error.code === DISPATCH_PROBE_TIMEOUT_CODE ? 'timeout' : 'adapter-error');
    }

    const parsed = parseDispatchProbeResult(rawResult);
    if (!parsed.ok) {
      return degrade(parsed.reason);
    }
    if (parsed.degraded) {
      return degrade(parsed.fallbackReason, {
        dynamicModels: parsed.models,
        detectedEndpointVersion: parsed.endpointVersion,
      });
    }

    const entry = {
      models: parsed.models.slice(),
      probedAt: now,
      endpointVersion,
      detectedEndpointVersion: parsed.endpointVersion || '',
      ttlMs,
    };
    if (flights.get(cacheKey) === generation) setDispatchCatalogEntry(store, cacheKey, entry);

    return buildDispatchProbeResult({
      ...base,
      dynamicModels: parsed.models,
      degraded: false,
      cacheHit: false,
      detectedEndpointVersion: entry.detectedEndpointVersion,
    });
  }
}

/**
 * 解析一次外派请求最终使用的模型语义：
 * - 缺省 / null / 空串 / `inherit` → 不传模型参数，跟随目标端当前配置；
 * - `auto` → 显式沿用现有自动路由（兼容旧配置）；
 * - 其他具体型号 → 原样显式指定。
 *
 * 本函数不读取、不覆盖 DSH 自身模型配置。
 */
export function resolveDispatchModelSelection(model) {
  const requested = model === undefined || model === null ? '' : String(model).trim();
  const normalized = requested.toLowerCase();
  if (requested === '' || normalized === DISPATCH_MODEL_INHERIT) {
    return { mode: 'inherit', requested, model: '', passModel: false };
  }
  if (normalized === DISPATCH_MODEL_AUTO) {
    return { mode: 'auto', requested, model: DISPATCH_MODEL_AUTO, passModel: true };
  }
  return { mode: 'explicit', requested, model: requested, passModel: true };
}

export function createDispatchModelCatalogCache() {
  return new Map();
}

export function clearDispatchModelCatalogCache(cache) {
  const store = isDispatchCatalogCache(cache) ? cache : dispatchModelCatalogCache;
  dispatchFlights.get(store)?.clear();
  if (typeof store.clear === 'function') store.clear();
}

export const resetDispatchModelCatalogCache = clearDispatchModelCatalogCache;

export function invalidateDispatchModelCatalogCache(target, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const store = isDispatchCatalogCache(opts.cache) ? opts.cache : dispatchModelCatalogCache;
  const version =
    opts.endpointVersion === undefined || opts.endpointVersion === null
      ? ''
      : String(opts.endpointVersion).trim();
  const key = `${String(target ?? '').trim().toLowerCase()}:${version || 'default'}`;
  dispatchFlights.get(store)?.delete(key);
  return typeof store.delete === 'function' ? store.delete(key) : false;
}

export function getDispatchModelCatalogCacheSize(cache) {
  const store = isDispatchCatalogCache(cache) ? cache : dispatchModelCatalogCache;
  return Number.isFinite(store.size) ? store.size : 0;
}
