/**
 * W3-C wiring tests (dual-end bridge): delta ledger routes on the bilateral
 * bridge server, `/bridge/status` summary, and graceful degradation without a
 * ledger. Zero external dependencies; loopback only.
 *
 * The tri-end repo's `scripts/ledger-report.mjs` CLI helpers are intentionally
 * out of scope here: this repo has no Codex driver and no ledger-report CLI.
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { BridgeStore } from '../dsh-plugin/lib/bridge-store.mjs';
import { startBridgeServer } from '../dsh-plugin/lib/bridge-server.mjs';
import { SqliteDeltaLedger, isSqliteAvailable } from '../dsh-plugin/lib/sqlite-ledger.mjs';

const sandboxRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'w3c-bridge-delta-'));
const dbPath = path.join(sandboxRoot, 'ledger.sqlite');
const sqliteAvailable = isSqliteAvailable();

/** @type {SqliteDeltaLedger|null} */
let ledger = null;

if (sqliteAvailable) {
  ledger = new SqliteDeltaLedger({ dbPath });
  // baseline codex: 1 request, input 1000 / cached 400 / output 200
  ledger.recordRequestDelta({
    provider: 'codex',
    mode: 'consult',
    experimentTag: 'exp-w3c',
    cohort: 'baseline',
    timestamp: '2026-07-01T00:00:00.000Z',
    sessionId: 's-base',
    turnId: 't-base',
    requestSeq: 0,
    model: 'gpt-5.1-codex',
    inputTokens: 1000,
    cachedInputTokens: 400,
    uncachedInputTokens: 600,
    outputTokens: 200,
    elapsedMs: 1200,
    toolCallsCount: 2,
  });
  // baseline agy: 1 request, input 500 / cached 100 / output 50
  ledger.recordRequestDelta({
    provider: 'agy',
    mode: 'consult',
    experimentTag: 'exp-w3c',
    cohort: 'baseline',
    timestamp: '2026-07-01T00:00:01.000Z',
    sessionId: 's-agy',
    turnId: 't-agy',
    requestSeq: 0,
    model: 'gemini-4',
    inputTokens: 500,
    cachedInputTokens: 100,
    uncachedInputTokens: 400,
    outputTokens: 50,
    elapsedMs: 500,
    toolCallsCount: 0,
  });
  // treatment codex: 1 request, input 600 / cached 500 / output 100
  ledger.recordRequestDelta({
    provider: 'codex',
    mode: 'consult',
    experimentTag: 'exp-w3c',
    cohort: 'treatment',
    timestamp: '2026-07-01T00:00:05.000Z',
    sessionId: 's-treat',
    turnId: 't-treat',
    requestSeq: 0,
    model: 'gpt-5.1-codex',
    inputTokens: 600,
    cachedInputTokens: 500,
    uncachedInputTokens: 100,
    outputTokens: 100,
    elapsedMs: 800,
    toolCallsCount: 1,
  });
}

after(() => {
  try {
    if (ledger) ledger.close();
  } catch {
    /* already closed */
  }
  try {
    fs.rmSync(sandboxRoot, { recursive: true, force: true });
  } catch {
    /* best-effort cleanup */
  }
});

/**
 * @param {string} url
 * @param {{method?: string, headers?: Record<string,string>, body?: unknown}} [options]
 * @returns {Promise<{status: number, json: any, text: string}>}
 */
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

/** 单域鉴权头：双端版没有 3-scope ticket，只有 x-bridge-secret。 */
function auth(secret) {
  return { 'x-bridge-secret': secret };
}

async function startServer(config = {}) {
  const store = new BridgeStore();
  const dir = fs.mkdtempSync(path.join(sandboxRoot, 'srv-'));
  const server = await startBridgeServer({}, store, {
    host: '127.0.0.1',
    port: 0,
    discoveryFile: path.join(dir, 'dsh-agy-bridge.json'),
    runsDir: path.join(dir, 'runs'),
    reconcileJobs: false,
    shutdownJobsOnClose: false,
    ...config,
  });
  return {
    server,
    store,
    async close() {
      try {
        await server.close();
      } finally {
        store.dispose();
        try {
          fs.rmSync(dir, { recursive: true, force: true });
        } catch {
          /* best-effort */
        }
      }
    },
  };
}

