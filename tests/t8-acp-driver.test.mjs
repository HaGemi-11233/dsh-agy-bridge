/**
 * Phase 2 ACP driver tests — contract docs/phase2-contract.md §5 (6 cases).
 *
 * Every test launches the mock ACP agent with `process.execPath` and a temp
 * log file, then disposes the client so no child process survives the test.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  AcpClient,
  cancelAcpSession,
  closeAllAcpSessions,
  defaultAcpClient,
  getAcpStats,
  runViaAcp,
} from '../dsh-plugin/lib/acp-driver.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const MOCK_SERVER = join(HERE, 'fixtures', 'mock-acp-server.mjs');

function makeHarness({
  mode = 'normal',
  logPath = '',
  maxSessions = 6,
  env = {},
  clientOptions = {},
  requestTimeoutMs = 5_000,
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'acp-t8-'));
  const log = logPath || join(dir, 'acp-methods.log');
  const client = new AcpClient({
    ...clientOptions,
    agyBin: process.execPath,
    extraArgs: [MOCK_SERVER],
    env: { MOCK_ACP_MODE: mode, MOCK_ACP_LOG: log, ...env },
    idleTimeoutMs: 120_000,
    maxSessions,
    requestTimeoutMs,
    connectTimeoutMs: 5_000,
  });

  const entries = () => {
    if (!existsSync(log)) return [];
    return readFileSync(log, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  };
  const methods = () =>
    entries()
      .filter((entry) => typeof entry.method === 'string')
      .map((entry) => entry.method);

  const cleanup = async () => {
    try {
      await client.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  return { dir, logPath: log, client, entries, methods, cleanup };
}

async function withDeadline(promise, ms, label) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} did not settle within ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// 1. initialize -> session/new -> streaming prompt (text + usage + tool_call)
// ---------------------------------------------------------------------------
test('t8-1 流式回合：initialize/session/new/prompt，文本+usage+tool_call 归集', async (t) => {
  const h = makeHarness();
  t.after(h.cleanup);

  const events = [];
  const res = await h.client.runTurn({
    prompt: 'say hello',
    cwd: h.dir,
    timeoutMs: 8_000,
    onEvent: (event) => events.push(event),
  });

  assert.equal(res.ok, true);
  assert.equal(res.code, 'OK');
  assert.equal(res.engine, 'acp');
  assert.equal(res.visible, false);
  assert.equal(res.text, 'Hello from ACP');
  assert.equal(res.thinking, 'thinking about it');
  assert.equal(res.stopReason, 'end_turn');
  assert.equal(res.numTurns, 1);
  assert.equal(res.title, 'Mock ACP Turn');
  assert.ok(res.conversationId, 'conversationId must be the ACP sessionId');
  assert.equal(res.usage.inputTokens, 12);
  assert.equal(res.usage.totalTokens, 46);
  assert.deepEqual(res.contextUsage, { used: 46, size: 1048576 });

  assert.equal(res.toolCalls.length, 1);
  assert.equal(res.toolCalls[0].toolCallId, 'call-1');
  assert.equal(res.toolCalls[0].name, 'write_file');
  assert.equal(res.toolCalls[0].status, 'completed');

  // T18：思考期与工具期会插入 heartbeat 事件，正文增量要按类型筛出来断言。
  const textDeltas = events.filter((event) => event.type === 'text_delta');
  assert.equal(textDeltas.length, 2);
  assert.deepEqual(textDeltas[0], { type: 'text_delta', text: 'Hello' });
  assert.deepEqual(textDeltas[1], { type: 'text_delta', text: ' from ACP' });

  const heartbeats = events.filter((event) => event.type === 'heartbeat');
  assert.ok(heartbeats.length >= 1, 'thinking 阶段必须发出心跳，否则等待期对上层静默');
  assert.equal(heartbeats[0].phase, 'thinking');
  assert.equal(typeof heartbeats[0].elapsedMs, 'number');
  assert.equal(typeof heartbeats[0].toolCount, 'number');

  const firstThree = h.methods().slice(0, 3);
  assert.deepEqual(firstThree, ['initialize', 'session/new', 'session/prompt']);

  const stats = h.client.getStats();
  assert.equal(stats.connected, true);
  assert.equal(stats.activeSessions, 0);
  assert.equal(stats.idleSessions, 1);
  assert.equal(stats.totalTurns, 1);

  // Contract §4.3/§4.4: model switch and mode switch apply to an existing session.
  const switched = await h.client.runTurn({
    prompt: 'switch model',
    cwd: h.dir,
    conversationId: res.conversationId,
    model: 'mock-model-b',
    mode: 'auto',
    timeoutMs: 8_000,
  });
  assert.equal(switched.ok, true);
  assert.equal(switched.model, 'mock-model-b');
  const switchedMethods = h.methods();
  assert.ok(switchedMethods.includes('session/set_model'), 'set_model must be sent');
  assert.ok(switchedMethods.includes('session/set_mode'), 'set_mode must be sent');
  assert.equal(h.client.getStats().totalTurns, 2);

  // Module-level exports required by contract §4.
  assert.ok(defaultAcpClient instanceof AcpClient);
  assert.equal(typeof runViaAcp, 'function');
  assert.equal(typeof cancelAcpSession, 'function');
  assert.equal(typeof getAcpStats, 'function');
  assert.equal(typeof closeAllAcpSessions, 'function');
  assert.deepEqual(await closeAllAcpSessions(), { ok: true, closed: 0, total: 0 });
});

// ---------------------------------------------------------------------------
// 7. 会话模型保留 + additionalDirectories
// ---------------------------------------------------------------------------
test('t8-7 续接保留 session.model，新建会话透传 additionalDirectories', async (t) => {
  const h = makeHarness();
  t.after(h.cleanup);
  const extra = join(h.dir, 'extra');
  mkdirSync(extra, { recursive: true });

  const first = await h.client.runTurn({
    prompt: 'first turn',
    cwd: h.dir,
    addDirs: [extra],
    model: 'mock-model-b',
    timeoutMs: 8_000,
  });
  assert.equal(first.ok, true);
  assert.equal(first.model, 'mock-model-b');

  const newEntry = h.entries().find((entry) => entry.method === 'session/new');
  assert.deepEqual(newEntry?.params?.additionalDirectories, [extra]);
  assert.equal(h.methods().filter((m) => m === 'session/set_model').length, 1);

  const second = await h.client.runTurn({
    prompt: 'follow up',
    cwd: h.dir,
    conversationId: first.conversationId,
    preserveSessionModel: true,
    timeoutMs: 8_000,
  });
  assert.equal(second.ok, true);
  assert.equal(second.model, 'mock-model-b', '续接应保留首轮模型');
  assert.equal(
    h.methods().filter((m) => m === 'session/set_model').length,
    1,
    'preserveSessionModel 不应再发 session/set_model',
  );

  const third = await h.client.runTurn({
    prompt: 'explicit switch',
    cwd: h.dir,
    conversationId: first.conversationId,
    model: 'mock-model-a',
    timeoutMs: 8_000,
  });
  assert.equal(third.ok, true);
  assert.equal(third.model, 'mock-model-a');
  assert.equal(
    h.methods().filter((m) => m === 'session/set_model').length,
    2,
    '显式换模型仍应发 session/set_model',
  );
});

// ---------------------------------------------------------------------------
// 2. A UUID conversationId from a previous process goes through session/resume
// ---------------------------------------------------------------------------
test('t8-2 会话续接：跨客户端同 UUID 先走 session/resume', async (t) => {
  const h1 = makeHarness();
  const h2 = makeHarness({ logPath: h1.logPath });
  t.after(async () => {
    await h2.cleanup();
    await h1.cleanup();
  });

  const first = await h1.client.runTurn({ prompt: 'first turn', cwd: h1.dir, timeoutMs: 8_000 });
  assert.equal(first.ok, true);
  const conversationId = first.conversationId;
  assert.match(conversationId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
  await h1.client.dispose();

  const second = await h2.client.runTurn({
    prompt: 'second turn',
    cwd: h2.dir,
    conversationId,
    timeoutMs: 8_000,
  });
  assert.equal(second.ok, true);
  assert.equal(second.conversationId, conversationId, 'resumed conversationId must be returned');

  const methods = h2.methods();
  assert.equal(methods.filter((method) => method === 'session/resume').length, 1);
  assert.equal(methods.filter((method) => method === 'session/new').length, 1);
  assert.equal(methods.filter((method) => method === 'session/prompt').length, 2);

  // Contract §4.2: if session/resume fails, fall back to session/new.
  const h3 = makeHarness({ logPath: h1.logPath, env: { MOCK_ACP_RESUME_FAIL: '1' } });
  t.after(h3.cleanup);
  const neverSeenId = randomUUID();
  const fallback = await h3.client.runTurn({
    prompt: 'resume cannot work',
    cwd: h3.dir,
    conversationId: neverSeenId,
    timeoutMs: 8_000,
  });
  assert.equal(fallback.ok, true);
  assert.notEqual(fallback.conversationId, neverSeenId);
  assert.equal(fallback.resumeFallback, true, '续接失败降级必须显式标记');
  assert.match(String(fallback.resumeFallbackReason), /resume/i);
  assert.equal(h3.methods().filter((method) => method === 'session/resume').length, 2);
  assert.equal(h3.methods().filter((method) => method === 'session/new').length, 2);
});

// ---------------------------------------------------------------------------
// 3. cancel() sends a notification and unblocks the pending turn immediately
// ---------------------------------------------------------------------------
test('t8-3 cancel：session/cancel 通知让阻塞回合在 100ms 量级结束', async (t) => {
  const h = makeHarness({ mode: 'slow' });
  t.after(h.cleanup);

  const conversationId = randomUUID();
  let resolveFirstDelta;
  const firstDelta = new Promise((resolve) => {
    resolveFirstDelta = resolve;
  });
  const turnPromise = h.client.runTurn({
    prompt: 'keep streaming',
    cwd: h.dir,
    conversationId,
    timeoutMs: 10_000,
    onEvent: (event) => {
      if (event.type === 'text_delta') resolveFirstDelta();
    },
  });

  await withDeadline(firstDelta, 5_000, 'first slow delta');
  const cancelStartedAt = Date.now();
  const cancelResult = await withDeadline(h.client.cancel(conversationId), 1_000, 'cancel()');
  assert.equal(cancelResult.ok, true);
  assert.equal(cancelResult.cancelled, true);

  const res = await withDeadline(turnPromise, 2_000, 'cancelled turn');
  const settleMs = Date.now() - cancelStartedAt;

  assert.equal(res.ok, false);
  assert.equal(res.code, 'CANCELLED');
  assert.equal(res.stopReason, 'cancelled');
  assert.ok(settleMs < 300, `cancel settle took ${settleMs}ms (expected ~100ms)`);
  assert.ok(h.methods().includes('session/cancel'), 'cancel must be sent as a notification');
});

for (const reason of ['abort', 'timeout']) {
  test(`ACP ${reason}: a late chunk cannot enter the next turn on the same session`, async (t) => {
    const h = makeHarness({ mode: 'delayed-cancel', env: { MOCK_CANCEL_DELAY: reason === 'timeout' ? '260' : '50' } });
    t.after(h.cleanup);
    const conversationId = randomUUID();
    const controller = new AbortController();
    const old = await h.client.runTurn({
      prompt: 'old', cwd: h.dir, conversationId, signal: controller.signal,
      timeoutMs: reason === 'timeout' ? 100 : 5_000,
      onEvent: (event) => {
        if (reason === 'abort' && event.type === 'text_delta') controller.abort();
      },
    });
    assert.equal(old.code, reason === 'timeout' ? 'TIMEOUT' : 'CANCELLED');
    const next = await h.client.runTurn({ prompt: 'new', cwd: h.dir, conversationId, timeoutMs: 5_000 });
    assert.equal(next.ok, true, next.error);
    assert.equal(next.text, 'new-answer');
  });
}

// ---------------------------------------------------------------------------
// 4. session/request_permission: allow continues, deny ends as cancelled
// ---------------------------------------------------------------------------
test('t8-4 权限回调：allow_once 继续，deny 选 reject_once 后 cancelled', async (t) => {
  const h = makeHarness({ mode: 'permission' });
  t.after(h.cleanup);

  const seen = [];
  const allowed = await h.client.runTurn({
    prompt: 'write a file',
    cwd: h.dir,
    timeoutMs: 8_000,
    onPermissionRequest: ({ sessionId, toolCall, options }) => {
      seen.push({
        sessionId,
        toolCallId: toolCall?.toolCallId,
        kinds: options.map((option) => option.kind),
      });
      return { decision: 'allow', reason: 'test allows once' };
    },
  });

  assert.equal(allowed.ok, true);
  assert.equal(allowed.text, 'permission granted');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].toolCallId, 'call-perm-1');
  assert.deepEqual(seen[0].kinds, ['allow_once', 'allow_always', 'reject_once', 'reject_always']);

  const denied = await h.client.runTurn({
    prompt: 'write a file again',
    cwd: h.dir,
    conversationId: allowed.conversationId,
    timeoutMs: 8_000,
    onPermissionRequest: () => ({ decision: 'deny', reason: 'test denies' }),
  });

  assert.equal(denied.ok, false);
  assert.equal(denied.code, 'CANCELLED');
  assert.equal(denied.stopReason, 'cancelled');

  // `ask` must not select an option: reply with the cancelled outcome.
  const asked = await h.client.runTurn({
    prompt: 'write a file a third time',
    cwd: h.dir,
    conversationId: allowed.conversationId,
    timeoutMs: 8_000,
    onPermissionRequest: () => ({ decision: 'ask' }),
  });
  assert.equal(asked.ok, false);
  assert.equal(asked.code, 'CANCELLED');

  const decisions = h
    .entries()
    .filter((entry) => entry.event === 'permission-response')
    .map((entry) => [entry.outcome, entry.optionId]);
  assert.deepEqual(decisions, [
    ['selected', 'opt-allow-once'],
    ['selected', 'opt-reject-once'],
    ['cancelled', ''],
  ]);
});

// ---------------------------------------------------------------------------
// 5. Pre-stream crash -> PRE_STREAM_ERROR; mid-stream crash -> no retry
// ---------------------------------------------------------------------------
test('t8-5 崩溃：crash-pre 报 PRE_STREAM_ERROR，crash-mid 不重试', async (t) => {
  const hPre = makeHarness({ mode: 'crash-pre' });
  const hMid = makeHarness({ mode: 'crash-mid' });
  t.after(async () => {
    await hPre.cleanup();
    await hMid.cleanup();
  });

  const pre = await withDeadline(
    hPre.client.runTurn({ prompt: 'hello', cwd: hPre.dir, timeoutMs: 5_000 }),
    5_000,
    'crash-pre turn',
  );
  assert.equal(pre.ok, false);
  assert.equal(pre.code, 'PRE_STREAM_ERROR');
  assert.equal(pre.text, '');
  assert.equal(hPre.client.getStats().connected, false);

  const mid = await withDeadline(
    hMid.client.runTurn({ prompt: 'hello', cwd: hMid.dir, timeoutMs: 5_000 }),
    5_000,
    'crash-mid turn',
  );
  assert.equal(mid.ok, false);
  assert.equal(mid.code, 'ACP_PROCESS_EXIT');
  assert.match(mid.text, /PARTIAL/);

  const methods = hMid.methods();
  assert.equal(methods.filter((method) => method === 'session/prompt').length, 1, 'no retry');
  assert.equal(methods.filter((method) => method === 'session/new').length, 1, 'no retry');
  assert.equal(hMid.client.getStats().connected, false);
});

// ---------------------------------------------------------------------------
// 6. LRU: a third session closes the least-recently-used one (maxSessions=2)
// ---------------------------------------------------------------------------
test('t8-6 LRU：maxSessions=2 时第 3 个会话触发 session/close', async (t) => {
  const h = makeHarness({ maxSessions: 2 });
  t.after(h.cleanup);

  const conversationIds = [];
  for (const label of ['one', 'two', 'three']) {
    const res = await h.client.runTurn({ prompt: label, cwd: h.dir, timeoutMs: 8_000 });
    assert.equal(res.ok, true);
    conversationIds.push(res.conversationId);
  }
  assert.equal(new Set(conversationIds).size, 3);

  const methods = h.methods();
  assert.equal(methods.filter((method) => method === 'session/new').length, 3);
  assert.equal(methods.filter((method) => method === 'session/close').length, 1);

  const stats = h.client.getStats();
  assert.equal(stats.activeSessions, 0);
  assert.equal(stats.idleSessions, 2);
});

// ---------------------------------------------------------------------------
// 7. T10: empty turn -> EMPTY_RESULT (retryable), usage preserved
// ---------------------------------------------------------------------------
test('t8-10 T10 空回合：零文本/零思考/零工具调用判 EMPTY_RESULT，且保住 usage', async (t) => {
  const h = makeHarness({ mode: 'empty' });
  t.after(h.cleanup);

  const res = await withDeadline(
    h.client.runTurn({ prompt: 'do nothing', cwd: h.dir, timeoutMs: 5_000 }),
    5_000,
    'empty turn',
  );
  assert.equal(res.ok, false);
  assert.equal(res.code, 'EMPTY_RESULT');
  assert.equal(res.text, '');
  assert.equal(res.thinking, '');
  assert.equal(res.toolCalls.length, 0);
  assert.ok(res.usage, '空回合也必须保住 usage');
  assert.equal(res.usage.inputTokens, 12);
  assert.equal(
    h.methods().filter((method) => method === 'session/prompt').length,
    1,
    '驱动层自己不得重试（重试归外层 T5）',
  );
});

// ---------------------------------------------------------------------------
// 8. T10: transient upstream errors are re-labelled before leaving the driver
// ---------------------------------------------------------------------------
test('t8-11 T10 流前 503 → UPSTREAM_ERROR（可重试），429 → RATE_LIMITED（不可重试）', async (t) => {
  const hTransient = makeHarness({
    mode: 'rpc-error',
    env: { MOCK_ACP_ERROR_MESSAGE: 'upstream 503 Service Unavailable' },
  });
  const hRate = makeHarness({
    mode: 'rpc-error',
    env: { MOCK_ACP_ERROR_MESSAGE: '429 Too Many Requests (quota exceeded)' },
  });
  t.after(async () => {
    await hTransient.cleanup();
    await hRate.cleanup();
  });

  const transient = await withDeadline(
    hTransient.client.runTurn({ prompt: 'hi', cwd: hTransient.dir, timeoutMs: 5_000 }),
    5_000,
    '503 turn',
  );
  assert.equal(transient.ok, false);
  assert.equal(transient.code, 'UPSTREAM_ERROR');

  const rate = await withDeadline(
    hRate.client.runTurn({ prompt: 'hi', cwd: hRate.dir, timeoutMs: 5_000 }),
    5_000,
    '429 turn',
  );
  assert.equal(rate.ok, false);
  assert.equal(rate.code, 'RATE_LIMITED');
});

test('t8-12 T10 session/new 遇瞬时 503 → UPSTREAM_ERROR，不退化成冷启动 CLI', async (t) => {
  const h = makeHarness({ env: { MOCK_ACP_NEW_ERROR_MESSAGE: '503 Service Unavailable' } });
  t.after(h.cleanup);

  const res = await withDeadline(
    h.client.runTurn({ prompt: 'hi', cwd: h.dir, timeoutMs: 5_000 }),
    5_000,
    'acquire 503',
  );
  assert.equal(res.ok, false);
  assert.equal(res.code, 'UPSTREAM_ERROR');
  assert.notEqual(res.code, 'PRE_STREAM_ERROR');
});

test('closing all ACP sessions retires the worker and leaves a fresh lazy client', async () => {
  const client = defaultAcpClient;
  client.agyBin = process.execPath;
  client.extraArgs = [MOCK_SERVER];
  try {
    const result = await client.runTurn({ prompt: 'probe', cwd: HERE, timeoutMs: 5000 });
    assert.equal(result.ok, true);
    const worker = client.child;
    assert.ok(worker?.pid);
    assert.deepEqual(await closeAllAcpSessions(), { ok:true, closed:1, total:1 });
    assert.ok(worker.exitCode !== null || worker.signalCode !== null);
    assert.equal(client.disposed, true);
    assert.notEqual(client, defaultAcpClient);
    assert.equal(defaultAcpClient.disposed, false);
    assert.equal(defaultAcpClient.child, null);
  } finally {
    await client.dispose();
  }
});

// ---------------------------------------------------------------------------
// Issue #1：模型切换的拒绝 / 超时 / 未知模型 / 成功切换与后续锁模
// ---------------------------------------------------------------------------

test('t8-13 模型切换被拒绝：回合继续、保留已确认模型、任务不重放', async (t) => {
  const h = makeHarness({ env: { MOCK_ACP_SET_MODEL_ERROR: 'unavailable for this workspace' } });
  t.after(h.cleanup);

  const res = await h.client.runTurn({
    prompt: 'switch to b',
    cwd: h.dir,
    model: 'mock-model-b',
    timeoutMs: 8_000,
  });

  assert.equal(res.ok, true, '模型切换失败只降级告警，不得失败整轮');
  assert.equal(res.model, 'mock-model-a', '拒绝后必须保留协议已确认的会话模型');
  assert.equal(res.modelConfirmed, true);
  assert.equal(res.requestedModel, 'mock-model-b');
  assert.equal(res.modelSwitchFailed, true);
  assert.equal(res.modelSwitchFailureKind, 'rejected');
  assert.match(res.modelSwitchReason, /unavailable/);
  assert.equal(res.warning?.code, 'ACP_MODEL_SWITCH_FAILED');
  assert.equal(h.methods().filter((m) => m === 'session/set_model').length, 1);
  assert.equal(
    h.methods().filter((m) => m === 'session/prompt').length,
    1,
    '模型切换失败本身不得重放已发出的任务',
  );
  assert.equal(res.text, 'Hello from ACP');
});

test('t8-14 模型切换超时：与拒绝分开记，回合继续且不重放', async (t) => {
  const h = makeHarness({
    env: { MOCK_ACP_SET_MODEL_SILENT: '1' },
    requestTimeoutMs: 400,
  });
  t.after(h.cleanup);

  const res = await h.client.runTurn({
    prompt: 'switch to b',
    cwd: h.dir,
    model: 'mock-model-b',
    timeoutMs: 8_000,
  });

  assert.equal(res.ok, true);
  assert.equal(res.model, 'mock-model-a');
  assert.equal(res.modelConfirmed, true);
  assert.equal(res.requestedModel, 'mock-model-b');
  assert.equal(res.modelSwitchFailed, true);
  assert.equal(res.modelSwitchFailureKind, 'timeout', '超时必须与拒绝区分');
  assert.equal(res.warning?.code, 'ACP_MODEL_SWITCH_FAILED');
  assert.equal(h.methods().filter((m) => m === 'session/prompt').length, 1);
  assert.equal(h.methods().filter((m) => m === 'session/set_model').length, 1);
});

test('t8-15 当前模型未知：不拿请求值冒充已确认，续接仍不锁定', async (t) => {
  const h = makeHarness({
    env: { MOCK_ACP_CURRENT_MODEL: '', MOCK_ACP_SET_MODEL_ERROR: 'no such model' },
  });
  t.after(h.cleanup);

  const res = await h.client.runTurn({
    prompt: 'unknown current model',
    cwd: h.dir,
    model: 'mock-model-b',
    timeoutMs: 8_000,
  });

  assert.equal(res.ok, true);
  assert.equal(res.model, '', '未知模型必须留空，不能回填请求值');
  assert.equal(res.modelConfirmed, false);
  assert.equal(res.requestedModel, 'mock-model-b');
  assert.equal(res.modelSwitchFailed, true);

  const resumed = await h.client.runTurn({
    prompt: 'resume without confirmation',
    cwd: h.dir,
    conversationId: res.conversationId,
    preserveSessionModel: true,
    timeoutMs: 8_000,
  });
  assert.equal(resumed.ok, true);
  assert.equal(resumed.model, '', '未确认模型不得在续接时变成已锁定');
  assert.equal(resumed.modelConfirmed, false);
  assert.equal(
    h.methods().filter((m) => m === 'session/set_model').length,
    1,
    'preserveSessionModel 续接不得再发 set_model',
  );
});

test('t8-16 成功切换：回报已确认模型且后续续接沿用', async (t) => {
  const h = makeHarness();
  t.after(h.cleanup);

  const first = await h.client.runTurn({
    prompt: 'switch to b',
    cwd: h.dir,
    model: 'mock-model-b',
    timeoutMs: 8_000,
  });
  assert.equal(first.ok, true);
  assert.equal(first.model, 'mock-model-b');
  assert.equal(first.modelConfirmed, true);
  assert.equal(first.requestedModel, 'mock-model-b');
  assert.equal(first.modelSwitchFailed, undefined, '成功切换不得带失败标记');
  assert.equal(first.warning, undefined);

  const second = await h.client.runTurn({
    prompt: 'follow up',
    cwd: h.dir,
    conversationId: first.conversationId,
    preserveSessionModel: true,
    timeoutMs: 8_000,
  });
  assert.equal(second.ok, true);
  assert.equal(second.model, 'mock-model-b', '续接应沿用已确认的会话模型');
  assert.equal(second.modelConfirmed, true);
  assert.equal(h.methods().filter((m) => m === 'session/set_model').length, 1);
  assert.equal(h.methods().filter((m) => m === 'session/prompt').length, 2);
});

test('t8-17 普通回合错误不重试、不产生第二次 prompt', async (t) => {
  const h = makeHarness({ mode: 'rpc-error', env: { MOCK_ACP_ERROR_MESSAGE: 'mock: ordinary failure' } });
  t.after(h.cleanup);

  const res = await h.client.runTurn({ prompt: 'fail once', cwd: h.dir, timeoutMs: 8_000 });
  assert.equal(res.ok, false);
  assert.equal(h.methods().filter((m) => m === 'session/prompt').length, 1);
});
