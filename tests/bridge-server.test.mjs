import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BridgeStore } from '../dsh-plugin/lib/bridge-store.mjs';
import {
  DEFAULT_CLI_RUN_PERMISSION_PROFILE,
  buildQuotaView,
  resolveCliRunPermissionProfile,
  startBridgeServer,
} from '../dsh-plugin/lib/bridge-server.mjs';
import { readDiscovery } from '../dsh-plugin/lib/protocol.mjs';

function rawHttpRequest({ port, path, method = 'GET', headers = {}, body = '' }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

test('BridgeServer loopback auth, Host/Origin guard, port fallback, and Streamable HTTP /mcp', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-bridge-srv-'));
  const discoveryFile = join(tmpDir, 'bridge.json');
  const store = new BridgeStore();

  // Occupy an ephemeral port first to test EADDRINUSE fallback
  const blocker = http.createServer((_req, res) => res.end('busy'));
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  const busyPort = blocker.address().port;

  let srv;
  try {
    srv = await startBridgeServer({}, store, {
      host: '127.0.0.1',
      port: busyPort,
      portFallback: true,
      discoveryFile,
    });
    assert.notEqual(srv.port, busyPort);
    assert.ok(srv.port > 0);

    const disc = readDiscovery(discoveryFile);
    assert.equal(disc.port, srv.port);
    assert.equal(disc.secret, srv.secret);

    // Health without secret returns minimal liveness
    const healthAnon = await fetch(`http://127.0.0.1:${srv.port}/bridge/health`);
    assert.equal(healthAnon.status, 200);
    const healthAnonJson = await healthAnon.json();
    assert.equal(healthAnonJson.ok, true);
    assert.equal(healthAnonJson.counts, undefined);

    // Protected route without secret -> 401
    const unauth = await fetch(`http://127.0.0.1:${srv.port}/bridge/context`);
    assert.equal(unauth.status, 401);

    // Bearer auth works
    const authed = await fetch(`http://127.0.0.1:${srv.port}/bridge/health`, {
      headers: { Authorization: `Bearer ${srv.secret}` },
    });
    assert.equal(authed.status, 200);
    const authedJson = await authed.json();
    assert.equal(authedJson.port, srv.port);
    assert.ok(authedJson.counts);

    // Non-loopback Host header -> 403
    const badHost = await rawHttpRequest({
      port: srv.port,
      path: '/bridge/health',
      headers: { Host: 'evil.example.com:47821', 'x-bridge-secret': srv.secret },
    });
    assert.equal(badHost.status, 403);

    // Non-loopback Origin header -> 403
    const badOrigin = await fetch(`http://127.0.0.1:${srv.port}/bridge/health`, {
      headers: { Origin: 'https://evil.example.com', 'x-bridge-secret': srv.secret },
    });
    assert.equal(badOrigin.status, 403);

    // Streamable HTTP /mcp initialize + tools/list + tools/call
    const mcpInit = await fetch(`http://127.0.0.1:${srv.port}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-bridge-secret': srv.secret },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }),
    });
    assert.equal(mcpInit.status, 200);
    const initJson = await mcpInit.json();
    assert.equal(initJson.result.serverInfo.name, 'dsh-agy-bridge');
    assert.ok(mcpInit.headers.get('mcp-session-id'));

    const mcpList = await fetch(`http://127.0.0.1:${srv.port}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-bridge-secret': srv.secret },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    });
    const listJson = await mcpList.json();
    const hostToolNames = listJson.result.tools.map((t) => t.name);
    assert.equal(hostToolNames.length, 9);
    assert.ok(hostToolNames.includes('dsh_exec'));
    assert.ok(hostToolNames.includes('dsh_cancel_turn'));

    const mcpCall = await fetch(`http://127.0.0.1:${srv.port}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-bridge-secret': srv.secret },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'dsh_notify', arguments: { title: 'MCP HTTP', message: 'hello from /mcp' } },
      }),
    });
    const callJson = await mcpCall.json();
    assert.equal(callJson.result.isError, undefined);
    // Compact JSON (no pretty-print newline indentation)
    assert.equal(callJson.result.content[0].text.includes('\n  '), false);
    assert.equal(store.unreadCount(), 1);
  } finally {
    store.dispose();
    if (srv) await srv.close();
    await new Promise((resolve) => blocker.close(() => resolve()));
    assert.equal(readDiscovery(discoveryFile), null);
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('BridgeServer P0 context filtering, incremental mode, subagent filter, and P1 wait-turn', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-bridge-opt-'));
  const discoveryFile = join(tmpDir, 'bridge.json');
  const store = new BridgeStore();

  let running = true;
  const events = [
    { seq: 1, type: 'user/message', data: { content: [{ type: 'text', text: '<system-reminder>big noise</system-reminder>' }] }, time: 100 },
    { seq: 2, type: 'user/message', data: { content: [{ type: 'text', text: 'Time sampled while preparing turn 2026' }] }, time: 200 },
    { seq: 3, type: 'user/message', data: { content: [{ type: 'text', text: '（过程纪律提醒）请先读文件' }] }, time: 300 },
    { seq: 4, type: 'user/message', data: { content: [{ type: 'text', text: 'Real prompt\n<system-reminder>inline noise</system-reminder>' }] }, time: 400 },
    { seq: 5, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'First reply' }] } }, time: 500 },
  ];

  const mockCtx = {
    workspaceRegistry: { list: () => [{ id: 'w1', title: 'Main', path: 'd:/workspace/demo' }] },
    sessionController: {
      async list() {
        return {
          items: [
            { sessionId: 'main-1', cwd: 'd:/workspace/demo', running, origin: 'user', projections: { values: { title: 'Main' } } },
            { sessionId: 'sub-1', cwd: 'd:/workspace/demo', running: false, origin: 'subagent', projections: { values: { title: 'Sub' } } },
          ],
        };
      },
    },
    sessionQuery: {
      async readSession() {
        return { events };
      },
    },
  };

  let srv;
  try {
    srv = await startBridgeServer(mockCtx, store, { host: '127.0.0.1', port: 0, discoveryFile });
    const headers = { 'x-bridge-secret': srv.secret, 'content-type': 'application/json' };

    // Discovery mode (no sessionId): includes metadata, filters subagents and system noise
    const discRes = await fetch(`http://127.0.0.1:${srv.port}/bridge/context`, { headers });
    const disc = await discRes.json();
    assert.equal(disc.activeSessionId, 'main-1');
    assert.equal(disc.sessionRunning, true);
    assert.equal(disc.lastSeq, 5);
    assert.equal(disc.sessions.length, 1);
    assert.equal(disc.sessions[0].sessionId, 'main-1');
    assert.equal(disc.recentMessages.length, 2);
    assert.equal(disc.recentMessages[0].text, 'Real prompt');
    assert.equal(disc.recentMessages[1].text, 'First reply');

    // Incremental mode (with sessionId + sinceSeq + roles): omits metadata
    const incRes = await fetch(
      `http://127.0.0.1:${srv.port}/bridge/context?sessionId=main-1&sinceSeq=4&roles=assistant`,
      { headers },
    );
    const inc = await incRes.json();
    assert.equal(inc.workspaces, undefined);
    assert.equal(inc.sessions, undefined);
    assert.equal(inc.lastSeq, 5);
    assert.equal(inc.recentMessages.length, 1);
    assert.equal(inc.recentMessages[0].seq, 5);

    // P1 wait-turn: resolves immediately when turn ends with new assistant message
    const waitPromise = fetch(`http://127.0.0.1:${srv.port}/bridge/wait-turn`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ sessionId: 'main-1', sinceSeq: 5, timeoutSec: 10 }),
    }).then((r) => r.json());

    setTimeout(() => {
      events.push({
        seq: 6,
        type: 'assistant/message',
        data: { message: { content: [{ type: 'text', text: 'Turn completed answer' }] } },
        time: 600,
      });
      running = false;
      store.noteSessionActivity('main-1', false);
    }, 80);

    const waitOut = await waitPromise;
    assert.equal(waitOut.ok, true);
    assert.equal(waitOut.status, 'completed');
    assert.equal(waitOut.sessionRunning, false);
    assert.equal(waitOut.lastSeq, 6);
    assert.equal(waitOut.messages.length, 1);
    assert.equal(waitOut.messages[0].text, 'Turn completed answer');
  } finally {
    store.dispose();
    if (srv) await srv.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('/bridge/cli/run 默认权限档：未传 workspace，显式档位保留', () => {
  assert.equal(DEFAULT_CLI_RUN_PERMISSION_PROFILE, 'workspace');
  assert.equal(resolveCliRunPermissionProfile(undefined), 'workspace');
  assert.equal(resolveCliRunPermissionProfile({}), 'workspace');
  assert.equal(resolveCliRunPermissionProfile({ permissionProfile: '  ' }), 'workspace');
  assert.equal(resolveCliRunPermissionProfile({ permissionProfile: 'full' }), 'full');
  assert.equal(resolveCliRunPermissionProfile({ permissionProfile: 'workspace' }), 'workspace');
  assert.equal(resolveCliRunPermissionProfile({ permissionProfile: 'evil' }), 'workspace');
});

test('/bridge/exec：放行只读命令并返回文本，破坏性命令返回 400', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-bridge-exec-'));
  const workspace = join(tmpDir, 'workspace');
  mkdirSync(workspace, { recursive: true });
  const discoveryFile = join(tmpDir, 'bridge.json');
  const store = new BridgeStore();
  let srv;
  try {
    srv = await startBridgeServer({}, store, {
      host: '127.0.0.1',
      port: 0,
      discoveryFile,
      allowedWorkspaces: [workspace],
      bridgeStateDir: join(tmpDir, 'state'),
      runsDir: join(tmpDir, 'runs'),
      jobsRoot: join(tmpDir, 'jobs'),
      lifecycleFilePath: join(tmpDir, 'lifecycle.json'),
      leaseStorePath: join(tmpDir, 'leases.json'),
      reconcileJobs: false,
    });
    const headers = { 'content-type': 'application/json', 'x-bridge-secret': srv.secret };

    const okRes = await fetch(`http://127.0.0.1:${srv.port}/bridge/exec`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        command: 'console.log("exec-ok")',
        interpreter: 'node',
        timeoutSec: 30,
        cwd: workspace,
      }),
    });
    assert.equal(okRes.status, 200);
    const okJson = await okRes.json();
    assert.equal(okJson.ok, true);
    assert.match(okJson.stdout, /exec-ok/);
    assert.match(okJson.text, /\[DSH exec\]/);

    // 非 0 退出码：命令确实执行过，必须 200 且完整保留 stdout/stderr（P1-1 回归）
    const failedRes = await fetch(`http://127.0.0.1:${srv.port}/bridge/exec`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        command: 'console.log("out-line"); console.error("err-line"); process.exit(2)',
        interpreter: 'node',
        timeoutSec: 30,
        cwd: workspace,
      }),
    });
    assert.equal(failedRes.status, 200, '执行过但非 0 退出不得映射为 400');
    const failedJson = await failedRes.json();
    assert.equal(failedJson.ok, false);
    assert.equal(failedJson.code, 'EXEC_FAILED');
    assert.equal(failedJson.exitCode, 2);
    assert.match(failedJson.stdout, /out-line/);
    assert.match(failedJson.stderr, /err-line/);
    assert.match(failedJson.text, /\[DSH exec\]/);

    // 超时：同样返回 200 并标记 timedOut（进程树已回收）
    const timeoutRes = await fetch(`http://127.0.0.1:${srv.port}/bridge/exec`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        command: 'console.log("before-timeout"); setTimeout(() => {}, 5000)',
        interpreter: 'node',
        timeoutSec: 1,
        cwd: workspace,
      }),
    });
    assert.equal(timeoutRes.status, 200);
    const timeoutJson = await timeoutRes.json();
    assert.equal(timeoutJson.ok, false);
    assert.equal(timeoutJson.code, 'EXEC_TIMEOUT');
    assert.equal(timeoutJson.timedOut, true);
    assert.match(timeoutJson.stdout, /before-timeout/, '超时前已产生的输出必须保留');

    const deniedRes = await fetch(`http://127.0.0.1:${srv.port}/bridge/exec`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ command: 'rm -rf /', cwd: workspace }),
    });
    assert.equal(deniedRes.status, 400);
    const deniedJson = await deniedRes.json();
    assert.equal(deniedJson.ok, false);
    assert.equal(deniedJson.code, 'EXEC_DENIED');
  } finally {
    store.dispose();
    if (srv) await srv.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});


