/**
 * DeepSeekFlash 小上下文语义路由器（零外部依赖，适配 DSH Host `ctx.llm`）。
 *
 * 设计约束：
 * 1. 免费/订阅优先：默认 `opencode-go/deepseek-v4.1-flash` → `ustc-llm/deepseek-flash`
 *    → `ustc-llm-borrow/deepseek-flash`；`deepseek-official` / `deepseek-account` 在默认
 *    deny 名单（`DEFAULT_DENY_PROVIDERS`）里，不会被优先使用。
 *    兜底默认关闭（`allowDefaultFallback` 默认 false）：DSH 里配置的默认 provider 可能按量
 *    计费，因此**只有显式传 `allowDefaultFallback: true`**（配置项
 *    `routerLlmAllowDefaultFallback`）时才允许探测 `llm.listProviders()` /
 *    `llm.getDefaultModel()` 并用 `pickFlashModelId()` 挑轻量模型；显式 `denyProviders`
 *    对首选、显式 routes 与兜底一律硬拦（优先于兜底开关）。
 * 2. 严格小上下文：任务文本截断在 <=1000 字符（头 750 + 尾 250），仅附文件数量与后缀摘要。
 * 3. 有界快判（默认 4500ms 超时）+ LRU 缓存（64 条 / 5 分钟 TTL，避免 `agy_route` -> `agy_run` 重复请求）。
 * 4. 任何异常、限流或坏 JSON 一律静默返回 `null`，由调用方无缝回退到确定性规则 `routeTask()`。
 * 5. 结果可观测：返回 `llmProvider` / `llmModel` / `llmFallback` / `llmSentData`
 *    （仅数据类别、标签与字符数，绝不回传任务原文）。
 */
export const DEFAULT_ROUTER_LLM_TIMEOUT_MS = 4500;
export const MAX_ROUTER_TASK_CHARS = 1000;
const ROUTER_CACHE_LIMIT = 64;
const ROUTER_CACHE_TTL_MS = 5 * 60 * 1000;

/**
 * 路由器候选 provider（按顺序尝试）：
 * 1. `opencode-go` —— 用户 2026-12-02 确认 OpenCode-Deepseek-Flash 换算基本免费，且响应比校内线快；
 * 2. `ustc-llm` / `ustc-llm-borrow` —— 校内免费额度，响应可能较慢，仅作后备。
 * `deepseek-official` / `deepseek-account` 按量计费，默认在 deny 名单里，需显式配置才用。
 */
export const DEFAULT_ROUTER_PROVIDERS = Object.freeze(['opencode-go', 'ustc-llm', 'ustc-llm-borrow']);

/** 默认拒付名单：除非显式传 routes，或配置里把 provider 从 deny 名单移除，否则一律不碰。 */
export const DEFAULT_DENY_PROVIDERS = Object.freeze(['deepseek-official', 'deepseek-account']);

/** @deprecated 兼容旧名，等价于 DEFAULT_ROUTER_PROVIDERS。 */
export const DEFAULT_FREE_FLASH_PROVIDERS = DEFAULT_ROUTER_PROVIDERS;

/** @deprecated 兼容旧名，用 DEFAULT_DENY_PROVIDERS 或配置 routerLlmDenyProviders 代替。 */
export const PAID_PROVIDER_DENYSET = new Set(DEFAULT_DENY_PROVIDERS);

export const DEFAULT_FLASH_ROUTES = Object.freeze([
  Object.freeze({ provider: 'opencode-go', model: 'deepseek-v4.1-flash' }),
  Object.freeze({ provider: 'ustc-llm', model: 'deepseek-flash' }),
  Object.freeze({ provider: 'ustc-llm-borrow', model: 'deepseek-flash' }),
]);

const VALID_TARGETS = new Set(['dsh', 'agy', 'merge']);
const VALID_COMPLEXITIES = new Set(['simple', 'medium', 'complex', 'audit']);
const VALID_CONFIDENCES = new Set(['high', 'medium', 'low']);

