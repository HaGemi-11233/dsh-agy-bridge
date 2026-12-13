/**
 * 外派路由（DSH ↔ AGY）与配额策略。
 *
 * 口径来源：桥接任务书 §8「分工建议（DSH / AGY）」+ 5 条路由原则，
 * 2026-12-02 用户拍板：配额阈值统一为 5h<35% / 7d<20%（方案 A 单阈值）。
 *
 * 本模块是纯函数、零 I/O：既供 `agy_route` 工具使用，也供 `agy_run` 在返回头部
 * 提示「按 §8 更适合本地 DSH」。改这里的规则时，必须同步 `docs/routing-rules.md`。
 */

import { classifyWithDeepSeekFlash } from './llm-router.mjs';

export const ROUTING_QUOTA_THRESHOLDS = Object.freeze({ fiveHour: 35, weekly: 20 });

export const ROUTE_TARGETS = Object.freeze(['dsh', 'agy', 'merge']);

/**
 * LLM 语义路由档位：
 * - `ambiguous`（默认）：只有确定性规则拿不准（confidence != high）时才问一次 LLM；
 * - `always`：无条件问（旧行为，调试用）；
 * - `off`：从不问，纯规则（等价旧 `useLlm:false`）。
 */
export const ROUTER_LLM_MODES = Object.freeze(['ambiguous', 'always', 'off']);

export function normalizeLlmMode(value) {
  const mode = String(value || '').trim().toLowerCase();
  return ROUTER_LLM_MODES.includes(mode) ? mode : 'ambiguous';
}

/**
 * `agy_run` 的 P1-2 短路判定：以下任一情况，路由器结果都不会影响本次执行，
 * 应直接走确定性规则（0 网络），避免白烧一次 LLM 请求：
 * - 续接已有 AGY 会话（模型已锁定，改档会打穿 Prompt Cache）；
 * - 调用方显式指定了 `complexity`（非 auto）；
 * - 调用方显式指定了 `model`。
 */
export function shouldSkipRouterLlm({ conversationId = '', complexity = '', model = '' } = {}) {
  const hasResume = Boolean(String(conversationId || '').trim());
  const rawComplexity = String(complexity || '').trim().toLowerCase();
  const hasComplexity = rawComplexity !== '' && rawComplexity !== 'auto';
  const hasModel = Boolean(String(model || '').trim());
  return hasResume || hasComplexity || hasModel;
}

const MODEL_BY_COMPLEXITY = Object.freeze({
  simple: 'gemini-4-hydrogen-low',
  medium: 'gemini-4-hydrogen-medium',
  complex: 'gemini-4-neon-medium',
  audit: 'gemini-4-carbon-medium',
});

const TIER_BY_COMPLEXITY = Object.freeze({
  simple: 'cheap',
  medium: 'light',
  complex: 'daily',
  audit: 'audit',
});

/** 按复杂度取 AGY 目标模型（供 `agy_run` 自动续接护栏比较「本次会不会换模型」）。 */
export function agyModelForComplexity(complexity) {
  return MODEL_BY_COMPLEXITY[String(complexity || '').trim().toLowerCase()] || '';
}

const LOW_QUOTA_MODEL = 'gemini-4-hydrogen-medium';
const CHEAP_MODEL = 'gemini-4-hydrogen-low';

/** §8：适合 DSH 本地完成的信号。 */
const DSH_MARKERS = [
  {
    id: 'browser',
    label: '浏览器/网页/页面',
    re: /浏览器|网页|页面|打开链接|点击|截图|browser|playwright|puppeteer|selenium|\bdom\b|html\s*页面/i,
    rule: '§8「浏览器内网页交互、页面核对、截图/看图」',
  },
  {
    id: 'image-read',
    label: '看图/读图',
    re: /看图|读图|识图|图片内容|查看图片|screenshot|screenshot\s*read/i,
    rule: '§8「截图/看图」',
  },
  {
    id: 'web-research',
    label: '联网检索/抓取网页',
    re: /联网|上网查|搜索资料|搜一下|网页检索|网页抓取|抓取网页|抓网页|web-?search|web-?fetch|查官方文档|官方文档|最新文档|查阅文档/i,
    rule: '§8「联网检索 / 网页抓取归 DSH」（Official-Deepseek 的 web-search / web-fetch 免费）',
  },
  {
    id: 'shell',
    label: 'Shell/构建/测试/日志/批量文件',
    re: /shell|bash|pwsh|powershell|\bcmd\b|构建|编译|打包|npm\s*(run\s*)?(test|build)|测试|单测|运行脚本|日志|\blog\b|grep|ripgrep|批量|归档|重命名|清理文件|目录/i,
    rule: '§8「高频 Shell、构建测试、批量文件、日志审计」',
  },
];

