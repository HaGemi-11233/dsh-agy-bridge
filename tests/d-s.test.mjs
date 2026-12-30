/**
 * Batch D / Chunk S — server-side closeout for the dual (DSH <-> AGY) bridge.
 *
 * Covers:
 *   - `/bridge/settings`, `/bridge/sessions/manage`, `/bridge/handoff/draft`
 *     (top-level brief + handoff) and `/bridge/pilots` (long-wait fixed unsupported)
 *   - HTTP early-disconnect cleanup on `/bridge/wait-turn` and `/bridge/wait-batch`
 *     (normal POST must NOT be treated as a disconnect; background session survives)
 *   - `/bridge/chunks/dispatch` returns targets[].sinceSeq
 *   - the dual bridge server source contains no `codex_` token
 *
 * Everything runs in-process against a loopback HTTP bridge and an isolated
 * `os.tmpdir()` tree. Nothing reads or writes the default home directory.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BridgeStore } from '../dsh-plugin/lib/bridge-store.mjs';
import { startBridgeServer } from '../dsh-plugin/lib/bridge-server.mjs';

function makeHost({ listItems = null } = {}) {
  const sessions = new Map();
  const eventsBySession = new Map();
  let sequence = 0;
  const sessionController = {
    async list() {
      if (Array.isArray(listItems)) return { items: listItems };
      return {
        items: [...sessions.values()].map((session) => ({
          sessionId: session.sessionId,
          cwd: session.cwd,
          running: session.running === true,
          origin: 'user',
        })),
      };
    },
    async create(request) {
      sequence += 1;
      const sessionId = `s_ds_${sequence}`;
      sessions.set(sessionId, {
        sessionId,
        cwd: request?.cwd || '',
        running: false,
        origin: 'user',
      });
      return { sessionId };
    },
    async prompt() {
      return { ok: true };
    },
    async rename(request) {
      return { title: request?.title || '' };
    },
    async cancel(request) {
      return { ok: true, sessionId: request?.sessionId };
    },
  };
  const sessionQuery = {
    async readSession(sessionId) {
      return { events: eventsBySession.get(sessionId) || [] };
    },
  };
  const permissionPresets = {
    names: ['workspace-write', 'read-only'],
    set: () => true,
    current: () => 'workspace-write',
  };
  const approval = {
    setPolicy: () => true,
    getPolicy: () => 'ask',
  };
  const ctx = {
    sessionController,
    sessionQuery,
    permissionPresets,
    approval,
    agents: { get: (id) => ({ session: { id } }) },
  };
  return { ctx, eventsBySession, sessions, sessionController };
}

async function startHarness(t, { ctx = makeHost().ctx, extra = {} } = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-bridge-d-s-'));
  const workspace = path.join(tmpDir, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const store = new BridgeStore({ auditFile: path.join(tmpDir, 'audit.jsonl') });
  const srv = await startBridgeServer(ctx, store, {
    host: '127.0.0.1',
    port: 0,
    discoveryFile: path.join(tmpDir, 'bridge.json'),
    lifecycleFilePath: path.join(tmpDir, 'lifecycle.json'),
    bridgeStateDir: path.join(tmpDir, 'bridge-state'),
    runsDir: path.join(tmpDir, 'runs'),
    jobsRoot: path.join(tmpDir, 'jobs'),
    reconcileJobs: false,
    dialogueLibrary: {},
    dialogueSyncScheduler: {},
    settingsPath: path.join(tmpDir, 'dsh-bridge-settings.json'),
    pilotRuntimeDir: path.join(tmpDir, 'pilot-runtime'),
    minStallTimeoutMs: 50,
    waitPollMs: 20,
    stallSeqPollMs: 20,
    minWaitTurnMs: 50,
    allowedWorkspaces: [workspace],
    readSecret: 'ds-read-secret',
    execSecret: 'ds-exec-secret',
    ...extra,
  });
  t.after(async () => {
    try {
      srv.server.closeAllConnections?.();
      await srv.close();
    } catch {
      /* best effort */
    }
    try {
      store.dispose?.();
    } catch {
      /* best effort */
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
  return {
    srv,
    store,
    workspace,
    tmpDir,
    base: `http://127.0.0.1:${srv.port}`,
    readSecret: srv.readSecret,
    execSecret: srv.execSecret,
  };
}

async function httpJson(h, method, pathname, secret, body) {
  const headers = {};
  if (secret) headers['x-bridge-secret'] = secret;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${h.base}${pathname}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  let parsed = null;
  try {
    parsed = await response.json();
  } catch {
    parsed = null;
  }
  return { status: response.status, body: parsed };
}

async function pollReceipt(h, waitId, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    const response = await httpJson(
      h,
      'GET',
      `/bridge/wait/receipt?waitId=${encodeURIComponent(waitId)}`,
      h.readSecret,
    );
    last = response;
    if (response.status === 200 && response.body?.found === true) return response.body.receipt;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`receipt ${waitId} was not recorded (last: ${JSON.stringify(last)})`);
}

