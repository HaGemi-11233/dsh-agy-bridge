/**
 * Wave P1-A: dual-side AGY MCP standard annotations + read-only dsh_exec_status.
 *
 * Covers without child_process:
 *   1. every dsh-bridge-mcp tool resolves a complete four-key annotations object
 *      (dsh_exec destructive, dsh_exec_status read-only/idempotent);
 *   2. /v1/exec/status is registered in the read domain and its MCP invocation
 *      uses the read secret without any ticket;
 *   3. cross-client / cross-session job status queries return 403
 *      JOB_OWNERSHIP_DENIED, and legacy dsh_exec({jobId}) stays read-only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { BridgeStore } from '../dsh-plugin/lib/bridge-store.mjs';
import { EXEC_STATUS_PATH, startBridgeServer } from '../dsh-plugin/lib/bridge-server.mjs';
import { resolveRequiredDomain } from '../dsh-plugin/lib/capability-manifest.mjs';
import { getMcpAnnotations } from '../agy-plugin/bin/lib/tool-catalog.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');
const MCP_SOURCE = path.join(REPO_ROOT, 'agy-plugin', 'bin', 'dsh-bridge-mcp.mjs');
const CATALOG_SOURCE = path.join(REPO_ROOT, 'agy-plugin', 'bin', 'lib', 'tool-catalog.mjs');

const ANNOTATION_KEYS = Object.freeze(['destructiveHint', 'idempotentHint', 'openWorldHint', 'readOnlyHint']);

function extractToolNames(source) {
  const start = source.indexOf('const TOOLS = [');
  assert.ok(start >= 0, 'TOOLS definition must exist');
  const end = source.indexOf('\n];', start);
  assert.ok(end > start, 'TOOLS definition must close');
  return [...source.slice(start, end).matchAll(/^ {4}name: '([^']+)'/gm)].map((match) => match[1]);
}

function assertValidAnnotations(toolName, annotations) {
  assert.ok(annotations && typeof annotations === 'object', `${toolName} needs annotations`);
  assert.deepEqual(Object.keys(annotations).sort(), [...ANNOTATION_KEYS].sort());
  for (const key of ANNOTATION_KEYS) {
    assert.equal(typeof annotations[key], 'boolean', `${toolName}.${key} must be boolean`);
  }
}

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
    req.setTimeout(20_000, () => req.destroy(new Error('request timed out')));
    if (payload) req.write(payload);
    req.end();
  });
}

test('tools/list contract: every dsh-bridge-mcp tool has valid standard annotations', () => {
  const source = fs.readFileSync(MCP_SOURCE, 'utf8');
  const names = extractToolNames(source);
  assert.ok(names.length >= 19, 'dsh-bridge-mcp should define the full catalogue');
  assert.ok(names.includes('dsh_exec_status'));
  assert.ok(names.includes('dsh_exec'));
  assert.ok(!names.some((name) => /^codex_/.test(name)), 'bridge repo must not expose codex tools');

  for (const name of names) {
    const annotations = getMcpAnnotations(name);
    assertValidAnnotations(name, annotations);
  }
  assert.deepEqual(getMcpAnnotations('dsh_exec'), {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  });
  assert.deepEqual(getMcpAnnotations('dsh_exec_status'), {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  });

  // Wiring checks: catalog import, annotation injection and read-only route.
  assert.match(source, /import\s*\{\s*getMcpAnnotations\s*\}\s*from\s*'\.\/lib\/tool-catalog\.mjs'/);
  assert.match(source, /tool\.annotations\s*=\s*annotations/);
  assert.match(source, /name:\s*'dsh_exec_status'[\s\S]*?required:\s*\['jobId'\]/);
  assert.match(source, /\/v1\/exec\/status/);

  // Catalog thin copy must stay importable/self-contained.
  const catalogSource = fs.readFileSync(CATALOG_SOURCE, 'utf8');
  assert.equal(/from\s+['"][^'"]*dsh-plugin/.test(catalogSource), false);
});

test('dsh_exec_status is read-domain and enforces client/session job ownership', async (t) => {
  assert.equal(EXEC_STATUS_PATH, '/v1/exec/status');
  assert.equal(resolveRequiredDomain('GET', EXEC_STATUS_PATH), 'read');
  assert.equal(resolveRequiredDomain('POST', EXEC_STATUS_PATH), 'read');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-p1a-bridge-'));
  const workspace = path.join(tmpDir, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const store = new BridgeStore({ auditFile: path.join(tmpDir, 'audit.jsonl') });
  let srv;
  t.after(async () => {
    try {
      srv?.jobRuntime?.shutdownAll?.({ reason: 'p1a_test_cleanup' });
    } catch {
      /* best effort */
    }
    try {
      await srv?.close();
    } catch {
      /* best effort */
    }
    try {
      store.dispose?.();
    } catch {
      /* best effort */
    }
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  });

  srv = await startBridgeServer({}, store, {
    host: '127.0.0.1',
    port: 0,
    allowedWorkspaces: [workspace],
    discoveryFile: path.join(tmpDir, 'bridge.json'),
    bridgeStateDir: path.join(tmpDir, 'state'),
    runsDir: path.join(tmpDir, 'runs'),
    jobsRoot: path.join(tmpDir, 'jobs'),
    lifecycleFilePath: path.join(tmpDir, 'lifecycle.json'),
    leaseStorePath: path.join(tmpDir, 'leases.json'),
    reconcileJobs: false,
    dialogueLibrary: {},
    dialogueSyncScheduler: {},
  });

  const base = `http://127.0.0.1:${srv.port}`;
  const ownerHeaders = {
    'x-dsh-client-id': 'agy-mcp',
    'x-dsh-caller-session-id': 'sess-p1a',
  };
  const readHeaders = { 'x-bridge-secret': srv.readSecret };
  const execHeaders = { 'x-bridge-secret': srv.execSecret };

  const submitted = await requestJson(`${base}/bridge/exec`, {
    method: 'POST',
    headers: { ...execHeaders, ...ownerHeaders },
    body: {
      command: 'console.log("p1a bridge async")',
      interpreter: 'node',
      cwd: workspace,
      async: true,
    },
  });
  assert.equal(submitted.status, 200, submitted.text);
  const jobId = submitted.json.jobId;
  assert.equal(typeof jobId, 'string');

  // Read secret only: proves /v1/exec/status lives in the read domain (no exec/ticket).
  const ownPost = await requestJson(`${base}${EXEC_STATUS_PATH}`, {
    method: 'POST',
    headers: { ...readHeaders, ...ownerHeaders },
    body: { jobId },
  });
  assert.equal(ownPost.status, 200, ownPost.text);
  assert.equal(ownPost.json.ok, true);
  assert.equal(ownPost.json.jobId, jobId);

  const ownGet = await requestJson(
    `${base}${EXEC_STATUS_PATH}?jobId=${encodeURIComponent(jobId)}`,
    {
      method: 'GET',
      headers: { ...readHeaders, ...ownerHeaders },
    },
  );
  assert.equal(ownGet.status, 200, ownGet.text);
  assert.equal(ownGet.json.ok, true);

  // Legacy dsh_exec({jobId}) stays a read-only status lookup.
  const legacyOwn = await requestJson(`${base}/bridge/exec`, {
    method: 'POST',
    headers: { ...execHeaders, ...ownerHeaders },
    body: { jobId },
  });
  assert.equal(legacyOwn.status, 200, legacyOwn.text);
  assert.equal(legacyOwn.json.ok, true);

  const foreignClient = await requestJson(`${base}${EXEC_STATUS_PATH}`, {
    method: 'POST',
    headers: { ...readHeaders, ...ownerHeaders, 'x-dsh-client-id': 'other-client' },
    body: { jobId },
  });
  assert.equal(foreignClient.status, 403, foreignClient.text);
  assert.equal(foreignClient.json.code, 'JOB_OWNERSHIP_DENIED');

  const foreignSession = await requestJson(`${base}${EXEC_STATUS_PATH}`, {
    method: 'POST',
    headers: { ...readHeaders, ...ownerHeaders, 'x-dsh-caller-session-id': 'sess-other' },
    body: { jobId },
  });
  assert.equal(foreignSession.status, 403, foreignSession.text);
  assert.equal(foreignSession.json.code, 'JOB_OWNERSHIP_DENIED');

  const legacyForeign = await requestJson(`${base}/bridge/exec`, {
    method: 'POST',
    headers: { ...execHeaders, ...ownerHeaders, 'x-dsh-client-id': 'other-client' },
    body: { jobId },
  });
  assert.equal(legacyForeign.status, 403, legacyForeign.text);
  assert.equal(legacyForeign.json.code, 'JOB_OWNERSHIP_DENIED');
});