/** §8：适合外派 AGY 的信号。image-gen / art 优先级最高（L0）。 */
const AGY_MARKERS = [
  {
    id: 'image-gen',
    label: '图像生成',
    re: /生图|画一张|画个|生成图片|图片生成|出图|插画|配图|image\s*generation|generate\s+(an?\s+)?image|dall-?e|midjourney|stable\s*diffusion|qwen-image/i,
    complexity: 'medium',
    rule: '§8「图像生成」',
  },
  {
    id: 'art',
    label: '艺术审美/视觉方向/UI品控',
    re: /审美|艺术|视觉方向|风格判断|配色|美术|留白|排版|质感|视觉层次|高级感|UI\s*设计|UI\s*品控|视觉品控|圆角|字重|阴影层次|art\s*direction|aesthetic|design\s*polish|typography|visual\s*hierarchy/i,
    complexity: 'complex',
    rule: '§8「艺术审美/视觉方向判断（高阶模型把关）」',
  },
  {
    id: 'complex',
    label: '复杂架构/跨模块根因/高价值审查',
    re: /架构|跨模块|根因|疑难|高价值|代码审查|代码评审|重构|深度分析|方案设计|规划设计|architecture|cross-module|root\s*cause|code\s*review|refactor|design\s*review/i,
    complexity: 'complex',
    rule: '§8「复杂架构、跨模块根因、高价值代码审查」',
  },
  {
    id: 'audit',
    label: '审计/合规审查',
    re: /审计|合规检查|\baudit\b/i,
    complexity: 'audit',
    rule: '§8「高价值审查（audit 档）」',
  },
];

/** §8：多轮短步应合并成一次委派。 */
const MERGE_MARKERS = [
  {
    id: 'merge',
    label: '多轮短步/合并委派',
    re: /dsh_ask|dsh_notify|多轮短步|连续询问|多次询问|逐条确认|多条通知|轮询/i,
    rule: '§8「多轮短步 dsh_ask/dsh_notify → 合并委派」',
  },
];

function matchMarkers(markers, text) {
  const matched = [];
  for (const marker of markers) {
    if (marker.re.test(text)) matched.push(marker);
  }
  return matched;
}

function quotaPct(quota, bucket) {
  if (!quota || typeof quota !== 'object') return null;
  const gemini = quota.families?.gemini;
  const candidates = [gemini?.[bucket], quota.buckets?.[bucket]];
  for (const entry of candidates) {
    const value = entry?.remainingPct;
    if (Number.isFinite(value)) return value;
  }
  return null;
}

/** 统一的低配额判定（与 `model-router.selectModelForTask` 同口径；探测失败绝不误降档）。 */
export function evaluateQuota(quota) {
  if (!quota || typeof quota !== 'object' || quota.ok === false) {
    return { fiveHourPct: null, weeklyPct: null, low: false, quotaUnknown: true, reason: '' };
  }
  const fiveHourPct = quotaPct(quota, 'fiveHour');
  const weeklyPct = quotaPct(quota, 'weekly');
  const lowByFiveHour = Number.isFinite(fiveHourPct) && fiveHourPct < ROUTING_QUOTA_THRESHOLDS.fiveHour;
  const lowByWeekly = Number.isFinite(weeklyPct) && weeklyPct < ROUTING_QUOTA_THRESHOLDS.weekly;
  const hasNumericLegacy =
    typeof quota.lowestRemainingPct === 'number' && Number.isFinite(quota.lowestRemainingPct);
  const lowByLegacy =
    !Number.isFinite(fiveHourPct) &&
    !Number.isFinite(weeklyPct) &&
    hasNumericLegacy &&
    quota.lowestRemainingPct < ROUTING_QUOTA_THRESHOLDS.weekly;
  const quotaUnknown =
    !Number.isFinite(fiveHourPct) && !Number.isFinite(weeklyPct) && !hasNumericLegacy;
  const low = lowByFiveHour || lowByWeekly || lowByLegacy;
  return {
    fiveHourPct,
    weeklyPct,
    low,
    ...(quotaUnknown ? { quotaUnknown: true } : {}),
    reason: lowByFiveHour ? 'five-hour' : lowByWeekly ? 'weekly' : lowByLegacy ? 'lowest' : '',
  };
}

