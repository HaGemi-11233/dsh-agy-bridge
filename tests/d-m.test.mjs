/**
 * Batch D（方案 A）Wave 3 - Chunk M acceptance for the dual bridge client.
 *
 * Covers:
 *   - AbortSignal propagation in the dual bridge-client and cancellation-domain
 *     isolation from shared dedupe state;
 *   - dsh_dispatch_chunks optional merged first wait (exec first, read wait,
 *     sinceSeq, no re-dispatch on wait failure);
 *   - negative timeoutSec / waitTimeoutSec rejection;
 *   - dsh_settings / dsh_session_manage / dsh_handoff_draft / dsh_pilots;
 *   - dual ConversationService track-A archive/undo with CSRF redaction.
 *
 * Every path lives under os.tmpdir(); no child process is spawned.
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import {
  callBridge,
  createBridgeAbortError,
  resetBridgeClientStateForTests,
} from '../agy-plugin/bin/lib/bridge-client.mjs';
import { handleToolCall } from '../agy-plugin/bin/dsh-bridge-mcp.mjs';

const temporaryDirs = [];
after(() => {
  for (const dir of temporaryDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore cleanup */
    }
  }
});

function tempDir(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `d-m-dual-${label}-`));
  temporaryDirs.push(dir);
  return dir;
}

const ENV_KEYS = [
  'DSH_AGY_BRIDGE_FILE',
  'DSH_BRIDGE_CLIENT_ID',
  'DSH_BRIDGE_VERBOSE_RESPONSE',
  'ANTIGRAVITY_LS_ADDRESS',
  'ANTIGRAVITY_CSRF_TOKEN',
  'ANTIGRAVITY_CONVERSATION_ID',
  'DSH_BRIDGE_CALLER_SESSION_ID',
  'DSH_CALLER_SESSION_ID',
];

async function withEnv(overrides, fn) {
  const previous = {};
  for (const key of ENV_KEYS) previous[key] = process.env[key];
  try {
    for (const [key, value] of Object.entries(overrides)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = String(value);
    }
    return await fn();
  } finally {
    for (const key of ENV_KEYS) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
}

function sendJson(res, payload, status = 200) {
  if (res.writableEnded) return;
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(payload));
}

function startServer(handler) {
  const requests = [];
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('error', () => {});
    res.on('error', () => {});
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', async () => {
      let body = null;
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        body = raw === '' ? null : JSON.parse(raw);
      } catch {
        body = null;
      }
      const record = {
        method: req.method,
        pathname: new URL(req.url || '/', 'http://127.0.0.1').pathname,
        headers: req.headers,
        body,
        aborted: false,
        res,
      };
      res.on('close', () => {
        if (!res.writableEnded) record.aborted = true;
      });
      requests.push(record);
      try {
        const result = await handler(record, requests);
        if (!result || res.writableEnded) return;
        sendJson(res, result.body !== undefined ? result.body : result, result.status || 200);
      } catch {
        if (!res.writableEnded) sendJson(res, { ok: false, code: 'MOCK_FAILED' }, 500);
      }
    });
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        requests,
        async close() {
          for (const socket of sockets) socket.destroy();
          await new Promise((done) => server.close(() => done()));
        },
      });
    });
  });
}

function writeDiscovery(dir, port, extra = {}) {
  const file = path.join(dir, 'dsh-agy-bridge.json');
  fs.writeFileSync(
    file,
    JSON.stringify(
      {
        version: 1,
        clientId: 'agy',
        host: '127.0.0.1',
        port,
        bootId: 'boot-dm-dual',
        secret: 'legacy-secret-dm',
        secrets: {
          read: 'r'.repeat(32),
          exec: 'e'.repeat(32),
          consult: 'c'.repeat(32),
          hook: 'h'.repeat(32),
        },
        ...extra,
      },
      null,
      2,
    ),
    'utf8',
  );
  return file;
}

function waitFor(predicate, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      if (predicate()) return resolve();
      if (Date.now() - started > timeoutMs) return reject(new Error('waitFor timed out'));
      setTimeout(tick, 10);
    };
    tick();
  });
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function chunkRequest() {
  return {
    chunks: [{ chunkId: 'M', ownedFiles: ['a.mjs'], prompt: 'do the thing' }],
  };
}