/* ------------------------------------------------------------------ *
 * 1. Normal POST on /bridge/wait-turn is not misclassified as a disconnect
 * ------------------------------------------------------------------ */

test('normal POST /bridge/wait-turn completes on a live reply instead of being aborted', async (t) => {
  const host = makeHost();
  const h = await startHarness(t, { ctx: host.ctx });
  h.store.noteSessionActivity('ds-sess-normal', true);
  host.eventsBySession.set('ds-sess-normal', []);

  const pending = fetch(`${h.base}/bridge/wait-turn`, {
    method: 'POST',
    headers: {
      'x-bridge-secret': h.readSecret,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      sessionId: 'ds-sess-normal',
      sinceSeq: 0,
      timeoutSec: 3,
      stallTimeoutSec: 0,
      waitId: 'ds-bridge-normal',
    }),
  });

  await new Promise((resolve) => setTimeout(resolve, 80));
  host.eventsBySession.get('ds-sess-normal').push({
    seq: 1,
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: 'done' }] } },
  });
  h.store.noteSessionActivity('ds-sess-normal', false);

  const response = await pending;
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.aborted === true, false, 'a normal POST must not abort the wait');
  assert.equal(body.status, 'completed');
  assert.equal(Array.isArray(body.messages) && body.messages.length > 0, true);
});

/* ------------------------------------------------------------------ *
 * 2. Client disconnect aborts only the waiter; the session keeps running
 * ------------------------------------------------------------------ */

test('single /bridge/wait-turn cleans up on res.close and leaves the session running', async (t) => {
  const host = makeHost();
  const h = await startHarness(t, { ctx: host.ctx });
  h.store.noteSessionActivity('ds-sess-single', true);

  const controller = new AbortController();
  const pending = fetch(`${h.base}/bridge/wait-turn`, {
    method: 'POST',
    signal: controller.signal,
    headers: {
      'x-bridge-secret': h.readSecret,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      sessionId: 'ds-sess-single',
      sinceSeq: 0,
      timeoutSec: 6,
      stallTimeoutSec: 0,
      waitId: 'ds-bridge-single-disconnect',
    }),
  });
  pending.catch(() => {});
  setTimeout(() => controller.abort(), 100);
  try {
    await pending;
  } catch {
    /* expected: client-side abort */
  }

  const receipt = await pollReceipt(h, 'ds-bridge-single-disconnect');
  assert.equal(
    receipt.latestSnapshot?.aborted === true || receipt.latestSnapshot?.status === 'aborted',
    true,
    'the waiter must end as aborted',
  );
  assert.ok(receipt.durationMs < 2000, `waiter returned late: ${receipt.durationMs}ms`);
  assert.equal(
    h.store.getSessionActivity('ds-sess-single')?.running,
    true,
    'the background session must keep running after the HTTP client disconnects',
  );
});

test('batch /bridge/wait-batch cleans up on res.close and leaves the session running', async (t) => {
  const host = makeHost();
  const h = await startHarness(t, { ctx: host.ctx });
  h.store.noteSessionActivity('ds-sess-batch', true);

  const controller = new AbortController();
  const pending = fetch(`${h.base}/bridge/wait-batch`, {
    method: 'POST',
    signal: controller.signal,
    headers: {
      'x-bridge-secret': h.readSecret,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      mode: 'all',
      targets: [{ sessionId: 'ds-sess-batch' }],
      timeoutSec: 6,
      waitId: 'ds-bridge-batch-disconnect',
    }),
  });
  pending.catch(() => {});
  setTimeout(() => controller.abort(), 100);
  try {
    await pending;
  } catch {
    /* expected */
  }

  const receipt = await pollReceipt(h, 'ds-bridge-batch-disconnect');
  const snapshot = receipt.latestSnapshot || {};
  assert.equal(
    snapshot.clientDisconnected === true ||
      (Array.isArray(snapshot.results) && snapshot.results.some((item) => item?.aborted === true)),
    true,
    'the batch waiter must report the client disconnect',
  );
  assert.ok(receipt.durationMs < 2000, `batch waiter returned late: ${receipt.durationMs}ms`);
  assert.equal(
    h.store.getSessionActivity('ds-sess-batch')?.running,
    true,
    'the background session must survive a batch client disconnect',
  );
});

/* ------------------------------------------------------------------ *
 * 3. Chunk dispatch returns targets[].sinceSeq
 * ------------------------------------------------------------------ */

test('dispatch returns targets[].sinceSeq (0 for a fresh session)', async (t) => {
  const host = makeHost();
  const h = await startHarness(t, { ctx: host.ctx });
  const response = await httpJson(h, 'POST', '/bridge/chunks/dispatch', h.execSecret, {
    cwd: h.workspace,
    chunks: [
      {
        chunkId: 'alpha',
        ownedFiles: ['alpha.mjs'],
        verifyCmd: 'node --check alpha.mjs',
        prompt: 'fast task',
      },
    ],
  });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.equal(Array.isArray(response.body.targets), true);
  assert.equal(response.body.targets.length, 1);
  assert.equal(response.body.targets[0].sinceSeq, 0);
  assert.equal(response.body.dispatched[0].sinceSeq, 0);
});

