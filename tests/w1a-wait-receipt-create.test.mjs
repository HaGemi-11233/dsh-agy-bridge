/**
 * W1a acceptance tests (dual-end bridge): Wait Receipt exact addressing +
 * per-target cursors + `/bridge/session/create` requestId idempotency +
 * optional waitTimeoutSec + minimal observability fields.
 *
 * Everything is in-process: a real loopback HTTP server + an in-memory
 * BridgeStore + a mock DSH host (sessionController / sessionQuery). No
 * subprocesses, no Codex driver, no network beyond loopback.
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { BridgeStore } from '../dsh-plugin/lib/bridge-store.mjs';
import { startBridgeServer } from '../dsh-plugin/lib/bridge-server.mjs';
import { WaitReceiptStore, mergeMessages } from '../dsh-plugin/lib/wait-receipt.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-agy-bridge-w1a-'));
const wsA = path.join(sandbox, 'alpha');
fs.mkdirSync(wsA, { recursive: true });
after(() => {
  fs.rmSync(sandbox, { recursive: true, force: true });
});

let serverCounter = 0;

/** @param {string} url @param {{method?: string, headers?: Record<string,string>, body?: unknown}} [options] */
function requestJson(url, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const method = String(opts.method || 'GET').toUpperCase();
  const target = new URL(url);
  const payload = opts.body === undefined ? null : Buffer.from(JSON.stringify(opts.body), 'utf8');
  const headers = {
    accept: 'application/json',
    ...(payload ? { 'content-type': 'application/json', 'content-length': String(payload.length) } : {}),
    ...(opts.headers || {}),
  };
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: target.hostname, port: target.port, path: `${target.pathname}${target.search}`, method, headers },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode || 0, json, text });
        });
      },
    );
    req.on('error', reject);
    req.setTimeout(15000, () => req.destroy(new Error('request timed out')));
    if (payload) req.write(payload);
    req.end();
  });
}

/**
 * Minimal DSH host double. Sessions are pure in-memory records; the only
 * behaviour is "a prompt turns the session running, and (unless `[no-finish]`)
 * a reply lands 15ms later, ending the turn".
 */
function makeHost() {
  const sessions = new Map();
  const calls = { create: 0, prompt: 0 };
  const timers = new Set();

  const stateOf = (sessionId) => {
    if (!sessions.has(sessionId)) {
      sessions.set(sessionId, { sessionId, running: false, events: [], seq: 0 });
    }
    return sessions.get(sessionId);
  };

  const appendEvent = (sessionId, type, text) => {
    const session = stateOf(sessionId);
    session.seq += 1;
    session.events.push(
      type === 'user/message'
        ? { seq: session.seq, type, data: { content: [{ type: 'text', text }] } }
        : { seq: session.seq, type, data: { message: { content: [{ type: 'text', text }] } } },
    );
    return session.seq;
  };

  const seed = (sessionId, { running = false, events = [] } = {}) => {
    const session = stateOf(sessionId);
    session.running = running;
    session.events = events.map((event) => ({ ...event }));
    session.seq = session.events.reduce((max, event) => Math.max(max, Number(event.seq) || 0), 0);
    return session;
  };

  const sessionController = {
    async create() {
      calls.create += 1;
      const sessionId = `sess-w1a-${calls.create}`;
      stateOf(sessionId);
      return { sessionId, agentPreset: 'cordis' };
    },
    async rename({ title }) {
      return { title, seq: 1 };
    },
    async prompt(request = {}) {
      calls.prompt += 1;
      const sessionId = String(request.sessionId || '');
      // DSH 的 prompt 请求把正文放在 content blocks 里；兼容扁平别名便于直接单测。
      const text = String(
        request.content?.[0]?.text ?? request.text ?? request.message ?? request.prompt ?? '',
      );
      const session = stateOf(sessionId);
      session.running = true;
      appendEvent(sessionId, 'user/message', text);
      if (!text.includes('[no-finish]')) {
        const timer = setTimeout(() => {
          timers.delete(timer);
          appendEvent(sessionId, 'assistant/message', `done:${text}`);
          stateOf(sessionId).running = false;
        }, 15);
        timer.unref?.();
        timers.add(timer);
      }
      return { accepted: true };
    },
    async list() {
      return {
        items: [...sessions.values()].map((session) => ({
          sessionId: session.sessionId,
          running: session.running,
          origin: 'user',
        })),
      };
    },
    async cancel() {
      return { ok: true };
    },
  };

  const sessionQuery = {
    async readSession(sessionId) {
      return { events: stateOf(sessionId).events.map((event) => ({ ...event })) };
    },
  };

  const workspaceRegistry = {
    list: () => [],
    get: () => null,
    resolveByPath: () => null,
    async create(targetPath, title) {
      return {
        id: `ws-${Math.random().toString(36).slice(2, 10)}`,
        path: targetPath,
        title: title || 'BridgeLab',
      };
    },
  };

  return {
    calls,
    sessions,
    seed,
    appendEvent,
    stateOf,
    ctx: {
      get: (name) =>
        name === 'sessionController'
          ? sessionController
          : name === 'sessionQuery'
            ? sessionQuery
            : name === 'workspaceRegistry'
              ? workspaceRegistry
              : undefined,
    },
    dispose() {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
    },
  };
}

