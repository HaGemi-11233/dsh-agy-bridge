import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { BridgeStore } from '../dsh-plugin/lib/bridge-store.mjs';
import { RunStore } from '../dsh-plugin/lib/run-store.mjs';
import {
  createDshSession,
  matchUserQuestionTool,
  resolveColabTarget,
  resolveUserQuestionDebounceMs,
  resolveUserQuestionToolNames,
  startBridgeServer,
} from '../dsh-plugin/lib/bridge-server.mjs';
import { createBridgeLifecycle } from '../dsh-plugin/lib/bridge-lifecycle.mjs';
import { createProgressSink, progressSnapshot, updateProgress } from '../dsh-plugin/lib/host-progress.mjs';

// T31：v0.2.7 发布前两项核心改造的单测
//   1) 协议层提前收口 `ask_user_question` 静默挂起（waiting_for_user）
//   2) BridgeLab 工作区收拢 + 空闲复用 + 3h 自动归档 + 临时工作区零残留清理（方案 B）
//
// 纪律：整份文件纯 mock，绝不 spawn 任何进程；所有等待都用毫秒级配置，不依赖真实 3h/5min。

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function tmp(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** 极简 mock 宿主：running 与会话事件流都由测试显式驱动。 */
function makeHost(specs = {}) {
  const sessions = new Map();
  for (const [sessionId, spec] of Object.entries(specs)) {
    sessions.set(sessionId, {
      sessionId,
      running: spec?.running === true,
      events: Array.isArray(spec?.events) ? spec.events.map((e) => ({ ...e })) : [],
    });
  }
  const promptCalls = [];
  const createCalls = [];
  const ctx = {
    sessionController: {
      async list() {
        return {
          items: [...sessions.values()].map((s) => ({
            sessionId: s.sessionId,
            running: s.running,
            origin: 'user',
          })),
        };
      },
      async create(request) {
        createCalls.push(request);
        const sessionId = `sess-new-${createCalls.length}`;
        sessions.set(sessionId, { sessionId, running: false, events: [] });
        return { sessionId, agentPreset: 'cordis' };
      },
      async rename({ title }) {
        return { title, seq: 1 };
      },
      async prompt(request) {
        promptCalls.push(request);
        // 测试接缝：模拟「宿主收到 prompt 后立刻进入某个工具（如 ask_user_question）」。
        if (typeof api.onPrompt === 'function') api.onPrompt(request);
        return { accepted: true };
      },
    },
    sessionQuery: {
      async readSession(sessionId) {
        return { events: sessions.get(sessionId)?.events ?? [] };
      },
    },
    // T8 口径的权限 mock：让默认 workspace-write + ask 能通过回读校验（否则 prompt 会被拦）。
    agents: { get: (id) => ({ session: { id } }) },
    permissionPresets: {
      names: ['workspace-write'],
      set: () => true,
      current: () => 'workspace-write',
    },
    approval: { setPolicy: () => true },
  };
  const api = {
    ctx,
    sessions,
    promptCalls,
    createCalls,
    /** 测试接缝：prompt 投递瞬间的回调（用于模拟宿主立刻进入某个工具）。 */
    onPrompt: null,
    session: (id) => sessions.get(id),
    pushEvent(id, event) {
      sessions.get(id)?.events.push({ ...event });
    },
    /** 回合结束并产出一条 assistant 回复。 */
    stop(id, { seq = 9, text = 'done' } = {}) {
      const session = sessions.get(id);
      if (!session) return;
      session.running = false;
      session.events.push({
        seq,
        type: 'assistant/message',
        data: { message: { content: [{ type: 'text', text }] } },
        time: Date.now(),
      });
    },
  };
  return api;
}

/** 毫秒级单测口径：轮询/卡死下限全部调到 10ms 量级。 */
const FAST_CONFIG = { minStallTimeoutMs: 20, waitPollMs: 10, stallSeqPollMs: 10 };

async function withServer({ ctx, config = {}, store = null, tmpDir = null }, fn) {
  const dir = tmpDir || mkdtempSync(join(tmpdir(), 'dsh-t31-'));
  const ownsDir = !tmpDir;
  const bridgeStore = store || new BridgeStore();
  const srv = await startBridgeServer(ctx, bridgeStore, {
    host: '127.0.0.1',
    port: 0,
    discoveryFile: join(dir, 'bridge.json'),
    runsDir: join(dir, 'runs'),
    lifecycleFilePath: join(dir, 'lifecycle.json'),
    bridgeStateDir: join(dir, 'state'),
    allowedWorkspaces: [dir],
    ...config,
  });
  const base = `http://127.0.0.1:${srv.port}`;
  const headers = { 'x-bridge-secret': srv.secret, 'content-type': 'application/json' };
  try {
    await fn({ srv, store: bridgeStore, base, headers, dir });
  } finally {
    srv.server.closeAllConnections?.();
    await srv.close();
    if (ownsDir) rmSync(dir, { recursive: true, force: true });
  }
}

async function postJson(base, headers, path, body) {
  const res = await fetch(`${base}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

/** mock workspaceRegistry：只记录调用，不做任何真实文件系统操作。 */
function makeRegistry(initial = []) {
  const workspaces = initial.map((w) => ({
    ...w,
    sessionIds: Array.isArray(w.sessionIds) ? [...w.sessionIds] : [],
  }));
  const calls = { archive: [], delete: [], create: [] };
  const registry = {
    workspaces,
    calls,
    failArchive: false,
    list: () => workspaces,
    get: (id) => workspaces.find((w) => w.id === id) || null,
    async create(targetPath, title) {
      const ws = { id: `ws-auto-${workspaces.length + 1}`, path: targetPath, title: title || '', sessionIds: [] };
      workspaces.push(ws);
      calls.create.push([targetPath, title]);
      return ws;
    },
    async archiveSession(id) {
      calls.archive.push(id);
      if (registry.failArchive) throw new Error('session is still active');
    },
    async delete(id) {
      calls.delete.push(id);
      const idx = workspaces.findIndex((w) => w.id === id);
      if (idx >= 0) workspaces.splice(idx, 1);
    },
  };
  return registry;
}

function makeMockSessionController() {
  const calls = { create: [], rename: [], prompt: [] };
  return {
    calls,
    async create(request) {
      calls.create.push(request);
      return { sessionId: `sess-${calls.create.length}`, agentPreset: 'cordis' };
    },
    async rename({ sessionId, title }) {
      calls.rename.push({ sessionId, title });
      return { title, seq: 1 };
    },
    async prompt(request) {
      calls.prompt.push(request);
      return { accepted: true };
    },
  };
}

function makeMockStore() {
  const bindings = new Map();
  const audits = [];
  return {
    bindings,
    audits,
    noteSessionActivity() {},
    bindConversation(conversationId, sessionId) {
      bindings.set(conversationId, sessionId);
    },
    getBoundSession(conversationId) {
      return bindings.get(conversationId);
    },
    recordAudit(event) {
      audits.push(event);
    },
  };
}

const buildCtx = (services) => ({ get: (name) => services[name] });

// ═══════════════════════════════════════════════════════════════════════════════
// 1. host-progress：旧工具名不得残留
// ═══════════════════════════════════════════════════════════════════════════════

test('t31-1 host-progress：新工具调用缺名不沿用上一工具，退出工具阶段一律置空', () => {
  const session = { running: true, progress: { streamedChars: 0 } };

  updateProgress(session, 'running_tool', 'ask_user_question', 0);
  assert.equal(session.progress.activeToolName, 'ask_user_question');

  // 新工具调用但工具名缺失：旧实现会保留 ask_user_question，必须置空。
  updateProgress(session, 'running_tool', undefined, 0);
  assert.equal(session.progress.activeToolName, null);
  assert.equal(progressSnapshot(session).activeToolName, null);

  // streaming_tool_call 同样不继承上一个工具名。
  updateProgress(session, 'streaming_tool_call', 'ask_user_question', 0);
  updateProgress(session, 'streaming_tool_call', null, 0);
  assert.equal(session.progress.activeToolName, null);

  // 退出工具阶段：tool/result、step/start、任意非工具 phase。
  for (const phase of ['thinking', 'streaming_text', 'idle']) {
    updateProgress(session, 'running_tool', 'ask_user_question', 0);
    updateProgress(session, phase, undefined, 0);
    assert.equal(session.progress.activeToolName, null, `phase=${phase} 后不得残留工具名`);
  }
});

test('t31-2 progressSink：tool/call 缺名、tool/result、step/start 都不残留旧工具名', () => {
  const states = new Map([['s1', { running: true, progress: { streamedChars: 0 } }]]);
  const store = {
    progressTurn: () => Symbol(),
    noteProgress(id, phase, name, chars = null) {
      const state = states.get(id);
      if (state) updateProgress(state, phase, name, chars);
    },
  };
  const sink = createProgressSink(store);
  const activeToolName = () => states.get('s1').progress.activeToolName;

  sink.event('s1', 'tool/call', { name: 'ask_user_question' });
  assert.equal(activeToolName(), 'ask_user_question');

  sink.event('s1', 'tool/call', {});
  assert.equal(activeToolName(), null);

  sink.event('s1', 'tool/call', { name: 'ask_user_question' });
  sink.event('s1', 'tool/result', {});
  assert.equal(activeToolName(), null);

  sink.event('s1', 'tool/call', { name: 'ask_user_question' });
  sink.event('s1', 'step/start', {});
  assert.equal(activeToolName(), null);
});

// ═══════════════════════════════════════════════════════════════════════════════
// 2. 提问工具匹配与配置
// ═══════════════════════════════════════════════════════════════════════════════

test('t31-3 提问工具匹配：trim/大小写归一 + `:`/`.` 完整后缀；显式 [] 关闭检测', () => {
  const set = resolveUserQuestionToolNames({});
  assert.equal(set.has('ask_user_question'), true);
  assert.equal(matchUserQuestionTool('ASK_USER_QUESTION', set), 'ask_user_question');
  assert.equal(matchUserQuestionTool('  dsh:Ask_User_Question  ', set), 'dsh:ask_user_question');
  assert.equal(matchUserQuestionTool('tools.ask_user_question', set), 'tools.ask_user_question');
  // 非「完整后缀」一律不命中。
  assert.equal(matchUserQuestionTool('ask_user_question_extra', set), '');
  assert.equal(matchUserQuestionTool('askuserquestion', set), '');
  assert.equal(matchUserQuestionTool('', set), '');
  assert.equal(matchUserQuestionTool(null, set), '');

  // 显式空数组关闭检测。
  const off = resolveUserQuestionToolNames({ userQuestionToolNames: [] });
  assert.equal(off.size, 0);
  assert.equal(matchUserQuestionTool('ask_user_question', off), '');

  // 自定义集合也做归一。
  assert.deepEqual([...resolveUserQuestionToolNames({ userQuestionToolNames: [' Custom_Ask '] })], ['custom_ask']);

  // 防抖：默认 2000，允许 0（立即）与短值。
  assert.equal(resolveUserQuestionDebounceMs({}), 2000);
  assert.equal(resolveUserQuestionDebounceMs({ userQuestionDebounceMs: 0 }), 0);
  assert.equal(resolveUserQuestionDebounceMs({ userQuestionDebounceMs: 50 }), 50);
});

// ═══════════════════════════════════════════════════════════════════════════════
// 3. waiting_for_user：快照 / 防抖 / 不误触发 / 工具切换 / 续等
// ═══════════════════════════════════════════════════════════════════════════════

test('t31-4 快照模式：running + running_tool + ask_user_question → 立即 waiting_for_user', async () => {
  const host = makeHost({ 's-ask': { running: true } });
  const store = new BridgeStore();
  await withServer({ ctx: host.ctx, store }, async ({ base, headers }) => {
    store.noteSessionActivity('s-ask', true);
    store.noteProgress('s-ask', 'running_tool', 'ask_user_question');

    const { status, json } = await postJson(base, headers, '/bridge/wait-turn', {
      sessionId: 's-ask',
      timeoutSec: 0,
    });

    assert.equal(status, 200);
    assert.equal(json.ok, true);
    assert.equal(json.status, 'waiting_for_user');
    assert.equal(json.blockedOnUserQuestion, true);
    assert.equal(json.running, true);
    assert.equal(json.sessionRunning, true);
    assert.equal(json.timedOut, false);
    assert.equal(json.activeToolName, 'ask_user_question');
    assert.equal(json.warning?.code, 'DSH_WAITING_FOR_USER');
    assert.match(json.warning?.message || '', /ask_user_question/);
    assert.match(json.warning?.message || '', /dsh_cancel_turn/);
    assert.equal(json.sessionId, 's-ask');
    assert.equal(json.snapshotOnly, true);
    assert.equal(json.phase, 'running_tool');
    assert.ok(json._timing && typeof json._timing.traceId === 'string', '_timing 必须保留');
    assert.ok(Array.isArray(json.messages));
  });
});

test('t31-5 长等待：running_tool + 提问工具，50ms 防抖后提前收口（不等到 timeout）', async () => {
  const host = makeHost({ 's-ask': { running: true } });
  const store = new BridgeStore();
  await withServer(
    { ctx: host.ctx, store, config: { ...FAST_CONFIG, userQuestionDebounceMs: 50 } },
    async ({ base, headers }) => {
      store.noteSessionActivity('s-ask', true);
      store.noteProgress('s-ask', 'running_tool', 'ask_user_question');

      const startedAt = Date.now();
      const { json } = await postJson(base, headers, '/bridge/wait-turn', {
        sessionId: 's-ask',
        timeoutSec: 5,
        stallTimeoutSec: 0,
      });
      const tookMs = Date.now() - startedAt;

      assert.equal(json.status, 'waiting_for_user');
      assert.equal(json.blockedOnUserQuestion, true);
      assert.equal(json.activeToolName, 'ask_user_question');
      assert.equal(json.warning?.code, 'DSH_WAITING_FOR_USER');
      // compactUnsettled 默认开启：这三个字段绝不能被裁掉。
      assert.equal(json.running, true);
      assert.ok(tookMs < 2000, `应在防抖窗口后立即收口，实际 ${tookMs}ms`);
    },
  );
});

test('t31-6 streaming_tool_call 仅候选：不单独触发长等待收口', async () => {
  const host = makeHost({ 's-ask': { running: true } });
  const store = new BridgeStore();
  await withServer(
    { ctx: host.ctx, store, config: { ...FAST_CONFIG, userQuestionDebounceMs: 20 } },
    async ({ base, headers }) => {
      store.noteSessionActivity('s-ask', true);
      store.noteProgress('s-ask', 'streaming_tool_call', 'ask_user_question');

      const { json } = await postJson(base, headers, '/bridge/wait-turn', {
        sessionId: 's-ask',
        timeoutSec: 1,
        stallTimeoutSec: 0,
      });

      assert.equal(json.status, 'still_running');
      assert.notEqual(json.status, 'waiting_for_user');
      assert.notEqual(json.blockedOnUserQuestion, true);
    },
  );
});

test('t31-7 工具切换立即清除防抖：不再报 waiting_for_user', async () => {
  const host = makeHost({ 's-switch': { running: true } });
  const store = new BridgeStore();
  await withServer(
    { ctx: host.ctx, store, config: { ...FAST_CONFIG, userQuestionDebounceMs: 200 } },
    async ({ base, headers }) => {
      store.noteSessionActivity('s-switch', true);
      store.noteProgress('s-switch', 'running_tool', 'ask_user_question');

      const pending = postJson(base, headers, '/bridge/wait-turn', {
        sessionId: 's-switch',
        timeoutSec: 1,
        stallTimeoutSec: 0,
      });
      // 防抖窗口内切到别的工具：必须清零计时器。
      await sleep(40);
      store.noteProgress('s-switch', 'running_tool', 'other_tool');

      const { json } = await pending;
      assert.equal(json.status, 'still_running');
      assert.notEqual(json.blockedOnUserQuestion, true);
    },
  );
});

test('t31-8 用户回答后续等 completed；RunStore 保持 running 且游标不误推进', async () => {
  const host = makeHost({ 's-ask': { running: true } });
  const store = new BridgeStore();
  const dir = mkdtempSync(join(tmpdir(), 'dsh-t31-continue-'));
  try {
    const runsDir = join(dir, 'runs');
    // 预登记分块（等价于 create-session 已派发过）：collectResult 需要记录先存在。
    new RunStore({ runsDir }).beginChunk({
      runId: 'run_t31',
      chunkId: 'C1',
      sessionId: 's-ask',
      baselineSeq: 0,
    });

    await withServer(
      {
        ctx: host.ctx,
        store,
        tmpDir: dir,
        config: { ...FAST_CONFIG, userQuestionDebounceMs: 20 },
      },
      async ({ base, headers }) => {
        store.noteSessionActivity('s-ask', true);
        store.noteProgress('s-ask', 'running_tool', 'ask_user_question');

        const first = await postJson(base, headers, '/bridge/wait-turn', {
          sessionId: 's-ask',
          timeoutSec: 3,
          stallTimeoutSec: 0,
          runId: 'run_t31',
          chunkId: 'C1',
        });
        assert.equal(first.json.status, 'waiting_for_user');

        const chunk = new RunStore({ runsDir }).getChunk('run_t31', 'C1');
        assert.equal(chunk.workerState, 'running', 'waiting_for_user 必须保持 running');
        assert.equal(chunk.lastCollectedSeq, 0, '游标绝不能在等人回答时前移');

        // 用户回答 → 回合结束并产出回复。
        host.stop('s-ask', { seq: 7, text: '回答后继续完成了' });
        store.noteSessionActivity('s-ask', false);

        const second = await postJson(base, headers, '/bridge/wait-turn', {
          sessionId: 's-ask',
          timeoutSec: 2,
          sinceSeq: 0,
        });
        assert.equal(second.json.status, 'completed');
        assert.ok(second.json.messages.length >= 1);
        assert.match(second.json.messages.at(-1).text, /回答后继续完成了/);
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('t31-9 批量 all：单路 waiting_for_user 提前收口，summary 分类守恒且 unclassified 为 0', async () => {
  const host = makeHost({ 's-ask': { running: true }, 's-fast': { running: true } });
  const store = new BridgeStore();
  await withServer(
    { ctx: host.ctx, store, config: { ...FAST_CONFIG, userQuestionDebounceMs: 30 } },
    async ({ base, headers }) => {
      store.noteSessionActivity('s-ask', true);
      store.noteProgress('s-ask', 'running_tool', 'ask_user_question');
      store.noteSessionActivity('s-fast', true);
      setTimeout(() => {
        host.stop('s-fast', { seq: 3, text: '快速回复' });
        store.noteSessionActivity('s-fast', false);
      }, 100);

      const { json } = await postJson(base, headers, '/bridge/wait-batch', {
        mode: 'all',
        timeoutSec: 2,
        stallTimeoutSec: 0,
        maxConcurrency: 2,
        targets: [
          { sessionId: 's-ask', chunkId: 'B1' },
          { sessionId: 's-fast', chunkId: 'B2', sinceSeq: 0 },
        ],
      });

      assert.equal(json.ok, true);
      assert.equal(json.summary.waitingForUser, 1);
      assert.equal(json.summary.unclassified, 0, 'unclassified 必须初始化为 0（旧实现会 NaN/null）');
      const keys = [
        'replyReceived',
        'stillRunning',
        'stalled',
        'timeout',
        'failed',
        'stoppedNoReply',
        'waitingForUser',
        'unclassified',
      ];
      const sum = keys.reduce((acc, key) => acc + Number(json.summary[key] || 0), 0);
      assert.equal(sum, json.summary.total, '分类必须守恒');

      const ask = json.results[0];
      assert.equal(ask.status, 'waiting_for_user');
      assert.equal(ask.blockedOnUserQuestion, true);
      assert.equal(ask.hasTargetReply, false, '等人回答不是收到回复');
      assert.equal(ask.activeToolName, 'ask_user_question', '收口快照不得被 store.progressFor 覆盖');
      assert.equal(ask.warning?.code, 'DSH_WAITING_FOR_USER');

      assert.equal(json.results[1].status, 'completed');
      assert.equal(json.results[1].hasTargetReply, true);
      assert.equal(json.summary.replyReceived, 1);
    },
  );
});

// ═══════════════════════════════════════════════════════════════════════════════
// 4. BridgeLab 命名与工作区解析
// ═══════════════════════════════════════════════════════════════════════════════

test('t31-10 默认标题 BridgeLab：物理路径仍 ~/.dsh/colab，显式 CoLab 标题兼容', () => {
  const def = resolveColabTarget({});
  assert.equal(def.title, 'BridgeLab');
  assert.equal(def.path, join(homedir(), '.dsh', 'colab'));

  const legacy = resolveColabTarget({ colabWorkspaceTitle: 'CoLab' });
  assert.equal(legacy.title, 'CoLab', '显式 CoLab 必须仍可用（存量兼容）');

  const custom = resolveColabTarget({ colabWorkspacePath: join(tmpdir(), 'x'), colabWorkspaceTitle: 'Mine' });
  assert.equal(custom.title, 'Mine');
});

test('t31-11 R3 安全边界：绝不自动登记工作区；显式登记后按路径精确命中', async () => {
  const { dir, cleanup } = tmp('dsh-t31-autoreg-');
  try {
    const target = join(dir, 'my-project');
    // 未登记工作区：降级为 cwd，绝不调用 workspaceRegistry.create 自动登记。
    const registry = makeRegistry();
    const sc = makeMockSessionController();
    const out = await createDshSession(
      buildCtx({ sessionController: sc, workspaceRegistry: registry }),
      makeMockStore(),
      { cwd: target },
    );
    assert.equal(out.ok, true);
    assert.equal(out.workspaceResolution, 'cwd');
    assert.equal(out.workspaceAutoRegistered, false);
    assert.equal(out.workspaceId, null);
    assert.equal(registry.calls.create.length, 0, 'R3：未登记工作区不得自动登记');

    // 显式登记的工作区：精确命中，仍不得触发自动登记。
    const registered = makeRegistry([
      { id: 'ws-explicit', path: target, title: 'BridgeLab · my-project', sessionIds: [] },
    ]);
    const explicitSc = makeMockSessionController();
    const explicitOut = await createDshSession(
      buildCtx({ sessionController: explicitSc, workspaceRegistry: registered }),
      makeMockStore(),
      { cwd: target },
    );
    assert.equal(explicitOut.ok, true);
    assert.equal(explicitOut.workspaceId, 'ws-explicit');
    assert.equal(explicitOut.workspaceResolution, 'exact');
    assert.equal(explicitOut.workspaceAutoRegistered, false);
    assert.equal(registered.calls.create.length, 0);

    // 默认 CoLab 目标同样不得被自动登记。
    const legacyRegistry = makeRegistry();
    const legacySc = makeMockSessionController();
    const colabOut = await createDshSession(
      buildCtx({ sessionController: legacySc, workspaceRegistry: legacyRegistry }),
      makeMockStore(),
      {},
      { colabWorkspacePath: join(dir, 'colab'), colabWorkspaceTitle: 'CoLab' },
    );
    assert.equal(colabOut.ok, true);
    assert.equal(colabOut.workspaceResolution, 'cwd');
    assert.equal(colabOut.workspaceAutoRegistered, false);
    assert.equal(legacyRegistry.calls.create.length, 0, 'R3：绝不能自动登记默认工作区');
  } finally {
    cleanup();
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// 5. 生命周期：状态机 / TTL 归档 / 零残留清理 / 损坏保护
// ═══════════════════════════════════════════════════════════════════════════════

test('t31-12 生命周期默认值：3h TTL、5min 扫描、复用与归档默认开启', () => {
  const { dir, cleanup } = tmp('dsh-t31-defaults-');
  try {
    const lifecycle = createBridgeLifecycle({
      filePath: join(dir, 'life.json'),
      workspaceRegistry: makeRegistry(),
    });
    assert.equal(lifecycle.ttlMs, 10_800_000, '默认 3h');
    assert.equal(lifecycle.cleanupIntervalMs, 300_000, '默认 5min');
    assert.equal(lifecycle.reuseEnabled, true);
    assert.equal(lifecycle.autoArchive, true);
    lifecycle.close();
  } finally {
    cleanup();
  }
});

test('t31-13 占用状态机：复用即 reserved（并发争抢拿不到），release 后可再挑，running/archived 不复用', async () => {
  const { dir, cleanup } = tmp('dsh-t31-state-');
  try {
    const proj = join(dir, 'proj');
    const registry = makeRegistry([{ id: 'ws-1', path: proj, title: 'BridgeLab · proj', sessionIds: [] }]);
    const lifecycle = createBridgeLifecycle({
      filePath: join(dir, 'life.json'),
      workspaceRegistry: registry,
    });
    lifecycle.registerSession({
      sessionId: 's-1',
      workspaceId: 'ws-1',
      cwd: proj,
      normTarget: proj,
      agentPreset: 'cordis',
      permissionMode: 'workspace-write',
      approvalPolicy: 'ask',
      permissionConfirmed: true,
    });

    const first = lifecycle.pickReusableSession({
      normTarget: proj,
      agentPreset: 'cordis',
      permissionMode: 'workspace-write',
      approvalPolicy: 'ask',
    });
    assert.equal(first?.sessionId, 's-1');
    assert.equal(lifecycle.sessionState('s-1'), 'reserved');

    // 并发第二路：租约未过期 → 拿不到同一个会话。
    assert.equal(lifecycle.pickReusableSession({ normTarget: proj, agentPreset: 'cordis' }), null);

    // 复用与归档互斥：已置 reserved 的会话绝不能被定时归档抢走。
    const blockedArchive = await lifecycle.archiveSessionNow('s-1');
    assert.equal(blockedArchive.skipped, 'state:reserved');
    assert.equal(lifecycle.sessionState('s-1'), 'reserved');

    // 归还后可再次挑选；但权限不兼容时绝不复用。
    lifecycle.releaseReservation('s-1');
    assert.equal(lifecycle.sessionState('s-1'), 'idle');
    assert.equal(lifecycle.pickReusableSession({ normTarget: proj, permissionMode: 'danger-full-access' }), null);

    // 派发 → running：期间不可复用；回合结束 → idle 才能复用。
    assert.equal(lifecycle.pickReusableSession({ normTarget: proj })?.sessionId, 's-1');
    lifecycle.noteDispatched('s-1');
    assert.equal(lifecycle.sessionState('s-1'), 'running');
    assert.equal(lifecycle.pickReusableSession({ normTarget: proj }), null);
    lifecycle.noteTurnEnd('s-1');
    assert.equal(lifecycle.sessionState('s-1'), 'idle');
    assert.equal(lifecycle.pickReusableSession({ normTarget: proj })?.sessionId, 's-1');

    // 归档后不再复用。
    lifecycle.releaseReservation('s-1');
    await lifecycle.archiveSessionNow('s-1');
    assert.equal(lifecycle.sessionState('s-1'), 'archived');
    assert.equal(lifecycle.pickReusableSession({ normTarget: proj }), null);
  } finally {
    cleanup();
  }
});

test('t31-14 3h TTL 自动归档：活跃/未决审批保护；归档抛活跃错误时回退 idle 不强制', async () => {
  const { dir, cleanup } = tmp('dsh-t31-ttl-');
  try {
    const proj = join(dir, 'proj');
    const registry = makeRegistry([{ id: 'ws-1', path: proj, title: 'BridgeLab · proj', sessionIds: ['s-old'] }]);
    let running = false;
    let pending = false;
    const lifecycle = createBridgeLifecycle({
      filePath: join(dir, 'life.json'),
      workspaceRegistry: registry,
      config: { sessionArchiveTtlMs: 1000 },
      isSessionRunning: () => running,
      hasPendingDecisions: () => pending,
    });
    lifecycle.registerWorkspace({
      workspaceId: 'ws-1',
      path: proj,
      title: 'BridgeLab · proj',
      kind: 'temporary',
      createdByBridge: true,
    });
    lifecycle.registerSession({
      sessionId: 's-old',
      workspaceId: 'ws-1',
      cwd: proj,
      normTarget: proj,
      agentPreset: 'cordis',
      permissionMode: 'workspace-write',
      approvalPolicy: 'ask',
      permissionConfirmed: true,
    });

    // 未到 TTL：不归档。
    let out = await lifecycle.runCleanupSweep({ now: Date.now() });
    assert.equal(out.archived.length, 0);

    // 强制过期。
    lifecycle.setLastActiveAt('s-old', Date.now() - 2000);

    // 仍 running：绝不归档。
    running = true;
    out = await lifecycle.runCleanupSweep({ now: Date.now() });
    assert.equal(out.archived.length, 0);
    assert.equal(lifecycle.sessionState('s-old'), 'idle');

    // 有未决 ask/approval：绝不归档。
    running = false;
    pending = true;
    out = await lifecycle.runCleanupSweep({ now: Date.now() });
    assert.equal(out.archived.length, 0);

    // 归档抛「活跃会话」错误：安全跳过并回退 idle（绝不传 stopActivity:true）。
    pending = false;
    registry.failArchive = true;
    out = await lifecycle.runCleanupSweep({ now: Date.now() });
    assert.equal(out.archived.length, 0);
    assert.equal(lifecycle.sessionState('s-old'), 'idle');

    // 正常归档成功。
    registry.failArchive = false;
    out = await lifecycle.runCleanupSweep({ now: Date.now() });
    assert.deepEqual(out.archived, ['s-old']);
    assert.equal(lifecycle.sessionState('s-old'), 'archived');
    assert.equal(lifecycle.getSession('s-old').archivedAt !== null, true);
  } finally {
    cleanup();
  }
});

test('t31-15 临时工作区零残留：仅全归档后删注册表条目，根/用户/路径不一致一律保护', async () => {
  const { dir, cleanup } = tmp('dsh-t31-clean-');
  try {
    const proj = join(dir, 'proj');
    const registry = makeRegistry([
      { id: 'ws-temp', path: proj, title: 'BridgeLab · proj', sessionIds: ['s-a'] },
      { id: 'ws-root', path: join(dir, 'bridgelab'), title: 'BridgeLab', sessionIds: ['s-b'] },
      { id: 'ws-user', path: join(dir, 'user'), title: '用户项目', sessionIds: ['s-c'] },
      { id: 'ws-mismatch', path: join(dir, 'elsewhere'), title: 'BridgeLab · other', sessionIds: [] },
    ]);
    const lifecycle = createBridgeLifecycle({
      filePath: join(dir, 'life.json'),
      workspaceRegistry: registry,
    });
    lifecycle.registerWorkspace({
      workspaceId: 'ws-temp',
      path: proj,
      title: 'BridgeLab · proj',
      kind: 'temporary',
      createdByBridge: true,
    });
    lifecycle.registerWorkspace({
      workspaceId: 'ws-root',
      path: join(dir, 'bridgelab'),
      title: 'BridgeLab',
      kind: 'root',
      createdByBridge: true,
    });
    // 登记路径与宿主不一致：必须保护。
    lifecycle.registerWorkspace({
      workspaceId: 'ws-mismatch',
      path: join(dir, 'different'),
      title: 'BridgeLab · other',
      kind: 'temporary',
      createdByBridge: true,
    });
    for (const [sessionId, workspaceId] of [
      ['s-a', 'ws-temp'],
      ['s-b', 'ws-root'],
      ['s-c', 'ws-user'],
    ]) {
      lifecycle.registerSession({
        sessionId,
        workspaceId,
        cwd: proj,
        normTarget: proj,
        permissionConfirmed: true,
      });
    }
    // 用户工作区（ws-user）从未登记到生命周期：天然不可被删。

    // 尚无归档 → 不删。
    let cleanupOut = await lifecycle.cleanupTemporaryWorkspaces();
    assert.deepEqual(cleanupOut.deleted, []);
    assert.deepEqual(registry.calls.delete, []);

    // 全部归档后：只有 ws-temp 允许删（且只删注册表条目）。
    for (const sessionId of ['s-a', 's-b', 's-c']) {
      await lifecycle.archiveSessionNow(sessionId);
    }
    cleanupOut = await lifecycle.cleanupTemporaryWorkspaces();

    assert.deepEqual(cleanupOut.deleted, ['ws-temp']);
    assert.deepEqual(registry.calls.delete, ['ws-temp']);
    assert.equal(registry.get('ws-temp'), null, '宿主任册表条目应被删除');
    assert.equal(lifecycle.getWorkspace('ws-temp'), null, '清理后必须从登记表移除');

    assert.ok(registry.get('ws-root'), '默认根工作区 BridgeLab 绝不能被删');
    assert.ok(registry.get('ws-user'), '用户工作区绝不能被删');
    assert.ok(registry.get('ws-mismatch'), '路径不一致必须保护');
  } finally {
    cleanup();
  }
});

test('t31-16 登记文件损坏或缺失：安全初始化空表，绝不自动认领/归档/删除', async () => {
  const { dir, cleanup } = tmp('dsh-t31-corrupt-');
  try {
    const file = join(dir, 'life.json');
    writeFileSync(file, '{ this is not json ]', 'utf8');
    const registry = makeRegistry([
      { id: 'ws-x', path: join(dir, 'x'), title: 'BridgeLab · x', sessionIds: ['s-x'] },
    ]);
    const lifecycle = createBridgeLifecycle({ filePath: file, workspaceRegistry: registry });

    assert.equal(lifecycle.snapshot().workspaces.length, 0);
    assert.equal(lifecycle.snapshot().sessions.length, 0);
    const out = await lifecycle.runCleanupSweep({ now: Date.now() });
    assert.equal(out.archived.length, 0);
    assert.equal(out.deletedWorkspaces.length, 0);
    assert.deepEqual(registry.calls.archive, []);
    assert.deepEqual(registry.calls.delete, []);

    // 文件里出现 createdByBridge:false 的记录也不认领。
    writeFileSync(
      file,
      JSON.stringify({
        schemaVersion: 1,
        workspaces: {
          'ws-user': { workspaceId: 'ws-user', path: join(dir, 'user'), kind: 'temporary', createdByBridge: false },
        },
        sessions: {
          's-user': { sessionId: 's-user', workspaceId: 'ws-user', createdByBridge: false },
        },
      }),
      'utf8',
    );
    const second = createBridgeLifecycle({ filePath: file, workspaceRegistry: registry });
    assert.equal(second.snapshot().workspaces.length, 0);
    assert.equal(second.snapshot().sessions.length, 0);
    const secondOut = await second.runCleanupSweep({ now: Date.now() });
    assert.equal(secondOut.deletedWorkspaces.length, 0);
    second.close();
    lifecycle.close();
  } finally {
    cleanup();
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// 6. createDshSession：默认复用 / forceNew / baselineSeq 历史隔离
// ═══════════════════════════════════════════════════════════════════════════════

test('t31-17 默认复用空闲桥会话返回 reused:true；forceNew:true 强制新建', async () => {
  const { dir, cleanup } = tmp('dsh-t31-reuse-');
  try {
    const proj = join(dir, 'proj');
    const registry = makeRegistry([{ id: 'ws-1', path: proj, title: 'BridgeLab · proj', sessionIds: [] }]);
    const sc = makeMockSessionController();
    const store = makeMockStore();
    const lifecycle = createBridgeLifecycle({
      filePath: join(dir, 'life.json'),
      workspaceRegistry: registry,
    });
    lifecycle.registerSession({
      sessionId: 'sess-old',
      workspaceId: 'ws-1',
      cwd: proj,
      normTarget: proj,
      agentPreset: 'cordis',
      permissionMode: 'workspace-write',
      approvalPolicy: 'ask',
      permissionConfirmed: true,
    });
    const ctx = buildCtx({ sessionController: sc, workspaceRegistry: registry });

    const reusedOut = await createDshSession(ctx, store, { cwd: proj }, { lifecycle, config: {} });
    assert.equal(reusedOut.ok, true);
    assert.equal(reusedOut.reused, true);
    assert.equal(reusedOut.sessionId, 'sess-old');
    assert.equal(sc.calls.create.length, 0, '复用路径绝不能调用 sessionController.create');
    assert.equal(reusedOut.permissionConfirmed, true);
    assert.equal(reusedOut.permissionModeApplied, false);

    const freshOut = await createDshSession(ctx, store, { cwd: proj, forceNew: true }, { lifecycle, config: {} });
    assert.equal(freshOut.reused, false);
    assert.equal(sc.calls.create.length, 1);
    assert.notEqual(freshOut.sessionId, 'sess-old');
  } finally {
    cleanup();
  }
});

test('t31-18 复用会话 baselineSeq 在 sessionId 选定后采样：历史消息不误收成本次回复', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-t31-baseline-'));
  try {
    const proj = join(dir, 'proj');
    mkdirSync(proj, { recursive: true });
    const registry = makeRegistry([{ id: 'ws-1', path: proj, title: 'BridgeLab · proj', sessionIds: [] }]);
    // 复用会话已有历史：最后序号 42。
    const host = makeHost({
      'sess-old': {
        running: false,
        events: [
          {
            seq: 41,
            type: 'assistant/message',
            data: { message: { content: [{ type: 'text', text: '历史回复' }] } },
          },
          {
            seq: 42,
            type: 'user/message',
            data: { content: [{ type: 'text', text: '历史提问' }] },
          },
        ],
      },
    });
    const seed = createBridgeLifecycle({
      filePath: join(dir, 'lifecycle.json'),
      workspaceRegistry: registry,
    });
    seed.registerSession({
      sessionId: 'sess-old',
      workspaceId: 'ws-1',
      cwd: proj,
      normTarget: proj,
      agentPreset: '',
      permissionMode: 'workspace-write',
      approvalPolicy: 'ask',
      permissionConfirmed: true,
    });
    seed.close();

    await withServer(
      { ctx: host.ctx, store: new BridgeStore(), tmpDir: dir, config: { reuseIdleBridgeSessions: true } },
      async ({ base, headers }) => {
        const { json } = await postJson(base, headers, '/bridge/create-session', {
          cwd: proj,
          runId: 'run_base',
          chunkId: 'C1',
          prompt: '继续上次的工作',
          messagesMode: 'final_only',
        });
        assert.equal(json.ok, true, JSON.stringify(json));
        assert.equal(json.reused, true);
        assert.equal(json.sessionId, 'sess-old');
        assert.equal(host.createCalls.length, 0, '复用不应新建会话');

        const chunk = new RunStore({ runsDir: join(dir, 'runs') }).getChunk('run_base', 'C1');
        assert.ok(chunk, '分块必须已被登记');
        assert.equal(chunk.sessionId, 'sess-old');
        assert.equal(chunk.baselineSeq, 42, 'baselineSeq 必须是复用会话当前最后序号，而非 0');
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('t31-19 关闭复用（reuseIdleBridgeSessions:false）时即便有空闲会话也新建', async () => {
  const { dir, cleanup } = tmp('dsh-t31-noreuse-');
  try {
    const proj = join(dir, 'proj');
    const registry = makeRegistry([{ id: 'ws-1', path: proj, title: 'BridgeLab · proj', sessionIds: [] }]);
    const sc = makeMockSessionController();
    const lifecycle = createBridgeLifecycle({
      filePath: join(dir, 'life.json'),
      workspaceRegistry: registry,
      config: { reuseIdleBridgeSessions: false },
    });
    lifecycle.registerSession({
      sessionId: 'sess-old',
      workspaceId: 'ws-1',
      cwd: proj,
      normTarget: proj,
      agentPreset: 'cordis',
      permissionMode: 'workspace-write',
      approvalPolicy: 'ask',
      permissionConfirmed: true,
    });
    const out = await createDshSession(
      buildCtx({ sessionController: sc, workspaceRegistry: registry }),
      makeMockStore(),
      { cwd: proj },
      { lifecycle, config: { reuseIdleBridgeSessions: false } },
    );
    assert.equal(out.reused, false);
    assert.equal(sc.calls.create.length, 1);
  } finally {
    cleanup();
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// 7. create-session(prompt + wait) 同步透传 waiting_for_user
// ═══════════════════════════════════════════════════════════════════════════════

test('t31-20 create-session(prompt+wait)：turnResult 同步透传 waiting_for_user 且不取消宿主回合', async () => {
  const host = makeHost({});
  const store = new BridgeStore();
  // prompt 投递瞬间，宿主进入 ask_user_question（这是最真实的挂起场景）。
  host.onPrompt = (request) => {
    const session = host.session(request.sessionId);
    if (session) session.running = true;
    store.noteSessionActivity(request.sessionId, true);
    store.noteProgress(request.sessionId, 'running_tool', 'ask_user_question');
  };

  await withServer(
    { ctx: host.ctx, store, config: { ...FAST_CONFIG, userQuestionDebounceMs: 20 } },
    async ({ base, headers, dir }) => {
      mkdirSync(join(dir, 'proj'), { recursive: true });
      const { json } = await postJson(base, headers, '/bridge/create-session', {
        cwd: join(dir, 'proj'),
        prompt: '请回答这个问题',
        wait: true,
        timeoutSec: 5,
      });

      assert.equal(json.ok, true);
      assert.equal(json.reused, false);
      assert.equal(json.prompted, true);
      assert.equal(json.turn?.status, 'waiting_for_user');
      assert.equal(json.turn?.blockedOnUserQuestion, true);
      assert.equal(json.turn?.warning?.code, 'DSH_WAITING_FOR_USER');
      assert.equal(json.turn?.activeToolName, 'ask_user_question');
      // 绝不取消宿主回合：会话仍 running。
      assert.equal(host.session(json.sessionId).running, true);
    },
  );
});