function pickAgyModel({ complexity, model, quotaState }) {
  const explicit = String(model || '').trim();
  if (explicit) {
    // 原则 5：显式 model 永不因配额降档。
    return { tier: null, model: explicit, downgraded: false, downgradeReason: '' };
  }
  const base = MODEL_BY_COMPLEXITY[complexity] || MODEL_BY_COMPLEXITY.medium;
  const tier = TIER_BY_COMPLEXITY[complexity] || 'light';
  if (!quotaState.low) {
    return { tier, model: base, downgraded: false, downgradeReason: '' };
  }
  if (complexity === 'simple') {
    return { tier: 'cheap', model: CHEAP_MODEL, downgraded: true, downgradeReason: quotaState.reason };
  }
  return {
    tier: 'light',
    model: LOW_QUOTA_MODEL,
    downgraded: true,
    downgradeReason: quotaState.reason,
  };
}

const EMPTY_SENT_DATA = Object.freeze({
  categories: Object.freeze([]),
  labels: Object.freeze([]),
  chars: 0,
  truncated: false,
});

/**
 * 路由器可观测信息：默认纯规则时 `enabled:false` 且 `sentData` 为空；
 * 只有真正调用模型分类时才带 provider / model / fallback 与外发数据类别。
 * 注意：这里只放类别与规模，任何情况下都不回传任务原文。
 */
function rulesRouterInfo(reason = 'rules-only') {
  return {
    enabled: false,
    source: 'rules',
    provider: '',
    model: '',
    fallback: false,
    sentData: EMPTY_SENT_DATA,
    reason,
  };
}

function llmRouterInfo(decision) {
  return {
    enabled: true,
    source: 'deepseek-flash',
    provider: decision.llmProvider || '',
    model: decision.llmModel || '',
    fallback: decision.llmFallback === true,
    sentData: decision.llmSentData || EMPTY_SENT_DATA,
    reason: decision.cached ? 'classified-cache' : 'classified',
  };
}

/**
 * 判定一个任务应该由 DSH 本地做、外派 AGY、还是合并委派。
 *
 * @param {object} options
 * @param {string} options.task 任务正文
 * @param {string[]} [options.files] 涉及文件
 * @param {string[]} [options.addDirs] 涉及目录
 * @param {'dsh'|'agy'|'merge'|''} [options.hint] 显式指定归属（覆盖自动判断）
 * @param {string} [options.model] 显式模型（传了则配额不降档）
 * @param {object|null} [options.quota] 配额快照（`getCachedAgyUsage()` 的返回值）
 */