test(
  'bridge ledger routes: 401 without auth, filtered deltas, A/B comparison, status summary',
  { skip: !sqliteAvailable },
  async () => {
    const fx = await startServer({ deltaLedger: ledger });
    try {
      const secret = fx.server.secret;

      // Unauthenticated access is refused.
      const anon = await requestJson(`http://127.0.0.1:${fx.server.port}/bridge/ledger/deltas`);
      assert.equal(anon.status, 401);

      // GET deltas with a provider filter.
      const getDeltas = await requestJson(
        `http://127.0.0.1:${fx.server.port}/bridge/ledger/deltas?provider=codex&limit=10`,
        { headers: auth(secret) },
      );
      assert.equal(getDeltas.status, 200);
      assert.equal(getDeltas.json.ok, true);
      assert.equal(getDeltas.json.available, true);
      assert.equal(getDeltas.json.count, 2);
      assert.equal(getDeltas.json.deltas.length, 2);
      assert.ok(getDeltas.json.deltas.every((delta) => delta.provider === 'codex'));
      assert.equal(getDeltas.json.summary.totalRequests, 2);
      assert.equal(getDeltas.json.summary.totalTurns, 2);
      assert.equal(getDeltas.json.summary.totals.inputTokens, 1600);

      // POST deltas reads filters from the body.
      const postDeltas = await requestJson(`http://127.0.0.1:${fx.server.port}/bridge/ledger/deltas`, {
        method: 'POST',
        headers: auth(secret),
        body: { provider: 'agy', limit: 5 },
      });
      assert.equal(postDeltas.status, 200);
      assert.equal(postDeltas.json.available, true);
      assert.equal(postDeltas.json.count, 1);
      assert.equal(postDeltas.json.deltas[0].provider, 'agy');
      assert.equal(postDeltas.json.summary.totalRequests, 1);

      // GET A/B comparison (cohort mode).
      const abGet = await requestJson(
        `http://127.0.0.1:${fx.server.port}/bridge/ledger/ab?provider=codex&experimentTag=exp-w3c`,
        { headers: auth(secret) },
      );
      assert.equal(abGet.status, 200);
      assert.equal(abGet.json.ok, true);
      assert.equal(abGet.json.available, true);
      assert.equal(abGet.json.comparison.baseline.totalRequests, 1);
      assert.equal(abGet.json.comparison.treatment.totalRequests, 1);
      assert.equal(abGet.json.comparison.baseline.inputTokensPerTurn, 1000);
      assert.equal(abGet.json.comparison.treatment.inputTokensPerTurn, 600);
      assert.equal(abGet.json.comparison.delta.inputTokensPerTurnPct, -40);
      assert.equal(abGet.json.comparison.delta.requestsPerTurnPct, 0);
      assert.equal(abGet.json.comparison.delta.cacheHitRateDiff, 0.4333);

      // POST A/B comparison (split-at mode).
      const abPost = await requestJson(`http://127.0.0.1:${fx.server.port}/bridge/ledger/ab`, {
        method: 'POST',
        headers: auth(secret),
        body: {
          provider: 'codex',
          splitAtMs: Date.parse('2026-07-01T00:00:03.000Z'),
        },
      });
      assert.equal(abPost.status, 200);
      assert.equal(abPost.json.available, true);
      assert.equal(abPost.json.comparison.baseline.totalRequests, 1);
      assert.equal(abPost.json.comparison.treatment.totalRequests, 1);

      // Status exposes the lightweight ledger summary alongside legacy fields.
      const status = await requestJson(`http://127.0.0.1:${fx.server.port}/bridge/status`, {
        headers: auth(secret),
      });
      assert.equal(status.status, 200);
      assert.equal(status.json.ok, true);
      assert.equal(status.json.sqliteLedger.available, true);
      assert.equal(status.json.sqliteLedger.totalRequests, 3);
      assert.equal(status.json.sqliteLedger.totalTurns, 3);
      assert.equal(status.json.sqliteLedger.cacheHitRate, 0.4762);
    } finally {
      await fx.close();
    }
  },
);

test('bridge ledger routes degrade gracefully when no deltaLedger is injected', async () => {
  const fx = await startServer();
  try {
    const secret = fx.server.secret;

    const deltas = await requestJson(
      `http://127.0.0.1:${fx.server.port}/bridge/ledger/deltas?provider=codex`,
      { headers: auth(secret) },
    );
    assert.equal(deltas.status, 200);
    assert.deepEqual(deltas.json, { ok: true, available: false, deltas: [] });

    const ab = await requestJson(
      `http://127.0.0.1:${fx.server.port}/bridge/ledger/ab?provider=codex`,
      { headers: auth(secret) },
    );
    assert.equal(ab.status, 200);
    assert.deepEqual(ab.json, { ok: true, available: false, comparison: null });

    const status = await requestJson(`http://127.0.0.1:${fx.server.port}/bridge/status`, {
      headers: auth(secret),
    });
    assert.equal(status.status, 200);
    assert.equal(status.json.ok, true);
    assert.equal(status.json.sqliteLedger, undefined);
    assert.equal(status.json.deltaLedger, undefined);
  } finally {
    await fx.close();
  }
});