/** Seed a host session and mirror its running state into the store. */
function seedSession(store, host, sessionId, options = {}) {
  const session = host.seed(sessionId, options);
  store.noteSessionActivity(sessionId, session.running === true);
  return session;
}

async function startFixture(t, { store, host } = {}) {
  const activeStore = store || new BridgeStore();
  const activeHost = host || makeHost();
  const dir = path.join(sandbox, `server-${serverCounter++}`);
  const server = await startBridgeServer(activeHost.ctx, activeStore, {
    host: '127.0.0.1',
    port: 0,
    discoveryFile: path.join(dir, 'dsh-agy-bridge.json'),
    runsDir: path.join(dir, 'runs'),
    allowedWorkspaces: [sandbox],
    // 毫秒级单测口径：轮询/下限全部压到 10–20ms，不改生产默认值。
    waitPollMs: 10,
    stallSeqPollMs: 10,
    minWaitTurnMs: 20,
    minStallTimeoutMs: 20,
    userQuestionDebounceMs: 0,
    defaultSessionPermissionMode: 'inherit',
    defaultSessionApprovalPolicy: 'inherit',
    reconcileJobs: false,
    shutdownJobsOnClose: false,
  });
  t.after(async () => {
    activeHost.dispose();
    try {
      await server.close();
    } finally {
      activeStore.dispose();
    }
  });
  return {
    server,
    store: activeStore,
    host: activeHost,
    base: `http://127.0.0.1:${server.port}`,
    headers: { 'x-bridge-secret': server.secret },
  };
}

function assertObservability(observability, waitId) {
  assert.ok(observability && typeof observability === 'object', 'observability must be an object');
  for (const key of [
    'waitId',
    'receiptStatus',
    'continueCount',
    'durationMs',
    'totalDurationMs',
    'exitReason',
    'modelTurns',
  ]) {
    assert.ok(
      Object.prototype.hasOwnProperty.call(observability, key),
      `observability.${key} is required`,
    );
  }
  assert.equal(observability.waitId, waitId);
  assert.equal(typeof observability.receiptStatus, 'string');
  assert.equal(typeof observability.continueCount, 'number');
  assert.equal(typeof observability.durationMs, 'number');
  assert.equal(typeof observability.totalDurationMs, 'number');
  assert.equal(typeof observability.exitReason, 'string');
  assert.ok(observability.exitReason.length > 0, 'exitReason must be non-empty');
  assert.equal(typeof observability.modelTurns, 'number');
}

async function readReceipt(fixture, waitId, method = 'GET') {
  if (method === 'POST') {
    return requestJson(`${fixture.base}/bridge/wait/receipt`, {
      method: 'POST',
      headers: fixture.headers,
      body: { waitId },
    });
  }
  return requestJson(
    `${fixture.base}/bridge/wait/receipt?waitId=${encodeURIComponent(waitId)}`,
    { headers: fixture.headers },
  );
}

async function postWait(fixture, body) {
  return requestJson(`${fixture.base}/bridge/wait-turn`, {
    method: 'POST',
    headers: fixture.headers,
    body,
  });
}

async function postBatch(fixture, body) {
  return requestJson(`${fixture.base}/bridge/wait-batch`, {
    method: 'POST',
    headers: fixture.headers,
    body,
  });
}

/* ------------------------------------------------------------------ *
 * a) Single-target Wait Receipt statuses + exact / non-destructive reads
 * ------------------------------------------------------------------ */