export function routeTask({
  task = '',
  files = [],
  addDirs = [],
  hint = '',
  model = '',
  quota = null,
} = {}) {
  const text = String(task || '');
  const dshMatches = matchMarkers(DSH_MARKERS, text);
  const agyMatches = matchMarkers(AGY_MARKERS, text);
  const mergeMatches = matchMarkers(MERGE_MARKERS, text);
  const quotaState = evaluateQuota(quota);

  const dshKinds = dshMatches.map((m) => m.id);
  const agyKinds = agyMatches.map((m) => m.id);
  const artOrImage = agyKinds.includes('image-gen') || agyKinds.includes('art');
  const complexOrAudit = agyKinds.includes('complex') || agyKinds.includes('audit');
  const browserLike = dshKinds.includes('browser') || dshKinds.includes('image-read');
  const shellLike = dshKinds.includes('shell');
  const webResearchLike = dshKinds.includes('web-research');

  let target = 'dsh';
  let confidence = 'low';
  let complexity = null;
  let rule = '§8 原则 1「先问 DSH 能不能本地做」';
  let reason = '未命中 AGY 专属信号，按原则 1 默认本地；确需 Gemini 推理请显式 hint=agy';
  let steps = [];
  const normalizedHint = String(hint || '').trim().toLowerCase();

  if (ROUTE_TARGETS.includes(normalizedHint)) {
    target = normalizedHint;
    confidence = 'high';
    rule = '调用方显式 hint';
    reason = `显式指定归属=${normalizedHint}`;
    if (target === 'agy') {
      complexity = agyKinds.includes('audit')
        ? 'audit'
        : agyKinds.includes('complex') || agyKinds.includes('art')
          ? 'complex'
          : 'medium';
    }
    steps = [target];
  } else if (browserLike && artOrImage) {
    target = 'dsh';
    confidence = 'medium';
    complexity = agyKinds.includes('art') ? 'complex' : 'medium';
    rule = '§8 原则 2 + 「浏览器/截图归 DSH、艺术审美归 AGY」';
    reason = '页面/截图证据先在本地采集（DSH），再交给 AGY 做视觉审美或配图判断';
    steps = ['dsh', 'agy'];
  } else if (artOrImage) {
    target = 'agy';
    confidence = 'high';
    const marker = agyMatches.find((m) => m.id === 'art') || agyMatches.find((m) => m.id === 'image-gen');
    complexity = marker?.complexity || 'complex';
    rule = marker?.rule || '§8「图像生成 / 艺术审美」';
    reason = `命中 AGY 专属信号：${agyMatches.filter((m) => m.id === 'image-gen' || m.id === 'art').map((m) => m.label).join('、')}`;
    steps = ['agy'];
  } else if (browserLike && complexOrAudit) {
    target = 'dsh';
    confidence = 'medium';
    complexity = agyKinds.includes('audit') ? 'audit' : 'complex';
    rule = '§8 原则 2 + 「浏览器/看图归 DSH、推理归 AGY」';
    reason = '页面证据先在本地取（DSH），再把材料交给 AGY 做推理/审查';
    steps = ['dsh', 'agy'];
  } else if (webResearchLike && complexOrAudit) {
    target = 'dsh';
    confidence = 'medium';
    complexity = agyKinds.includes('audit') ? 'audit' : 'complex';
    rule = '§8 原则 2 + 「联网取证归 DSH、推理归 AGY」';
    reason = '公开资料先用免费的 web-search / web-fetch 取（DSH），再把材料交给 AGY 做推理/审查';
    steps = ['dsh', 'agy'];
  } else if (complexOrAudit) {
    target = 'agy';
    confidence = 'high';
    complexity = agyKinds.includes('audit') ? 'audit' : 'complex';
    const marker = agyMatches.find((m) => m.id === 'audit') || agyMatches.find((m) => m.id === 'complex');
    rule = marker?.rule || '§8「复杂架构 / 高价值审查」';
    reason = `命中 AGY 推理信号：${agyMatches.filter((m) => m.id === 'complex' || m.id === 'audit').map((m) => m.label).join('、')}`;
    steps = ['agy'];
  } else if (browserLike) {
    target = 'dsh';
    confidence = 'high';
    complexity = 'medium';
    const marker = dshMatches.find((m) => m.id === 'browser') || dshMatches.find((m) => m.id === 'image-read');
    rule = marker?.rule || '§8「浏览器/看图归 DSH」';
    reason = `命中 DSH 专属信号：${dshMatches.filter((m) => m.id === 'browser' || m.id === 'image-read').map((m) => m.label).join('、')}`;
    steps = ['dsh'];
  } else if (mergeMatches.length > 0) {
    target = 'merge';
    confidence = 'high';
    complexity = 'simple';
    rule = MERGE_MARKERS[0].rule;
    reason = '多轮短步适合合并成一次委派，减少 Stage 2 风控请求';
    steps = ['merge'];
  } else if (shellLike) {
    target = 'dsh';
    confidence = 'high';
    complexity = 'simple';
    rule = DSH_MARKERS.find((m) => m.id === 'shell')?.rule || '§8「高频 Shell/批量文件归 DSH」';
    reason = `命中 DSH 本地信号：${dshMatches.filter((m) => m.id === 'shell').map((m) => m.label).join('、')}`;
    steps = ['dsh'];
  } else if (webResearchLike) {
    target = 'dsh';
    confidence = 'high';
    complexity = 'simple';
    rule = DSH_MARKERS.find((m) => m.id === 'web-research')?.rule || '§8「联网检索归 DSH」';
    reason = `命中 DSH 本地信号：${dshMatches.filter((m) => m.id === 'web-research').map((m) => m.label).join('、')}（Official-Deepseek web-search/web-fetch 免费）`;
    steps = ['dsh'];
  } else {
    steps = ['dsh'];
  }

  const involvesAgy = target === 'agy' || steps.includes('agy');
  let tier = null;
  let modelId = null;
  let downgraded = false;
  let downgradeReason = '';
  if (involvesAgy) {
    const picked = pickAgyModel({ complexity: complexity || 'medium', model, quotaState });
    tier = picked.tier;
    modelId = picked.model;
    downgraded = picked.downgraded;
    downgradeReason = picked.downgradeReason;
  }

  return {
    ok: true,
    target,
    confidence,
    complexity,
    tier,
    model: modelId,
    engine: target === 'agy' ? 'acp' : null,
    downgraded,
    downgradeReason,
    rule,
    reason,
    steps,
    routerSource: 'rules',
    routerLlm: rulesRouterInfo('rules-only'),
    quota: quotaState,
    matches: {
      dsh: dshKinds,
      agy: agyKinds,
      merge: mergeMatches.map((m) => m.id),
    },
    files: Array.isArray(files) ? files.filter((f) => typeof f === 'string' && f.trim()).length : 0,
    addDirs: Array.isArray(addDirs) ? addDirs.filter((d) => typeof d === 'string' && d.trim()).length : 0,
  };
}