test('/bridge/exec：空执行根拒绝（403）与越界 cwd 拒绝（403）', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-bridge-exec-deny-'));
  const workspace = join(tmpDir, 'workspace');
  const outside = join(tmpDir, 'outside');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(outside, { recursive: true });
  const store = new BridgeStore();
  const baseConfig = {
    host: '127.0.0.1',
    port: 0,
    bridgeStateDir: join(tmpDir, 'state'),
    runsDir: join(tmpDir, 'runs'),
    jobsRoot: join(tmpDir, 'jobs'),
    lifecycleFilePath: join(tmpDir, 'lifecycle.json'),
    leaseStorePath: join(tmpDir, 'leases.json'),
    reconcileJobs: false,
  };
  let emptySrv;
  let scopedSrv;
  try {
    // 空执行根：任何 exec 目标都不得放行。
    emptySrv = await startBridgeServer({}, store, {
      ...baseConfig,
      discoveryFile: join(tmpDir, 'empty.json'),
      allowedWorkspaces: [],
    });
    const emptyRes = await fetch(`http://127.0.0.1:${emptySrv.port}/bridge/exec`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-bridge-secret': emptySrv.execSecret || emptySrv.secret,
      },
      body: JSON.stringify({ command: 'console.log(1)', interpreter: 'node', timeoutSec: 5 }),
    });
    assert.equal(emptyRes.status, 403);
    const emptyJson = await emptyRes.json();
    assert.equal(emptyJson.ok, false);
    assert.equal(emptyJson.code, 'WORKSPACE_UNREGISTERED');
    await emptySrv.close();
    emptySrv = null;

    // 显式执行根之外的 cwd：403 + 具体错误码。
    scopedSrv = await startBridgeServer({}, store, {
      ...baseConfig,
      discoveryFile: join(tmpDir, 'scoped.json'),
      allowedWorkspaces: [workspace],
    });
    const outsideRes = await fetch(`http://127.0.0.1:${scopedSrv.port}/bridge/exec`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-bridge-secret': scopedSrv.execSecret || scopedSrv.secret,
      },
      body: JSON.stringify({ command: 'console.log(1)', interpreter: 'node', timeoutSec: 5, cwd: outside }),
    });
    assert.equal(outsideRes.status, 403);
    const outsideJson = await outsideRes.json();
    assert.equal(outsideJson.ok, false);
    assert.equal(outsideJson.httpStatus, 403);
    assert.equal(outsideJson.code, 'PATH_OUTSIDE_WORKSPACE');
  } finally {
    store.dispose();
    if (emptySrv) await emptySrv.close();
    if (scopedSrv) await scopedSrv.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('buildQuotaView: 只给水位与重置时间，不做费用换算', () => {
  const view = buildQuotaView({
    ok: true,
    families: {
      gemini: {
        fiveHour: { remainingPct: 42, resetText: '3h' },
        weekly: { remainingPct: 12, resetText: '6d' },
      },
    },
    buckets: {},
    lowestRemainingPct: 12,
  });
  assert.equal(view.fiveHourPct, 42);
  assert.equal(view.fiveHourResetAt, '3h');
  assert.equal(view.sevenDayPct, 12);
  assert.equal(view.sevenDayResetAt, '6d');
  assert.equal(view.stale, false);
  assert.equal(view.available, true);
  assert.ok(view.sampledAt > 0);
  assert.equal(Object.prototype.hasOwnProperty.call(view, 'estimatedCost'), false, '严禁伪造费用换算');

  const empty = buildQuotaView(null);
  assert.equal(empty.fiveHourPct, null);
  assert.equal(empty.available, false);
  assert.equal(empty.stale, true);
});

test('context 游标去重：无新消息且进度不变只回 unchanged，进度变化立刻恢复', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-bridge-dedupe-'));
  const discoveryFile = join(tmpDir, 'bridge.json');
  const store = new BridgeStore();
  const longText = 'A'.repeat(40);
  const events = [
    { seq: 1, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: longText }] } }, time: 100 },
    { seq: 2, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'second' }] } }, time: 200 },
  ];
  const mockCtx = {
    sessionController: {
      async list() {
        return { items: [{ sessionId: 's-lru', running: true, origin: 'user' }] };
      },
    },
    sessionQuery: {
      async readSession() {
        return { events };
      },
    },
  };

  let srv;
  try {
    srv = await startBridgeServer(mockCtx, store, { host: '127.0.0.1', port: 0, discoveryFile });
    const base = `http://127.0.0.1:${srv.port}`;
    const headers = { 'x-bridge-secret': srv.secret };
    store.noteSessionActivity('s-lru', true);

    const readCtx = async (query) => (await fetch(`${base}/bridge/context?${query}`, { headers })).json();
    const CURSOR = 'sessionId=s-lru&sinceSeq=2&roles=assistant';

    // 1) 首次读取建立签名：有 sessionId + 显式 sinceSeq，但还没有历史签名 → 完整信封。
    const first = await readCtx(CURSOR);
    assert.equal(first.ok, true);
    assert.equal(first.unchanged, undefined);
    assert.ok(Array.isArray(first.recentMessages));

    // 2) 同游标 + 无新消息 + 签名不变 → 极简 unchanged。
    const second = await readCtx(CURSOR);
    assert.equal(second.ok, true);
    assert.equal(second.unchanged, true);
    assert.equal(second.sessionId, 's-lru');
    assert.equal(second.sinceSeq, 2);
    assert.equal(second.lastSeq, 2);
    assert.equal(second.running, true);
    assert.deepEqual(second.messages, []);
    assert.equal(typeof second.phase, 'string');
    assert.equal(typeof second.streamedChars, 'number');
    assert.match(second.hint, /dsh_wait/);
    assert.equal(second.recentMessages, undefined, 'unchanged 信封必须是极简形状');

    // 3) 进度签名变化（streamedChars 增长）→ 立刻恢复完整信封。
    store.noteProgress('s-lru', 'streaming_text', null, 12);
    const moved = await readCtx(CURSOR);
    assert.equal(moved.unchanged, undefined, '进度变化后不得继续回 unchanged');
    assert.ok(Array.isArray(moved.recentMessages));
    assert.ok(moved.streamedChars >= 12);

    // 4) 进度再次稳定 → 去重重新生效（签名被刷新，而不是永久失效）。
    const settledAgain = await readCtx(CURSOR);
    assert.equal(settledAgain.unchanged, true);

    // 5) 显式 compact=false / full=true 一律跳过去重。
    const noCompactA = await readCtx(`${CURSOR}&compact=false`);
    const noCompactB = await readCtx(`${CURSOR}&compact=false`);
    assert.equal(noCompactA.unchanged, undefined);
    assert.equal(noCompactB.unchanged, undefined, 'compact=false 必须保持原行为');
    const fullA = await readCtx(`${CURSOR}&full=true`);
    const fullB = await readCtx(`${CURSOR}&full=true`);
    assert.equal(fullA.unchanged, undefined);
    assert.equal(fullB.unchanged, undefined, 'full=true 必须跳过去重');

    // 6) maxMessageChars：只裁超长 assistant 文本，并带 truncated/originalChars。
    const capped = await readCtx('sessionId=s-lru&sinceSeq=0&roles=assistant&maxMessageChars=10');
    assert.equal(capped.unchanged, undefined);
    assert.equal(capped.recentMessages.length, 2);
    assert.equal(capped.recentMessages[0].text.length, 10);
    assert.equal(capped.recentMessages[0].truncated, true);
    assert.equal(capped.recentMessages[0].originalChars, 40);
    assert.equal(capped.recentMessages[1].text, 'second', '未超长的消息不得被改写');
    assert.equal(capped.recentMessages[1].truncated, undefined);

    // 7) 不传 maxMessageChars 时保持全量（绝不破坏既有行为）。
    const uncapped = await readCtx('sessionId=s-lru&sinceSeq=0&roles=assistant');
    assert.equal(uncapped.recentMessages[0].text.length, 40);
    assert.equal(uncapped.recentMessages[0].truncated, undefined);

    // 8) full=true 跳过截断。
    const fullText = await readCtx('sessionId=s-lru&sinceSeq=0&roles=assistant&maxMessageChars=10&full=true');
    assert.equal(fullText.recentMessages[0].text.length, 40);
    assert.equal(fullText.recentMessages[0].truncated, undefined);

    const longAnswer = 'L'.repeat(9000) + 'END';
    events.push({ seq: 3, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: longAnswer }] } } });
    const preview = await readCtx('sessionId=s-lru&sinceSeq=2&maxMessageChars=500');
    assert.equal(preview.recentMessages[0].text.length, 500);
    assert.equal(preview.recentMessages[0].originalChars, longAnswer.length);
    const expanded = await readCtx('sessionId=s-lru&sinceSeq=2&maxMessageChars=500&full=true');
    assert.equal(expanded.recentMessages[0].text, longAnswer);
    const bounded = await readCtx('sessionId=s-lru&sinceSeq=2&maxTextChars=700&full=true');
    assert.equal(bounded.recentMessages[0].text.length, 700);
  } finally {
    store.dispose();
    if (srv) await srv.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('MCP dsh_send_message 别名：text > message > prompt，空 text 让位', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-bridge-send-'));
  const discoveryFile = join(tmpDir, 'bridge.json');
  const store = new BridgeStore();
  const sent = [];
  const mockCtx = {
    sessionController: {
      async list() {
        return { items: [{ sessionId: 's-send', running: false, origin: 'user' }] };
      },
      async prompt(request) {
        sent.push(request);
        return { ok: true };
      },
    },
    sessionQuery: {
      async readSession() {
        return { events: [] };
      },
    },
  };

  let srv;
  try {
    srv = await startBridgeServer(mockCtx, store, { host: '127.0.0.1', port: 0, discoveryFile });
    const headers = { 'x-bridge-secret': srv.secret, 'content-type': 'application/json' };
    const callTool = async (args) => {
      const res = await fetch(`http://127.0.0.1:${srv.port}/mcp`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 11,
          method: 'tools/call',
          params: { name: 'dsh_send_message', arguments: args },
        }),
      });
      return res.json();
    };
    const lastText = () => sent.at(-1)?.content?.[0]?.text;

    const both = await callTool({ sessionId: 's-send', text: 'T-text', message: 'M-message', prompt: 'P-prompt' });
    assert.equal(both.result.isError, undefined);
    assert.equal(lastText(), 'T-text');

    await callTool({ sessionId: 's-send', message: 'M-message', prompt: 'P-prompt' });
    assert.equal(lastText(), 'M-message');

    await callTool({ sessionId: 's-send', prompt: 'P-prompt' });
    assert.equal(lastText(), 'P-prompt');
  } finally {
    store.dispose();
    if (srv) await srv.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