test('a) single wait-turn writes exact receipts; GET/POST reads are non-destructive', async (t) => {
  const fixture = await startFixture(t);
  const { store, host } = fixture;

  // completed
  const completedSession = 'sess-a-completed';
  seedSession(store, host, completedSession, {
    running: false,
    events: [
      { seq: 1, type: 'user/message', data: { content: [{ type: 'text', text: 'question' }] } },
      { seq: 2, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'answer' }] } } },
    ],
  });
  const completed = await postWait(fixture, {
    sessionId: completedSession,
    sinceSeq: 0,
    timeoutSec: 0,
    roles: ['user', 'assistant'],
    messagesMode: 'all',
    waitId: 'wrc_a_completed',
  });
  assert.equal(completed.status, 200);
  assert.equal(completed.json.ok, true);
  assert.equal(completed.json.waitId, 'wrc_a_completed');
  assert.equal(completed.json.receiptStatus, 'completed');
  assert.equal(completed.json.exitReason, 'completed');
  assertObservability(completed.json.observability, 'wrc_a_completed');
  assert.equal(completed.json.targetCursors.length, 1);
  assert.equal(completed.json.targetCursors[0].receiptStatus, 'completed');
  assert.equal(completed.json.targetCursors[0].nextSeq, 2);

  // non-destructive repeated reads (GET x2 + POST)
  const get1 = await readReceipt(fixture, 'wrc_a_completed', 'GET');
  assert.equal(get1.status, 200);
  assert.equal(get1.json.ok, true);
  assert.equal(get1.json.found, true);
  assert.equal(get1.json.waitId, 'wrc_a_completed');
  const receipt = get1.json.receipt;
  assert.equal(receipt.waitId, 'wrc_a_completed');
  assert.equal(receipt.receiptStatus, 'completed');
  assert.equal(receipt.continueCount, 0);
  assert.equal(receipt.durationMs, receipt.totalDurationMs);
  assertObservability(receipt.observability, 'wrc_a_completed');
  assert.ok(receipt.initialSnapshot && receipt.latestSnapshot);
  assert.equal(receipt.targets.length, 1);
  assert.deepEqual(receipt.targets, receipt.targetCursors);
  assert.deepEqual(
    receipt.mergedTargets[0].messages.map((message) => message.seq),
    [1, 2],
  );
  const get2 = await readReceipt(fixture, 'wrc_a_completed', 'GET');
  const post = await readReceipt(fixture, 'wrc_a_completed', 'POST');
  assert.equal(get2.status, 200);
  assert.equal(post.status, 200);
  assert.deepEqual(get2.json.receipt, receipt, 'second GET must not mutate the receipt');
  assert.deepEqual(post.json.receipt, receipt, 'POST read must not mutate the receipt');
  assert.equal(get2.json.receipt.continueCount, 0);

  // still_running_budget
  const running = 'sess-a-running';
  seedSession(store, host, running, { running: true, events: [] });
  const runningRes = await postWait(fixture, {
    sessionId: running,
    sinceSeq: 0,
    timeoutSec: 0.02,
    waitId: 'wrc_a_running',
  });
  assert.equal(runningRes.status, 200);
  assert.equal(runningRes.json.receiptStatus, 'still_running_budget');
  assert.equal(runningRes.json.targetCursors[0].nextSeq, 0);
  assert.equal(runningRes.json.targetCursors[0].sinceSeq, 0);
  assert.equal(runningRes.json.targetCursors[0].running, true);
  assert.equal(runningRes.json.observability.receiptStatus, 'still_running_budget');

  // urgent (pending ask)
  const urgent = 'sess-a-urgent';
  seedSession(store, host, urgent, { running: true, events: [] });
  const ask = store.createAsk({ sessionId: urgent, question: 'Apply now?' });
  assert.ok(ask && ask.id, 'pending ask must be created');
  const urgentRes = await postWait(fixture, {
    sessionId: urgent,
    sinceSeq: 0,
    timeoutSec: 0,
    waitId: 'wrc_a_urgent',
  });
  assert.equal(urgentRes.status, 200);
  assert.equal(urgentRes.json.receiptStatus, 'urgent');
  assert.equal(urgentRes.json.targetCursors[0].urgent, true);
  assert.equal(urgentRes.json.targetCursors[0].urgentReason, 'urgent_ask');
  assert.equal(urgentRes.json.exitReason, 'urgent_ask');

  // cancelled (session-level cancel reason)
  const cancelled = 'sess-a-cancelled';
  seedSession(store, host, cancelled, { running: true, events: [] });
  store.noteSessionCancelled(cancelled, 'user stopped it');
  const cancelledRes = await postWait(fixture, {
    sessionId: cancelled,
    sinceSeq: 0,
    timeoutSec: 0,
    waitId: 'wrc_a_cancelled',
  });
  assert.equal(cancelledRes.status, 200);
  assert.equal(cancelledRes.json.receiptStatus, 'cancelled');
  assert.equal(cancelledRes.json.exitReason, 'cancelled');
  assert.equal(cancelledRes.json.targetCursors[0].receiptStatus, 'cancelled');

  // missing waitId / unknown waitId / "guess the latest" all return 404.
  const missing = await readReceipt(fixture, 'wrc_does_not_exist', 'GET');
  assert.equal(missing.status, 404);
  assert.equal(missing.json.ok, false);
  assert.equal(missing.json.found, false);
  assert.equal(missing.json.code, 'WAIT_RECEIPT_NOT_FOUND');
  assert.equal(missing.json.waitId, 'wrc_does_not_exist');
  const blank = await requestJson(`${fixture.base}/bridge/wait/receipt`, { headers: fixture.headers });
  assert.equal(blank.status, 404);
  assert.equal(blank.json.code, 'WAIT_RECEIPT_NOT_FOUND');
  const onlySession = await requestJson(
    `${fixture.base}/bridge/wait/receipt?sessionId=${encodeURIComponent(completedSession)}`,
    { headers: fixture.headers },
  );
  assert.equal(onlySession.status, 404, 'must never guess a receipt from a sessionId');
  const missingPost = await requestJson(`${fixture.base}/bridge/wait/receipt`, {
    method: 'POST',
    headers: fixture.headers,
    body: { waitId: 'wrc_missing_post' },
  });
  assert.equal(missingPost.status, 404);
  assert.equal(missingPost.json.code, 'WAIT_RECEIPT_NOT_FOUND');
});

