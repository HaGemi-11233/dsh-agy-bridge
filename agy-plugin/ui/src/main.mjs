import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

const app = new App({ name: 'CLI 会话 (DSH)', version: '0.2.2' }, {});

// Keep in sync with agy-plugin/bin/lib/cli-sessions.mjs CLI_MODEL_OPTIONS.
// Inlined on purpose: the MCP App bundle must not import server-side files.
const DEFAULT_MODEL_OPTIONS = [
  { value: '', label: '默认: auto (按复杂度自动选单模型并锁定)' },
  { value: 'cheap', label: 'cheap (Hydrogen-Low · 极简快答)' },
  { value: 'light', label: 'light (Hydrogen-Medium · 常规执行)' },
  { value: 'daily', label: 'daily (Neon-Medium · 复杂任务)' },
  { value: 'audit', label: 'audit (Carbon-Medium · 规划与审计)' },
  { value: 'flagship', label: 'flagship (Neon-High · 重型旗舰)' },
];

const state = {
  sessions: [],
  selectedSession: null,
  selectedId: '',
  query: '',
  bridgeOnline: false,
  warmSessionIds: [],
  loadingList: false,
  loadingDetail: false,
  sending: false,
  creatingNew: false,
  narrowView: 'list', // 'list' | 'detail'
  quotes: [], // [{ id, label, markdown, resourceUri, resourceName, description }]
  caps: {},
  toastText: '',
  draftPrompt: '',
  selectedModel: '',
  modelOptions: DEFAULT_MODEL_OPTIONS,
  quota: null, // { fiveHourPct, fiveHourResetAt, sevenDayPct, sevenDayResetAt, stale }
  stats: null, // 近 24h 经济性摘要：{ summary, stats: { agyRun, tokens, delegation } }
};

let toastTimer = null;
let skeletonMounted = false;
let composerSignature = '';
let detailSessionKey = '';
let detailLive = false;
let detailScrollTop = 0;
let detailExpanded = [];

// Show a transient message by touching ONLY #toast-slot.
// Never call render() here: a whole-page repaint would wipe the draft / scroll.
function showToast(msg) {
  state.toastText = msg;
  renderToast();
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    state.toastText = '';
    renderToast();
  }, 2600);
}

const QUOTA_WARN_FIVE_PCT = 35;
const QUOTA_WARN_WEEK_PCT = 20;
/** 危急档：低于该值无论 5h/7d 都用红色，提示「随时可能被限流」。 */
const QUOTA_CRITICAL_PCT = 15;

/**
 * 把配额重置时间压成简洁倒计时（`2h15m` / `3d4h`）。
 *
 * 上游 `resetText` 有两种形态：ISO 时间戳（真实 `agy -p /usage` 输出）与
 * 已人读的短文本（`3h` / `4d`，旧快照/测试夹具）。两种都要能吃：
 * ISO 才计算差值；解析不了且不像 `Nh/Nd/NhNm` 的一律返回空串——
 * 宁可少显一个倒计时，也不要把 `2026-12-08T09:57:51Z` 这种长串硬塞进顶栏。
 */
function fmtQuotaCountdown(resetAt, now = Date.now()) {
  const text = String(resetAt || '').trim();
  if (!text) return '';
  const ms = Date.parse(text);
  if (Number.isFinite(ms)) {
    const remain = ms - now;
    if (remain <= 0) return ''; // 已过期：不显示负数倒计时
    const totalMin = Math.floor(remain / 60_000);
    const days = Math.floor(totalMin / 1440);
    const hours = Math.floor((totalMin % 1440) / 60);
    const minutes = totalMin % 60;
    if (days > 0) return `${days}d${hours}h`;
    if (hours > 0) return `${hours}h${minutes}m`;
    return `${Math.max(1, minutes)}m`;
  }
  // 上游已经是 `3h` / `4d` / `2h15m` 这种短文本时原样复用；长文本视为不可读，不乱显。
  return /^[0-9]{1,3}[dhm]([0-9]{1,3}[hm])?$/i.test(text) ? text.toLowerCase() : '';
}

/** 三档水位：ok（主题绿）→ warn（琥珀）→ crit（红）。阈值与降档判定同源。 */
function quotaLevelOf(pct, warnPct) {
  if (!Number.isFinite(Number(pct))) return 'unknown';
  const value = Number(pct);
  if (value < QUOTA_CRITICAL_PCT) return 'crit';
  if (value < warnPct) return 'warn';
  return 'ok';
}

/** 单池进度条：标签 + 平滑条 + 百分比 + 紧凑重置倒计时。 */
function quotaBarHtml({ label, pct, warnPct, resetAt, title }) {
  const available = Number.isFinite(Number(pct));
  const value = available ? Math.max(0, Math.min(100, Number(pct))) : 0;
  const level = quotaLevelOf(pct, warnPct);
  const countdown = fmtQuotaCountdown(resetAt);
  return `<span class="quota" title="${escHtml(title)}">
        <span class="quota-label">${label}</span>
        <span class="quota-track"><span class="quota-fill ${level}" style="width:${value}%"></span></span>
        <span class="quota-pct ${level}">${available ? `${Math.round(value)}%` : '—'}</span>${
          countdown ? `<span class="quota-reset">${escHtml(countdown)}</span>` : ''
        }
      </span>`;
}