/**
 * 异步路由判定：默认**纯规则**（0 网络）；只有调用方显式 `useLlm: true`（生产路径由
 * `config.routerLlm === true` 门控）才尝试小上下文语义判断。
 * 配额降档与显式 model 豁免仍由确定性逻辑把关；LLM 不可用或超时静默回退 `routeTask()`。
 * 兜底探测默认关闭，只有显式 `llmAllowDefaultFallback: true` 才允许碰可能计费的默认 provider。
 */
export async function routeTaskAsync({
  task = '',
  files = [],
  addDirs = [],
  hint = '',
  model = '',
  quota = null,
  useLlm = false,
  llm = null,
  llmClassifier = null,
  llmRoutes = null,
  llmProviders = null,
  llmDenyProviders = null,
  llmAllowDefaultFallback = false,
  llmTimeoutMs,
  llmMode = 'ambiguous',
} = {}) {
  const base = routeTask({ task, files, addDirs, hint, model, quota });
  const normalizedHint = String(hint || '').trim().toLowerCase();
  const llmEnabled = useLlm === true;
  const effectiveLlmMode = llmEnabled ? normalizeLlmMode(llmMode) : 'off';

  // 默认纯规则：没有显式 useLlm:true（由 config.routerLlm === true 门控）就绝不发模型请求。
  if (!llmEnabled) return { ...base, routerLlm: rulesRouterInfo('llm-disabled') };
  // 调用方显式 hint 已定案，或档位 off：0 网络。
  if (ROUTE_TARGETS.includes(normalizedHint)) {
    return { ...base, routerLlm: rulesRouterInfo('explicit-hint') };
  }
  if (effectiveLlmMode === 'off') {
    return { ...base, routerLlm: rulesRouterInfo('mode-off') };
  }
  // 默认档（ambiguous）：确定性规则已经高置信度定案时不再花一次 LLM 请求，
  // 高置信度信号（shell/测试/浏览器/看图/联网/生图/审美/架构/审计）全部 0 网络直出。
  if (effectiveLlmMode === 'ambiguous' && base.confidence === 'high') {
    return { ...base, routerLlm: rulesRouterInfo('high-confidence-rules') };
  }
  const decision = await classifyWithDeepSeekFlash({
    task,
    files,
    addDirs,
    llm,
    llmClassifier,
    routes: llmRoutes,
    providers: llmProviders,
    denyProviders: llmDenyProviders,
    allowDefaultFallback: llmAllowDefaultFallback === true,
    timeoutMs: llmTimeoutMs,
  });
  if (!decision) return { ...base, routerLlm: rulesRouterInfo('llm-unavailable') };

  const target = decision.target;
  const steps = Array.isArray(decision.steps) && decision.steps.length > 0 ? decision.steps : [target];
  const involvesAgy = target === 'agy' || steps.includes('agy');
  const complexity = decision.complexity || base.complexity || (involvesAgy ? 'medium' : 'simple');

  let tier = null;
  let modelId = null;
  let downgraded = false;
  let downgradeReason = '';
  if (involvesAgy) {
    const picked = pickAgyModel({ complexity, model, quotaState: base.quota });
    tier = picked.tier;
    modelId = picked.model;
    downgraded = picked.downgraded;
    downgradeReason = picked.downgradeReason;
  }

  return {
    ...base,
    target,
    confidence: decision.confidence || 'high',
    complexity,
    tier,
    model: modelId,
    engine: target === 'agy' ? 'acp' : null,
    downgraded,
    downgradeReason,
    steps,
    rule: `DeepSeekFlash 小上下文语义路由 (${decision.llmRoute}) + §8 分工表`,
    reason: decision.reason || base.reason,
    routerSource: 'deepseek-flash',
    routerLlm: llmRouterInfo(decision),
    llmRoute: decision.llmRoute,
  };
}