test('a2) expired wait receipt returns 404 WAIT_RECEIPT_NOT_FOUND', async (t) => {
  const clock = { now: 1_000 };
  const store = new BridgeStore({
    waitReceiptTtlMs: 40,
    waitReceiptNow: () => clock.now,
  });
  const fixture = await startFixture(t, { store });
  const sessionId = 'sess-a-expired';
  seedSession(store, fixture.host, sessionId, {
    running: false,
    events: [{ seq: 1, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'done' }] } } }],
  });

  const write = await postWait(fixture, { sessionId, sinceSeq: 0, timeoutSec: 0, waitId: 'wrc_a_expire' });
  assert.equal(write.status, 200);
  assert.equal(write.json.receiptStatus, 'completed');

  const fresh = await readReceipt(fixture, 'wrc_a_expire');
  assert.equal(fresh.status, 200);
  assert.equal(fresh.json.found, true);

  clock.now = 1_100;
  const expired = await readReceipt(fixture, 'wrc_a_expire');
  assert.equal(expired.status, 404);
  assert.equal(expired.json.code, 'WAIT_RECEIPT_NOT_FOUND');
  assert.equal(expired.json.waitId, 'wrc_a_expire');
  assert.equal(store.waitReceipts.size, 0, 'expired receipt is evicted on read');
});

/* ------------------------------------------------------------------ *
 * b) Same-waitId continuation merges without losing events
 * ------------------------------------------------------------------ */

test('b) same waitId continuation increments counters and merges messages by seq', async (t) => {
  const fixture = await startFixture(t);
  const { store, host } = fixture;
  const sessionId = 'sess-b-continue';
  seedSession(store, host, sessionId, {
    running: true,
    events: [
      { seq: 1, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'part 1' }] } } },
    ],
  });
  const waitId = 'wrc_b_continue';

  const first = await postWait(fixture, { sessionId, sinceSeq: 0, timeoutSec: 0.02, waitId });
  assert.equal(first.status, 200);
  assert.equal(first.json.receiptStatus, 'still_running_budget');
  assert.equal(first.json.messages.length, 1);
  const receipt1 = (await readReceipt(fixture, waitId)).json.receipt;
  assert.equal(receipt1.continueCount, 0);
  assert.equal(receipt1.totalDurationMs, receipt1.durationMs);
  assert.equal(receipt1.initialSnapshot.messages.length, 1);

  host.appendEvent(sessionId, 'assistant/message', 'part 2');
  host.stateOf(sessionId).running = false;
  store.noteSessionActivity(sessionId, false);
  const second = await postWait(fixture, {
    sessionId,
    sinceSeq: 0,
    timeoutSec: 0.05,
    messagesMode: 'all',
    waitId,
  });
  assert.equal(second.status, 200);
  assert.equal(second.json.waitId, waitId);
  assert.equal(second.json.receiptStatus, 'completed');
  assert.equal(second.json.messages.length, 2);

  const receipt2 = (await readReceipt(fixture, waitId)).json.receipt;
  assert.equal(receipt2.continueCount, 1);
  assert.equal(receipt2.totalDurationMs, receipt1.durationMs + receipt2.durationMs);
  assert.ok(receipt2.totalDurationMs >= receipt1.totalDurationMs);
  assert.equal(receipt2.observability.continueCount, 1);
  assert.equal(receipt2.observability.totalDurationMs, receipt2.totalDurationMs);
  assert.equal(receipt2.initialSnapshot.messages.length, 1, 'initial snapshot stays the first round');
  assert.equal(receipt2.latestSnapshot.messages.length, 2, 'latest snapshot is the second round');
  const merged = receipt2.mergedTargets[0].messages;
  assert.deepEqual(
    merged.map((message) => message.seq),
    [1, 2],
    'merged messages are deduped by seq and sorted',
  );
  assert.deepEqual(
    merged.map((message) => message.text),
    ['part 1', 'part 2'],
  );
  assert.equal(merged.length, 2, 'no duplicated message across rounds');
  assert.equal(receipt2.targetCursors[0].nextSeq, 2);
});

/* ------------------------------------------------------------------ *
 * c) Batch per-target cursors + urgent priority
 * ------------------------------------------------------------------ */