let pollTimer = null;
let statsFetchedAt = 0;
const STATS_TTL_MS = 60_000;

async function refreshQuota() {
  if (!state.caps?.serverTools) return;
  void refreshStats();
  try {
    const res = await app.callServerTool({ name: 'cli_app_usage', arguments: {} });
    const sc = res?.structuredContent;
    if (sc && typeof sc === 'object') {
      state.quota = sc;
      renderTopbar();
    }
  } catch {
    /* 配额读取失败不打断面板 */
  }
}

/**
 * 近 24h 经济性胶囊（续接率 / 缓存命中率 / 失败率）。
 * 只拿聚合数字，桥侧 `summarizeBridgeAudit` 不返回任何对话原文。
 * 60s TTL：避免跟着 2s 轮询去反复读审计文件。
 */
async function refreshStats() {
  if (!state.caps?.serverTools) return;
  if (Date.now() - statsFetchedAt < STATS_TTL_MS) return;
  statsFetchedAt = Date.now();
  try {
    const res = await app.callServerTool({ name: 'cli_app_stats', arguments: { window: '24h' } });
    const sc = res?.structuredContent;
    if (sc && typeof sc === 'object') {
      state.stats = sc;
      renderTopbar();
    }
  } catch {
    /* 经济性读取失败不打断面板 */
  }
}

function hasRunningSession() {
  if (state.selectedSession?.running) return true;
  return Array.isArray(state.sessions) && state.sessions.some((item) => item && item.running);
}

