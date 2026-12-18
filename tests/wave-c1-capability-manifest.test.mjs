import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BridgeStore } from '../dsh-plugin/lib/bridge-store.mjs';
import { startBridgeServer } from '../dsh-plugin/lib/bridge-server.mjs';
import {
  CAPABILITY_MANIFEST,
  getResidentTools,
  resolveClientDomainForPath,
  resolveRequiredDomain,
  resolveToolDomain,
} from '../dsh-plugin/lib/capability-manifest.mjs';

// Wave C1 Chunk 1：能力清单 + 安全域鉴权 + 常驻工具面。

function makeTempDir(t, prefix = 'dsh-c1-manifest-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function makeHost() {
  const sessions = new Map([
    [
      's_ctx',
      {
        running: false,
        cwd: '',
        events: [{ seq: 1, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'hello' }] } } }],
      },
    ],
  ]);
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
      const sessionId = `s_${Date.now().toString(36)}`;
      sessions.set(sessionId, { running: false, events: [], cwd: request.cwd || '' });
      return { sessionId };
    },
    async prompt() {
      return { ok: true };
    },
    async cancel(request) {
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
      set: () => true,
      current: () => 'workspace-write',
    },
    approval: {
      setPolicy: () => true,
      getPolicy: () => 'ask',
    },
  };
  return { ctx, sessions };
}

test('security domains: read/exec/master 最小权限鉴权 + 401/403 + discovery 密钥', async (t) => {
  const tmpDir = makeTempDir(t);
  const host = makeHost();
  const store = new BridgeStore({ auditFile: path.join(tmpDir, 'audit.jsonl') });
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
    minStallTimeoutMs: 50,
    waitPollMs: 20,
    stallSeqPollMs: 20,
    minWaitTurnMs: 50,
  });
  const base = `http://127.0.0.1:${srv.port}`;
  const headersFor = (secret) => ({ 'x-bridge-secret': secret, 'content-type': 'application/json' });
  try {
    assert.ok(srv.secret && srv.readSecret && srv.execSecret);
    assert.notEqual(srv.secret, srv.readSecret);
    assert.notEqual(srv.secret, srv.execSecret);
    assert.notEqual(srv.readSecret, srv.execSecret);
    const discovery = JSON.parse(fs.readFileSync(path.join(tmpDir, 'bridge.json'), 'utf8'));
    assert.equal(discovery.secret, srv.secret);
    assert.equal(discovery.secrets.read, srv.readSecret);
    assert.equal(discovery.secrets.exec, srv.execSecret);

    const get = (pathname, secret) =>
      fetch(`${base}${pathname}`, { method: 'GET', headers: headersFor(secret) });
    const post = (pathname, secret, body) =>
      fetch(`${base}${pathname}`, {
        method: 'POST',
        headers: headersFor(secret),
        body: JSON.stringify(body || {}),
      });

    // readSecret：read 路由 200
    const statusRead = await get('/bridge/status', srv.readSecret);
    assert.equal(statusRead.status, 200, await statusRead.clone().text());
    const contextRead = await get('/bridge/context?sessionId=s_ctx', srv.readSecret);
    assert.equal(contextRead.status, 200, await contextRead.clone().text());

    // readSecret：exec 路由必须 403 FORBIDDEN_CAPABILITY_DOMAIN
    for (const [pathname, body] of [
      ['/bridge/exec', { command: 'echo blocked' }],
      ['/bridge/notify', { title: 't', message: 'm' }],
      ['/bridge/create-session', { prompt: 'x' }],
    ]) {
      const res = await post(pathname, srv.readSecret, body);
      const json = await res.json().catch(() => ({}));
      assert.equal(res.status, 403, `${pathname}: ${JSON.stringify(json)}`);
      assert.equal(json.code, 'FORBIDDEN_CAPABILITY_DOMAIN');
      assert.equal(json.requiredDomain, 'exec');
      assert.equal(json.grantedDomain, 'read');
    }

    // execSecret：read 与 exec 路由均放行（非 401/403）
    const statusExec = await get('/bridge/status', srv.execSecret);
    assert.equal(statusExec.status, 200, await statusExec.clone().text());
    const notifyExec = await post('/bridge/notify', srv.execSecret, {
      title: 'exec-ok',
      message: 'exec domain allowed',
    });
    assert.ok(
      notifyExec.status !== 401 && notifyExec.status !== 403,
      `execSecret on /bridge/notify got ${notifyExec.status}: ${await notifyExec.clone().text()}`,
    );

    // 无效密钥：401
    const badStatus = await get('/bridge/status', 'not-a-valid-secret');
    assert.equal(badStatus.status, 401);
    const badExec = await post('/bridge/notify', 'not-a-valid-secret', { title: 'x', message: 'y' });
    assert.equal(badExec.status, 401);
  } finally {
    srv.server.closeAllConnections?.();
    await srv.close();
  }
});