test('c) batch targetCursors advance delivered targets, hold running targets, and urgent wins', async (t) => {
  const fixture = await startFixture(t);
  const { store, host } = fixture;

  const done = 'sess-c-done';
  seedSession(store, host, done, {
    running: false,
    events: [{ seq: 1, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'finished' }] } } }],
  });
  const stillRunning = 'sess-c-run';
  seedSession(store, host, stillRunning, { running: true, events: [] });
  const waitId = 'wrc_c_batch_mix';
  const batch = await postBatch(fixture, {
    targets: [
      { sessionId: done, sinceSeq: 0 },
      { sessionId: stillRunning, sinceSeq: 0 },
    ],
    timeoutSec: 0.03,
    waitId,
  });
  assert.equal(batch.status, 200);
  assert.equal(batch.json.ok, true);
  assert.equal(batch.json.waitId, waitId);
  assert.equal(batch.json.receiptStatus, 'still_running_budget');
  assertObservability(batch.json.observability, waitId);
  const cursors = batch.json.targetCursors;
  assert.equal(cursors.length, 2);
  assert.equal(cursors[0].sessionId, done);
  assert.equal(cursors[0].replyReceived, true);
  assert.equal(cursors[0].receiptStatus, 'completed');
  assert.equal(cursors[0].nextSeq, 1, 'completed target advances nextSeq');
  assert.equal(cursors[1].sessionId, stillRunning);
  assert.equal(cursors[1].replyReceived, false);
  assert.equal(cursors[1].running, true);
  assert.equal(cursors[1].sinceSeq, 0);
  assert.equal(cursors[1].nextSeq, 0, 'running target with no messages keeps sinceSeq');
  const receipt = (await readReceipt(fixture, waitId)).json.receipt;
  assert.deepEqual(receipt.targets, batch.json.targetCursors);
  assert.deepEqual(receipt.targetCursors, batch.json.targetCursors);
  assert.equal(receipt.observability.receiptStatus, 'still_running_budget');

  // urgent approval must outrank the completed target and the still-running one
  const completedTarget = 'sess-c-urgent-done';
  seedSession(store, host, completedTarget, {
    running: false,
    events: [{ seq: 1, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'ready' }] } } }],
  });
  const waitingTarget = 'sess-c-urgent-approval';
  seedSession(store, host, waitingTarget, { running: true, events: [] });
  const urgentWaitId = 'wrc_c_batch_urgent';
  const pending = postBatch(fixture, {
    targets: [
      { sessionId: completedTarget, sinceSeq: 0 },
      { sessionId: waitingTarget, sinceSeq: 0 },
    ],
    timeoutSec: 1.5,
    returnWhen: 'all_or_urgent',
    waitId: urgentWaitId,
  });
  const timer = setTimeout(() => {
    store.createApproval({ sessionId: waitingTarget, action: 'rm -rf build', risk: 'high' });
  }, 30);
  let urgentRes;
  try {
    urgentRes = await pending;
  } finally {
    clearTimeout(timer);
  }
  assert.equal(urgentRes.status, 200);
  assert.equal(urgentRes.json.receiptStatus, 'urgent');
  assert.equal(urgentRes.json.exitReason, 'urgent_approval');
  assert.equal(urgentRes.json.wakeReason, 'urgent_approval');
  assert.equal(urgentRes.json.targetCursors[0].receiptStatus, 'completed');
  assert.equal(urgentRes.json.targetCursors[1].receiptStatus, 'urgent');
  assert.equal(urgentRes.json.targetCursors[1].urgent, true);
  assert.equal(urgentRes.json.targetCursors[1].urgentReason, 'urgent_approval');
  assert.equal(urgentRes.json.targetCursors[1].nextSeq, 0);
  assertObservability(urgentRes.json.observability, urgentWaitId);
  const urgentReceipt = (await readReceipt(fixture, urgentWaitId)).json.receipt;
  assert.equal(urgentReceipt.receiptStatus, 'urgent');
  assert.deepEqual(urgentReceipt.targets, urgentRes.json.targetCursors);

  // stalled target also classifies as urgent (summary.stalled > 0)
  const stallA = 'sess-c-stall-a';
  const stallB = 'sess-c-stall-b';
  seedSession(store, host, stallA, { running: true, events: [] });
  seedSession(store, host, stallB, { running: true, events: [] });
  const stallRes = await postBatch(fixture, {
    targets: [
      { sessionId: stallA, sinceSeq: 0 },
      { sessionId: stallB, sinceSeq: 0 },
    ],
    timeoutSec: 0.4,
    stallTimeoutSec: 0.04,
    returnWhen: 'all_or_urgent',
    waitId: 'wrc_c_batch_stall',
  });
  assert.equal(stallRes.status, 200);
  assert.equal(stallRes.json.receiptStatus, 'urgent');
  assert.ok(String(stallRes.json.wakeReason).startsWith('urgent_'));
  assert.ok(stallRes.json.summary.stalled > 0);

  // waiting_for_user target also classifies as urgent
  const questionTarget = 'sess-c-question';
  seedSession(store, host, questionTarget, { running: true, events: [] });
  store.noteProgress(questionTarget, 'running_tool', 'ask_user_question');
  const questionDone = 'sess-c-question-done';
  seedSession(store, host, questionDone, {
    running: false,
    events: [{ seq: 1, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'ok' }] } } }],
  });
  const questionRes = await postBatch(fixture, {
    targets: [
      { sessionId: questionDone, sinceSeq: 0 },
      { sessionId: questionTarget, sinceSeq: 0 },
    ],
    timeoutSec: 0,
    returnWhen: 'all_or_urgent',
    waitId: 'wrc_c_batch_question',
  });
  assert.equal(questionRes.status, 200);
  assert.equal(questionRes.json.receiptStatus, 'urgent');
  assert.equal(questionRes.json.targetCursors[1].urgent, true);
  assert.equal(questionRes.json.targetCursors[1].urgentReason, 'urgent_user_question');
  assert.equal(questionRes.json.targetCursors[1].nextSeq, 0);
});

