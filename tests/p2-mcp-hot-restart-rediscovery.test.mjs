/**
 * Wave P2-B: dsh-bridge stdio MCP hot-restart self-healing.
 *
 * Uses real loopback HTTP mock bridges and temporary discovery files only:
 * never reads or writes the real ~/.dsh directory.
 */

import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import {
  callBridge,
  getBridgeClientState,
  readBridgeDiscovery,
  resetBridgeClientStateForTests,
} from '../agy-plugin/bin/lib/bridge-client.mjs';
import { bridgeToolFailure } from '../agy-plugin/bin/dsh-bridge-mcp.mjs';

const sandboxes = [];
const originalDiscoveryFile = process.env.DSH_AGY_BRIDGE_FILE;

function makeSandbox(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  sandboxes.push(dir);
  return dir;
}

function writeDiscoveryAtomic(file, data) {
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  const text = JSON.stringify(data);
  fs.writeFileSync(tmp, text, 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* ignore */
    }
    fs.writeFileSync(file, text, 'utf8');
  }
}

function bridgeDiscovery(port, bootId, prefix) {
  return {
    version: 1,
    bootId,
    instanceId: bootId,
    host: '127.0.0.1',
    port,
    secret: `${prefix}-shared`,
    secrets: {
      read: `${prefix}-read`,
      exec: `${prefix}-exec`,
      hook: `${prefix}-hook`,
    },
  };
}

/**
 * Real loopback mock bridge for the dsh-bridge (read/exec) client.
 */