/* ------------------------------------------------------------------ *
 * 1. Dual bridge-client AbortSignal
 * ------------------------------------------------------------------ */

test('D-M dual 1: bridge-client abort is explicit and isolated from dedupe state', async (t) => {
  const dir = tempDir('cancel');
  const server = await startServer(() => undefined);
  t.after(() => server.close());
  const discovery = writeDiscovery(dir, server.port);
  resetBridgeClientStateForTests();
  await withEnv({ DSH_AGY_BRIDGE_FILE: discovery }, async () => {
    await assert.rejects(
      () => callBridge('/bridge/status', { method: 'GET', signal: AbortSignal.abort() }),
      (error) => {
        assert.equal(error.code, 'BRIDGE_REQUEST_CANCELLED');
        assert.notEqual(error.code, 'DSH_BRIDGE_OFFLINE');
        assert.equal(error.name, 'AbortError');
        return true;
      },
    );
    assert.equal(server.requests.length, 0, 'pre-aborted request must not reach HTTP');

    const controller = new AbortController();
    const pending = callBridge('/bridge/wait', {
      method: 'POST',
      body: { sessionId: 'sess-dual-cancel' },
      timeoutMs: 60_000,
      signal: controller.signal,
    });
    await waitFor(() => server.requests.length === 1);
    controller.abort();
    await assert.rejects(pending, (error) => error.code === 'BRIDGE_REQUEST_CANCELLED');
    await waitFor(() => server.requests[0].aborted === true);
    await delay(50);
    assert.equal(server.requests.length, 1, 'abort must not trigger rediscovery/retry');

    const first = new AbortController();
    const second = new AbortController();
    const one = callBridge('/bridge/status', { method: 'GET', signal: first.signal });
    const two = callBridge('/bridge/status', { method: 'GET', signal: second.signal });
    await waitFor(() => server.requests.length === 3);
    assert.equal(
      server.requests.filter((request) => request.pathname === '/bridge/status').length,
      2,
      'independent cancellation domains must not share one inflight request',
    );
    first.abort();
    second.abort();
    await Promise.allSettled([one, two]);
    resetBridgeClientStateForTests();
    assert.equal(typeof createBridgeAbortError, 'function');
  });
});

/* ------------------------------------------------------------------ *
 * 2. dispatch merged first wait
 * ------------------------------------------------------------------ */

test('D-M dual 2: dispatch merges the first read wait with sinceSeq and keeps handles', async (t) => {
  const dir = tempDir('dispatch-merge');
  const server = await startServer((record) => {
    if (record.pathname === '/bridge/chunks/dispatch') {
      return {
        body: {
          ok: true,
          dispatched: [{ chunkId: 'M', ok: true, sessionId: 'sess-M', sinceSeq: 7 }],
          targets: [{ chunkId: 'M', sessionId: 'sess-M', sinceSeq: 7 }],
        },
      };
    }
    if (record.pathname === '/bridge/wait-batch') {
      return { body: { ok: true, waitStatus: 'completed', results: [{ chunkId: 'M', status: 'completed' }] } };
    }
    return { body: { ok: true } };
  });
  t.after(() => server.close());
  const discovery = writeDiscovery(dir, server.port);
  await withEnv({ DSH_AGY_BRIDGE_FILE: discovery }, async () => {
    const result = await handleToolCall('dsh_dispatch_chunks', {
      ...chunkRequest(),
      waitTimeoutSec: 5,
    });
    assert.deepEqual(
      server.requests.map((request) => request.pathname),
      ['/bridge/chunks/dispatch', '/bridge/wait-batch'],
    );
    assert.equal(server.requests[0].headers['x-bridge-secret'], 'e'.repeat(32));
    assert.equal(server.requests[1].headers['x-bridge-secret'], 'r'.repeat(32));
    assert.equal(server.requests[1].body.returnWhen, 'all_or_urgent');
    assert.equal(server.requests[1].body.waitMode, 'turn_end');
    assert.equal(server.requests[1].body.targets[0].sinceSeq, 7);
    assert.deepEqual(result.targets, [{ chunkId: 'M', sessionId: 'sess-M', sinceSeq: 7 }]);
    assert.equal(result.dispatched[0].sessionId, 'sess-M');
    assert.equal(result.firstWait.merged, true);
    assert.equal(result.firstWait.status, 'completed');
  });
});