/* ------------------------------------------------------------------ *
 * d) /bridge/session/create idempotency + optional short wait
 * ------------------------------------------------------------------ */

test('turn_end continuation observes completion without a new message', async (t) => {
  const fixture = await startFixture(t);
  const { store, host } = fixture;
  const sessionId = 'streaming';
  const state = seedSession(store, host, sessionId, { running: true });
  host.appendEvent(sessionId, 'assistant/message', 'final text');
  const wait = (sinceSeq) => postWait(fixture, { sessionId, sinceSeq, timeoutSec: 0, waitMode: 'turn_end' });
  const { json: partial } = await wait(0);
  assert.equal(partial.messages[0].text, 'final text');
  const cursor = partial.targetCursors[0];
  assert.equal(cursor.running, true);
  assert.equal(cursor.nextSeq, 0);
  assert.equal(partial.nextSeq, cursor.nextSeq);
  state.running = false;
  store.noteSessionActivity(sessionId, false);
  const { json: complete } = await wait(cursor.nextSeq);
  assert.equal(complete.receiptStatus, 'completed');
  assert.equal(complete.targetCursors[0].nextSeq, 1);
  assert.equal(complete.nextSeq, complete.targetCursors[0].nextSeq);
  assert.equal(complete.messages[0].text, 'final text');
});

test('final_only waits ignore explicit drafts and preserve the cursor until a final answer arrives', async (t) => {
  const fixture = await startFixture(t);
  const sessionId = 'draft';
  const message = (seq, text, flags = {}, messageFlags = {}) => ({
    seq, type: 'assistant/message', data: {
      ...flags, message: { ...messageFlags, content: [{ type: 'text', text }] },
    },
  });
  const state = seedSession(fixture.store, fixture.host, sessionId, { events: [
    message(1, 'draft', { final: false }), message(2, 'working', { partial: true }),
    message(3, 'preview', {}, { final: false }),
  ] });
  const wait = async (messagesMode) => (await postWait(fixture, {
    sessionId, sinceSeq: 0, timeoutSec: 0, waitMode: 'turn_end', messagesMode,
  })).json;
  const interim = await wait('final_only');
  assert.equal(interim.receiptStatus, 'timeout');
  assert.equal(interim.nextSeq, 0);
  assert.deepEqual((await wait('all')).messages.map(m => m.text), ['draft', 'working', 'preview']);
  state.events.push(message(4, 'answer'));
  const final = await wait('final_only');
  assert.equal(final.receiptStatus, 'completed');
  assert.equal(final.nextSeq, 4);
  assert.deepEqual(final.messages.map(m => m.text), ['answer']);
});

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

test('concurrent retries share creation, reject conflicts and keep separate wait budgets', async (t) => {
  const { host, base, headers } = await startFixture(t);
  const controller = host.ctx.get('sessionController');
  const create = controller.create.bind(controller);
  const entered = deferred();
  const release = deferred();
  controller.create = async (...args) => {
    entered.resolve();
    await release.promise;
    return create(...args);
  };
  const post = (params = {}) => requestJson(`${base}/bridge/session/create`, {
    method: 'POST', headers,
    body: { cwd: wsA, requestId: 'race', prompt: 'once', forceNew: true, ...params },
  });
  const first = post();
  await entered.promise;
  const second = post({ waitTimeoutSec: 2 });
  try {
    const conflict = await post({ prompt: 'different' });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.json.code, 'IDEMPOTENCY_CONFLICT');
  } finally {
    release.resolve();
  }
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.json.ok, true);
  assert.equal(b.json.sessionId, a.json.sessionId);
  assert.equal(b.json.idempotentHit, true);
  assert.equal(b.json.waitCompleted, true);
  assert.equal(host.calls.create, 1);
  assert.equal(host.calls.prompt, 1);
});

