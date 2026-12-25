/**
 * W1b acceptance tests (bilateral dsh-agy-bridge): PreToolUse unique waitId
 * injection + PostToolUse still_running_budget no-thinking continuation +
 * rollback switch + hooks.json contract.
 *
 * Everything is in-process: a real HTTP loopback mock bridge + an in-memory
 * wait receipt store, no subprocesses, safe for the sandbox.
 *
 * Adapted for the bilateral repo:
 *   - hooks live under agy-plugin/bin/
 *   - discovery is the single-domain file $DSH_AGY_BRIDGE_FILE
 *     (dsh-agy-bridge.json) authenticated with the `x-bridge-secret` header
 *   - the mock receipt store mirrors the server receipt fields the hook reads.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildWaitIdOverwrite,
  handlePreToolUse,
  isWaitContinueHookEnabled,
  matchDshTool,
} from '../agy-plugin/bin/hook-pre-tool-use.mjs';
import {
  isWaitContinueEnabled,
  matchWaitTool,
  readWaitContinueConfig,
  runPostToolUse,
} from '../agy-plugin/bin/hook-post-tool-use.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');
const CLIENT_ROOT = path.join(REPO_ROOT, 'agy-plugin');

/* ------------------------------------------------------------------ *
 * In-memory mock wait receipt store (mirrors the fields the hook reads)
 * ------------------------------------------------------------------ */

function clone(value) {
  if (value === undefined) return undefined;
  try {
    return structuredClone(value);
  } catch {
    return JSON.parse(JSON.stringify(value));
  }
}

function maxMessageSeq(messages) {
  let max = 0;
  if (!Array.isArray(messages)) return max;
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue;
    const seq = Number(message.seq);
    if (Number.isFinite(seq) && seq > max) max = Math.floor(seq);
  }
  return max;
}

function urgentReasonFor(result) {
  const r = result && typeof result === 'object' ? result : {};
  if (r.blockedOnUserQuestion === true || r.status === 'waiting_for_user') return 'urgent_user_question';
  if (Number(r.pendingApprovalsCount) > 0) return 'urgent_approval';
  if (Number(r.pendingAsksCount) > 0) return 'urgent_ask';
  if (r.stalled === true) return 'urgent_stalled';
  if (r.status === 'incomplete') return 'urgent_incomplete';
  return null;
}

function classifyReceiptStatus(result) {
  const r = result && typeof result === 'object' ? result : {};
  const isBatch = Array.isArray(r.results) || (r.summary && typeof r.summary === 'object');
  const results = Array.isArray(r.results) ? r.results : [];
  const summary = r.summary && typeof r.summary === 'object' ? r.summary : {};

  if (urgentReasonFor(r) !== null) return 'urgent';
  if (isBatch) {
    const wakeReason = String(r.wakeReason || '').trim();
    if (
      wakeReason.startsWith('urgent_') ||
      Number(summary.waitingForUser) > 0 ||
      Number(summary.stalled) > 0
    ) {
      return 'urgent';
    }
    if (results.some((target) => urgentReasonFor(target) !== null)) return 'urgent';
  }

  const isCancelled = (target) =>
    target &&
    (target.taskStatus === 'cancelled' ||
      target.status === 'cancelled' ||
      String(target.cancelReason || '').trim() !== '');
  if (isCancelled(r)) return 'cancelled';
  if (results.some((target) => isCancelled(target))) return 'cancelled';

  if (r.ok === false || r.failed === true) return 'failed';
  if (isBatch && Number(summary.failed) > 0) return 'failed';
  if (results.some((target) => target && (target.ok === false || target.failed === true))) return 'failed';

  if (isBatch) {
    const wakeReason = String(r.wakeReason || '').trim();
    if (wakeReason === 'all_completed' || wakeReason === 'any_completed') return 'completed';
    if (results.length > 0 && results.every((target) => target && target.replyReceived === true)) {
      return 'completed';
    }
  } else if (r.replyReceived === true) {
    return 'completed';
  }

  if (isBatch) {
    if (Number(summary.stillRunning) > 0) return 'still_running_budget';
    if (!r.summary && results.some((target) => target && target.running === true)) {
      return 'still_running_budget';
    }
  } else if (r.running === true) {
    return 'still_running_budget';
  }

  return 'timeout';
}

function resolveExitReason(result, receiptStatus) {
  const r = result && typeof result === 'object' ? result : {};
  const wakeReason = String(r.wakeReason || '').trim();
  if (wakeReason !== '') return wakeReason;
  if (receiptStatus === 'urgent') {
    const direct = urgentReasonFor(r);
    if (direct !== null) return direct;
    if (Array.isArray(r.results)) {
      for (const target of r.results) {
        const reason = urgentReasonFor(target);
        if (reason !== null) return reason;
      }
    }
    return 'urgent';
  }
  if (receiptStatus === 'cancelled') return 'cancelled';
  if (receiptStatus === 'failed') return String(r.code || '').trim() || 'failed';
  if (receiptStatus === 'completed') return 'completed';
  if (receiptStatus === 'still_running_budget') return 'still_running_budget';
  if (receiptStatus === 'timeout') {
    return String(r.status || '').trim() === 'stalled' ? 'stalled' : 'timeout';
  }
  return receiptStatus;
}

function buildTargetCursor(result, spec, sinceSeqFallback) {
  const r = result && typeof result === 'object' ? result : {};
  const specObj = spec && typeof spec === 'object' ? spec : {};
  const sessionId = String(r.sessionId || specObj.sessionId || '').trim();
  const chunkId = String(r.chunkId || specObj.chunkId || '').trim();
  const messages = Array.isArray(r.messages) ? r.messages : [];
  const requested = Number(specObj.sinceSeq ?? r.sinceSeqUsed ?? r.sinceSeq ?? sinceSeqFallback);
  const sinceSeq = Number.isFinite(requested) ? Math.max(0, Math.floor(requested)) : 0;
  const lastSeq = Number.isFinite(Number(r.lastSeq))
    ? Math.max(0, Math.floor(Number(r.lastSeq)))
    : maxMessageSeq(messages);
  const replyReceived = r.replyReceived === true;
  const running = r.running === true;
  let nextSeq;
  if (running && !replyReceived && messages.length === 0) {
    nextSeq = sinceSeq;
  } else if (replyReceived || messages.length > 0) {
    nextSeq = Math.max(sinceSeq, maxMessageSeq(messages), lastSeq);
  } else {
    nextSeq = sinceSeq;
  }
  const receiptStatus = classifyReceiptStatus(r);
  const urgentReason = urgentReasonFor(r);
  return {
    sessionId,
    ...(chunkId !== '' ? { chunkId } : {}),
    sinceSeq,
    nextSeq,
    lastSeq,
    status: String(r.status || r.taskStatus || receiptStatus).trim() || receiptStatus,
    receiptStatus,
    replyReceived,
    running,
    urgent: receiptStatus === 'urgent',
    ...(urgentReason !== null ? { urgentReason } : {}),
    ...(r.pendingApprovalsCount !== undefined
      ? { pendingApprovalsCount: Number(r.pendingApprovalsCount) || 0 }
      : {}),
    ...(r.pendingAsksCount !== undefined
      ? { pendingAsksCount: Number(r.pendingAsksCount) || 0 }
      : {}),
  };
}

function mergeMessages(previous = [], incoming = []) {
  const bySeq = new Map();
  const extras = [];
  const add = (message, preferNew) => {
    if (!message || typeof message !== 'object') return;
    const seq = Number(message.seq);
    if (!Number.isFinite(seq)) {
      extras.push(message);
      return;
    }
    const key = Math.floor(seq);
    if (!bySeq.has(key) || preferNew) bySeq.set(key, message);
  };
  if (Array.isArray(previous)) for (const message of previous) add(message, false);
  if (Array.isArray(incoming)) for (const message of incoming) add(message, true);
  const ordered = [...bySeq.entries()]
    .sort((left, right) => left[0] - right[0])
    .map((entry) => entry[1]);
  return [...ordered, ...extras];
}