function quotaLine(quota) {
  const five = Number.isFinite(quota?.fiveHourPct) ? `${quota.fiveHourPct}%` : '?';
  const weekly = Number.isFinite(quota?.weeklyPct) ? `${quota.weeklyPct}%` : '?';
  const state = quota?.low
    ? `低配额（${quota.reason || 'unknown'}）`
    : quota?.quotaUnknown
      ? '未知（未降档）'
      : '正常';
  return `5h=${five} / 7d=${weekly}（${state}）`;
}

const DSH_REMINDER = '优先本地做：零 24k 底座、零 Stage 2/3 风控税';
const AGY_REMINDER = '单会话 ≤15 轮，里程碑即回 DSH 总结';
const MERGE_REMINDER = '合并成一次 call_mcp_tool，可砍约 80% Stage 2 请求';

/** 把路由结果渲染成给人/模型看的中文建议。 */
export function formatRouteAdvice(route = {}) {
  const target = String(route.target || 'dsh').toUpperCase();
  const lines = [
    `[路由建议] 目标=${target}${route.confidence ? `（置信度=${route.confidence}）` : ''}${
      route.complexity ? ` · 复杂度=${route.complexity}` : ''
    }`,
  ];
  const showAgyModel =
    route.target === 'agy' || (Array.isArray(route.steps) && route.steps.includes('agy') && route.model);
  if (showAgyModel) {
    lines.push(`- 档位: ${route.tier || '—'} → ${route.model || '—'}（engine=${route.engine || 'acp'}）`);
    if (route.downgraded) {
      lines.push(`- 配额降档: 是（${route.downgradeReason || 'quota'} → ${route.model}），审计类结论请标注轻模型来源`);
    }
  }
  lines.push(`- 依据: ${route.rule || '—'}`);
  const router = route.routerLlm;
  if (router?.enabled) {
    const cats = Array.isArray(router.sentData?.categories) ? router.sentData.categories : [];
    const sent = cats.length > 0 ? cats.join(', ') : '无';
    const chars = Number(router.sentData?.chars) > 0 ? `，约 ${router.sentData.chars} 字符` : '';
    lines.push(
      `- 路由器: ${router.provider || '?'}/${router.model || '?'}（回退=${router.fallback ? '是' : '否'}；外发数据=${sent}${chars}）`,
    );
  } else {
    lines.push(`- 路由器: 纯规则，未调用模型、0 外发（${router?.reason || 'llm-disabled'}）`);
  }
  if (route.reason) lines.push(`- 判断: ${route.reason}`);
  if (Array.isArray(route.steps) && route.steps.length > 1) {
    lines.push(`- 分步: ${route.steps.map((s) => s.toUpperCase()).join(' → ')}`);
  }
  lines.push(`- 配额: ${quotaLine(route.quota)}`);
  const reminder =
    route.target === 'agy' ? AGY_REMINDER : route.target === 'merge' ? MERGE_REMINDER : DSH_REMINDER;
  lines.push(`- 提醒: ${reminder}`);
  if (showAgyModel && route.complexity === 'audit' && route.downgraded) {
    lines.push('- 质量提示: 低配额期 audit 已降为轻模型，不能当作 Carbon 级审计结论使用');
  }
  return lines.join('\n');
}

/**
 * `agy_run` 的软提示：只在「高置信度判定该本地做」时追加一行，不拦截调用。
 */
/**
 * `agy_run` 的结构化软提示：只在「高置信度判定该本地做」时返回对象，由调用方放进结构化 `data`。
 * 注意：这些信息的读者是 **DSH（工具调用方）**，不是 AGY；拼进正文只会污染 DSH 读到的结果文本。
 */
export function composeRoutingHint(route = {}) {
  if (!route || route.target !== 'dsh' || route.confidence !== 'high') return null;
  return { suggestedTarget: 'dsh', confidence: route.confidence, rule: route.rule || '' };
}