const ROUTER_SYSTEM_PROMPT = [
  '你是 DSH↔AGY 双边桥的任务分流路由器。只输出一个单行 JSON 对象，严禁输出 Markdown 代码块或任何额外解释。',
  'JSON 格式：{"target":"dsh|agy|merge","complexity":"simple|medium|complex|audit","confidence":"high|medium|low","steps":["dsh"],"reason":"≤30字理由"}',
  '分工准则（§8）：',
  '1. target="agy"（steps=["agy"]）：',
  '   - 图像生成/画图/配图/插画 -> complexity="medium"',
  '   - 艺术审美/视觉方向/配色/留白层次/排版质感/圆角阴影高级感/UI设计品控 -> complexity="complex"',
  '   - 跨模块架构评审/状态机死锁根因/复杂重构方案/高价值代码审查 -> complexity="complex"',
  '   - 安全合规审计/权限边界与凭据隔离审查 -> complexity="audit"',
  '2. target="dsh"：',
  '   - 网页打开/点击/DOM核对/浏览器截图/单纯识图看图 -> steps=["dsh"], complexity="medium"',
  '   - Shell命令/构建打包/npm test/日志检索/批量文件处理/日常单文件小改/简单概念解释 -> steps=["dsh"], complexity="simple"',
  '   - 联网搜索/抓取公开网页/查官方文档/读取页面资料（DSH 侧 Official-Deepseek 的 web-search/web-fetch 免费）-> steps=["dsh"], complexity="simple"',
  '   - 复合分步（需先在本地打开网页截图/采集日志证据/联网取证，再做艺术审美诊断或跨模块根因/合规审计）-> target="dsh", steps=["dsh","agy"], complexity="complex"（含合规审计则为"audit"），confidence="medium"',
  '3. target="merge"（steps=["merge"], complexity="simple"）：连续多次 dsh_ask/dsh_notify 逐条询问确认或高频细碎远程往返。',
].join('\n');

const decisionCache = new Map(); // key -> { at, value }
let discoveredRoutesCache = { at: 0, llmRef: null, routes: null };

function deepFreezePlain(value, seen = new Set()) {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return value;
  if (typeof value === 'function') return value;
  if (seen.has(value)) return value;
  const proto = Object.getPrototypeOf(value);
  if (!Array.isArray(value) && proto !== Object.prototype && proto !== null) return value;
  seen.add(value);
  for (const key of Reflect.ownKeys(value)) {
    try {
      deepFreezePlain(value[key], seen);
    } catch {
      /* ignore non-configurable accessors */
    }
  }
  return Object.freeze(value);
}

/** 裁剪任务输入为小上下文摘要，避免把大段文件/日志塞进路由判断。 */
export function buildRouterPromptPayload({ task = '', files = [], addDirs = [] } = {}) {
  const raw = String(task || '').trim();
  let snippet = raw;
  let truncated = false;
  if (raw.length > MAX_ROUTER_TASK_CHARS) {
    const head = raw.slice(0, 750).trimEnd();
    const tail = raw.slice(-250).trimStart();
    snippet = `${head}\n...[中间省略 ${raw.length - 1000} 字]...\n${tail}`;
    truncated = true;
  }
  const cleanFiles = Array.isArray(files)
    ? files.filter((f) => typeof f === 'string' && f.trim()).map((f) => f.trim())
    : [];
  const cleanDirs = Array.isArray(addDirs)
    ? addDirs.filter((d) => typeof d === 'string' && d.trim()).map((d) => d.trim())
    : [];
  const fileSample = cleanFiles.slice(0, 8).map((f) => f.split(/[\\/]/).pop() || f);
  return {
    snippet,
    truncated,
    totalTaskChars: raw.length,
    fileCount: cleanFiles.length,
    addDirCount: cleanDirs.length,
    promptText: JSON.stringify({
      task: snippet,
      totalChars: raw.length,
      fileCount: cleanFiles.length,
      filesSample: fileSample,
      addDirCount: cleanDirs.length,
    }),
  };
}