function targetIdentity(target) {
  if (!target || typeof target !== 'object') return '';
  const sessionId = String(target.sessionId || '').trim();
  if (sessionId !== '') return `session:${sessionId}`;
  const chunkId = String(target.chunkId || '').trim();
  if (chunkId !== '') return `chunk:${chunkId}`;
  return '';
}

function mergeTargets(previousTargets = [], incomingTargets = []) {
  const map = new Map();
  const order = [];
  const put = (target) => {
    if (!target || typeof target !== 'object') return;
    const key = targetIdentity(target);
    const existing = map.get(key);
    if (!existing) {
      map.set(key, {
        ...target,
        messages: Array.isArray(target.messages) ? [...target.messages] : [],
      });
      order.push(key);
      return;
    }
    map.set(key, {
      ...existing,
      ...target,
      messages: mergeMessages(
        existing.messages,
        Array.isArray(target.messages) ? target.messages : [],
      ),
    });
  };
  if (Array.isArray(previousTargets)) for (const target of previousTargets) put(target);
  if (Array.isArray(incomingTargets)) for (const target of incomingTargets) put(target);
  return order.map((key) => map.get(key));
}

class MockWaitReceiptStore {
  constructor() {
    this.receipts = new Map();
  }

  get(waitId) {
    const id = String(waitId || '').trim();
    return id ? this.receipts.get(id) || null : null;
  }

  record(input = {}) {
    const opts = input && typeof input === 'object' ? input : {};
    const waitId = String(opts.waitId || '').trim();
    const response = opts.response && typeof opts.response === 'object' ? opts.response : {};
    const isBatch = Array.isArray(response.results);
    const existing = this.receipts.get(waitId) || null;
    const requestTargets = Array.isArray(opts.targets) ? opts.targets : [];

    const targetCursors = isBatch
      ? response.results.map((item, index) =>
          buildTargetCursor(item, requestTargets[index], opts.sinceSeq),
        )
      : [
          buildTargetCursor(
            response,
            { sessionId: response.sessionId || opts.sessionId },
            opts.sinceSeq,
          ),
        ];
    const targetSnapshots = isBatch
      ? response.results.map((item, index) => ({
          ...targetCursors[index],
          messages: Array.isArray(item && item.messages) ? item.messages : [],
        }))
      : [
          {
            ...targetCursors[0],
            messages: Array.isArray(response.messages) ? response.messages : [],
          },
        ];

    const receiptStatus = classifyReceiptStatus(response);
    const exitReason = resolveExitReason(response, receiptStatus);
    const continueCount = existing ? existing.continueCount + 1 : 0;
    const durationMs = 5;
    const totalDurationMs = (existing ? existing.totalDurationMs : 0) + durationMs;
    const mergedTargets = mergeTargets(existing && existing.mergedTargets, targetSnapshots);
    const receipt = {
      waitId,
      kind: opts.kind || (existing && existing.kind) || 'wait',
      receiptStatus,
      exitReason,
      continueCount,
      durationMs,
      totalDurationMs,
      initialSnapshot: existing ? existing.initialSnapshot : clone(response),
      latestSnapshot: clone(response),
      targets: targetCursors,
      targetCursors,
      mergedTargets,
      observability: {
        waitId,
        receiptStatus,
        continueCount,
        durationMs,
        totalDurationMs,
        exitReason,
      },
    };
    this.receipts.set(waitId, receipt);
    return receipt;
  }
}

/* ------------------------------------------------------------------ *
 * In-memory mock bridge (HTTP loopback + single-domain discovery)
 * ------------------------------------------------------------------ */

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      let json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = null;
      }
      resolve(json);
    });
    req.on('error', reject);
  });
}