// 只在存在运行中会话时轮询；空闲/页面隐藏时立即停表，避免后台空转。
function updatePolling() {
  const shouldPoll = hasRunningSession() && !document.hidden;
  if (shouldPoll && !pollTimer) {
    pollTimer = setInterval(() => {
      void pollTick();
    }, 2000);
  } else if (!shouldPoll && pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

async function pollTick() {
  if (document.hidden || !hasRunningSession()) {
    updatePolling();
    return;
  }
  await refreshQuota();
  await refreshList();
  if (state.selectedId) await openSession(state.selectedId);
  updatePolling();
}

function modelOptionsSignature(options) {
  return (Array.isArray(options) ? options : [])
    .map((o) => `${o?.value ?? ''}\u0001${o?.label ?? ''}`)
    .join('\u0002');
}

// Adopt the authoritative model list coming from server structuredContent.
function adoptModelOptions(options) {
  if (!Array.isArray(options) || options.length === 0) return false;
  const clean = options
    .filter((o) => o && typeof o === 'object')
    .map((o) => ({ value: String(o.value ?? ''), label: String(o.label ?? o.value ?? '') }));
  if (clean.length === 0) return false;
  if (modelOptionsSignature(clean) === modelOptionsSignature(state.modelOptions)) return false;
  state.modelOptions = clean;
  if (!clean.some((o) => o.value === state.selectedModel)) state.selectedModel = '';
  composerSignature = ''; // force Composer rebuild on next render
  return true;
}

function escHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatTime(iso) {
  if (!iso) return '';
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    const hh = String(d.getHours()).padStart(2, '0');
    const mi = String(d.getMinutes()).padStart(2, '0');
    return `${mm}-${dd} ${hh}:${mi}`;
  } catch {
    return String(iso);
  }
}

function canQuoteContext() {
  return Boolean(state.caps?.updateModelContext);
}

function canSendHostMessage() {
  return Boolean(state.caps?.message);
}

async function syncHostQuotes() {
  if (!canQuoteContext()) return;
  if (state.quotes.length === 0) {
    await app.updateModelContext({ content: [] });
    return;
  }
  const combinedText = state.quotes.map((q) => q.markdown).join('\n\n---\n\n');
  const seen = new Set();
  const resourceLinks = [];
  for (const q of state.quotes) {
    if (q.resourceUri && !seen.has(q.resourceUri)) {
      seen.add(q.resourceUri);
      resourceLinks.push({
        type: 'resource_link',
        uri: q.resourceUri,
        name: q.resourceName || q.resourceUri,
        mimeType: 'text/markdown',
        description: q.description || 'Antigravity CLI 会话完整记录',
      });
    }
  }
  await app.updateModelContext({
    content: [{ type: 'text', text: combinedText }, ...resourceLinks],
  });
}

async function addQuote(quoteItem) {
  const idx = state.quotes.findIndex((q) => q.id === quoteItem.id);
  if (idx >= 0) {
    state.quotes[idx] = quoteItem;
  } else {
    state.quotes.push(quoteItem);
  }

  if (canQuoteContext()) {
    try {
      await syncHostQuotes();
      showToast('已挂载 @[Quote] 到当前对话上下文（下次发消息自动携带）');
    } catch (e) {
      showToast(`挂载失败: ${e?.message || e}`);
    }
  } else {
    try {
      await navigator.clipboard.writeText(quoteItem.markdown);
      showToast('当前为全局独立视图，已复制 @[Quote] 引用文本到剪贴板');
    } catch {
      showToast('已加入下方引用槽，可点击“引用并新建桌面对话”');
    }
  }
  render();
}

async function removeQuote(id) {
  state.quotes = state.quotes.filter((q) => q.id !== id);
  if (canQuoteContext()) {
    await syncHostQuotes().catch(() => {});
  }
  render();
}

async function clearQuotes() {
  state.quotes = [];
  if (canQuoteContext()) {
    await syncHostQuotes().catch(() => {});
    showToast('已清空挂载的 CLI 引用');
  }
  render();
}

async function sendQuotedMessage(newConversation = false) {
  if (!canSendHostMessage() || state.quotes.length === 0) return;
  const combined = state.quotes.map((q) => q.markdown).join('\n\n---\n\n');
  const promptText = newConversation
    ? `请结合以下引用的 Antigravity CLI 会话内容继续处理：\n\n${combined}`
    : canQuoteContext()
      ? '请结合我刚引用的 @[Quote] CLI 会话上下文回答或继续处理。'
      : `请结合以下引用的 Antigravity CLI 会话内容继续处理：\n\n${combined}`;
  try {
    const req = {
      role: 'user',
      content: [{ type: 'text', text: promptText }],
      ...(newConversation
        ? { _meta: { 'com.google.antigravity/message': { target: 'new' } } }
        : {}),
    };
    const res = await app.sendMessage(req);
    if (res?.isError) {
      showToast('宿主拒绝发送消息');
    } else {
      showToast(newConversation ? '已携带引用新建桌面 GUI 对话' : '已将引用发送到当前对话');
    }
  } catch (e) {
    showToast(`发送失败: ${e?.message || e}`);
  }
}

async function refreshList() {
  if (!state.caps?.serverTools) return;
  state.loadingList = true;
  render();
  try {
    const res = await app.callServerTool({
      name: 'cli_app_list',
      arguments: { query: state.query, limit: 40 },
    });
    const sc = res?.structuredContent;
    if (sc) {
      state.sessions = sc.sessions || [];
      state.bridgeOnline = Boolean(sc.bridgeOnline);
      state.warmSessionIds = sc.warmSessionIds || [];
      adoptModelOptions(sc.modelOptions);
    }
  } catch (e) {
    showToast(`刷新列表失败: ${e?.message || e}`);
  } finally {
    state.loadingList = false;
    render();
    updatePolling();
  }
}

async function openSession(conversationId) {
  if (!conversationId) return;
  state.selectedId = conversationId;
  state.creatingNew = false;
  state.narrowView = 'detail';
  if (state.selectedSession?.conversationId === conversationId && !state.caps?.serverTools) {
    render();
    return;
  }
  if (!state.caps?.serverTools) {
    render();
    return;
  }
  state.loadingDetail = true;
  render();
  try {
    const res = await app.callServerTool({
      name: 'cli_app_get',
      arguments: { conversationId },
    });
    if (res?.structuredContent?.selectedSession) {
      state.selectedSession = res.structuredContent.selectedSession;
      state.bridgeOnline = Boolean(res.structuredContent.bridgeOnline);
    }
  } catch (e) {
    showToast(`读取会话失败: ${e?.message || e}`);
  } finally {
    state.loadingDetail = false;
    render();
    updatePolling();
  }
}

async function submitContinue(prompt, model) {
  const clean = String(prompt || '').trim();
  if (!clean) return;
  state.sending = true;
  render();
  try {
    const targetId = state.creatingNew ? '' : state.selectedId;
    const res = await app.callServerTool({
      name: 'cli_app_continue',
      arguments: {
        ...(targetId ? { conversationId: targetId } : {}),
        prompt: clean,
        ...(model ? { model } : {}),
      },
    });
    const sc = res?.structuredContent || {};
    if (sc.ok) {
      showToast('CLI 执行完成');
      state.creatingNew = false;
      // Only a successful submit clears the draft; failures must keep the user's text.
      state.draftPrompt = '';
      const liveInput = document.getElementById('continue-input');
      if (liveInput) liveInput.value = '';
      adoptModelOptions(sc.modelOptions);
      const cid = sc.conversationId || targetId;
      await refreshList();
      if (cid) await openSession(cid);
    } else {
      showToast(`执行失败: ${sc.error || '未知错误'}`);
    }
  } catch (e) {
    showToast(`调用失败: ${e?.message || e}`);
  } finally {
    state.sending = false;
    render();
  }
}

function quoteSessionSummary(sess) {
  if (!sess) return;
  const md =
    sess.quoteSummaryMarkdown ||
    `### @[Quote] CLI 会话: ${sess.title}\n- conversationId: \`${sess.conversationId}\`\n\n${sess.preview || ''}\n\n${sess.lastReplyPreview || ''}`;
  void addQuote({
    id: `sess:${sess.conversationId}`,
    label: `会话 ${sess.shortId || sess.conversationId.slice(0, 8)}`,
    markdown: md,
    resourceUri: sess.resourceUri || `cli-session://${sess.conversationId}`,
    resourceName: `CLI: ${sess.title || sess.conversationId.slice(0, 8)}`,
    description: `${sess.workspaceName || 'CLI'} · ${sess.model || ''}`.trim(),
  });
}

function quoteTurn(sess, turn) {
  const parts = [
    `### @[Quote] CLI 第 ${turn.index} 轮 (${sess.title || sess.shortId})`,
    `- **conversationId**: \`${sess.conversationId}\``,
    turn.userText ? `\n**提问**：\n${turn.userText.slice(0, 800)}` : null,
    turn.finalText ? `\n**AGY CLI 回复**：\n${turn.finalText.slice(0, 2000)}` : null,
  ].filter(Boolean);
  void addQuote({
    id: `turn:${sess.conversationId}:${turn.index}`,
    label: `${sess.shortId} · 第${turn.index}轮`,
    markdown: parts.join('\n'),
    resourceUri: sess.resourceUri || `cli-session://${sess.conversationId}`,
    resourceName: `CLI: ${sess.title || sess.shortId}`,
    description: `第 ${turn.index} 轮对话`,
  });
}

function renderQuoteTray() {
  if (state.quotes.length === 0) return '';
  const pills = state.quotes
    .map(
      (q) =>
        `<span class="quote-pill"><span>@${escHtml(q.label)}</span><button type="button" data-remove-quote="${escHtml(q.id)}" title="移除">×</button></span>`,
    )
    .join('');
  return `
    <div class="quote-tray">
      <div class="quote-tray-header">
        <span>${canQuoteContext() ? '📎 已挂载到当前对话上下文（下次发送自动携带）' : '📋 已选中的 CLI 引用'}</span>
        <div style="display:flex;gap:6px;">
          ${
            canSendHostMessage()
              ? `<button type="button" class="btn btn-sm btn-primary" id="btn-send-quote">${
                  canQuoteContext() ? '引用并提问' : '引用并新建桌面对话'
                }</button>`
              : ''
          }
          <button type="button" class="btn btn-sm" id="btn-clear-quotes">清空</button>
        </div>
      </div>
      <div class="quote-pills">${pills}</div>
    </div>
  `;
}

/**
 * P-07：会话通道来源徽章。桥端 `channels` 映射由 `agy_run` 审计折算而来（见 bridge-store），
 * 标签只表达「谁在跑、走哪个通道」，不带任何对话内容。
 */
function channelBadgeHtml(s) {
  const channel = s?.channel;
  const label = channel === 'acp' ? 'ACP' : channel === 'cli-bridge' ? 'CLI·桥' : channel === 'cli' ? 'CLI' : '';
  if (!label) return '';
  const title =
    channel === 'acp'
      ? 'DSH 工具调用走 ACP 后台（可跨回合续接）'
      : channel === 'cli-bridge'
        ? 'DSH 工具调用回落 CLI 短进程（无跨回合续接）'
        : 'AGY 面板自己发起的 CLI 会话';
  return `<span class="badge" title="${title}">${label}</span>`;
}

function downgradedBadgeHtml(s) {
  return s?.quotaDowngraded
    ? '<span class="badge warn" title="该会话运行时命中配额保护，Complex/Audit 已自动降档至 Medium">已降档</span>'
    : '';
}

function sessionCardHtml(s) {
  const active = s.conversationId === state.selectedId ? 'active' : '';
  return `
        <div class="session-card ${active}" data-open-id="${escHtml(s.conversationId)}">
          <div class="session-card-head">
            <div class="session-card-title">${escHtml(s.title)}</div>
            <button type="button" class="btn btn-sm" data-quote-card="${escHtml(s.conversationId)}" title="引用此 CLI 会话">@Quote</button>
          </div>
          <div class="session-card-meta">
            ${s.workspaceName ? `<span class="badge">${escHtml(s.workspaceName)}</span>` : ''}
            ${channelBadgeHtml(s)}
            ${downgradedBadgeHtml(s)}
            <span>${escHtml(s.shortId)}</span>
            <span>${s.turnCount || 0} 轮</span>
            <span>${formatTime(s.updatedAt)}</span>
          </div>
          ${s.lastReplyPreview ? `<div class="session-card-preview">${escHtml(s.lastReplyPreview)}</div>` : ''}
        </div>
      `;
}

function renderSidebar() {
  const slot = document.getElementById('sidebar-slot');
  if (!slot) return;
  if (!slot.querySelector('.session-list')) {
    slot.innerHTML = `
      <div class="search-bar">
        <input id="search-input" class="search-input" type="search" placeholder="搜索 CLI 会话 / 目录 / 模型..." />
        <button type="button" class="btn btn-sm" id="btn-refresh">刷新</button>
      </div>
      <div class="session-list"></div>
    `;
    bindSidebarEvents();
  }

  const search = document.getElementById('search-input');
  if (search && search.value !== state.query) search.value = state.query;
  const refresh = document.getElementById('btn-refresh');
  if (refresh) refresh.disabled = state.loadingList;

  const list = slot.querySelector('.session-list');
  if (!list) return;
  list.innerHTML =
    state.sessions.length > 0
      ? state.sessions.map(sessionCardHtml).join('')
      : '<div class="empty-state">暂无 CLI 会话记录<br/><small>点击右上角“+ 新建 CLI”或在 DSH 运行 agy_run</small></div>';
}

function bindSidebarEvents() {
  const search = document.getElementById('search-input');
  if (search) {
    search.addEventListener('input', (e) => {
      state.query = e.target.value;
    });
    search.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') void refreshList();
    });
  }
  document.getElementById('btn-refresh')?.addEventListener('click', () => void refreshList());

  const list = document.querySelector('#sidebar-slot .session-list');
  if (!list) return;
  // Delegated once on the stable list container; cards are rebuilt freely.
  list.addEventListener('click', (e) => {
    const quoteBtn = e.target.closest('[data-quote-card]');
    if (quoteBtn) {
      e.stopPropagation();
      const cid = quoteBtn.getAttribute('data-quote-card');
      const sess = state.sessions.find((s) => s.conversationId === cid);
      if (sess) quoteSessionSummary(sess);
      return;
    }
    const openEl = e.target.closest('[data-open-id]');
    if (openEl) void openSession(openEl.getAttribute('data-open-id'));
  });
}