test('d) create-session requestId idempotency, waitTimeoutSec completion/timeout/clamp', async (t) => {
  const fixture = await startFixture(t);
  const { host, base, headers } = fixture;

  const createBody = {
    cwd: wsA,
    title: 'w1a create',
    prompt: 'do the thing',
    forceNew: true,
    requestId: 'req-w1a-d-1',
    waitTimeoutSec: 0.5,
    waitId: 'wrc_d_complete',
  };
  const created = await requestJson(`${base}/bridge/session/create`, {
    method: 'POST',
    headers,
    body: createBody,
  });
  assert.equal(created.status, 200);
  const first = created.json;
  assert.equal(first.ok, true);
  assert.equal(typeof first.sessionId, 'string');
  assert.equal(first.waitCompleted, true);
  assert.equal(first.waitId, 'wrc_d_complete');
  assert.equal(first.receiptStatus, 'completed');
  assert.equal(first.waitStatus, 'completed');
  assert.equal(typeof first.nextSeq, 'number');
  assert.ok(first.nextSeq >= 1);
  assertObservability(first.observability, 'wrc_d_complete');
  assert.equal(first.observability.receiptStatus, 'completed');
  assert.equal(first.observability.modelTurns, 1);
  assert.ok(first.waitResult && Array.isArray(first.waitResult.messages));
  assert.ok(first.waitResult.messages.length >= 1);
  assert.equal(host.calls.create, 1);
  assert.equal(host.calls.prompt, 1);

  // identical requestId + identical params: no second create / prompt
  const reused = await requestJson(`${base}/bridge/session/create`, {
    method: 'POST',
    headers,
    body: createBody,
  });
  assert.equal(reused.status, 200);
  const second = reused.json;
  assert.equal(second.ok, true);
  assert.equal(second.sessionId, first.sessionId);
  assert.equal(second.reused, true);
  assert.equal(second.idempotentHit, true);
  assert.equal(second.waitCompleted, true);
  assert.equal(host.calls.create, 1, 'idempotent reuse must not create again');
  assert.equal(host.calls.prompt, 1, 'idempotent reuse must not prompt again');

  // same requestId + different params: 409 conflict
  const conflict = await requestJson(`${base}/bridge/session/create`, {
    method: 'POST',
    headers,
    body: { ...createBody, title: 'different title' },
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.json.ok, false);
  assert.equal(conflict.json.code, 'IDEMPOTENCY_CONFLICT');
  assert.equal(conflict.json.requestId, 'req-w1a-d-1');
  assert.equal(host.calls.create, 1);
  assert.equal(host.calls.prompt, 1);

  // waitTimeoutSec budget expiry: still HTTP 200 + required fields
  const timeoutBody = {
    cwd: wsA,
    title: 'w1a timeout',
    prompt: 'never finishes [no-finish]',
    forceNew: true,
    requestId: 'req-w1a-d-timeout',
    waitTimeoutSec: 0.05,
    waitId: 'wrc_d_timeout',
  };
  const timedOut = await requestJson(`${base}/bridge/session/create`, {
    method: 'POST',
    headers,
    body: timeoutBody,
  });
  assert.equal(timedOut.status, 200);
  const timeoutRes = timedOut.json;
  assert.equal(timeoutRes.ok, true);
  assert.equal(typeof timeoutRes.sessionId, 'string');
  assert.equal(timeoutRes.waitId, 'wrc_d_timeout');
  assert.equal(timeoutRes.receiptStatus, 'still_running_budget');
  assert.equal(timeoutRes.waitCompleted, false);
  assert.equal(timeoutRes.waitStatus, 'timeout');
  assert.equal(timeoutRes.nextSeq, 0);
  assertObservability(timeoutRes.observability, 'wrc_d_timeout');
  assert.equal(timeoutRes.observability.receiptStatus, 'still_running_budget');
  assert.ok(timeoutRes.waitResult && Array.isArray(timeoutRes.waitResult.messages));
  const timeoutReceipt = (await readReceipt(fixture, 'wrc_d_timeout')).json.receipt;
  assert.equal(timeoutReceipt.receiptStatus, 'still_running_budget');
  assert.equal(timeoutReceipt.targetCursors[0].nextSeq, 0);

  // waitTimeoutSec > 150 is clamped (fast completion still returns promptly)
  const clampBody = {
    cwd: wsA,
    title: 'w1a clamp',
    prompt: 'clamp finishes fast',
    forceNew: true,
    requestId: 'req-w1a-d-clamp',
    waitTimeoutSec: 999,
    waitId: 'wrc_d_clamp',
  };
  const clamped = await requestJson(`${base}/bridge/session/create`, {
    method: 'POST',
    headers,
    body: clampBody,
  });
  assert.equal(clamped.status, 200);
  assert.equal(clamped.json.waitClamped, true);
  assert.equal(clamped.json.receiptStatus, 'completed');
  assert.equal(clamped.json.waitCompleted, true);
  assert.equal(clamped.json.waitId, 'wrc_d_clamp');
  assert.equal(host.calls.create, 3);
  assert.equal(host.calls.prompt, 3);
});

/* ------------------------------------------------------------------ *
 * e) Minimal observability fields
 * ------------------------------------------------------------------ */

test('e) observability fields are complete and modelTurns counts assistant messages', async (t) => {
  const fixture = await startFixture(t);
  const { store, host } = fixture;
  const sessionId = 'sess-e-obs';
  seedSession(store, host, sessionId, {
    running: false,
    events: [
      { seq: 1, type: 'user/message', data: { content: [{ type: 'text', text: 'q' }] } },
      { seq: 2, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'a1' }] } } },
      { seq: 3, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'a2' }] } } },
    ],
  });

  const waitId = 'wrc_e_wait';
  const waitRes = await postWait(fixture, {
    sessionId,
    sinceSeq: 0,
    timeoutSec: 0,
    roles: ['assistant'],
    messagesMode: 'all',
    waitId,
  });
  assert.equal(waitRes.status, 200);
  assert.equal(waitRes.json.receiptStatus, 'completed');
  assertObservability(waitRes.json.observability, waitId);
  assert.equal(waitRes.json.observability.receiptStatus, 'completed');
  assert.equal(waitRes.json.observability.exitReason, 'completed');
  assert.equal(waitRes.json.observability.modelTurns, 2);
  assert.equal(waitRes.json.observability.continueCount, 0);
  assert.equal(waitRes.json.observability.durationMs, waitRes.json.observability.totalDurationMs);
  assert.equal(waitRes.json.targetCursors[0].modelTurns, 2);
  const receipt = (await readReceipt(fixture, waitId)).json.receipt;
  assertObservability(receipt.observability, waitId);
  assert.equal(receipt.observability.modelTurns, 2);

  const secondSession = 'sess-e-obs-2';
  seedSession(store, host, secondSession, {
    running: false,
    events: [{ seq: 1, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'b1' }] } } }],
  });
  const batch = await postBatch(fixture, {
    targets: [
      { sessionId, sinceSeq: 0 },
      { sessionId: secondSession, sinceSeq: 0 },
    ],
    timeoutSec: 0,
    messagesMode: 'all',
    waitId: 'wrc_e_batch',
  });
  assert.equal(batch.status, 200);
  assert.equal(batch.json.receiptStatus, 'completed');
  assertObservability(batch.json.observability, 'wrc_e_batch');
  assert.equal(batch.json.observability.modelTurns, 3, 'batch modelTurns is the per-target sum');
  assert.equal(batch.json.targetCursors[0].modelTurns, 2);
  assert.equal(batch.json.targetCursors[1].modelTurns, 1);
});

