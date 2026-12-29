import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BridgeStore } from '../dsh-plugin/lib/bridge-store.mjs';
import { RunStore } from '../dsh-plugin/lib/run-store.mjs';
import { startBridgeServer } from '../dsh-plugin/lib/bridge-server.mjs';

// Wave B2：工作区租约（单写互斥）+ 基线快照核账 + 宿主元数据清理 集成测试。
// 纯 mock，不 import 或调用 child_process；起真实 startBridgeServer + 轻量 mock ctx。

const FAST_CONFIG = {
  minStallTimeoutMs: 50,
  waitPollMs: 20,
  stallSeqPollMs: 20,
  minWaitTurnMs: 50,
};

function ev(seq, role, text) {
  return role === 'assistant'
    ? { seq, type: 'assistant/message', data: { message: { content: [{ type: 'text', text }] } } }
    : { seq, type: 'user/message', data: { content: [{ type: 'text', text }] } };
}

function makeTempDir(t, prefix = 'dsh-lease-runtime-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function writeFile(root, rel, content) {
  const abs = path.join(root, ...rel.split('/'));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
  return abs;
}

function makeHost() {
  const sessions = new Map();
  const presets = new Map();
  let counter = 0;
  const calls = { create: [], prompt: [], cancel: [] };

  const sessionController = {
    async list() {
      return {
        items: [...sessions.entries()].map(([sessionId, s]) => ({
          sessionId,
          running: s.running,
          origin: 'user',
          cwd: s.cwd || '',
        })),
      };
    },
    async create(request) {
      calls.create.push(request);
      const sessionId = `s${++counter}`;
      sessions.set(sessionId, { running: false, events: [], cwd: request.cwd || '' });
      return { sessionId };
    },
    async prompt(request) {
      calls.prompt.push(request);
      return { ok: true };
    },
    async cancel(request) {
      calls.cancel.push(request);
      const s = sessions.get(request.sessionId);
      if (s) s.running = false;
      return { ok: true, sessionId: request.sessionId };
    },
  };

  const sessionQuery = {
    async readSession(sessionId) {
      const s = sessions.get(sessionId);
      return { events: (s?.events || []).slice() };
    },
  };

  const ctx = {
    sessionController,
    sessionQuery,
    agents: { get: (id) => ({ session: { id } }) },
    permissionPresets: {
      names: ['workspace-write', 'read-only'],
      set: (session, mode) => {
        presets.set(session?.id || session, mode);
        return true;
      },
      current: (session) => presets.get(session?.id || session) || 'workspace-write',
    },
    approval: {
      setPolicy: () => true,
      getPolicy: () => 'ask',
    },
  };
  return { ctx, sessions, calls };
}

function simulateTurn(host, sessionId, mutate) {
  const session = host.sessions.get(sessionId);
  assert.ok(session, `unknown session ${sessionId}`);
  if (typeof mutate === 'function') mutate(session);
  const seq = session.events.length + 1;
  session.events.push(ev(seq, 'assistant', 'DONE: simulated'));
  session.running = false;
}