function captureDetailState() {
  const scroll = document.getElementById('detail-scroll');
  if (!scroll) return;
  detailScrollTop = scroll.scrollTop;
  const open = [];
  scroll.querySelectorAll('details').forEach((d, i) => {
    if (d.open) open.push(i);
  });
  detailExpanded = open;
}

function restoreDetailState() {
  const scroll = document.getElementById('detail-scroll');
  if (!scroll) return;
  const openSet = new Set(detailExpanded);
  scroll.querySelectorAll('details').forEach((d, i) => {
    d.open = openSet.has(i);
  });
  scroll.scrollTop = detailScrollTop;
}

function renderDetail() {
  const headerSlot = document.getElementById('detail-header-slot');
  const scroll = document.getElementById('detail-scroll');
  const composerSlot = document.getElementById('composer-slot');
  if (!headerSlot || !scroll || !composerSlot) return;

  const sess = state.selectedSession;
  const key = state.creatingNew
    ? '__new__'
    : sess && sess.ok
      ? `sess:${sess.conversationId || state.selectedId}`
      : '__empty__';
  const sameSession = key === detailSessionKey && key !== '__empty__';

  if (sameSession && detailLive) captureDetailState();
  if (!sameSession) {
    detailScrollTop = 0;
    detailExpanded = [];
  }
  detailSessionKey = key;

  if (state.creatingNew) {
    headerSlot.innerHTML = `<div style="display:flex;align-items:center;gap:8px;">
            <button type="button" class="btn btn-sm back-btn" id="btn-back">← 列表</button>
            <strong>新建后台 CLI 会话</strong>
          </div>`;
    scroll.innerHTML = `<div class="empty-state">在下方输入任务，将通过 ${
      state.bridgeOnline ? 'DSH 桥（ACP 后台）' : '本地 agy CLI'
    } 启动新会话。</div>`;
    composerSlot.hidden = false;
    renderComposer(true);
  } else if (!sess || !sess.ok) {
    headerSlot.innerHTML = `<button type="button" class="btn btn-sm back-btn" id="btn-back">← 列表</button>
          <span>请选择一个 CLI 会话</span>`;
    scroll.innerHTML = `<div class="empty-state">${
      state.loadingDetail ? '正在加载会话轨迹...' : '从左侧选择一个 CLI 会话以查看详情并 @[Quote] 引用'
    }</div>`;
    composerSlot.hidden = true;
    composerSlot.innerHTML = '';
    composerSignature = '';
  } else {
    const u = sess.usage || {};
    const inp = Number(u.inputTokens || 0);
    const outp = Number(u.outputTokens || 0);
    const cr = Number(u.cacheReadTokens || 0);
    const hitPct = inp + cr > 0 ? `${((cr / (inp + cr)) * 100).toFixed(1)}%` : '—';
    const turns = Array.isArray(sess.turns) ? sess.turns : [];
    const lastElapsed = turns.length ? Number(turns[turns.length - 1]?.elapsedMs) : NaN;
    const usageLine = `<div class="session-card-meta" style="margin-top:2px;">
              <span>Token: in ${inp} / out ${outp} / cache ${cr}</span>
              <span>缓存命中 ${hitPct}</span>
              ${Number.isFinite(lastElapsed) ? `<span>本轮 ${(lastElapsed / 1000).toFixed(1)}s</span>` : ''}
            </div>`;
    headerSlot.innerHTML = `<div style="display:flex;align-items:center;gap:8px;min-width:0;flex:1;">
          <button type="button" class="btn btn-sm back-btn" id="btn-back">← 列表</button>
          <div style="min-width:0;">
            <div style="font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escHtml(sess.title)}</div>
            <div class="session-card-meta">
              ${sess.model ? `<span class="badge accent">${escHtml(sess.model)}</span>` : ''}
              ${channelBadgeHtml(sess)}
              ${downgradedBadgeHtml(sess)}
              ${sess.workspace ? `<span>${escHtml(sess.workspace)}</span>` : ''}
              <span>ID: ${escHtml(sess.shortId)}</span>
            </div>
            ${usageLine}
          </div>
        </div>
        <div style="display:flex;gap:6px;">
          <button type="button" class="btn btn-sm btn-primary" id="btn-quote-summary">
            ${canQuoteContext() ? '@[Quote] 引用摘要' : '复制 @[Quote]'}
          </button>
        </div>`;
    scroll.innerHTML = state.loadingDetail
      ? '<div class="empty-state">正在刷新会话...</div>'
      : buildTurnBlocks(sess);
    composerSlot.hidden = false;
    renderComposer(false);
  }

  detailLive = !state.loadingDetail;
  bindDetailHeaderEvents();
  if (sameSession) restoreDetailState();
  else scroll.scrollTop = 0;
}