/* ------------------------------------------------------------------ *
 * 4. Four new routes
 * ------------------------------------------------------------------ */

test('settings / pilots routes expose the capability view and keep long-wait unsupported', async (t) => {
  const host = makeHost();
  const h = await startHarness(t, { ctx: host.ctx });

  const settings = await httpJson(h, 'GET', '/bridge/settings', h.readSecret);
  assert.equal(settings.status, 200, JSON.stringify(settings.body));
  assert.equal(settings.body.ok, true);
  assert.equal(settings.body.pilots.codexLongWait.capabilityState, 'unsupported');
  assert.equal(settings.body.view.pilots.codexLongWait.capabilityState, 'unsupported');

  const pilots = await httpJson(h, 'GET', '/bridge/pilots', h.readSecret);
  assert.equal(pilots.status, 200, JSON.stringify(pilots.body));
  assert.equal(pilots.body.ok, true);
  assert.equal(pilots.body.productScope, 'dsh-agy-bridge');
  assert.equal(pilots.body.pilots.codexLongWait.capabilityState, 'unsupported');
  assert.equal(pilots.body.capabilityView.codexLongWait, false);

  const patched = await httpJson(h, 'POST', '/bridge/settings', h.execSecret, {
    action: 'patch',
    patch: { overrides: { 'pilots.codexLongWait': true } },
  });
  assert.equal(patched.status, 200, JSON.stringify(patched.body));
  assert.equal(patched.body.pilots.codexLongWait.effectiveEnabled, true);
  assert.equal(patched.body.pilots.codexLongWait.capabilityState, 'unsupported');

  // Recording evidence must never lift the dual-repo product boundary.
  const recorded = await httpJson(h, 'POST', '/bridge/pilots', h.execSecret, {
    action: 'record',
    pilotId: 'codexLongWait',
    capabilityState: 'verified',
    evidenceType: 'host-budget-probe',
  });
  assert.equal(recorded.status, 200, JSON.stringify(recorded.body));
  assert.equal(recorded.body.ok, true);
  assert.equal(recorded.body.pilots.codexLongWait.capabilityState, 'unsupported');
  assert.equal(recorded.body.pilots.codexLongWait.effectiveActive, false);
});

test('sessions/manage lists sessions and persists display preferences', async (t) => {
  const host = makeHost({
    listItems: [
      { sessionId: 'ds-sess-a', cwd: 'C:/tmp/a', running: true, title: 'A', origin: 'user' },
      { sessionId: 'ds-sess-b', cwd: 'C:/tmp/b', running: false, title: 'B', origin: 'user' },
    ],
  });
  const h = await startHarness(t, { ctx: host.ctx });

  const listed = await httpJson(h, 'GET', '/bridge/sessions/manage', h.readSecret);
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  assert.equal(listed.body.ok, true);
  assert.equal(listed.body.sessions.length, 2);
  const running = listed.body.sessions.find((item) => item.sessionId === 'ds-sess-a');
  assert.equal(running.lastStatus, 'running');
  assert.equal(running.displayPreference.pinned, false);

  const pinned = await httpJson(h, 'POST', '/bridge/sessions/manage', h.execSecret, {
    sessionId: 'ds-sess-a',
    action: 'pin',
  });
  assert.equal(pinned.status, 200, JSON.stringify(pinned.body));
  assert.equal(pinned.body.sessionId, 'ds-sess-a');
  assert.equal(pinned.body.displayPreference.pinned, true);

  const listedAgain = await httpJson(h, 'GET', '/bridge/sessions/manage', h.readSecret);
  const pinnedAgain = listedAgain.body.sessions.find((item) => item.sessionId === 'ds-sess-a');
  assert.equal(pinnedAgain.displayPreference.pinned, true);
});

test('handoff draft response exposes top-level brief and the handoff object', async (t) => {
  const host = makeHost();
  const h = await startHarness(t, { ctx: host.ctx });
  const response = await httpJson(h, 'POST', '/bridge/handoff/draft', h.execSecret, {
    action: 'prepare',
    sourceSessionId: 'ds-handoff-source',
    handoffKey: 'ds-handoff-key',
    sourceSession: {
      workspaceRoots: [h.workspace],
      workspaceRootsComplete: true,
    },
  });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.equal(response.body.ok, true);
  assert.equal(typeof response.body.brief, 'string', 'top-level brief must be a string');
  assert.ok(response.body.brief.length > 0);
  assert.ok(response.body.handoff && typeof response.body.handoff === 'object');
  assert.equal(response.body.handoff.brief, response.body.brief);
  assert.equal(response.body.handoff.sourceSessionId, 'ds-handoff-source');
});

/* ------------------------------------------------------------------ *
 * 5. The dual bridge source contains no `codex_` token
 * ------------------------------------------------------------------ */

test('the dual bridge-server source contains no codex_ token', () => {
  const source = fs.readFileSync(
    new URL('../dsh-plugin/lib/bridge-server.mjs', import.meta.url),
    'utf8',
  );
  assert.equal(source.includes('codex_'), false);
});