/* ------------------------------------------------------------------ *
 * f) Client schema advertisement (static source check, no subprocess)
 * ------------------------------------------------------------------ */

test('f) AGY client schemas advertise waitId / requestId / waitTimeoutSec', () => {
  const clientPath = path.join(REPO_ROOT, 'agy-plugin', 'bin', 'dsh-bridge-mcp.mjs');
  const source = fs.readFileSync(clientPath, 'utf8');
  const schemaSlice = (name) => {
    const marker = `name: '${name}'`;
    const start = source.indexOf(marker);
    assert.ok(start >= 0, `${name} tool must exist`);
    const next = source.indexOf("\n  {\n    name: '", start + marker.length);
    return source.slice(start, next === -1 ? source.length : next);
  };

  const waitSchema = schemaSlice('dsh_wait');
  assert.match(waitSchema, /waitId:\s*\{\s*type:\s*'string'/, 'dsh_wait must accept waitId');

  const createSchema = schemaSlice('dsh_create_session');
  assert.match(createSchema, /requestId:\s*\{\s*type:\s*'string'/, 'create session must accept requestId');
  assert.match(
    createSchema,
    /waitTimeoutSec:\s*\{\s*type:\s*'number'/,
    'create session must accept waitTimeoutSec',
  );
  assert.match(createSchema, /waitId:\s*\{\s*type:\s*'string'/, 'create session must accept waitId');

  assert.match(
    source,
    /Math\.min\(180_000,\s*Math\.ceil\(Math\.min\(150,\s*createWaitTimeoutSec\)\)\s*\*\s*1000\s*\+\s*25_000\)/,
    'create-session HTTP timeout must grow with waitTimeoutSec',
  );
});

/* ------------------------------------------------------------------ *
 * Module-level sanity: WaitReceiptStore LRU + merge helper
 * ------------------------------------------------------------------ */

test('WaitReceiptStore enforces LRU cap and TTL with injectable clock', () => {
  const clock = { now: 0 };
  const receipts = new WaitReceiptStore({ maxEntries: 2, ttlMs: 100, now: () => clock.now });
  const record = (waitId) =>
    receipts.record({
      waitId,
      kind: 'wait',
      durationMs: 1,
      response: {
        ok: true,
        sessionId: `s-${waitId}`,
        replyReceived: true,
        messages: [{ seq: 1, role: 'assistant', text: waitId }],
        lastSeq: 1,
      },
    });

  record('wrc_lru_a');
  record('wrc_lru_b');
  assert.equal(receipts.size, 2);
  record('wrc_lru_c');
  assert.equal(receipts.size, 2);
  assert.equal(receipts.get('wrc_lru_a'), null, 'least-recently-used receipt is evicted');
  assert.ok(receipts.get('wrc_lru_b'));
  // reading b made it recent; adding d evicts c instead of b
  record('wrc_lru_d');
  assert.ok(receipts.get('wrc_lru_b'));
  assert.equal(receipts.get('wrc_lru_c'), null);

  clock.now = 250;
  assert.equal(receipts.get('wrc_lru_b'), null, 'expired receipt is not returned');
  assert.equal(receipts.peek('wrc_lru_d'), null);

  assert.deepEqual(
    mergeMessages(
      [
        { seq: 2, role: 'assistant', text: 'two' },
        { seq: 1, role: 'assistant', text: 'one' },
      ],
      [
        { seq: 2, role: 'assistant', text: 'two-updated' },
        { seq: 3, role: 'assistant', text: 'three' },
      ],
    ),
    [
      { seq: 1, role: 'assistant', text: 'one' },
      { seq: 2, role: 'assistant', text: 'two-updated' },
      { seq: 3, role: 'assistant', text: 'three' },
    ],
  );
});