function bindDetailHeaderEvents() {
  document.getElementById('btn-back')?.addEventListener('click', () => {
    state.narrowView = 'list';
    render();
  });
  document.getElementById('btn-quote-summary')?.addEventListener('click', () => {
    quoteSessionSummary(state.selectedSession);
  });

  const scroll = document.getElementById('detail-scroll');
  if (scroll && !scroll.dataset.bound) {
    scroll.dataset.bound = '1';
    // Delegated once on the stable scroll container.
    scroll.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-quote-turn]');
      if (!btn) return;
      const idx = Number(btn.getAttribute('data-quote-turn'));
      const turn = state.selectedSession?.turns?.find((t) => t.index === idx);
      if (turn && state.selectedSession) quoteTurn(state.selectedSession, turn);
    });
  }
}

function buildTurnBlocks(sess) {
  const turns = Array.isArray(sess.turns) ? sess.turns : [];
  const items = Array.isArray(sess.items) ? sess.items : [];
  if (items.length === 0) {
    return '<div class="empty-state">该会话暂无可见步骤</div>';
  }

  // Group items into turn buckets for clean per-turn @[Quote] buttons
  const buckets = [];
  let cur = null;
  for (const item of items) {
    if (item.kind === 'user' || !cur) {
      const matchedTurn =
        turns.find((t) => t.stepIndex === item.stepIndex) ||
        turns[buckets.length] || {
          index: buckets.length + 1,
          userText: item.kind === 'user' ? item.text : '',
          finalText: '',
        };
      cur = { turn: matchedTurn, items: [] };
      buckets.push(cur);
    }
    cur.items.push(item);
  }

  return buckets
    .map((b) => {
      const inner = b.items
        .map((it) => {
          if (it.kind === 'user') {
            return `<div class="msg-block msg-user">${escHtml(it.text)}</div>`;
          }
          if (it.kind === 'error') {
            return `<div class="msg-block msg-error">${escHtml(it.text)}</div>`;
          }
          if (it.kind === 'tool_output') {
            return `<details class="fold"><summary>📄 工具输出 (step ${it.stepIndex})</summary><pre>${escHtml(it.text)}</pre></details>`;
          }
          if (it.kind === 'assistant') {
            const blocks = [];
            if (it.thinking) {
              blocks.push(
                `<details class="fold"><summary>💭 Thinking</summary><pre>${escHtml(it.thinking)}</pre></details>`,
              );
            }
            if (Array.isArray(it.toolCalls) && it.toolCalls.length > 0) {
              const summary = it.toolCalls.map((t) => t.displayName).join(', ');
              const body = JSON.stringify(it.toolCalls, null, 2);
              blocks.push(
                `<details class="fold"><summary>🔧 调用工具: ${escHtml(summary)}</summary><pre>${escHtml(body)}</pre></details>`,
              );
            }
            if (it.text) {
              blocks.push(`<div class="msg-block msg-assistant">${escHtml(it.text)}</div>`);
            }
            return blocks.join('');
          }
          return '';
        })
        .join('');

      return `
        <div class="turn-card">
          <div class="turn-header">
            <span>第 ${b.turn.index} 轮 · ${formatTime(b.turn.createdAt)}</span>
            <button type="button" class="btn btn-sm" data-quote-turn="${b.turn.index}">+ @[Quote] 此轮</button>
          </div>
          ${inner}
        </div>
      `;
    })
    .join('');
}