test('D-M dual 3: dispatch first-wait failure keeps targets and never re-dispatches', async (t) => {
  const dir = tempDir('dispatch-fail');
  const server = await startServer((record) => {
    if (record.pathname === '/bridge/chunks/dispatch') {
      return {
        body: {
          ok: true,
          dispatched: [{ chunkId: 'M', ok: true, sessionId: 'sess-M', sinceSeq: 2 }],
          targets: [{ chunkId: 'M', sessionId: 'sess-M', sinceSeq: 2 }],
        },
      };
    }
    if (record.pathname === '/bridge/wait-batch') {
      return { status: 500, body: { ok: false, code: 'WAIT_FAILED', error: 'mock wait down' } };
    }
    return { body: { ok: true } };
  });
  t.after(() => server.close());
  const discovery = writeDiscovery(dir, server.port);
  await withEnv({ DSH_AGY_BRIDGE_FILE: discovery }, async () => {
    const result = await handleToolCall('dsh_dispatch_chunks', {
      ...chunkRequest(),
      waitTimeoutSec: 5,
    });
    assert.equal(server.requests.filter((r) => r.pathname === '/bridge/chunks/dispatch').length, 1);
    assert.equal(server.requests.filter((r) => r.pathname === '/bridge/wait-batch').length, 1);
    await delay(50);
    assert.equal(server.requests.filter((r) => r.pathname === '/bridge/chunks/dispatch').length, 1);
    assert.equal(result.waitStatus, 'wait_failed');
    assert.equal(result.targets[0].sessionId, 'sess-M');
    assert.equal(result.firstWait.status, 'failed');
    assert.equal(result.dispatched[0].sessionId, 'sess-M');
  });
});

/* ------------------------------------------------------------------ *
 * 3. negative budgets
 * ------------------------------------------------------------------ */

test('D-M dual 4: negative timeoutSec / waitTimeoutSec are rejected', async () => {
  const dir = tempDir('negative');
  await withEnv({ DSH_AGY_BRIDGE_FILE: path.join(dir, 'missing.json') }, async () => {
    await assert.rejects(
      () => handleToolCall('dsh_wait', { sessionId: 's', timeoutSec: -1 }),
      (error) => error.code === 'INVALID_TIMEOUT_SEC',
    );
    await assert.rejects(
      () => handleToolCall('dsh_dispatch_chunks', { ...chunkRequest(), waitTimeoutSec: -1 }),
      (error) => error.code === 'INVALID_WAIT_TIMEOUT_SEC',
    );
  });
});

/* ------------------------------------------------------------------ *
 * 4. four new tool entries
 * ------------------------------------------------------------------ */

test('D-M dual 5: settings/session-manage/handoff/pilots entries route correctly', async (t) => {
  const dir = tempDir('four-tools');
  const server = await startServer((record) => {
    if (record.pathname === '/bridge/settings') {
      return {
        body: {
          ok: true,
          revision: 3,
          view: {
            pilots: {
              asyncEventWake: { effectiveActive: true },
              codexLongWait: { effectiveActive: false },
            },
          },
        },
      };
    }
    if (record.pathname === '/bridge/sessions/manage') {
      return { body: { ok: true, groups: [] } };
    }
    if (record.pathname === '/bridge/handoff/draft') {
      return { body: { ok: true, handoff: { handoffKey: 'h-1' } } };
    }
    return { body: { ok: true } };
  });
  t.after(() => server.close());
  const discovery = writeDiscovery(dir, server.port);
  await withEnv({ DSH_AGY_BRIDGE_FILE: discovery }, async () => {
    const settings = await handleToolCall('dsh_settings', { action: 'get' });
    assert.equal(settings.revision, 3);

    const sessions = await handleToolCall('dsh_session_manage', { action: 'list' });
    assert.deepEqual(sessions.groups, []);

    const handoff = await handleToolCall('dsh_handoff_draft', {
      action: 'prepare',
      sourceSessionId: 'src-session',
      handoffKey: 'h-1',
    });
    assert.equal(handoff.handoff.handoffKey, 'h-1');
    const draftRequest = server.requests.find((request) => request.pathname === '/bridge/handoff/draft');
    assert.ok(draftRequest);
    assert.equal(draftRequest.method, 'POST');
    assert.equal(draftRequest.body.action, 'prepare');
    assert.equal(draftRequest.body.sourceSessionId, 'src-session');

    const pilots = await handleToolCall('dsh_pilots', { action: 'status' });
    assert.equal(pilots.ok, true);
    assert.equal(pilots.pilot.asyncEventWake, true);
    assert.equal(pilots.pilot.codexLongWait, false);
    assert.equal(pilots.waitSteerProbe.capabilityState, 'unverified');
    assert.equal(pilots.waitSteerProbe.failClosed, true);
    assert.equal(pilots.waitSteerProbe.verified, false);

    await assert.rejects(
      () => handleToolCall('dsh_pilots', { action: 'calibrate_host_budget', tierSec: 75 }),
      (error) => error.code === 'HOST_BUDGET_PROVE_UNAVAILABLE',
    );
  });
});