async function startMockBridge({ bootId, prefix, handlers = {} }) {
  const sockets = new Set();
  const hits = [];
  const state = { force401: false };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      let body = null;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null');
      } catch {
        body = null;
      }
      const hit = {
        method: req.method,
        pathname: url.pathname,
        headers: req.headers,
        body,
      };
      hits.push(hit);

      const custom = handlers[url.pathname];
      if (custom) {
        custom({ req, res, body, hit, state });
        return;
      }
      if (state.force401) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, code: 'UNAUTHORIZED', error: 'stale credentials' }));
        return;
      }
      const domain =
        url.pathname === '/bridge/status' || url.pathname.startsWith('/bridge/verify')
          ? 'read'
          : url.pathname.startsWith('/bridge/exec') ||
              url.pathname.startsWith('/bridge/session/') ||
              url.pathname.startsWith('/bridge/prompt-dsh') ||
              url.pathname.startsWith('/bridge/notify')
            ? 'exec'
            : 'read';
      const expectedSecret = `${prefix}-${domain}`;
      if (req.headers['x-bridge-secret'] !== expectedSecret) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, code: 'UNAUTHORIZED', error: 'stale credentials' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, bootId, pathname: url.pathname, method: req.method }));
    });
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return {
    port,
    state,
    hits,
    count(pathname) {
      return hits.filter((hit) => hit.pathname === pathname).length;
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

test.beforeEach(() => {
  resetBridgeClientStateForTests();
  delete process.env.DSH_AGY_BRIDGE_FILE;
});

after(() => {
  if (originalDiscoveryFile === undefined) delete process.env.DSH_AGY_BRIDGE_FILE;
  else process.env.DSH_AGY_BRIDGE_FILE = originalDiscoveryFile;
  for (const dir of sandboxes) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

test('dsh-bridge client: ECONNREFUSED re-reads discovery, senses bootId, and retries safe read', async () => {
  const dir = makeSandbox('p2b-bridge-refused-');
  const file = path.join(dir, 'dsh-agy-bridge.json');
  process.env.DSH_AGY_BRIDGE_FILE = file;
  const serverA = await startMockBridge({ bootId: 'bridge-A', prefix: 'A' });
  const serverB = await startMockBridge({ bootId: 'bridge-B', prefix: 'B' });
  try {
    writeDiscoveryAtomic(file, bridgeDiscovery(serverA.port, 'bridge-A', 'A'));
    const first = await callBridge('/bridge/status', { method: 'GET', timeoutMs: 3000 });
    assert.equal(first.ok, true);
    assert.equal(first.bootId, 'bridge-A');
    assert.equal(serverA.count('/bridge/status'), 1);
    assert.equal(getBridgeClientState().bootId, 'bridge-A');

    await serverA.close();
    writeDiscoveryAtomic(file, bridgeDiscovery(serverB.port, 'bridge-B', 'B'));

    const second = await callBridge('/bridge/status', { method: 'GET', timeoutMs: 3000 });
    assert.equal(second.ok, true);
    assert.equal(second.bootId, 'bridge-B');
    assert.equal(serverB.count('/bridge/status'), 1);
    assert.equal(second.reconnected, true);
    assert.equal(second.previousBootId, 'bridge-A');
    assert.equal(second.currentBootId, 'bridge-B');
    const state = getBridgeClientState();
    assert.equal(state.bootId, 'bridge-B');
    assert.equal(state.lastReconnect.previousBootId, 'bridge-A');
    assert.equal(state.lastReconnect.currentBootId, 'bridge-B');
  } finally {
    await serverA.close();
    await serverB.close();
  }
});

test('dsh-bridge client: 401 stale secret refreshes discovery and retries read once', async () => {
  const dir = makeSandbox('p2b-bridge-401-');
  const file = path.join(dir, 'dsh-agy-bridge.json');
  process.env.DSH_AGY_BRIDGE_FILE = file;
  const serverA = await startMockBridge({ bootId: 'bridge-401-A', prefix: 'A' });
  const serverB = await startMockBridge({ bootId: 'bridge-401-B', prefix: 'B' });
  try {
    writeDiscoveryAtomic(file, bridgeDiscovery(serverA.port, 'bridge-401-A', 'A'));
    const first = await callBridge('/bridge/status', { method: 'GET', timeoutMs: 3000 });
    assert.equal(first.ok, true);

    serverA.state.force401 = true;
    writeDiscoveryAtomic(file, bridgeDiscovery(serverB.port, 'bridge-401-B', 'B'));

    const second = await callBridge('/bridge/status', { method: 'GET', timeoutMs: 3000 });
    assert.equal(second.ok, true);
    assert.equal(second.bootId, 'bridge-401-B');
    assert.equal(serverA.count('/bridge/status'), 2);
    assert.equal(serverB.count('/bridge/status'), 1);
    assert.equal(second.reconnected, true);
    assert.equal(second.previousBootId, 'bridge-401-A');
    assert.equal(second.currentBootId, 'bridge-401-B');
  } finally {
    await serverA.close();
    await serverB.close();
  }
});

test('dsh-bridge client: requestId write retries once and duplicate requestId is deduped', async () => {
  const dir = makeSandbox('p2b-bridge-rid-');
  const file = path.join(dir, 'dsh-agy-bridge.json');
  process.env.DSH_AGY_BRIDGE_FILE = file;
  const serverA = await startMockBridge({ bootId: 'bridge-rid-A', prefix: 'A' });
  const serverB = await startMockBridge({ bootId: 'bridge-rid-B', prefix: 'B' });
  try {
    writeDiscoveryAtomic(file, bridgeDiscovery(serverA.port, 'bridge-rid-A', 'A'));
    await callBridge('/bridge/status', { method: 'GET', timeoutMs: 3000 });
    await serverA.close();
    writeDiscoveryAtomic(file, bridgeDiscovery(serverB.port, 'bridge-rid-B', 'B'));

    const result = await callBridge('/bridge/exec', {
      method: 'POST',
      body: { command: 'echo safe', requestId: 'bridge-req-safe-1' },
      timeoutMs: 3000,
    });
    assert.equal(result.ok, true);
    assert.equal(result.bootId, 'bridge-rid-B');
    assert.equal(serverB.count('/bridge/exec'), 1);

    const duplicate = await callBridge('/bridge/exec', {
      method: 'POST',
      body: { command: 'echo safe', requestId: 'bridge-req-safe-1' },
      timeoutMs: 3000,
    });
    assert.equal(duplicate.ok, true);
    assert.equal(serverB.count('/bridge/exec'), 1, 'same requestId must reuse the completed dedupe window');
  } finally {
    await serverA.close();
    await serverB.close();
  }
});

test('dsh-bridge client: unsafe exec without requestId never resends and yields structured MCP error', async () => {
  const dir = makeSandbox('p2b-bridge-unsafe-');
  const file = path.join(dir, 'dsh-agy-bridge.json');
  process.env.DSH_AGY_BRIDGE_FILE = file;
  const serverA = await startMockBridge({
    bootId: 'bridge-unsafe-A',
    prefix: 'A',
    handlers: {
      '/bridge/exec': ({ req }) => {
        req.socket.destroy();
      },
    },
  });
  const serverB = await startMockBridge({ bootId: 'bridge-unsafe-B', prefix: 'B' });
  try {
    writeDiscoveryAtomic(file, bridgeDiscovery(serverA.port, 'bridge-unsafe-A', 'A'));
    await callBridge('/bridge/status', { method: 'GET', timeoutMs: 3000 });
    writeDiscoveryAtomic(file, bridgeDiscovery(serverB.port, 'bridge-unsafe-B', 'B'));

    let caught = null;
    try {
      await callBridge('/bridge/exec', {
        method: 'POST',
        body: { command: 'echo side-effect' },
        timeoutMs: 3000,
      });
    } catch (error) {
      caught = error;
    }
    assert.ok(caught, 'unsafe exec after restart must reject');
    assert.equal(caught.code, 'BRIDGE_RECONNECTED_UNSAFE_RETRY');
    assert.equal(caught.reconnected, true);
    assert.equal(caught.retryable, true);
    assert.equal(caught.previousBootId, 'bridge-unsafe-A');
    assert.equal(caught.currentBootId, 'bridge-unsafe-B');
    assert.equal(serverA.count('/bridge/exec'), 1);
    assert.equal(serverB.count('/bridge/exec'), 0);

    const failure = bridgeToolFailure(caught);
    assert.equal(failure.isError, true);
    assert.equal(failure.structuredContent.code, 'BRIDGE_RECONNECTED_UNSAFE_RETRY');
    assert.equal(failure.structuredContent.reconnected, true);
    assert.equal(failure.structuredContent.retryable, true);
    assert.equal(failure.structuredContent.previousBootId, 'bridge-unsafe-A');
    assert.equal(failure.structuredContent.currentBootId, 'bridge-unsafe-B');
  } finally {
    await serverA.close();
    await serverB.close();
  }
});

test('dsh-bridge client: concurrent duplicate requestId during restart is coalesced', async () => {
  const dir = makeSandbox('p2b-bridge-dup-');
  const file = path.join(dir, 'dsh-agy-bridge.json');
  process.env.DSH_AGY_BRIDGE_FILE = file;
  const serverA = await startMockBridge({ bootId: 'bridge-dup-A', prefix: 'A' });
  const serverB = await startMockBridge({ bootId: 'bridge-dup-B', prefix: 'B' });
  try {
    writeDiscoveryAtomic(file, bridgeDiscovery(serverA.port, 'bridge-dup-A', 'A'));
    await callBridge('/bridge/status', { method: 'GET', timeoutMs: 3000 });
    await serverA.close();
    writeDiscoveryAtomic(file, bridgeDiscovery(serverB.port, 'bridge-dup-B', 'B'));

    const options = {
      method: 'POST',
      body: { command: 'echo once', requestId: 'bridge-req-dup-1' },
      timeoutMs: 3000,
    };
    const [a, b] = await Promise.all([
      callBridge('/bridge/exec', options),
      callBridge('/bridge/exec', options),
    ]);
    assert.equal(a.ok, true);
    assert.equal(b.ok, true);
    assert.equal(serverB.count('/bridge/exec'), 1, 'concurrent duplicates must send one request');
  } finally {
    await serverA.close();
    await serverB.close();
  }
});

test('dsh-bridge discovery stays loopback-only and test never touches real ~/.dsh', () => {
  const dir = makeSandbox('p2b-bridge-offline-');
  const file = path.join(dir, 'dsh-agy-bridge.json');
  process.env.DSH_AGY_BRIDGE_FILE = file;
  const missing = readBridgeDiscovery();
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'DSH_BRIDGE_OFFLINE');
  assert.equal(missing.file, file);
  assert.equal(missing.file.includes(`${path.sep}.dsh${path.sep}`), false);

  writeDiscoveryAtomic(file, {
    port: 12345,
    secret: 'x',
    host: '10.0.0.5',
  });
  const remote = readBridgeDiscovery({ force: true });
  assert.equal(remote.ok, false);
  assert.equal(remote.code, 'NON_LOOPBACK_DISCOVERY');
});