function renderModelOptionTags() {
  const opts =
    Array.isArray(state.modelOptions) && state.modelOptions.length > 0
      ? state.modelOptions
      : DEFAULT_MODEL_OPTIONS;
  return opts
    .map((o) => `<option value="${escHtml(o.value)}">${escHtml(o.label)}</option>`)
    .join('');
}

function updateComposerState(isNew) {
  const input = document.getElementById('continue-input');
  if (input) input.disabled = state.sending;
  const sel = document.getElementById('model-select');
  if (sel) sel.disabled = state.sending;
  const btn = document.getElementById('btn-send-cli');
  if (btn) {
    btn.disabled = state.sending;
    btn.textContent = state.sending ? '执行中...' : isNew ? '启动新 CLI 会话' : '发送续接';
  }
}

function renderComposer(isNew) {
  const slot = document.getElementById('composer-slot');
  if (!slot) return;
  const signature = `${isNew ? 'new' : 'continue'}|${modelOptionsSignature(state.modelOptions)}`;

  // Rebuild ONLY when creatingNew flips, the model list changes, or on first mount.
  // Otherwise keep the live textarea so draft text / caret / selection survive.
  if (slot.querySelector('.composer') && composerSignature === signature) {
    updateComposerState(isNew);
    return;
  }

  slot.innerHTML = `
    <div class="composer">
      <textarea id="continue-input" placeholder="${
        isNew ? '输入新 CLI 任务（Ctrl+Enter 发送）...' : '在此 CLI 会话内继续发消息（Ctrl+Enter 发送）...'
      }"></textarea>
      <div class="composer-actions">
        <select id="model-select">${renderModelOptionTags()}</select>
        <button type="button" class="btn btn-primary" id="btn-send-cli"></button>
      </div>
    </div>
  `;
  composerSignature = signature;

  const input = slot.querySelector('#continue-input');
  const modelSel = slot.querySelector('#model-select');

  if (input) {
    input.value = state.draftPrompt;
    input.addEventListener('input', () => {
      state.draftPrompt = input.value;
    });
    input.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        void submitContinue(input.value, state.selectedModel);
      }
    });
  }

  if (modelSel) {
    const values = Array.from(modelSel.options).map((o) => o.value);
    if (!values.includes(state.selectedModel)) state.selectedModel = '';
    modelSel.value = state.selectedModel;
    modelSel.addEventListener('change', () => {
      state.selectedModel = modelSel.value;
    });
  }

  const sendBtn = slot.querySelector('#btn-send-cli');
  if (sendBtn) {
    sendBtn.addEventListener('click', () => {
      const liveInput = document.getElementById('continue-input');
      void submitContinue(liveInput?.value || state.draftPrompt, state.selectedModel);
    });
  }

  updateComposerState(isNew);
}