async function withServer(host, fn, { allowedWorkspaces = [] } = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-lease-http-'));
  const auditFile = path.join(tmpDir, 'audit.jsonl');
  const store = new BridgeStore({ auditFile });
  const srv = await startBridgeServer(host.ctx, store, {
    host: '127.0.0.1',
    port: 0,
    discoveryFile: path.join(tmpDir, 'bridge.json'),
    bridgeStateDir: path.join(tmpDir, 'state'),
    runsDir: path.join(tmpDir, 'runs'),
    jobsRoot: path.join(tmpDir, 'jobs'),
    reconcileJobs: false,
    dialogueLibrary: {},
    dialogueSyncScheduler: {},
    allowedWorkspaces,
    ...FAST_CONFIG,
  });
  const base = `http://127.0.0.1:${srv.port}`;
  const headers = { 'x-bridge-secret': srv.secret, 'content-type': 'application/json' };
  try {
    await fn({ srv, base, headers, runStore: new RunStore({ runsDir: path.join(tmpDir, 'runs') }) });
  } finally {
    srv.server.closeAllConnections?.();
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function postJson(base, headers, pathname, body) {
  const res = await fetch(`${base}${pathname}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

async function getJson(base, headers, pathname) {
  const res = await fetch(`${base}${pathname}`, { method: 'GET', headers });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

test('lease HTTP routes: acquire -> conflict 409 -> heartbeat -> list -> release', async (t) => {
  const root = makeTempDir(t);
  const host = makeHost();
  await withServer(host, async ({ base, headers }) => {
    const acquired = await postJson(base, headers, '/bridge/leases/acquire', {
      workspaceRoot: root,
      runId: 'run_http_1',
      chunkId: 'c1',
      mode: 'write',
      ownedFiles: ['a.txt'],
      ttlMs: 60_000,
    });
    assert.equal(acquired.status, 200, JSON.stringify(acquired.json));
    assert.equal(acquired.json.ok, true);
    assert.equal(acquired.json.lease.mode, 'write');
    assert.deepEqual(acquired.json.lease.ownedFiles, ['a.txt']);
    const { leaseId, fencingToken } = acquired.json;

    const conflict = await postJson(base, headers, '/bridge/leases/acquire', {
      workspaceRoot: root,
      runId: 'run_http_1',
      chunkId: 'c2',
      mode: 'write',
    });
    assert.equal(conflict.status, 409, JSON.stringify(conflict.json));
    assert.equal(conflict.json.code, 'WRITE_LEASE_CONFLICT');
    assert.equal(conflict.json.conflict.leaseId, leaseId);

    const bad = await postJson(base, headers, '/bridge/leases/acquire', {
      runId: 'run_http_1',
      chunkId: 'c3',
      mode: 'write',
    });
    assert.equal(bad.status, 400);

    const heartbeat = await postJson(base, headers, '/bridge/leases/heartbeat', {
      leaseId,
      fencingToken,
      ttlMs: 120_000,
    });
    assert.equal(heartbeat.status, 200, JSON.stringify(heartbeat.json));
    assert.equal(heartbeat.json.ok, true);
    assert.equal(heartbeat.json.lease.expiresAt, heartbeat.json.lease.updatedAt + 120_000);

    const stale = await postJson(base, headers, '/bridge/leases/heartbeat', {
      leaseId,
      fencingToken: fencingToken + 999,
      ttlMs: 120_000,
    });
    assert.equal(stale.status, 409);
    assert.equal(stale.json.code, 'FENCING_TOKEN_MISMATCH');

    const list = await getJson(
      base,
      headers,
      `/bridge/leases?workspaceRoot=${encodeURIComponent(root)}`,
    );
    assert.equal(list.status, 200, JSON.stringify(list.json));
    assert.equal(list.json.ok, true);
    assert.equal(list.json.leases.length, 1);
    assert.equal(list.json.leases[0].leaseId, leaseId);

    const released = await postJson(base, headers, '/bridge/leases/release', {
      leaseId,
      fencingToken,
    });
    assert.equal(released.status, 200, JSON.stringify(released.json));
    assert.equal(released.json.ok, true);
    assert.equal(released.json.released, true);

    const afterRelease = await postJson(base, headers, '/bridge/leases/heartbeat', { leaseId });
    assert.equal(afterRelease.status, 404);
    assert.equal(afterRelease.json.code, 'LEASE_NOT_FOUND');

    const empty = await getJson(base, headers, '/bridge/leases');
    assert.equal(empty.status, 200);
    assert.equal(empty.json.leases.length, 0);

    const releaseMissing = await postJson(base, headers, '/bridge/leases/release', {});
    assert.equal(releaseMissing.status, 400);
  }, { allowedWorkspaces: [root] });
});

test('POST /bridge/session/create single-writer mutex and concurrent read mode', async (t) => {
  const root = makeTempDir(t);
  const host = makeHost();
  await withServer(host, async ({ base, headers }) => {
    const first = await postJson(base, headers, '/bridge/session/create', {
      runId: 'run_mutex',
      chunkId: 'chunk-1',
      cwd: root,
      prompt: 'hold the write lease',
      wait: false,
      permissionMode: 'workspace-write',
    });
    assert.equal(first.status, 200, JSON.stringify(first.json));
    assert.equal(first.json.ok, true);
    assert.ok(first.json._lease && first.json._lease.leaseId, 'must expose _lease');
    assert.equal(first.json._lease.mode, 'write');
    const createCount = host.calls.create.length;
    const promptCount = host.calls.prompt.length;
    assert.equal(createCount, 1);

    const conflict = await postJson(base, headers, '/bridge/session/create', {
      runId: 'run_mutex',
      chunkId: 'chunk-2',
      cwd: root,
      prompt: 'must be blocked',
      wait: false,
      permissionMode: 'workspace-write',
    });
    assert.equal(conflict.status, 409, JSON.stringify(conflict.json));
    assert.equal(conflict.json.ok, false);
    assert.equal(conflict.json.code, 'WRITE_LEASE_CONFLICT');
    assert.equal(conflict.json.error, 'workspace write lease conflict');
    assert.ok(
      conflict.json.conflict && conflict.json.conflict.leaseId === first.json._lease.leaseId,
      'conflict must identify the current write lease holder',
    );
    assert.equal(host.calls.create.length, createCount, 'conflict must not create a session');
    assert.equal(host.calls.prompt.length, promptCount, 'conflict must not dispatch prompt');

    const readExplicit = await postJson(base, headers, '/bridge/session/create', {
      runId: 'run_mutex',
      chunkId: 'chunk-read-1',
      cwd: root,
      prompt: 'read concurrently',
      wait: false,
      leaseMode: 'read',
      permissionMode: 'read-only',
    });
    assert.equal(readExplicit.status, 200, JSON.stringify(readExplicit.json));
    assert.equal(readExplicit.json.ok, true);
    assert.equal(readExplicit.json._lease.mode, 'read');

    const readByPermission = await postJson(base, headers, '/bridge/session/create', {
      runId: 'run_mutex',
      chunkId: 'chunk-read-2',
      cwd: root,
      prompt: 'read by permission mode',
      wait: false,
      permissionMode: 'read-only',
    });
    assert.equal(readByPermission.status, 200, JSON.stringify(readByPermission.json));
    assert.equal(readByPermission.json._lease.mode, 'read');

    const leases = await getJson(base, headers, '/bridge/leases');
    assert.equal(leases.status, 200);
    const modes = leases.json.leases.map((l) => l.mode).sort();
    assert.deepEqual(modes, ['read', 'read', 'write']);
  }, { allowedWorkspaces: [root] });
});

test('turn-end audit cleans created .dsh-context/.dsh-ops, preserves pre-existing ones, releases lease', async (t) => {
  const root = makeTempDir(t);
  const host = makeHost();
  await withServer(host, async ({ base, headers, runStore }) => {
    const created = await postJson(base, headers, '/bridge/session/create', {
      runId: 'run_audit',
      chunkId: 'C1',
      cwd: root,
      prompt: 'edit owned file',
      wait: false,
      ownedFiles: ['owned.txt'],
    });
    assert.equal(created.status, 200, JSON.stringify(created.json));
    const sessionId = created.json.sessionId;
    const leaseId = created.json._lease.leaseId;
    const chunkAtDispatch = runStore.getChunk('run_audit', 'C1');
    assert.equal(chunkAtDispatch.leaseId, leaseId);
    assert.equal(chunkAtDispatch.leaseMode, 'write');
    assert.ok(chunkAtDispatch.fencingToken > 0);
    assert.deepEqual(chunkAtDispatch.ownedFiles, ['owned.txt']);
    assert.ok(chunkAtDispatch.workspaceRoot);

    simulateTurn(host, sessionId, () => {
      writeFile(root, 'owned.txt', 'updated by dsh');
      writeFile(root, '.dsh-context/state/a.json', '{"x":1}');
      writeFile(root, '.dsh-ops/plan.md', '# plan');
    });

    const waited = await postJson(base, headers, '/bridge/wait-turn', {
      runId: 'run_audit',
      chunkId: 'C1',
      timeoutSec: 5,
    });
    assert.equal(waited.status, 200, JSON.stringify(waited.json));
    assert.equal(waited.json.status, 'completed');
    assert.ok(waited.json.workspaceAudit, 'workspaceAudit must be attached');
    assert.equal(waited.json.workspaceAudit.ok, true);
    assert.equal(waited.json.workspaceAudit.scopeViolation, false);
    assert.equal(waited.json.workspaceAudit.freezeRequired, false);
    assert.equal(waited.json.workspaceAudit.mode, 'write');
    assert.ok(waited.json.workspaceAudit.inScopeFiles.some((f) => f.path === 'owned.txt'));
    assert.deepEqual(
      [...waited.json.workspaceAudit.cleanedHostMetadata].sort(),
      ['.dsh-context', '.dsh-ops'],
    );
    assert.deepEqual([...waited.json.cleanedHostMetadata].sort(), ['.dsh-context', '.dsh-ops']);
    assert.equal(fs.existsSync(path.join(root, '.dsh-context')), false);
    assert.equal(fs.existsSync(path.join(root, '.dsh-ops')), false);
    assert.equal(fs.readFileSync(path.join(root, 'owned.txt'), 'utf8'), 'updated by dsh');

    const persisted = runStore.getChunk('run_audit', 'C1');
    assert.equal(persisted.workspaceAudit.ok, true);
    assert.equal(persisted.artifactState, 'pending');

    const list = await getJson(base, headers, '/bridge/leases');
    assert.equal(list.json.leases.length, 0, 'lease must auto-release at turn end');

    const next = await postJson(base, headers, '/bridge/session/create', {
      runId: 'run_audit',
      chunkId: 'C2',
      cwd: root,
      prompt: 'next chunk may write',
      wait: false,
      ownedFiles: ['owned.txt'],
    });
    assert.equal(next.status, 200, JSON.stringify(next.json));
    assert.equal(next.json.ok, true);
  }, { allowedWorkspaces: [root] });

  // 预先存在的宿主元数据目录属于基线，绝不能被误删。
  const rootWithExisting = makeTempDir(t);
  writeFile(rootWithExisting, '.dsh-context/keep.json', '{"keep":true}');
  const host2 = makeHost();
  await withServer(host2, async ({ base, headers }) => {
    const created = await postJson(base, headers, '/bridge/session/create', {
      runId: 'run_audit_keep',
      chunkId: 'C1',
      cwd: rootWithExisting,
      prompt: 'edit',
      wait: false,
      ownedFiles: ['owned.txt'],
    });
    assert.equal(created.status, 200, JSON.stringify(created.json));
    simulateTurn(host2, created.json.sessionId, () => {
      writeFile(rootWithExisting, 'owned.txt', 'changed');
      writeFile(rootWithExisting, '.dsh-context/extra.json', '{}');
      writeFile(rootWithExisting, '.dsh-ops/plan.md', '# plan');
    });
    const waited = await postJson(base, headers, '/bridge/wait-turn', {
      runId: 'run_audit_keep',
      chunkId: 'C1',
      timeoutSec: 5,
    });
    assert.equal(waited.status, 200, JSON.stringify(waited.json));
    assert.equal(waited.json.status, 'completed');
    assert.equal(fs.existsSync(path.join(rootWithExisting, '.dsh-context')), true);
    assert.equal(fs.existsSync(path.join(rootWithExisting, '.dsh-context/keep.json')), true);
    assert.equal(fs.existsSync(path.join(rootWithExisting, '.dsh-ops')), false);
    assert.deepEqual(waited.json.workspaceAudit.cleanedHostMetadata, ['.dsh-ops']);
  }, { allowedWorkspaces: [rootWithExisting] });
});

test('out-of-scope changes freeze with scope_violation and never roll back business files', async (t) => {
  const root = makeTempDir(t);
  writeFile(root, 'other.txt', 'original content');
  writeFile(root, 'owned.txt', 'original owned');
  const host = makeHost();
  await withServer(host, async ({ base, headers, runStore }) => {
    const created = await postJson(base, headers, '/bridge/session/create', {
      runId: 'run_violation',
      chunkId: 'C1',
      cwd: root,
      prompt: 'touch something else',
      wait: false,
      ownedFiles: ['owned.txt'],
    });
    assert.equal(created.status, 200, JSON.stringify(created.json));

    simulateTurn(host, created.json.sessionId, () => {
      writeFile(root, 'owned.txt', 'updated owned');
      writeFile(root, 'other.txt', 'changed out of scope');
    });

    const waited = await postJson(base, headers, '/bridge/wait-turn', {
      runId: 'run_violation',
      chunkId: 'C1',
      timeoutSec: 5,
    });
    assert.equal(waited.status, 200, JSON.stringify(waited.json));
    assert.equal(waited.json.status, 'completed');
    assert.ok(waited.json.workspaceAudit);
    assert.equal(waited.json.workspaceAudit.ok, false);
    assert.equal(waited.json.workspaceAudit.scopeViolation, true);
    assert.equal(waited.json.workspaceAudit.freezeRequired, true);
    assert.ok(
      waited.json.workspaceAudit.outOfScopeFiles.some((f) => f.path === 'other.txt'),
      'other.txt must be reported out of scope',
    );
    assert.equal(
      fs.readFileSync(path.join(root, 'other.txt'), 'utf8'),
      'changed out of scope',
      'out-of-scope business file must never be rolled back',
    );
    assert.equal(fs.readFileSync(path.join(root, 'owned.txt'), 'utf8'), 'updated owned');

    const chunk = runStore.getChunk('run_violation', 'C1');
    assert.equal(chunk.artifactState, 'scope_violation');
    assert.equal(chunk.workspaceAudit.scopeViolation, true);
    assert.equal(chunk.workspaceAudit.ok, false);

    // 默认 keepLeaseOnViolation=false：租约仍释放，后续 chunk 可重新拿写租约。
    const leases = await getJson(base, headers, '/bridge/leases');
    assert.equal(leases.json.leases.length, 0);
  }, { allowedWorkspaces: [root] });
});

test('ordinary session without runId/chunkId does lightweight host metadata cleanup only', async (t) => {
  const root = makeTempDir(t);
  const host = makeHost();
  await withServer(host, async ({ base, headers }) => {
    const created = await postJson(base, headers, '/bridge/create-session', {
      cwd: root,
      prompt: 'ordinary turn',
      wait: false,
    });
    assert.equal(created.status, 200, JSON.stringify(created.json));
    assert.equal(created.json.ok, true);
    assert.equal(created.json._lease, undefined, 'ordinary session must not acquire lease');
    const sessionId = created.json.sessionId;

    simulateTurn(host, sessionId, () => {
      writeFile(root, '.dsh-context/state.json', '{}');
      writeFile(root, '.dsh-ops/ops.md', '# ops');
    });

    const waited = await postJson(base, headers, '/bridge/wait-turn', {
      sessionId,
      sinceSeq: 0,
      timeoutSec: 5,
    });
    assert.equal(waited.status, 200, JSON.stringify(waited.json));
    assert.equal(waited.json.status, 'completed');
    assert.equal(waited.json.workspaceAudit, undefined);
    assert.deepEqual(
      [...waited.json.cleanedHostMetadata].sort(),
      ['.dsh-context', '.dsh-ops'],
    );
    assert.equal(fs.existsSync(path.join(root, '.dsh-context')), false);
    assert.equal(fs.existsSync(path.join(root, '.dsh-ops')), false);
  }, { allowedWorkspaces: [root] });

  // 轻量守卫同样不得删除基线已存在的目录。
  const rootExisting = makeTempDir(t);
  writeFile(rootExisting, '.dsh-ops/keep.md', '# keep');
  const host2 = makeHost();
  await withServer(host2, async ({ base, headers }) => {
    const created = await postJson(base, headers, '/bridge/create-session', {
      cwd: rootExisting,
      prompt: 'ordinary turn 2',
      wait: false,
    });
    assert.equal(created.status, 200, JSON.stringify(created.json));
    simulateTurn(host2, created.json.sessionId, () => {
      writeFile(rootExisting, '.dsh-context/state.json', '{}');
      writeFile(rootExisting, '.dsh-ops/new.md', '# new');
    });
    const waited = await postJson(base, headers, '/bridge/wait-turn', {
      sessionId: created.json.sessionId,
      sinceSeq: 0,
      timeoutSec: 5,
    });
    assert.equal(waited.status, 200, JSON.stringify(waited.json));
    assert.equal(waited.json.status, 'completed');
    assert.equal(fs.existsSync(path.join(rootExisting, '.dsh-context')), false);
    assert.equal(fs.existsSync(path.join(rootExisting, '.dsh-ops')), true);
    assert.equal(fs.existsSync(path.join(rootExisting, '.dsh-ops/keep.md')), true);
    assert.deepEqual(waited.json.cleanedHostMetadata, ['.dsh-context']);
  }, { allowedWorkspaces: [rootExisting] });
});