/* ------------------------------------------------------------------ *
 * 5. track A
 * ------------------------------------------------------------------ */

test('D-M dual 6: track A archive/undo goes straight to ConversationService without leaking CSRF', async (t) => {
  const dir = tempDir('track-a');
  const token = 'csrf-dual-secret-token';
  const conversations = new Map([
    [
      'c1',
      {
        id: 'c1',
        title: 'Keep my title',
        metadata: { projectId: 'proj-A', environmentId: 'env-1' },
        state: { runState: 'RUN_STATE_IDLE' },
        annotations: { archived: false, note: 'keep-note' },
      },
    ],
  ]);
  let nextId = 0;

  const serviceServer = await startServer((record) => {
    const method = record.pathname.split('/').pop();
    if (method === 'GetConversation') {
      const conversation = conversations.get(record.body?.conversationId);
      return { body: conversation ? { conversation } : {} };
    }
    if (method === 'CreateConversation') {
      nextId += 1;
      const id = `new-${nextId}`;
      const conversation = {
        id,
        title: record.body?.title || '',
        metadata: {
          projectId: record.body?.projectId,
          environmentId: record.body?.environmentId,
        },
        state: { runState: 'RUN_STATE_IDLE' },
        createdAt: Date.now(),
      };
      conversations.set(id, conversation);
      return { body: { conversation } };
    }
    if (method === 'ListConversations') {
      return { body: { conversations: Array.from(conversations.values()) } };
    }
    if (method === 'UpdateConversation') {
      const conversation = conversations.get(record.body?.conversationId);
      if (conversation && record.body?.annotations && typeof record.body.annotations === 'object') {
        conversation.annotations = { ...(conversation.annotations || {}), ...record.body.annotations };
      }
      return { body: { ok: true } };
    }
    return { body: {} };
  });
  t.after(() => serviceServer.close());

  const bridgeServer = await startServer(() => ({ body: { ok: true } }));
  t.after(() => bridgeServer.close());
  const discovery = writeDiscovery(dir, bridgeServer.port);

  await withEnv(
    {
      DSH_AGY_BRIDGE_FILE: discovery,
      ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${serviceServer.port}`,
      ANTIGRAVITY_CSRF_TOKEN: token,
    },
    async () => {
      const archived = await handleToolCall('dsh_session_manage', {
        action: 'archive',
        conversationId: 'c1',
      });
      assert.equal(archived.archived, true);
      assert.equal(archived.trackA, 'conversation_service');
      assert.equal(conversations.get('c1').annotations.archived, true);
      assert.equal(conversations.get('c1').annotations.note, 'keep-note');
      assert.equal(JSON.stringify(archived).includes(token), false);

      const undone = await handleToolCall('dsh_session_manage', { action: 'undo' });
      assert.equal(undone.archived, false);
      assert.equal(conversations.get('c1').annotations.archived, false);
      assert.equal(JSON.stringify(undone).includes(token), false);

      assert.equal(bridgeServer.requests.length, 0, 'track A must never forward the CSRF token');
      const headers = serviceServer.requests.map((request) => request.headers['x-codeium-csrf-token']);
      assert.ok(headers.length > 0);
      assert.ok(headers.every((value) => value === token));
    },
  );
});