function mountSkeleton() {
  const root = document.getElementById('app');
  if (!root) return false;
  if (skeletonMounted && document.getElementById('sidebar-slot')) return true;

  root.innerHTML = `
    <div class="app-shell">
      <header class="topbar">
        <div class="topbar-title" id="topbar-title"></div>
        <div class="topbar-actions">
          <button type="button" class="btn btn-sm" id="btn-new-cli">+ 新建 CLI</button>
        </div>
      </header>
      <div id="quote-tray-slot"></div>
      <main class="main-split narrow-list" id="main-split">
        <aside class="sidebar-pane" id="sidebar-slot"></aside>
        <section class="detail-pane" id="detail-pane">
          <div class="detail-header" id="detail-header-slot"></div>
          <div class="detail-scroll" id="detail-scroll"></div>
          <div id="composer-slot" style="flex-shrink:0"></div>
        </section>
      </main>
    </div>
    <div id="toast-slot"></div>
  `;

  skeletonMounted = true;
  composerSignature = '';
  detailSessionKey = '';
  detailLive = false;
  bindShellEvents();
  return true;
}

function bindShellEvents() {
  document.getElementById('btn-new-cli')?.addEventListener('click', () => {
    state.creatingNew = true;
    state.narrowView = 'detail';
    render();
  });
}