/** 路由器可能外发的数据类别（只描述类别与规模，绝不包含原文）。 */
const SENT_DATA_LABELS = Object.freeze({
  'task-text': '任务正文摘要（≤1000 字符，超出则头 750 + 尾 250）',
  'file-names': '文件名样本（至多 8 个 basename）',
  'file-count': '文件数量',
  'dir-count': '附加目录数量',
});

/**
 * 汇总「这次会把哪几类数据发给路由器模型」。
 * 返回值只含类别 id、中文标签、是否截断与字符数，调用方可直接展示而不泄露原文。
 */
export function describeRouterSentData(payload = {}) {
  const categories = [];
  if (Number(payload.totalTaskChars) > 0 || String(payload.snippet || '').trim()) {
    categories.push('task-text');
  }
  if (Number(payload.fileCount) > 0) categories.push('file-names', 'file-count');
  if (Number(payload.addDirCount) > 0) categories.push('dir-count');
  return {
    categories,
    labels: categories.map((id) => SENT_DATA_LABELS[id] || id),
    truncated: Boolean(payload.truncated),
    chars: typeof payload.promptText === 'string' ? payload.promptText.length : 0,
  };
}

/** 解析并校验 DeepSeekFlash 输出的 JSON 路由对象；不合法返回 null。 */
export function parseRouterLlmDecision(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return null;
  const stripped = text
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  const start = stripped.indexOf('{');
  const end = stripped.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let parsed;
  try {
    parsed = JSON.parse(stripped.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;

  const target = String(parsed.target || '').trim().toLowerCase();
  if (!VALID_TARGETS.has(target)) return null;

  const rawComp = String(parsed.complexity || '').trim().toLowerCase();
  const complexity = VALID_COMPLEXITIES.has(rawComp)
    ? rawComp
    : target === 'agy'
      ? 'medium'
      : 'simple';

  const rawConf = String(parsed.confidence || '').trim().toLowerCase();
  const confidence = VALID_CONFIDENCES.has(rawConf) ? rawConf : 'high';

  let steps = Array.isArray(parsed.steps)
    ? parsed.steps
        .map((s) => String(s || '').trim().toLowerCase())
        .filter((s) => VALID_TARGETS.has(s))
    : [];
  if (steps.length === 0) {
    steps = [target];
  }

  const reason = String(parsed.reason || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  return { target, complexity, confidence, steps, reason };
}

async function consumeLlmStreamText(stream) {
  let text = '';
  let blockText = '';
  for await (const chunk of stream) {
    if (!chunk || typeof chunk !== 'object') continue;
    if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
      text += chunk.text;
    } else if (chunk.type === 'block-end' && chunk.block?.type === 'text' && typeof chunk.block.text === 'string') {
      blockText = chunk.block.text;
    } else if (chunk.type === 'finish') {
      if (chunk.reason?.kind === 'error' || chunk.reason?.kind === 'aborted') {
        const msg = chunk.reason?.failure?.message || chunk.reason?.kind;
        throw new Error(`llm stream ${msg}`);
      }
    }
  }
  return text || blockText;
}

/** 在 provider 的模型清单里挑一个「轻量、非推理」的 flash 模型；挑不到返回 ''。 */
export function pickFlashModelId(ids, fallbackModel = '') {
  const list = (Array.isArray(ids) ? ids : []).map((id) => String(id || '').trim()).filter(Boolean);
  if (list.length === 0) return '';
  const preferred = String(fallbackModel || '').trim().toLowerCase();
  if (preferred) {
    const exact = list.find((id) => id.toLowerCase() === preferred);
    if (exact) return exact;
  }
  const flash = list.find((id) => /deepseek.*flash/i.test(id));
  if (flash) return flash;
  const chat = list.find((id) => /deepseek.*chat/i.test(id));
  if (chat) return chat;
  // 兜底：DeepSeek v4 家族里避开贵的 pro / 慢的 reasoner
  const v4 = list.find((id) => /deepseek.*v4/i.test(id) && !/pro|reason/i.test(id));
  return v4 || '';
}

function normalizeProviderSet(list, fallback) {
  const source = Array.isArray(list) ? list : fallback;
  return new Set(
    (Array.isArray(source) ? source : [])
      .map((p) => String(p || '').trim().toLowerCase())
      .filter(Boolean),
  );
}

/**
 * 把 DSH `llm.listProviders()` 的多种返回形态统一成 provider 名称数组。
 * 兼容 `['ustc-llm']`、`[{ id }]`、`[{ name }]`、`{ provider: {...} }` 等写法。
 */
function normalizeProviderList(raw) {
  const out = [];
  const push = (candidate) => {
    if (typeof candidate === 'string') {
      const name = candidate.trim();
      if (name) out.push(name);
      return;
    }
    if (!candidate || typeof candidate !== 'object') return;
    const name = String(
      candidate.id
        ?? candidate.name
        ?? candidate.provider
        ?? candidate.providerId
        ?? candidate.slug
        ?? candidate.label
        ?? '',
    ).trim();
    if (name) out.push(name);
  };
  if (Array.isArray(raw)) {
    for (const item of raw) push(item);
    return out;
  }
  if (raw && typeof raw === 'object') {
    if (Array.isArray(raw.providers)) return normalizeProviderList(raw.providers);
    for (const [key, value] of Object.entries(raw)) {
      if (value && typeof value === 'object') push({ ...value, id: value.id ?? key });
      else push(key);
    }
  }
  return out;
}

/** 把 DSH `llm.getDefaultModel()` 的返回值（对象或模型 id）统一成 `{ provider, model }`。 */
function normalizeDefaultModel(raw) {
  if (typeof raw === 'string') {
    const model = raw.trim();
    return model ? { provider: '', model } : null;
  }
  if (!raw || typeof raw !== 'object') return null;
  const route = raw.route && typeof raw.route === 'object' ? raw.route : raw;
  const provider = String(route.provider ?? route.providerId ?? raw.provider ?? raw.providerId ?? '').trim();
  const model = String(
    route.model ?? route.modelId ?? route.id ?? raw.model ?? raw.modelId ?? raw.id ?? '',
  ).trim();
  if (!provider || !model) return null;
  return { provider, model };
}

/**
 * 普通用户低成本兜底：探测 DSH 当前已配置的 provider，并挑一个轻量模型。
 *
 * 仅在「免费首选全部不可用 + 调用方未显式配置 denyProviders」时启用；默认 deny 名单
 * 在这一步是软约束（用户自己 DSH 里配置的 provider 即视为用户选择），但仍用
 * `pickFlashModelId()` 避开 reasoner / pro 这类高价慢模型。
 * 结果不写入 `discoveredRoutesCache`，免费线路恢复后下一次调用即自动回归首选。
 *
 * @param {object|null} llm - DSH `ctx.llm` 服务。
 * @param {{ excludeProviders?: string[]|null }} [options] - 已经试过、需要排除的 provider。
 * @returns {Promise<Array<{provider:string,model:string,fallback:true}>>} 最多 2 条候选。
 */
async function probeDefaultRoutes(llm, { excludeProviders = null } = {}) {
  if (!llm || typeof llm !== 'object') return [];
  const exclude = normalizeProviderSet(excludeProviders, []);

  let defaultModel = null;
  try {
    if (typeof llm.getDefaultModel === 'function') {
      defaultModel = normalizeDefaultModel(await llm.getDefaultModel());
    }
  } catch {
    defaultModel = null;
  }

  let providers = [];
  try {
    if (typeof llm.listProviders === 'function') {
      providers = normalizeProviderList(await llm.listProviders());
    }
  } catch {
    providers = [];
  }
  if (providers.length === 0 && defaultModel?.provider) providers = [defaultModel.provider];
  if (providers.length === 0) return [];

  const routes = [];
  const seen = new Set();
  for (const rawProvider of providers) {
    const provider = String(rawProvider || '').trim();
    const key = provider.toLowerCase();
    if (!provider || seen.has(key) || exclude.has(key)) continue;
    seen.add(key);

    const preferred = defaultModel && defaultModel.provider.toLowerCase() === key ? defaultModel.model : '';
    let ids = [];
    try {
      if (typeof llm.listModels === 'function') {
        const models = await llm.listModels(provider);
        ids = (Array.isArray(models) ? models : [])
          .map((m) => String(m?.id || m || '').trim())
          .filter(Boolean);
      }
    } catch {
      ids = [];
    }
    if (ids.length === 0 && preferred) ids = [preferred];
    const picked = pickFlashModelId(ids, preferred);
    if (!picked) continue;
    routes.push({ provider, model: picked, fallback: true });
    if (routes.length >= 2) break;
  }

  if (
    routes.length === 0
    && defaultModel?.provider
    && defaultModel.model
    && !exclude.has(defaultModel.provider.toLowerCase())
  ) {
    routes.push({ provider: defaultModel.provider, model: defaultModel.model, fallback: true });
  }
  return routes.slice(0, 2);
}

export async function resolveFlashRoutes(
  llm,
  explicitRoutes = null,
  { providers = DEFAULT_ROUTER_PROVIDERS, denyProviders = null, allowDefaultFallback = false } = {},
) {
  const denyExplicit = denyProviders !== null && denyProviders !== undefined;
  const deny = normalizeProviderSet(denyProviders, DEFAULT_DENY_PROVIDERS);
  const fallbackEnabled = allowDefaultFallback === true;

  // 显式 routes 是调用方自选，但显式 denyProviders 仍是硬限制（永远优先）。
  if (Array.isArray(explicitRoutes) && explicitRoutes.length > 0) {
    const cleaned = explicitRoutes
      .filter((r) => r && typeof r.provider === 'string' && typeof r.model === 'string')
      .map((r) => ({ provider: r.provider.trim(), model: r.model.trim() }))
      .filter((r) => r.provider && r.model);
    if (cleaned.length > 0) {
      const allowed = denyExplicit
        ? cleaned.filter((r) => !deny.has(r.provider.toLowerCase()))
        : cleaned;
      return allowed.length > 0 ? allowed : [];
    }
  }

  const now = Date.now();
  if (
    discoveredRoutesCache.llmRef === llm &&
    discoveredRoutesCache.routes &&
    now - discoveredRoutesCache.at < ROUTER_CACHE_TTL_MS
  ) {
    return discoveredRoutesCache.routes;
  }

  const wanted = Array.isArray(providers) && providers.length > 0 ? providers : DEFAULT_ROUTER_PROVIDERS;
  const defaultModelByProvider = new Map(DEFAULT_FLASH_ROUTES.map((r) => [r.provider, r.model]));

  if (llm && typeof llm.listModels === 'function') {
    const found = [];
    for (const rawProvider of wanted) {
      const provider = String(rawProvider || '').trim();
      if (!provider || deny.has(provider.toLowerCase())) continue;
      try {
        const models = await llm.listModels(provider);
        if (Array.isArray(models)) {
          const ids = models.map((m) => String(m?.id || m || '').trim()).filter(Boolean);
          const picked = pickFlashModelId(ids, defaultModelByProvider.get(provider) || '');
          if (picked) found.push({ provider, model: picked });
        }
      } catch {
        /* provider unavailable, try next */
      }
    }
    if (found.length > 0) {
      discoveredRoutesCache = { at: now, llmRef: llm, routes: found };
      return found;
    }
  }

  // 免费首选全部不可用：默认**不**探测 DSH 自身已配置的 provider（可能按量计费）。
  // 只有显式 allowDefaultFallback === true，且调用方没有给显式 denyProviders 时才放开。
  if (fallbackEnabled && !denyExplicit) {
    const fallbackRoutes = await probeDefaultRoutes(llm, { excludeProviders: wanted });
    if (fallbackRoutes.length > 0) return fallbackRoutes;
  }

  // 探测不可用：退回静态默认值（仍受 deny 名单约束）
  return wanted
    .map((p) => {
      const provider = String(p || '').trim();
      const model = defaultModelByProvider.get(provider);
      if (!provider || !model || deny.has(provider.toLowerCase())) return null;
      return { provider, model };
    })
    .filter(Boolean);
}

function makeCacheKey({ snippet, fileCount, addDirCount }) {
  return `${fileCount}:${addDirCount}:${snippet}`;
}

function getCachedDecision(key, now = Date.now()) {
  const hit = decisionCache.get(key);
  if (!hit) return null;
  if (now - hit.at > ROUTER_CACHE_TTL_MS) {
    decisionCache.delete(key);
    return null;
  }
  decisionCache.delete(key);
  decisionCache.set(key, hit);
  return hit.value;
}

function setCachedDecision(key, value, now = Date.now()) {
  if (decisionCache.has(key)) decisionCache.delete(key);
  decisionCache.set(key, { at: now, value });
  while (decisionCache.size > ROUTER_CACHE_LIMIT) {
    const oldest = decisionCache.keys().next().value;
    if (oldest === undefined) break;
    decisionCache.delete(oldest);
  }
}

export function clearRouterLlmCache() {
  decisionCache.clear();
  discoveredRoutesCache = { at: 0, llmRef: null, routes: null };
}

/**
 * 使用 DeepSeekFlash 对任务摘要做一次小上下文语义分流。
 * 成功返回 `{ ...decision, llmRoute, llmProvider, llmModel, llmFallback, llmSentData }`；
 * 不可用/超时/解析失败一律返回 `null`。
 * 兜底探测默认关闭，只有 `allowDefaultFallback === true` 才允许碰 DSH 默认 provider。
 */
export async function classifyWithDeepSeekFlash({
  task = '',
  files = [],
  addDirs = [],
  llm = null,
  llmClassifier = null,
  routes = null,
  providers = DEFAULT_ROUTER_PROVIDERS,
  denyProviders = null,
  allowDefaultFallback = false,
  timeoutMs = DEFAULT_ROUTER_LLM_TIMEOUT_MS,
  useCache = true,
} = {}) {
  const trimmed = String(task || '').trim();
  if (!trimmed) return null;
  if (typeof llmClassifier !== 'function' && (!llm || typeof llm.stream !== 'function')) {
    return null;
  }

  const payload = buildRouterPromptPayload({ task: trimmed, files, addDirs });
  const sentData = describeRouterSentData(payload);
  // A cached answer must not outlive changes to provider or fallback consent.
  const cacheKey = makeCacheKey(payload) + JSON.stringify([routes, providers, denyProviders, allowDefaultFallback === true, typeof llmClassifier]);
  if (useCache) {
    const cached = getCachedDecision(cacheKey);
    if (cached) return { ...cached, cached: true };
  }

  if (typeof llmClassifier === 'function') {
    try {
      const raw = await llmClassifier({
        system: ROUTER_SYSTEM_PROMPT,
        promptText: payload.promptText,
        payload,
        timeoutMs,
      });
      const parsed =
        raw && typeof raw === 'object' && typeof raw.target === 'string'
          ? parseRouterLlmDecision(JSON.stringify(raw))
          : parseRouterLlmDecision(raw);
      if (!parsed) return null;
      const routeLabel = String(raw?.llmRoute || 'custom/deepseek-flash');
      const slash = routeLabel.indexOf('/');
      const out = {
        ...parsed,
        llmRoute: routeLabel,
        llmProvider: slash > 0 ? routeLabel.slice(0, slash) : 'custom',
        llmModel: slash > 0 ? routeLabel.slice(slash + 1) : routeLabel,
        llmFallback: false,
        llmSentData: sentData,
      };
      if (useCache) setCachedDecision(cacheKey, out);
      return out;
    } catch {
      return null;
    }
  }

  const candidateRoutes = await resolveFlashRoutes(llm, routes, {
    providers,
    denyProviders,
    allowDefaultFallback,
  });
  const boundedTimeout = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
    ? Math.min(15_000, Math.max(500, Math.trunc(Number(timeoutMs))))
    : DEFAULT_ROUTER_LLM_TIMEOUT_MS;

  const denyExplicit = denyProviders !== null && denyProviders !== undefined;
  const denySet = normalizeProviderSet(denyProviders, DEFAULT_DENY_PROVIDERS);
  const wantedSet = normalizeProviderSet(providers, DEFAULT_ROUTER_PROVIDERS);
  const fallbackEnabled = allowDefaultFallback === true;
  const attempted = new Set();
  const attemptedProviders = new Set();

  /** 试一条路由：`ok` 拿到决策、`error` 可换号、`protocol` 立即停、`skip` 跳过。 */
  const attemptRoute = async (route, { isFallback = false, enforceDeny = true } = {}) => {
    const provider = String(route?.provider || '').trim();
    const model = String(route?.model || '').trim();
    const key = `${provider.toLowerCase()}/${model.toLowerCase()}`;
    if (!provider || !model || attempted.has(key)) return { verdict: 'skip' };
    if (enforceDeny && denySet.has(provider.toLowerCase())) return { verdict: 'skip' };
    attempted.add(key);
    attemptedProviders.add(provider);
    const signal = AbortSignal.timeout(boundedTimeout);
    const reqOptions = deepFreezePlain({
      provider,
      model,
      system: ROUTER_SYSTEM_PROMPT,
      messages: [
        {
          role: 'user',
          content: [{ type: 'text', text: payload.promptText }],
        },
      ],
      temperature: 0,
      purpose: 'dsh-agy-router',
      signal,
    });
    try {
      const text = await consumeLlmStreamText(llm.stream(reqOptions));
      const parsed = parseRouterLlmDecision(text);
      if (!parsed) return { verdict: 'protocol' };
      return {
        verdict: 'ok',
        decision: {
          ...parsed,
          llmRoute: `${provider}/${model}`,
          llmProvider: provider,
          llmModel: model,
          llmFallback: Boolean(isFallback),
          llmSentData: sentData,
        },
      };
    } catch {
      // 超时 / 422 预算耗尽 / 429 限流 -> 尝试下一条候选号
      return { verdict: 'error' };
    }
  };

  for (const route of candidateRoutes) {
    const providerKey = String(route?.provider || '').trim().toLowerCase();
    const isFallbackRoute = route?.fallback === true || !wantedSet.has(providerKey);
    // 显式 denyProviders 对所有候选硬拦；默认 deny 名单只约束「自动探测的首选候选」，
    // 显式 routes 与显式放开的兜底 provider 视为调用方选择。
    const enforceDeny = denyExplicit || (!isFallbackRoute && !Array.isArray(routes));
    const outcome = await attemptRoute(route, { isFallback: isFallbackRoute, enforceDeny });
    if (outcome.verdict === 'ok') {
      const out = outcome.decision;
      if (useCache) setCachedDecision(cacheKey, out);
      return out;
    }
    // 模型返回了非预期文本（协议不匹配），不再换号重试以免浪费请求
    if (outcome.verdict === 'protocol') return null;
  }

  // 首选候选全部调用失败：只有显式 allowDefaultFallback === true 时才兜底一次
  // DSH 已配置的轻量模型（可能按量计费，故默认关闭）；显式 routes / 显式 deny 下不兜底。
  if (fallbackEnabled && !denyExplicit && !Array.isArray(routes)) {
    const fallbackRoutes = await probeDefaultRoutes(llm, {
      excludeProviders: [...attemptedProviders],
    });
    for (const route of fallbackRoutes) {
      const outcome = await attemptRoute(route, { isFallback: true, enforceDeny: false });
      if (outcome.verdict === 'ok') {
        const out = outcome.decision;
        if (useCache) setCachedDecision(cacheKey, out);
        return out;
      }
      if (outcome.verdict === 'protocol') return null;
    }
  }
  return null;
}