test('domain mapping: resolveClientDomainForPath 读写路由映射正确且不受参数影响', () => {
  assert.equal(resolveClientDomainForPath('GET', '/bridge/status'), 'read');
  assert.equal(resolveClientDomainForPath('GET', '/bridge/context'), 'read');
  assert.equal(resolveClientDomainForPath('POST', '/bridge/quote'), 'read');
  assert.equal(resolveClientDomainForPath('POST', '/bridge/wait-turn'), 'read');
  assert.equal(resolveClientDomainForPath('POST', '/bridge/wait-batch'), 'read');
  assert.equal(resolveClientDomainForPath('GET', '/bridge/leases'), 'read');
  assert.equal(resolveClientDomainForPath('GET', '/bridge/verify/run1/c1'), 'read');
  assert.equal(resolveClientDomainForPath('GET', '/bridge/verify?sessionId=s1'), 'read');
  assert.equal(resolveClientDomainForPath('GET', '/bridge/runs/run1/chunks/c1'), 'read');

  assert.equal(resolveClientDomainForPath('POST', '/bridge/exec'), 'exec');
  assert.equal(resolveClientDomainForPath('POST', '/bridge/notify'), 'exec');
  assert.equal(resolveClientDomainForPath('POST', '/bridge/ask'), 'exec');
  assert.equal(resolveClientDomainForPath('POST', '/bridge/approve'), 'exec');
  assert.equal(resolveClientDomainForPath('POST', '/bridge/create-session'), 'exec');
  assert.equal(resolveClientDomainForPath('POST', '/bridge/session/create'), 'exec');
  assert.equal(resolveClientDomainForPath('POST', '/bridge/chunks/dispatch'), 'exec');
  assert.equal(resolveClientDomainForPath('POST', '/bridge/runs'), 'exec');
  assert.equal(resolveClientDomainForPath('POST', '/bridge/leases/acquire'), 'exec');
  assert.equal(resolveClientDomainForPath('POST', '/bridge/dialogue-library/sync'), 'exec');
  assert.equal(resolveClientDomainForPath('POST', '/bridge/cancel-turn'), 'exec');

  // 参数/query 不得改变域映射；未知路由安全失败关闭到 exec
  assert.equal(
    resolveClientDomainForPath('GET', '/bridge/status?domain=exec&secret=execSecret'),
    'read',
  );
  assert.equal(
    resolveClientDomainForPath('POST', '/bridge/exec?domain=read&action=context'),
    'exec',
  );
  assert.equal(resolveClientDomainForPath('POST', '/bridge/unknown-route'), 'exec');
  assert.equal(resolveRequiredDomain('POST', '/bridge/unknown-route'), 'exec');
  assert.equal(resolveRequiredDomain('GET', '/bridge/status'), 'read');
  assert.equal(resolveRequiredDomain('POST', '/bridge/wait-turn'), 'read');
  assert.equal(resolveRequiredDomain('POST', '/bridge/exec'), 'exec');
});

test('resident tools: dual=5 / tri=7 固定顺序无 domain 字段，工具域与清单完整', () => {
  const dual = getResidentTools('dual');
  const tri = getResidentTools('tri');
  assert.equal(dual.length, 5);
  assert.equal(tri.length, 7);
  assert.deepEqual(
    dual.map((tool) => tool.name),
    ['bridge_wait', 'bridge_inspect', 'bridge_submit', 'bridge_exec', 'bridge_control'],
  );
  assert.deepEqual(
    tri.map((tool) => tool.name),
    [
      'bridge_wait',
      'bridge_inspect',
      'bridge_submit',
      'bridge_exec',
      'bridge_control',
      'codex_consult',
      'codex_review',
    ],
  );
  for (const tool of [...dual, ...tri]) {
    assert.deepEqual(Object.keys(tool).sort(), ['description', 'inputSchema', 'name']);
    assert.equal(Object.prototype.hasOwnProperty.call(tool, 'domain'), false);
    assert.equal(tool.inputSchema.type, 'object');
    assert.equal(typeof tool.description, 'string');
    assert.ok(tool.description.length > 0);
  }
  for (const tool of dual) {
    const props = tool.inputSchema.properties;
    if (tool.name === 'bridge_inspect') {
      assert.deepEqual(props.action.enum, [
        'context',
        'quote',
        'library',
        'cli_sessions',
        'status',
        'verify',
      ]);
    }
    if (tool.name === 'bridge_submit') {
      assert.deepEqual(props.action.enum, ['create_session', 'send_message', 'dialogue_sync']);
    }
    if (tool.name === 'bridge_control') {
      assert.deepEqual(props.action.enum, ['cancel_turn', 'notify', 'ask', 'approve']);
    }
    if (tool.name === 'bridge_wait') {
      assert.ok(props.targets && props.sessionId);
    }
    if (tool.name === 'bridge_exec') {
      assert.ok(props.command && props.file && props.args);
    }
  }

  assert.equal(CAPABILITY_MANIFEST.version, '1.0.0');
  assert.equal(CAPABILITY_MANIFEST.domains.read.secretField, 'readSecret');
  assert.equal(CAPABILITY_MANIFEST.domains.consult.secretField, 'consultSecret');
  assert.equal(CAPABILITY_MANIFEST.domains.exec.secretField, 'execSecret');
  assert.ok(CAPABILITY_MANIFEST.routeDomains.length > 0);

  assert.equal(resolveToolDomain('bridge_wait'), 'read');
  assert.equal(resolveToolDomain('bridge_inspect'), 'read');
  assert.equal(resolveToolDomain('bridge_submit'), 'exec');
  assert.equal(resolveToolDomain('bridge_exec'), 'exec');
  assert.equal(resolveToolDomain('bridge_control'), 'exec');
  assert.equal(resolveToolDomain('codex_consult'), 'consult');
  assert.equal(resolveToolDomain('codex_review'), 'consult');
  for (const legacyRead of ['dsh_context', 'dsh_wait', 'dsh_quote_session', 'dsh_dialogue_library', 'dsh_cli_sessions']) {
    assert.equal(resolveToolDomain(legacyRead), 'read');
  }
  for (const legacyExec of [
    'dsh_notify',
    'dsh_ask',
    'dsh_approve',
    'dsh_create_session',
    'dsh_dispatch_chunks',
    'dsh_exec',
    'dsh_send_message',
    'dsh_dialogue_sync',
    'dsh_cancel_turn',
  ]) {
    assert.equal(resolveToolDomain(legacyExec), 'exec');
  }
  assert.equal(resolveToolDomain('unknown_tool'), null);
});