function renderTopbar() {
  const el = document.getElementById('topbar-title');
  if (!el) return;
  const q = state.quota;
  const fiveWarn = q && Number.isFinite(q.fiveHourPct) && q.fiveHourPct < QUOTA_WARN_FIVE_PCT;
  const weekWarn = q && Number.isFinite(q.sevenDayPct) && q.sevenDayPct < QUOTA_WARN_WEEK_PCT;
  // P-02：桥端 `buildQuotaView` 已给出同源判定；保留本地阈值兜底（旧版桥没有 downgradeActive 字段）。
  const downgrade = Boolean(q && (q.downgradeActive || fiveWarn || weekWarn));
  const quotaBars = q
    ? `<span class="quota-pair">
        ${quotaBarHtml({
          label: '5h',
          pct: q.fiveHourPct,
          warnPct: QUOTA_WARN_FIVE_PCT,
          resetAt: q.fiveHourResetAt,
          title: '5 小时滚动窗口剩余额度',
        })}
        ${quotaBarHtml({
          label: '7d',
          pct: q.sevenDayPct,
          warnPct: QUOTA_WARN_WEEK_PCT,
          resetAt: q.sevenDayResetAt,
          title: '7 天周额度剩余',
        })}
      </span>${
        downgrade
          ? ' <span class="badge warn" title="5h < 35% 或 7d < 20% 时，Complex/Audit 自动降档至 Medium 保额度">⚠ 配额保护降档已启用</span>'
          : ''
      }${
        q.stale
          ? ' <span class="badge" title="最近一次配额探测未成功，顶栏显示的是缓存快照">配额快照过期</span>'
          : ''
      }`
    : '<span class="badge">配额 —</span>';
  const s = state.stats;
  const statsBadge = s && s.stats
    ? (() => {
        const run = s.stats.agyRun || {};
        const tok = s.stats.tokens || {};
        const pct = (value) => `${Math.round((Number(value) || 0) * 100)}%`;
        const failing = Number(run.failureRate) >= 0.3;
        return `<span class="badge ${failing ? 'accent' : ''}" title="近 24h 桥接经济性（仅聚合数字，不含对话原文）">24h 续接 ${pct(
          run.resumeRate,
        )} · 缓存 ${pct(tok.cacheHitRate)} · 失败 ${pct(run.failureRate)}</span>`;
      })()
    : '';
  el.innerHTML = `
    <span class="status-dot ${state.bridgeOnline ? 'online' : ''}" title="${
      state.bridgeOnline ? 'DSH 桥在线（ACP 后台 + 按需 CLI）' : '独立本地模式（DSH 未运行）'
    }"></span>
    <span>CLI 会话 (DSH)</span>
    <span class="badge badge-sessions">${state.sessions.length} 个会话</span>
    ${quotaBars}
    ${statsBadge}
  `;
}

function renderQuoteTraySlot() {
  const slot = document.getElementById('quote-tray-slot');
  if (!slot) return;
  slot.innerHTML = renderQuoteTray();
  document.getElementById('btn-clear-quotes')?.addEventListener('click', () => void clearQuotes());
  document.getElementById('btn-send-quote')?.addEventListener('click', () => {
    void sendQuotedMessage(!canQuoteContext());
  });
  slot.querySelectorAll('[data-remove-quote]').forEach((btn) => {
    btn.addEventListener('click', () => {
      void removeQuote(btn.getAttribute('data-remove-quote'));
    });
  });
}

function renderMainSplitClass() {
  const el = document.getElementById('main-split');
  if (!el) return;
  el.classList.toggle('narrow-detail', state.narrowView === 'detail');
  el.classList.toggle('narrow-list', state.narrowView !== 'detail');
}

function renderToast() {
  const slot = document.getElementById('toast-slot');
  if (!slot) return;
  slot.innerHTML = state.toastText ? `<div class="toast">${escHtml(state.toastText)}</div>` : '';
}

// Whole-page entry point kept for compatibility: mount the static skeleton once,
// then repaint the slots individually. No node inside the Composer / scroll area
// is destroyed unless its own slot decides so.
function render() {
  if (!mountSkeleton()) return;
  renderTopbar();
  renderQuoteTraySlot();
  renderMainSplitClass();
  renderSidebar();
  renderDetail();
  renderToast();
}

// Register handlers BEFORE connect()
app.ontoolinput = ({ arguments: args }) => {
  if (args?.conversationId) {
    state.selectedId = String(args.conversationId);
    state.narrowView = 'detail';
  }
  if (typeof args?.query === 'string') {
    state.query = args.query;
  }
  render();
};

app.ontoolresult = (result) => {
  const sc = result?.structuredContent;
  if (!sc) return;
  if (Array.isArray(sc.sessions)) state.sessions = sc.sessions;
  state.bridgeOnline = Boolean(sc.bridgeOnline);
  if (Array.isArray(sc.warmSessionIds)) state.warmSessionIds = sc.warmSessionIds;
  adoptModelOptions(sc.modelOptions);
  if (sc.selectedSession) {
    state.selectedSession = sc.selectedSession;
    state.selectedId = sc.selectedSession.conversationId || state.selectedId;
  } else if (!state.selectedId && state.sessions[0]) {
    state.selectedId = state.sessions[0].conversationId;
  }
  render();
};

app.onhostcontextchanged = (ctx) => {
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

render();

document.addEventListener('visibilitychange', () => updatePolling());

await app.connect();
state.caps = app.getHostCapabilities() || {};
const hostCtx = app.getHostContext();
if (hostCtx?.theme) applyDocumentTheme(hostCtx.theme);
if (hostCtx?.styles?.variables) applyHostStyleVariables(hostCtx.styles.variables);
render();
void refreshQuota();