async function createMockBridge(t) {
  const store = new MockWaitReceiptStore();
  const requests = [];
  const scripts = new Map();
  const secret = 's'.repeat(64);
  let receiptHandler = null;

  const server = http.createServer(async (req, res) => {
    const send = (status, payload) => {
      const text = JSON.stringify(payload);
      res.writeHead(status, {
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(text)),
      });
      res.end(text);
    };
    try {
      const body = req.method === 'POST' ? await readRequestBody(req) : null;
      const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
      requests.push({ path: pathname, method: req.method, body, headers: req.headers });

      if (req.headers['x-bridge-secret'] !== secret) {
        send(401, { ok: false, code: 'UNAUTHORIZED', error: 'missing or invalid x-bridge-secret' });
        return;
      }

      if (pathname === '/bridge/wait/receipt') {
        if (typeof receiptHandler === 'function') {
          const custom = await receiptHandler(body || {});
          if (custom) {
            send(custom.status || 200, custom.body);
            return;
          }
        }
        const waitId = String(body?.waitId || '').trim();
        const receipt = waitId ? store.get(waitId) : null;
        if (!receipt) {
          send(404, { ok: false, found: false, code: 'WAIT_RECEIPT_NOT_FOUND', waitId });
          return;
        }
        send(200, { ok: true, found: true, waitId, receipt });
        return;
      }

      if (pathname === '/bridge/wait-turn' || pathname === '/bridge/wait-batch') {
        const isBatch = pathname === '/bridge/wait-batch';
        const waitId = String(body?.waitId || '').trim();
        const script = scripts.get(waitId);
        if (!script || script.length === 0) {
          send(500, { ok: false, code: 'NO_SCRIPT', error: 'no scripted wait response' });
          return;
        }
        const next = script.length > 1 ? script.shift() : script[0];
        const responseBody = typeof next === 'function' ? next(body) : next;
        if (!responseBody || responseBody.ok === false) {
          send(400, responseBody || { ok: false, code: 'BAD_SCRIPT' });
          return;
        }
        const receipt = store.record({
          waitId,
          kind: isBatch ? 'wait-batch' : 'wait',
          response: responseBody,
          durationMs: 5,
          ...(isBatch && Array.isArray(body?.targets) ? { targets: body.targets } : {}),
          ...(!isBatch && body?.sessionId ? { sessionId: body.sessionId } : {}),
        });
        send(200, {
          ...responseBody,
          waitId: receipt.waitId,
          receiptStatus: receipt.receiptStatus,
          exitReason: receipt.exitReason,
          targetCursors: receipt.targetCursors,
          observability: receipt.observability,
        });
        return;
      }

      send(404, { ok: false, code: 'NOT_FOUND' });
    } catch (error) {
      send(500, { ok: false, code: 'MOCK_ERROR', error: String(error?.message || error) });
    }
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const discoveryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-w1b-hook-'));
  const discoveryFile = path.join(discoveryDir, 'dsh-agy-bridge.json');
  fs.writeFileSync(
    discoveryFile,
    JSON.stringify({
      host: '127.0.0.1',
      port,
      secret,
    }),
  );

  // bridge-client.mjs resolves the single-domain discovery file from
  // process.env.DSH_AGY_BRIDGE_FILE (or ~/.dsh/dsh-agy-bridge.json).
  const previousDiscovery = process.env.DSH_AGY_BRIDGE_FILE;
  process.env.DSH_AGY_BRIDGE_FILE = discoveryFile;

  t.after(
    () =>
      new Promise((resolve) => {
        server.close(() => {
          if (previousDiscovery === undefined) delete process.env.DSH_AGY_BRIDGE_FILE;
          else process.env.DSH_AGY_BRIDGE_FILE = previousDiscovery;
          fs.rmSync(discoveryDir, { recursive: true, force: true });
          resolve();
        });
      }),
  );

  return {
    store,
    requests,
    secret,
    discoveryFile,
    baseEnv: { DSH_AGY_BRIDGE_FILE: discoveryFile },
    record(waitId, kind, response, targets) {
      return store.record({
        waitId,
        kind,
        response,
        durationMs: 5,
        ...(targets ? { targets } : {}),
        ...(kind === 'wait' && response?.sessionId ? { sessionId: response.sessionId } : {}),
      });
    },
    scriptWait(waitId, ...responses) {
      scripts.set(waitId, responses);
    },
    setReceiptHandler(handler) {
      receiptHandler = handler;
    },
    waitRequests() {
      return requests.filter((item) => item.path === '/bridge/wait-turn' || item.path === '/bridge/wait-batch');
    },
    receiptRequests() {
      return requests.filter((item) => item.path === '/bridge/wait/receipt');
    },
    clearRequests() {
      requests.length = 0;
    },
  };
}

function singleWaitToolCall(waitId, args = {}) {
  return {
    name: 'call_mcp_tool',
    args: {
      ServerName: 'dsh-agy-bridge_dsh',
      ToolName: 'dsh_wait',
      Arguments: { sessionId: 'session-1', sinceSeq: 0, ...args, ...(waitId ? { waitId } : {}) },
    },
  };
}

/* ------------------------------------------------------------------ *
 * 1. PreToolUse waitId injection
 * ------------------------------------------------------------------ */

test('PreToolUse: Lazy/Direct waitId injection, preserve args, keep existing waitId, switch off', () => {
  const lazyCall = {
    name: 'call_mcp_tool',
    args: {
      ServerName: 'dsh-bridge_dsh',
      ToolName: 'dsh_wait',
      Arguments: { sessionId: 's1', timeoutSec: 30, waitMode: 'turn_end' },
    },
  };
  const lazyMatched = matchDshTool(lazyCall);
  assert.equal(lazyMatched?.tool, 'dsh_wait');
  const lazyOverwrite = buildWaitIdOverwrite(lazyCall, lazyMatched, {});
  assert.ok(lazyOverwrite && typeof lazyOverwrite === 'object');
  assert.deepEqual(Object.keys(lazyOverwrite), ['Arguments']);
  assert.match(lazyOverwrite.Arguments.waitId, /^wrc_[0-9a-f-]+$/i);
  assert.equal(lazyOverwrite.Arguments.sessionId, 's1');
  assert.equal(lazyOverwrite.Arguments.timeoutSec, 30);
  assert.equal(lazyOverwrite.Arguments.waitMode, 'turn_end');
  assert.equal(lazyOverwrite.waitId, undefined, 'lazy overwrite must not add a top-level waitId');

  // lowercase `arguments` key is preserved as-is
  const lowerCall = {
    name: 'mcp_tool',
    args: {
      serverName: 'dsh',
      toolName: 'dsh_wait',
      arguments: { sessionId: 's2' },
    },
  };
  const lowerMatched = matchDshTool(lowerCall);
  assert.equal(lowerMatched?.form, 'lazy');
  const lowerOverwrite = buildWaitIdOverwrite(lowerCall, lowerMatched, {});
  assert.deepEqual(Object.keys(lowerOverwrite), ['arguments']);
  assert.match(lowerOverwrite.arguments.waitId, /^wrc_/);
  assert.equal(lowerOverwrite.arguments.sessionId, 's2');

  // direct / namespaced tool names: all three server prefixes supported
  for (const name of [
    'mcp_dsh-bridge_dsh_dsh_wait',
    'mcp_dsh-agy-bridge_dsh_dsh_wait',
    'mcp_dsh_dsh_wait',
  ]) {
    const directCall = { name, args: { sessionId: 's3', timeoutSec: 10 } };
    const directMatched = matchDshTool(directCall);
    assert.equal(directMatched?.form, 'direct', name);
    const directOverwrite = buildWaitIdOverwrite(directCall, directMatched, {});
    assert.deepEqual(Object.keys(directOverwrite), ['waitId']);
    assert.match(directOverwrite.waitId, /^wrc_/);
  }

  // unique ids per call
  const directCall = { name: 'mcp_dsh-bridge_dsh_dsh_wait', args: { sessionId: 's3', timeoutSec: 10 } };
  const directMatched = matchDshTool(directCall);
  const directOverwrite = buildWaitIdOverwrite(directCall, directMatched, {});
  const directOverwrite2 = buildWaitIdOverwrite(directCall, directMatched, {});
  assert.notEqual(directOverwrite.waitId, directOverwrite2.waitId);

  // existing waitId is never overwritten
  const lazyExisting = {
    name: 'call_mcp_tool',
    args: {
      ServerName: 'dsh-agy-bridge_dsh',
      ToolName: 'dsh_wait',
      Arguments: { sessionId: 's4', waitId: 'wrc_keep_lazy' },
    },
  };
  assert.equal(buildWaitIdOverwrite(lazyExisting, matchDshTool(lazyExisting), {}), null);
  const directExisting = {
    name: 'mcp_dsh-agy-bridge_dsh_dsh_wait',
    args: { sessionId: 's5', waitId: 'wrc_keep_direct' },
  };
  assert.equal(buildWaitIdOverwrite(directExisting, matchDshTool(directExisting), {}), null);

  // non-dsh_wait tools are never injected
  const contextCall = {
    name: 'call_mcp_tool',
    args: {
      ServerName: 'dsh-agy-bridge_dsh',
      ToolName: 'dsh_context',
      Arguments: { sessionId: 's6' },
    },
  };
  assert.equal(buildWaitIdOverwrite(contextCall, matchDshTool(contextCall), {}), null);
  const foreignCall = { name: 'mcp_other_dsh_wait', args: { sessionId: 's7' } };
  assert.equal(matchDshTool(foreignCall), null);
  assert.equal(buildWaitIdOverwrite(foreignCall, matchDshTool(foreignCall), {}), null);

  // rollback switch off (case-insensitive) disables injection
  for (const value of ['off', 'OFF', '0', 'false', 'no', 'disabled']) {
    assert.equal(isWaitContinueHookEnabled({ DSH_BRIDGE_HOOK_WAIT_CONTINUE: value }), false);
    assert.equal(
      buildWaitIdOverwrite(lazyCall, lazyMatched, { DSH_BRIDGE_HOOK_WAIT_CONTINUE: value }),
      null,
    );
  }
  assert.equal(isWaitContinueHookEnabled({}), true);
  assert.equal(isWaitContinueHookEnabled({ DSH_BRIDGE_HOOK_WAIT_CONTINUE: 'on' }), true);
});

/* ------------------------------------------------------------------ *
 * 2. PostToolUse exact association & fail-open
 * ------------------------------------------------------------------ */

test('PostToolUse: fail-open without waitId / 404 / mismatched waitId / input.error / switch off', async (t) => {
  const bridge = await createMockBridge(t);

  // missing waitId: zero requests
  const noWaitIdResult = await runPostToolUse(
    { toolCall: singleWaitToolCall(null) },
    { env: bridge.baseEnv },
  );
  assert.deepEqual(noWaitIdResult, {});
  assert.equal(bridge.requests.length, 0, 'missing waitId must not hit the bridge');

  // 404 WAIT_RECEIPT_NOT_FOUND
  const notFoundResult = await runPostToolUse(
    { toolCall: singleWaitToolCall('wrc_unknown_id') },
    { env: bridge.baseEnv },
  );
  assert.deepEqual(notFoundResult, {});
  assert.equal(bridge.receiptRequests().length, 1);
  assert.equal(bridge.waitRequests().length, 0);
  bridge.clearRequests();

  // receipt.waitId mismatch
  bridge.setReceiptHandler(async () => ({
    status: 200,
    body: {
      ok: true,
      found: true,
      waitId: 'wrc_other',
      receipt: {
        waitId: 'wrc_other',
        receiptStatus: 'still_running_budget',
        targetCursors: [{ sessionId: 'session-1', running: true, replyReceived: false, nextSeq: 0 }],
        mergedTargets: [{ sessionId: 'session-1', messages: [] }],
      },
    },
  }));
  const mismatchResult = await runPostToolUse(
    { toolCall: singleWaitToolCall('wrc_mismatch') },
    { env: bridge.baseEnv },
  );
  assert.deepEqual(mismatchResult, {});
  assert.equal(bridge.waitRequests().length, 0);
  bridge.setReceiptHandler(null);
  bridge.clearRequests();

  // input.error non-empty → immediate fail-open (zero requests)
  const errorResult = await runPostToolUse(
    { toolCall: singleWaitToolCall('wrc_error_case'), error: 'tool call failed' },
    { env: bridge.baseEnv },
  );
  assert.deepEqual(errorResult, {});
  assert.equal(bridge.requests.length, 0);

  // rollback switch off → zero HTTP requests
  const offResult = await runPostToolUse(
    { toolCall: singleWaitToolCall('wrc_switch_off') },
    { env: { ...bridge.baseEnv, DSH_BRIDGE_HOOK_WAIT_CONTINUE: 'off' } },
  );
  assert.deepEqual(offResult, {});
  assert.equal(bridge.requests.length, 0);
  assert.equal(isWaitContinueEnabled({ DSH_BRIDGE_HOOK_WAIT_CONTINUE: 'OFF' }), false);

  // non-wait DSH tool → fail-open without requests
  const contextResult = await runPostToolUse(
    {
      toolCall: {
        name: 'call_mcp_tool',
        args: {
          ServerName: 'dsh-agy-bridge_dsh',
          ToolName: 'dsh_context',
          Arguments: { sessionId: 'session-1' },
        },
      },
    },
    { env: bridge.baseEnv },
  );
  assert.deepEqual(contextResult, {});
  assert.equal(bridge.requests.length, 0);

  // non-bridge dsh_wait tool → fail-open without requests
  const foreign = await runPostToolUse(
    { toolCall: { name: 'mcp_other_dsh_wait', args: { waitId: 'wrc_x' } } },
    { env: bridge.baseEnv },
  );
  assert.deepEqual(foreign, {});
  assert.equal(bridge.requests.length, 0);
  assert.equal(matchWaitTool({ name: 'mcp_other_dsh_wait', args: {} }), null);
});

/* ------------------------------------------------------------------ *
 * 3. PostToolUse status gate
 * ------------------------------------------------------------------ */

test('PostToolUse: completed/urgent/failed/cancelled/timeout pass through without continuation', async (t) => {
  const bridge = await createMockBridge(t);
  const cases = [
    ['completed', {
      ok: true,
      sessionId: 'session-1',
      status: 'completed',
      running: false,
      replyReceived: true,
      timedOut: false,
      stalled: false,
      messages: [{ seq: 1, role: 'assistant', text: 'done' }],
      lastSeq: 1,
    }],
    ['urgent', {
      ok: true,
      sessionId: 'session-1',
      status: 'waiting_for_user',
      blockedOnUserQuestion: true,
      running: true,
      replyReceived: false,
      timedOut: false,
      stalled: false,
      messages: [],
      lastSeq: 0,
    }],
    ['failed', {
      ok: false,
      code: 'MOCK_FAILED',
      error: 'failed',
      sessionId: 'session-1',
    }],
    ['cancelled', {
      ok: true,
      sessionId: 'session-1',
      status: 'cancelled',
      cancelReason: 'user stopped',
      running: false,
      replyReceived: false,
      timedOut: false,
      stalled: false,
      messages: [],
      lastSeq: 0,
    }],
    ['timeout', {
      ok: true,
      sessionId: 'session-1',
      status: 'timeout',
      running: false,
      replyReceived: false,
      timedOut: true,
      stalled: false,
      messages: [],
      lastSeq: 0,
    }],
  ];

  for (const [label, response] of cases) {
    bridge.clearRequests();
    const waitId = `wrc_gate_${label}`;
    bridge.record(waitId, 'wait', response);
    const result = await runPostToolUse(
      { toolCall: singleWaitToolCall(waitId) },
      { env: bridge.baseEnv },
    );
    assert.deepEqual(result, {}, `${label} must pass through as {}`);
    assert.equal(bridge.receiptRequests().length, 1, `${label} should only read the receipt`);
    assert.equal(bridge.waitRequests().length, 0, `${label} must never continue`);
  }
});

/* ------------------------------------------------------------------ *
 * 4. Single-target still_running_budget continuation
 * ------------------------------------------------------------------ */

test('PostToolUse: single still_running_budget continues with same waitId and merges zero-loss', async (t) => {
  const bridge = await createMockBridge(t);
  const waitId = 'wrc_single_continue';
  const sessionId = 'session-single';

  bridge.record(waitId, 'wait', {
    ok: true,
    sessionId,
    status: 'running',
    running: true,
    replyReceived: false,
    timedOut: true,
    stalled: false,
    messages: [{ seq: 1, role: 'assistant', text: 'part 1' }],
    lastSeq: 1,
    sinceSeqUsed: 0,
  });
  bridge.scriptWait(waitId, {
    ok: true,
    sessionId,
    status: 'completed',
    running: false,
    replyReceived: true,
    timedOut: false,
    stalled: false,
    messages: [{ seq: 2, role: 'assistant', text: 'part 2', meta: { final: true } }],
    lastSeq: 2,
  });

  const toolCall = singleWaitToolCall(waitId, {
    sessionId,
    sinceSeq: 0,
    timeoutSec: 120,
    waitMode: 'turn_end',
    compactUnsettled: true,
    stallTimeoutSec: 90,
    verbose: false,
  });
  const env = {
    ...bridge.baseEnv,
    DSH_BRIDGE_HOOK_WAIT_MAX_CONTINUES: '3',
    DSH_BRIDGE_HOOK_WAIT_SLICE_SEC: '7',
    DSH_BRIDGE_HOOK_WAIT_DEADLINE_SEC: '150',
    DSH_BRIDGE_HOOK_WAIT_MARGIN_SEC: '10',
  };

  const result = await runPostToolUse({ toolCall }, { env });
  assert.equal(typeof result.overwriteResult, 'string');
  const payload = JSON.parse(result.overwriteResult);

  assert.equal(payload.waitId, waitId);
  assert.equal(payload.hookContinued, true);
  assert.equal(payload.receiptStatus, 'completed');
  assert.equal(payload.exitReason, 'completed');
  assert.deepEqual(payload.messages.map((message) => message.seq), [1, 2]);
  assert.equal(payload.messages[0].text, 'part 1');
  assert.equal(payload.messages[1].text, 'part 2');
  assert.equal(payload.messages.length, 2, 'no duplicated messages across rounds');
  assert.equal(payload.observability.waitId, waitId);
  assert.equal(payload.observability.receiptStatus, 'completed');
  assert.equal(payload.observability.continueCount, 1);
  assert.equal(payload.observability.hookContinued, true);
  assert.ok(Array.isArray(payload.targetCursors));

  const waits = bridge.waitRequests();
  assert.equal(waits.length, 1);
  assert.equal(waits[0].path, '/bridge/wait-turn');
  assert.equal(waits[0].body.waitId, waitId, 'continuation must reuse the same waitId');
  assert.equal(waits[0].body.sinceSeq, 1);
  assert.equal(waits[0].body.timeoutSec, 7);
  assert.equal(waits[0].body.timeoutMs, 7000);
  assert.equal(waits[0].body.sessionId, sessionId);
  assert.equal(waits[0].body.waitMode, 'turn_end');
  assert.equal(waits[0].body.compactUnsettled, true);
  assert.equal(waits[0].body.stallTimeoutSec, 90);
  assert.equal(waits[0].body.verbose, false);
  assert.equal(waits[0].headers['x-bridge-secret'], bridge.secret, 'must authenticate with x-bridge-secret');
  assert.ok(bridge.receiptRequests().length >= 2, 'must re-read the authoritative receipt');
});

test('PostToolUse: post-continuation receipt read failure falls back to the wait response', async (t) => {
  const bridge = await createMockBridge(t);
  const waitId = 'wrc_single_fallback';
  const sessionId = 'session-fallback';
  bridge.record(waitId, 'wait', {
    ok: true,
    sessionId,
    status: 'running',
    running: true,
    replyReceived: false,
    timedOut: true,
    stalled: false,
    messages: [{ seq: 1, role: 'assistant', text: 'part 1' }],
    lastSeq: 1,
  });
  bridge.scriptWait(waitId, {
    ok: true,
    sessionId,
    status: 'completed',
    running: false,
    replyReceived: true,
    timedOut: false,
    stalled: false,
    messages: [{ seq: 2, role: 'assistant', text: 'part 2' }],
    lastSeq: 2,
  });

  let queries = 0;
  bridge.setReceiptHandler(async () => {
    queries += 1;
    if (queries === 1) return null;
    return { status: 500, body: { ok: false, code: 'MOCK_RECEIPT_DOWN' } };
  });

  const result = await runPostToolUse(
    { toolCall: singleWaitToolCall(waitId, { sessionId }) },
    { env: bridge.baseEnv },
  );
  const payload = JSON.parse(result.overwriteResult);
  assert.equal(payload.waitId, waitId);
  assert.equal(payload.hookContinued, true);
  assert.equal(payload.receiptStatus, 'completed');
  assert.deepEqual(payload.messages.map((message) => message.seq), [1, 2]);
  assert.equal(payload.messages[0].text, 'part 1');
  assert.equal(payload.messages[1].text, 'part 2');
});

/* ------------------------------------------------------------------ *
 * 5. Batch targets: per-target cursor + urgent early stop
 * ------------------------------------------------------------------ */

test('PostToolUse: batch advances only running target cursor and stops early on urgent', async (t) => {
  const bridge = await createMockBridge(t);
  const waitId = 'wrc_batch_continue';
  const doneSession = 'session-A';
  const runningSession = 'session-B';
  const targets = [
    { sessionId: doneSession, sinceSeq: 0, chunkId: 'chunkA' },
    { sessionId: runningSession, sinceSeq: 0, chunkId: 'chunkB' },
  ];

  bridge.record(
    waitId,
    'wait-batch',
    {
      ok: true,
      results: [
        {
          sessionId: doneSession,
          ok: true,
          status: 'completed',
          replyReceived: true,
          running: false,
          stalled: false,
          timedOut: false,
          messages: [{ seq: 1, role: 'assistant', text: 'A done' }],
          lastSeq: 1,
          sinceSeqUsed: 0,
        },
        {
          sessionId: runningSession,
          ok: true,
          status: 'running',
          replyReceived: false,
          running: true,
          stalled: false,
          timedOut: true,
          messages: [{ seq: 1, role: 'assistant', text: 'B early' }],
          lastSeq: 1,
          sinceSeqUsed: 0,
        },
      ],
      summary: {
        total: 2,
        replyReceived: 1,
        stillRunning: 1,
        stalled: 0,
        timeout: 0,
        failed: 0,
        waitingForUser: 0,
      },
      wakeReason: 'deadline',
      returnWhen: 'all_or_urgent',
    },
    targets,
  );

  bridge.scriptWait(waitId, {
    ok: true,
    results: [
      {
        sessionId: runningSession,
        ok: true,
        status: 'waiting_for_user',
        pendingApprovalsCount: 1,
        pendingAsksCount: 0,
        blockedOnUserQuestion: false,
        replyReceived: false,
        running: true,
        stalled: false,
        timedOut: false,
        messages: [{ seq: 2, role: 'assistant', text: 'B needs approval' }],
        lastSeq: 2,
        sinceSeqUsed: 1,
      },
    ],
    summary: {
      total: 1,
      replyReceived: 0,
      stillRunning: 1,
      stalled: 0,
      timeout: 0,
      failed: 0,
      waitingForUser: 0,
    },
    wakeReason: 'urgent_approval',
    returnWhen: 'all_or_urgent',
  });

  const toolCall = {
    name: 'mcp_dsh-agy-bridge_dsh_dsh_wait',
    args: {
      targets,
      timeoutSec: 120,
      returnWhen: 'all_or_urgent',
      waitId,
    },
  };
  const env = {
    ...bridge.baseEnv,
    DSH_BRIDGE_HOOK_WAIT_MAX_CONTINUES: '3',
    DSH_BRIDGE_HOOK_WAIT_SLICE_SEC: '5',
  };

  const result = await runPostToolUse({ toolCall }, { env });
  assert.equal(typeof result.overwriteResult, 'string');
  const payload = JSON.parse(result.overwriteResult);

  const waits = bridge.waitRequests();
  assert.equal(waits.length, 1, 'urgent must stop the continuation loop immediately');
  assert.equal(waits[0].path, '/bridge/wait-batch');
  assert.equal(waits[0].body.waitId, waitId);
  assert.equal(waits[0].body.timeoutSec, 5);
  assert.equal(waits[0].body.timeoutMs, 5000);
  assert.equal(waits[0].body.returnWhen, 'all_or_urgent');
  assert.equal(waits[0].body.targets.length, 1, 'only the unfinished target is continued');
  assert.equal(waits[0].body.targets[0].sessionId, runningSession);
  assert.equal(waits[0].body.targets[0].sinceSeq, 1);
  assert.equal(waits[0].body.targets[0].chunkId, 'chunkB');

  assert.equal(payload.waitId, waitId);
  assert.equal(payload.hookContinued, true);
  assert.equal(payload.receiptStatus, 'urgent');
  assert.equal(payload.exitReason, 'urgent_approval');
  assert.equal(payload.observability.continueCount, 1);
  assert.equal(payload.observability.hookContinued, true);
  assert.equal(payload.results.length, 2, 'both targets must be restored');

  const resultA = payload.results.find((item) => item.sessionId === doneSession);
  assert.ok(resultA, 'completed target A must not be lost');
  assert.equal(resultA.replyReceived, true);
  assert.equal(resultA.receiptStatus, 'completed');
  assert.deepEqual(resultA.messages.map((message) => message.seq), [1]);
  assert.equal(resultA.messages[0].text, 'A done');

  const resultB = payload.results.find((item) => item.sessionId === runningSession);
  assert.ok(resultB, 'urgent target B must be present');
  assert.equal(resultB.urgent, true);
  assert.equal(resultB.receiptStatus, 'urgent');
  assert.equal(resultB.pendingApprovalsCount, 1);
  assert.deepEqual(resultB.messages.map((message) => message.seq), [1, 2]);
  assert.equal(resultB.messages[0].text, 'B early');
  assert.equal(resultB.messages[1].text, 'B needs approval');

  assert.equal(payload.summary.total, 2);
  assert.equal(payload.summary.completed, 1);
  assert.equal(payload.summary.waitingForUser, 1);
  assert.equal(payload.summary.stillRunning, 0);
  assert.equal(payload.summary.failed, 0);
  assert.equal(payload.summary.stalled, 0);
});

/* ------------------------------------------------------------------ *
 * 6. Deadline / margin protection + config bounds
 * ------------------------------------------------------------------ */

test('PostToolUse: deadline margin stops new requests and slices stay within remaining budget', async (t) => {
  const bridge = await createMockBridge(t);

  // remaining (≈5s) <= margin (10s): no continuation at all, prompt return
  const guardId = 'wrc_deadline_guard';
  bridge.record(guardId, 'wait', {
    ok: true,
    sessionId: 'session-guard',
    status: 'running',
    running: true,
    replyReceived: false,
    timedOut: true,
    stalled: false,
    messages: [],
    lastSeq: 0,
  });
  const startedGuard = Date.now();
  const guarded = await runPostToolUse(
    { toolCall: singleWaitToolCall(guardId, { sessionId: 'session-guard' }) },
    {
      env: {
        ...bridge.baseEnv,
        DSH_BRIDGE_HOOK_WAIT_DEADLINE_SEC: '5',
        DSH_BRIDGE_HOOK_WAIT_MARGIN_SEC: '10',
        DSH_BRIDGE_HOOK_WAIT_SLICE_SEC: '45',
      },
    },
  );
  const guardElapsed = Date.now() - startedGuard;
  assert.deepEqual(guarded, {});
  assert.equal(bridge.waitRequests().length, 0);
  assert.ok(guardElapsed < 2_000, `margin guard must return promptly, took ${guardElapsed}ms`);
  bridge.clearRequests();

  // tiny remaining budget forces sliceSec down to 1 second
  const sliceId = 'wrc_deadline_slice';
  bridge.record(sliceId, 'wait', {
    ok: true,
    sessionId: 'session-slice',
    status: 'running',
    running: true,
    replyReceived: false,
    timedOut: true,
    stalled: false,
    messages: [{ seq: 1, role: 'assistant', text: 'part 1' }],
    lastSeq: 1,
  });
  bridge.scriptWait(sliceId, {
    ok: true,
    sessionId: 'session-slice',
    status: 'completed',
    running: false,
    replyReceived: true,
    timedOut: false,
    stalled: false,
    messages: [{ seq: 2, role: 'assistant', text: 'part 2' }],
    lastSeq: 2,
  });
  const sliced = await runPostToolUse(
    { toolCall: singleWaitToolCall(sliceId, { sessionId: 'session-slice' }) },
    {
      env: {
        ...bridge.baseEnv,
        DSH_BRIDGE_HOOK_WAIT_DEADLINE_SEC: '10',
        DSH_BRIDGE_HOOK_WAIT_MARGIN_SEC: '8',
        DSH_BRIDGE_HOOK_WAIT_SLICE_SEC: '120',
        DSH_BRIDGE_HOOK_WAIT_MAX_CONTINUES: '1',
      },
    },
  );
  assert.equal(typeof sliced.overwriteResult, 'string');
  const waits = bridge.waitRequests();
  assert.equal(waits.length, 1);
  assert.equal(waits[0].body.timeoutSec, 1);
  assert.equal(waits[0].body.timeoutMs, 1000);
});

test('wait-continue config defaults and bounds are clamped', () => {
  const defaults = readWaitContinueConfig({});
  assert.deepEqual(defaults, {
    enabled: true,
    maxContinues: 3,
    sliceSec: 20,
    deadlineSec: 150,
    marginSec: 10,
    receiptTimeoutMs: 3000,
    defaultCacheTtlSec: 270,
    steerCheckEnabled: true,
  });
  const clampedHigh = readWaitContinueConfig({
    DSH_BRIDGE_HOOK_WAIT_MAX_CONTINUES: '999',
    DSH_BRIDGE_HOOK_WAIT_SLICE_SEC: '999',
    DSH_BRIDGE_HOOK_WAIT_DEADLINE_SEC: '999',
    DSH_BRIDGE_HOOK_WAIT_MARGIN_SEC: '999',
    DSH_BRIDGE_HOOK_WAIT_RECEIPT_TIMEOUT_MS: '999999',
    DSH_BRIDGE_CACHE_TTL_SEC: '9999',
  });
  assert.equal(clampedHigh.maxContinues, 10);
  assert.equal(clampedHigh.sliceSec, 120);
  assert.equal(clampedHigh.deadlineSec, 170);
  assert.equal(clampedHigh.marginSec, 600);
  assert.equal(clampedHigh.receiptTimeoutMs, 60000);
  assert.equal(clampedHigh.defaultCacheTtlSec, 600);
  const clampedLow = readWaitContinueConfig({
    DSH_BRIDGE_HOOK_WAIT_MAX_CONTINUES: '0',
    DSH_BRIDGE_HOOK_WAIT_SLICE_SEC: '-5',
    DSH_BRIDGE_HOOK_WAIT_DEADLINE_SEC: '1',
    DSH_BRIDGE_HOOK_WAIT_RECEIPT_TIMEOUT_MS: '1',
    DSH_BRIDGE_CACHE_TTL_SEC: '1',
  });
  assert.equal(clampedLow.maxContinues, 1);
  assert.equal(clampedLow.sliceSec, 1);
  assert.equal(clampedLow.deadlineSec, 5);
  assert.equal(clampedLow.marginSec, 10);
  assert.equal(clampedLow.receiptTimeoutMs, 10);
  assert.equal(clampedLow.defaultCacheTtlSec, 30);
  assert.equal(readWaitContinueConfig({ DSH_BRIDGE_HOOK_WAIT_CONTINUE: 'off' }).enabled, false);
  assert.equal(readWaitContinueConfig({}).steerCheckEnabled, true);
  for (const value of ['off', '0', 'false', 'no', 'disabled']) {
    assert.equal(
      readWaitContinueConfig({ DSH_BRIDGE_HOOK_STEER_CHECK: value }).steerCheckEnabled,
      false,
      value,
    );
  }
});

/* ------------------------------------------------------------------ *
 * 6b. Unified absolute cacheDeadlineAt + dsh_create_session + steer
 * ------------------------------------------------------------------ */

test('cacheDeadlineAt 硬截断：即使 deadlineSec=150 也在共享绝对截止时间提前停止并标 cache_deadline', async (t) => {
  const bridge = await createMockBridge(t);
  const waitId = 'wrc_cache_deadline_state';
  const sessionId = 'session-cache';
  const start = 1_700_000_000_000;
  let clock = start;

  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-wait-deadline-'));
  const statePath = path.join(stateDir, 'wait-deadline-state.json');
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

  const pre = handlePreToolUse(
    {
      conversationId: 'conv-cache',
      toolCall: singleWaitToolCall(waitId, { sessionId }),
    },
    {
      DSH_BRIDGE_HOOK_BUDGET: 'off',
      DSH_BRIDGE_CACHE_TTL_SEC: '40',
    },
    { waitDeadlineStatePath: statePath, now: () => start },
  );
  assert.equal(pre.decision, 'allow');
  const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  assert.equal(state[waitId].toolName, 'dsh_wait');
  assert.equal(state[waitId].cacheDeadlineAt, start + 40_000);
  assert.equal(state[waitId].startedAt, start);

  bridge.record(waitId, 'wait', {
    ok: true,
    sessionId,
    status: 'running',
    running: true,
    replyReceived: false,
    timedOut: true,
    stalled: false,
    messages: [{ seq: 1, role: 'assistant', text: 'part 1' }],
    lastSeq: 1,
  });
  let round = 0;
  const advance = (ms) => () => {
    clock += ms;
    round += 1;
    return {
      ok: true,
      sessionId,
      status: 'running',
      running: true,
      replyReceived: false,
      timedOut: true,
      stalled: false,
      messages: [{ seq: round + 1, role: 'assistant', text: `part ${round + 1}` }],
      lastSeq: round + 1,
    };
  };
  bridge.scriptWait(waitId, advance(20_000), advance(20_000));

  const result = await runPostToolUse(
    { toolCall: singleWaitToolCall(waitId, { sessionId }) },
    {
      env: {
        ...bridge.baseEnv,
        DSH_BRIDGE_WAIT_DEADLINE_STATE_FILE: statePath,
        DSH_BRIDGE_HOOK_WAIT_DEADLINE_SEC: '150',
        DSH_BRIDGE_HOOK_WAIT_MARGIN_SEC: '0',
        DSH_BRIDGE_HOOK_WAIT_SLICE_SEC: '20',
        DSH_BRIDGE_HOOK_WAIT_MAX_CONTINUES: '10',
      },
      now: () => clock,
    },
  );
  assert.equal(typeof result.overwriteResult, 'string');
  const payload = JSON.parse(result.overwriteResult);
  assert.equal(payload.hookContinued, true);
  assert.equal(payload.receiptStatus, 'still_running_budget');
  assert.equal(payload._hookContinue?.stoppedReason, 'cache_deadline');
  assert.equal(payload._hookContinue?.cacheDeadlineAt, start + 40_000);
  assert.deepEqual(payload.messages.map((message) => message.seq), [1, 2, 3]);

  const waits = bridge.waitRequests();
  assert.equal(waits.length, 2, 'must stop at cacheDeadlineAt instead of deadlineSec=150');
  assert.equal(waits[0].body.timeoutSec, 20);
  assert.equal(waits[1].body.timeoutSec, 20);
});

test('PostToolUse: dsh_create_session(waitTimeoutSec) 的 still_running_budget 走 /bridge/wait-turn 续等且不重创会话', async (t) => {
  const bridge = await createMockBridge(t);
  const waitId = 'wrc_create_session_continue';
  const sessionId = 'session-created-1';

  bridge.record(waitId, 'wait', {
    ok: true,
    sessionId,
    status: 'running',
    running: true,
    replyReceived: false,
    timedOut: true,
    stalled: false,
    messages: [{ seq: 1, role: 'assistant', text: 'created part 1' }],
    lastSeq: 1,
  });
  bridge.scriptWait(waitId, {
    ok: true,
    sessionId,
    status: 'completed',
    running: false,
    replyReceived: true,
    timedOut: false,
    stalled: false,
    messages: [{ seq: 2, role: 'assistant', text: 'created part 2' }],
    lastSeq: 2,
  });

  const toolCall = {
    name: 'call_mcp_tool',
    args: {
      ServerName: 'dsh-agy-bridge_dsh',
      ToolName: 'dsh_create_session',
      Arguments: {
        cwd: '/tmp/work',
        prompt: 'do the work',
        waitTimeoutSec: 30,
        waitId,
      },
    },
  };
  const result = await runPostToolUse(
    { toolCall },
    {
      env: {
        ...bridge.baseEnv,
        DSH_BRIDGE_HOOK_WAIT_SLICE_SEC: '5',
        DSH_BRIDGE_HOOK_WAIT_MAX_CONTINUES: '2',
      },
    },
  );
  assert.equal(typeof result.overwriteResult, 'string');
  const payload = JSON.parse(result.overwriteResult);
  assert.equal(payload.waitId, waitId);
  assert.equal(payload.hookContinued, true);
  assert.equal(payload.receiptStatus, 'completed');
  assert.deepEqual(payload.messages.map((message) => message.seq), [1, 2]);

  const waits = bridge.waitRequests();
  assert.equal(waits.length, 1);
  assert.equal(waits[0].path, '/bridge/wait-turn');
  assert.equal(waits[0].body.waitId, waitId);
  assert.equal(waits[0].body.sessionId, sessionId);
  assert.equal(waits[0].body.sinceSeq, 1);
  assert.equal(waits[0].body.timeoutSec, 5);
  assert.equal(waits[0].body.prompt, undefined);
  assert.equal(waits[0].body.cwd, undefined);
  assert.equal(waits[0].body.waitTimeoutSec, undefined);
  assert.ok(
    bridge.requests.every(
      (request) => request.path !== '/bridge/session/create' && request.path !== '/bridge/create-session',
    ),
    'must never create the session twice',
  );

  assert.equal(
    matchWaitTool({
      name: 'call_mcp_tool',
      args: {
        ServerName: 'dsh-agy-bridge_dsh',
        ToolName: 'dsh_create_session',
        Arguments: { waitTimeoutSec: 30, waitId: 'wrc_x' },
      },
    })?.tool,
    'dsh_create_session',
  );
  assert.equal(
    matchWaitTool({
      name: 'call_mcp_tool',
      args: {
        ServerName: 'dsh-agy-bridge_dsh',
        ToolName: 'dsh_create_session',
        Arguments: { waitTimeoutSec: 0, waitId: 'wrc_x' },
      },
    }),
    null,
  );
  assert.equal(
    matchWaitTool({
      name: 'call_mcp_tool',
      args: {
        ServerName: 'dsh-agy-bridge_dsh',
        ToolName: 'dsh_create_session',
        Arguments: { waitTimeoutSec: 30 },
      },
    }),
    null,
  );
});

test('PostToolUse: 注入的 checkSteerInterrupt 回调检测到中断后立即中止续等并标 user_steer_interrupt', async (t) => {
  const bridge = await createMockBridge(t);
  const waitId = 'wrc_steer_callback';
  const sessionId = 'session-steer-callback';
  const running = (seq) => ({
    ok: true,
    sessionId,
    status: 'running',
    running: true,
    replyReceived: false,
    timedOut: true,
    stalled: false,
    messages: [{ seq, role: 'assistant', text: `steer part ${seq}` }],
    lastSeq: seq,
  });

  bridge.record(waitId, 'wait', running(1));
  bridge.scriptWait(waitId, running(2), running(3));
  let checks = 0;
  const result = await runPostToolUse(
    { toolCall: singleWaitToolCall(waitId, { sessionId }) },
    {
      env: {
        ...bridge.baseEnv,
        DSH_BRIDGE_HOOK_WAIT_DEADLINE_SEC: '150',
        DSH_BRIDGE_HOOK_WAIT_MARGIN_SEC: '0',
        DSH_BRIDGE_HOOK_WAIT_SLICE_SEC: '5',
        DSH_BRIDGE_HOOK_WAIT_MAX_CONTINUES: '5',
      },
      checkSteerInterrupt: () => {
        checks += 1;
        return checks >= 2;
      },
    },
  );
  assert.equal(typeof result.overwriteResult, 'string');
  const payload = JSON.parse(result.overwriteResult);
  assert.equal(payload.hookContinued, true);
  assert.equal(payload._hookContinue?.stoppedReason, 'user_steer_interrupt');
  assert.equal(bridge.waitRequests().length, 1, 'must stop before the next slice');
  assert.equal(checks, 2);
  assert.deepEqual(payload.messages.map((message) => message.seq), [1, 2]);
});

test('PostToolUse: 用户 steer 标志文件（未消费且时间戳>=startedAt）同样中止续等', async (t) => {
  const bridge = await createMockBridge(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-steer-signal-'));
  const signalFile = path.join(dir, 'steer-interrupt.json');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const waitId = 'wrc_steer_file';
  const sessionId = 'session-steer-file';
  const start = 1_700_000_000_000;
  let clock = start;
  const running = (seq) => ({
    ok: true,
    sessionId,
    status: 'running',
    running: true,
    replyReceived: false,
    timedOut: true,
    stalled: false,
    messages: [{ seq, role: 'assistant', text: `file part ${seq}` }],
    lastSeq: seq,
  });

  bridge.record(waitId, 'wait', running(1));
  let round = 0;
  bridge.scriptWait(waitId, () => {
    round += 1;
    clock += 1000;
    fs.writeFileSync(signalFile, JSON.stringify({ timestamp: clock, consumed: false }));
    return running(round + 1);
  });

  const result = await runPostToolUse(
    { toolCall: singleWaitToolCall(waitId, { sessionId }) },
    {
      env: {
        ...bridge.baseEnv,
        DSH_BRIDGE_STEER_SIGNAL_FILE: signalFile,
        DSH_BRIDGE_HOOK_WAIT_DEADLINE_SEC: '150',
        DSH_BRIDGE_HOOK_WAIT_MARGIN_SEC: '0',
        DSH_BRIDGE_HOOK_WAIT_SLICE_SEC: '5',
        DSH_BRIDGE_HOOK_WAIT_MAX_CONTINUES: '5',
      },
      now: () => clock,
    },
  );
  assert.equal(typeof result.overwriteResult, 'string');
  const payload = JSON.parse(result.overwriteResult);
  assert.equal(payload.hookContinued, true);
  assert.equal(payload._hookContinue?.stoppedReason, 'user_steer_interrupt');
  assert.equal(bridge.waitRequests().length, 1);
  assert.deepEqual(payload.messages.map((message) => message.seq), [1, 2]);
});

/* ------------------------------------------------------------------ *
 * 6b. Sparse response compaction on hookContinued overwriteResult
 * ------------------------------------------------------------------ */

test('PostToolUse: hookContinued=true 默认走稀疏裁剪，剥离零值/空字段与 _timing', async (t) => {
  const bridge = await createMockBridge(t);
  const waitId = 'wrc_sparse_default';
  const sessionId = 'session-sparse';

  bridge.record(waitId, 'wait', {
    ok: true,
    sessionId,
    status: 'running',
    running: true,
    replyReceived: false,
    timedOut: true,
    stalled: false,
    messages: [{ seq: 1, role: 'assistant', text: 'step 1', meta: { final: false, source: 'dsh' } }],
    lastSeq: 1,
    sinceSeqUsed: 0,
  });
  bridge.scriptWait(waitId, {
    ok: true,
    sessionId,
    status: 'completed',
    waitStatus: 'completed',
    running: false,
    replyReceived: true,
    timedOut: false,
    stalled: false,
    clamped: false,
    clampReason: '',
    pendingApprovalsCount: 0,
    pendingAsksCount: 0,
    omittedIntermediateCount: 0,
    ask: null,
    approval: null,
    activeToolName: null,
    _timing: { totalMs: 1234 },
    sinceSeqUsed: 1,
    messagesMode: 'final_only',
    notes: [],
    messages: [{ seq: 2, role: 'assistant', text: 'done', meta: { final: true, role: 'assistant' } }],
    lastSeq: 2,
  });

  const result = await runPostToolUse(
    { toolCall: singleWaitToolCall(waitId, { sessionId }) },
    { env: bridge.baseEnv },
  );
  assert.equal(typeof result.overwriteResult, 'string');
  const payload = JSON.parse(result.overwriteResult);

  // 核心语义字段保留
  assert.equal(payload.ok, true);
  assert.equal(payload.hookContinued, true);
  assert.equal(payload.waitId, waitId);
  assert.equal(payload.receiptStatus, 'completed');
  assert.equal(payload.replyReceived, true);
  assert.equal(payload.lastSeq, 2);
  assert.deepEqual(payload.messages.map((m) => m.text), ['step 1', 'done']);

  // 零值 / 空串 / null / 内部诊断噪声被剥离
  for (const droppedKey of [
    '_timing',
    'pendingApprovalsCount',
    'pendingAsksCount',
    'omittedIntermediateCount',
    'clampReason',
    'ask',
    'approval',
    'activeToolName',
    'running',
    'timedOut',
    'stalled',
    'clamped',
    'sinceSeqUsed',
    'messagesMode',
    'waitStatus',
    'notes',
  ]) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(payload, droppedKey),
      false,
      `sparse overwriteResult should omit noise key: ${droppedKey}`,
    );
  }
  // 常规 routine meta 也被剥离
  assert.equal(Object.prototype.hasOwnProperty.call(payload.messages[0], 'meta'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(payload.messages[1], 'meta'), false);
});

test('PostToolUse: verbose:true 或 DSH_BRIDGE_VERBOSE_RESPONSE=1 保留完整未裁剪回包', async (t) => {
  const bridge = await createMockBridge(t);

  for (const mode of ['arg', 'env']) {
    const waitId = `wrc_sparse_verbose_${mode}`;
    const sessionId = `session-verbose-${mode}`;
    bridge.record(waitId, 'wait', {
      ok: true,
      sessionId,
      status: 'running',
      running: true,
      replyReceived: false,
      timedOut: true,
      messages: [{ seq: 1, role: 'assistant', text: 'p1' }],
      lastSeq: 1,
    });
    bridge.scriptWait(waitId, {
      ok: true,
      sessionId,
      status: 'completed',
      running: false,
      replyReceived: true,
      timedOut: false,
      pendingApprovalsCount: 0,
      clampReason: '',
      ask: null,
      _timing: { totalMs: 42 },
      messages: [{ seq: 2, role: 'assistant', text: 'p2', meta: { final: true } }],
      lastSeq: 2,
    });

    const toolCall = singleWaitToolCall(
      waitId,
      mode === 'arg' ? { sessionId, verbose: true } : { sessionId },
    );
    const env = mode === 'env'
      ? { ...bridge.baseEnv, DSH_BRIDGE_VERBOSE_RESPONSE: '1' }
      : bridge.baseEnv;

    const result = await runPostToolUse({ toolCall }, { env });
    assert.equal(typeof result.overwriteResult, 'string');
    const payload = JSON.parse(result.overwriteResult);

    assert.equal(payload.hookContinued, true);
    assert.deepEqual(payload._timing, { totalMs: 42 });
    assert.equal(payload.pendingApprovalsCount, 0);
    assert.equal(payload.clampReason, '');
    assert.equal(payload.ask, null);
    assert.deepEqual(payload.messages[1].meta, { final: true });
  }
});

/* ------------------------------------------------------------------ *
 * 7. hooks.json contract
 * ------------------------------------------------------------------ */

test('hooks.json registers dsh-agy-bridge-wait-continue PostToolUse with timeout 180', () => {
  const hooks = JSON.parse(fs.readFileSync(path.join(CLIENT_ROOT, 'hooks.json'), 'utf8'));
  assert.ok(hooks['dsh-agy-bridge-permissions']?.PreToolUse?.length, 'PreToolUse permissions hook must stay');
  assert.ok(hooks['dsh-agy-bridge-steer']?.PreInvocation?.length, 'PreInvocation steer hook must stay');
  assert.ok(hooks['dsh-agy-bridge-read-guard']?.PreToolUse?.length, 'Read Guard PreToolUse hook must stay');

  const group = hooks['dsh-agy-bridge-wait-continue'];
  assert.ok(group && group.PostToolUse && Array.isArray(group.PostToolUse));
  assert.equal(group.PostToolUse.length, 1);
  const entry = group.PostToolUse[0];
  assert.equal(
    entry.matcher,
    '^(?:call_mcp_tool|(?:mcp_+(?:(?:dsh-agy-bridge|dsh-bridge)_dsh|dsh)[_:/]+)?(?:dsh_wait|dsh_create_session))$',
  );
  assert.ok(Array.isArray(entry.hooks) && entry.hooks.length === 1);
  assert.equal(entry.hooks[0].type, 'command');
  assert.equal(entry.hooks[0].command, 'node ./bin/hook-post-tool-use.mjs');
  assert.equal(entry.hooks[0].timeout, 180);

  const matcher = new RegExp(entry.matcher);
  assert.equal(matcher.test('call_mcp_tool'), true);
  assert.equal(matcher.test('dsh_wait'), true);
  assert.equal(matcher.test('dsh_create_session'), true);
  assert.equal(matcher.test('mcp_dsh-agy-bridge_dsh_dsh_wait'), true);
  assert.equal(matcher.test('mcp_dsh-bridge_dsh_dsh_wait'), true);
  assert.equal(matcher.test('mcp__dsh-agy-bridge_dsh__dsh_wait'), true);
  assert.equal(matcher.test('mcp_dsh_dsh_wait'), true);
  assert.equal(matcher.test('mcp_dsh_dsh_create_session'), true);
  assert.equal(matcher.test('read_file'), false);
  assert.equal(matcher.test('dsh_exec'), false);
  assert.equal(matcher.test('dsh_send_message'), false);
  assert.equal(matcher.test('mcp_other_dsh_wait'), false);
});
