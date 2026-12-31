/**
 * Chunk D2 验收：双端仓（DSH ↔ AGY）对话库 HTTP 表面 + DSH 工具稀疏回传 + AGY MCP 对话工具。
 *
 * 覆盖：
 *   1. `bridge-server.mjs` 的 4 条对话路由（list / search / status / sync）：
 *      - 鉴权沿用既有 secret 口径（无 secret → 401）；
 *      - list/search 支持 GET + POST，入参白名单化；
 *      - status 回库健康 + 调度器状态 + 单 Job；
 *      - sync 返回 `202 + jobId`，且**外部 force 绝不透传**；
 *      - list/search 默认限定当前工作区，跨工作区查询显式传 scope="allowed"；
 *      - 默认稀疏回传，`verbose: true` 原样返回。
 *   2. `/bridge/cli-sessions` 的轻量 `hostSessionsSummary`：只读索引、受鉴权过滤、
 *      绝不隐式触发 sync。
 *   3. `close()`：同步销毁 sockets + unlink 发现文件 + 有界 `dispose()` 调度器。
 *   4. DSH 工具出口（`dsh-tools.mjs`）：默认稀疏、`verbose: true` 还原，且双端契约字段
 *      （`reused` / `clamped` / `isNormalTimeout`）即使为 false 也保留。
 *   5. AGY MCP（`dsh-bridge-mcp.mjs`）对 mock 桥：`dsh_dialogue_library`（含 search 缺
 *      query 本地 fail-closed）、`dsh_dialogue_sync`（202 视为成功、剥离 force）、
 *      默认稀疏与 `verbose: true`。
 *   6. 零 Codex 残留 + 两侧稀疏规则一致。
 *
 * 只使用 Node 内置模块；不访问真实 `~/.gemini` / `~/.dsh`（全部落临时目录）。
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { BridgeStore } from '../dsh-plugin/lib/bridge-store.mjs';
import { startBridgeServer } from '../dsh-plugin/lib/bridge-server.mjs';
import { compactResponseLocal, registerDshBridgeTools } from '../dsh-plugin/lib/dsh-tools.mjs';
import { compactResponse, isVerboseResponse } from '../agy-plugin/bin/lib/sparse-response.mjs';
import { compactResponse as compactResponseDsh } from '../dsh-plugin/lib/sparse-response.mjs';

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

/* ------------------------------------------------------------------ *
 * 装配件
 * ------------------------------------------------------------------ */

/** 注入式假对话库：记录调用参数，返回带噪声的 payload（用于验证稀疏裁剪）。 */
function makeFakeLibrary() {
  const calls = { list: [], search: [], status: [], summary: [], sync: 0 };
  return {
    calls,
    async list(request) {
      calls.list.push(request);
      return {
        ok: true,
        entries: [{ sessionId: 'dsh-1', provider: 'dsh', searchable: true }],
        total: 1,
        _timing: { scanMs: 3 },
        stalled: false,
        running: true,
      };
    },
    async search(request) {
      calls.search.push(request);
      return { ok: true, query: request.query, matches: [{ sessionId: 'dsh-1', hits: [] }], _timing: { ftsMs: 1 } };
    },
    async status(request) {
      calls.status.push(request);
      return { ok: true, entries: 1, stale: false, _timing: { probeMs: 1 } };
    },
    async sync() {
      calls.sync += 1;
      return { ok: true, entries: 0 };
    },
    async getHostSessionsSummary(request) {
      calls.summary.push(request);
      return { ok: true, sessions: 2, scope: request.scope, _timing: { indexMs: 1 } };
    },
  };
}

/** 注入式假调度器：`dispose()` 必须被 close() 调到（定时器泄漏防线）。 */
function makeFakeScheduler() {
  const state = { triggers: [], disposed: 0 };
  return {
    state,
    triggerSync(input) {
      state.triggers.push(input);
      return { ok: true, accepted: true, jobId: 'job_dlg_1', statusCode: 202, status: 'queued' };
    },
    getStatus() {
      return { running: false, queued: 0, lastRunAt: null };
    },
    getJob(jobId) {
      return jobId === 'job_dlg_1' ? { jobId, status: 'queued' } : null;
    },
    async dispose() {
      state.disposed += 1;
    },
  };
}

const VALID_CONTRACT = {
  chunks: [{ chunkId: 'a', ownedFiles: ['x.mjs'], verifyCmd: 'node --check x.mjs' }],
};

function makeExec(sessionId = 'sess-dual') {
  return { agent: { session: { id: sessionId } } };
}

/** 注册全部 DSH 工具，并注入一个纯内存 jobRuntime（不落盘）。 */
function registerTools() {
  const tools = new Map();
  const ctx = {
    tools: {
      register(tool) {
        tools.set(tool.name, tool);
        return () => tools.delete(tool.name);
      },
    },
  };
  const store = {
    noteSessionActivity() {},
    bindConversation() {},
    recordAudit() {},
    getBoundConversation() {
      return '';
    },
  };
  const fakeJobRuntime = {
    getJob(jobId) {
      return { ok: true, job: { jobId, status: 'running', budgets: { waitTimeoutSec: 5 } } };
    },
    async waitJob(jobId) {
      return { ok: true, jobId, taskStatus: 'running', waitStatus: 'timeout', job: { jobId, status: 'running' } };
    },
  };
  const dispose = registerDshBridgeTools(ctx, {
    store,
    serverInfo: () => ({ host: '127.0.0.1', port: 1, discoveryFile: 'mock' }),
    config: {},
    deps: { jobRuntime: fakeJobRuntime },
  });
  return { tools, dispose };
}

/** 起一个隔离的桥（临时目录、0 端口、可注入对话库/调度器）。 */
async function startIsolatedServer({ tmpDir, dialogueLibrary, dialogueSyncScheduler }) {
  const store = new BridgeStore({ auditFile: join(tmpDir, 'audit.jsonl') });
  const discoveryFile = join(tmpDir, 'bridge.json');
  const server = await startBridgeServer({}, store, {
    host: '127.0.0.1',
    port: 0,
    discoveryFile,
    lifecycleFilePath: join(tmpDir, 'lifecycle.json'),
    runsDir: join(tmpDir, 'runs'),
    jobsRoot: join(tmpDir, 'jobs'),
    reconcileJobs: false,
    allowedWorkspaces: [REPO_ROOT],
    ...(dialogueLibrary ? { dialogueLibrary } : {}),
    ...(dialogueSyncScheduler ? { dialogueSyncScheduler } : {}),
  });
  return { server, store, discoveryFile };
}

/** 带 secret 的请求：默认 GET，body 存在时走 POST。 */
async function callBridgeHttp(server, path, { method = 'GET', body, secret = server.secret } = {}) {
  const headers = {};
  if (secret) headers['x-bridge-secret'] = secret;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`http://127.0.0.1:${server.port}${path}`, {
    method: body !== undefined && method === 'GET' ? 'POST' : method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json };
}

/* ------------------------------------------------------------------ *
 * 1. 双端 HTTP：4 条对话路由
 * ------------------------------------------------------------------ */
test('HTTP 对话库 4 条路由：鉴权、GET/POST、默认稀疏、verbose、sync 202+jobId 且不透传 force', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'p1-dlg-http-'));
  const library = makeFakeLibrary();
  const scheduler = makeFakeScheduler();
  const { server, store } = await startIsolatedServer({
    tmpDir,
    dialogueLibrary: library,
    dialogueSyncScheduler: scheduler,
  });
  try {
    /* ── 鉴权沿用既有口径 ── */
    for (const path of [
      '/bridge/dialogue-library/list',
      '/bridge/dialogue-library/search?query=x',
      '/bridge/dialogue-library/status',
    ]) {
      const anon = await callBridgeHttp(server, path, { secret: '' });
      assert.equal(anon.status, 401, `${path} 必须要求 secret`);
    }
    const anonSync = await callBridgeHttp(server, '/bridge/dialogue-library/sync', { body: {}, secret: '' });
    assert.equal(anonSync.status, 401);

    for (const route of ['list', 'search?query=x']) {
      const missing = await callBridgeHttp(server, `/bridge/dialogue-library/${route}`);
      assert.equal(missing.status, 400);
      assert.equal(missing.json.code, 'WORKSPACE_UNKNOWN');
      assert.match(missing.json.error, /currentWorkspace/);
    }
    const listed = await callBridgeHttp(server, '/bridge/dialogue-library/list?currentWorkspace=' + encodeURIComponent(REPO_ROOT));
    assert.equal(listed.status, 200);
    assert.equal(Array.isArray(listed.json.entries), true);
    assert.equal(listed.json.entries.length, 1);
    assert.equal(listed.json.running, true, 'true 是有意义的肯定值，必须保留');
    assert.equal(listed.json._timing, undefined, '内部计时诊断默认不回传');
    assert.equal(listed.json.stalled, undefined, '否定布尔默认省略');
    const listRequest = library.calls.list.at(-1);
    assert.equal(listRequest.scope, 'current');
    assert.equal(listRequest.currentWorkspace, REPO_ROOT);
    assert.deepEqual(listRequest.registeredRoots, [REPO_ROOT], '服务端权威根清单');
    assert.equal(listRequest.env, process.env);

    /* ── list（POST）：body 白名单化 + verbose 原样 ── */
    const listedVerbose = await callBridgeHttp(server, '/bridge/dialogue-library/list', {
      body: { scope: 'allowed', providers: 'dsh,agy', limit: 5, verbose: true },
    });
    assert.equal(listedVerbose.status, 200);
    assert.equal(typeof listedVerbose.json._timing, 'object', 'verbose 必须还原完整字段');
    assert.equal(listedVerbose.json.stalled, false);
    const listVerboseRequest = library.calls.list.at(-1);
    assert.equal(listVerboseRequest.scope, 'allowed');
    assert.deepEqual(listVerboseRequest.providers, ['dsh', 'agy']);
    assert.equal(listVerboseRequest.limit, 5);
    assert.equal(listVerboseRequest.verbose, undefined, 'verbose 是回包姿态，不进请求袋');

    /* ── search（GET）：query 透传 + 稀疏 ── */
    const searched = await callBridgeHttp(server, '/bridge/dialogue-library/search?scope=allowed&query=%E7%99%BB%E5%BD%95&limit=3');
    assert.equal(searched.status, 200);
    assert.equal(searched.json.query, '登录');
    assert.equal(searched.json._timing, undefined);
    const searchRequest = library.calls.search.at(-1);
    assert.equal(searchRequest.query, '登录');
    assert.equal(searchRequest.limit, 3);

    /* ── search（POST）：sessionIds/providers 数组化 ── */
    const searchedPost = await callBridgeHttp(server, '/bridge/dialogue-library/search', {
      body: { currentWorkspace: REPO_ROOT, query: 'cache', sessionIds: ['dsh-1', 'agy-1'], caseSensitive: true },
    });
    assert.equal(searchedPost.status, 200);
    const searchPostRequest = library.calls.search.at(-1);
    assert.deepEqual(searchPostRequest.sessionIds, ['dsh-1', 'agy-1']);
    assert.equal(searchPostRequest.caseSensitive, true);

    /* ── status（GET）：库 + 调度器 + 单 Job ── */
    const status = await callBridgeHttp(server, '/bridge/dialogue-library/status?jobId=job_dlg_1');
    assert.equal(status.status, 200);
    assert.equal(status.json.entries, 1);
    assert.equal(typeof status.json.scheduler, 'object', '调度器状态必须随 status 一起回');
    assert.equal(status.json.job.jobId, 'job_dlg_1');
    // `running: false` 属于否定布尔噪声，默认姿态下应被省略；verbose 才完整露出。
    assert.equal(status.json.scheduler.running, undefined);
    const statusVerbose = await callBridgeHttp(server, '/bridge/dialogue-library/status?jobId=job_dlg_1&verbose=true');
    assert.equal(statusVerbose.json.scheduler.running, false, 'verbose 还原调度器的 false 字段');

    /* ── sync（POST）：202 + jobId，force 绝不透传 ── */
    const synced = await callBridgeHttp(server, '/bridge/dialogue-library/sync', {
      body: { providers: ['dsh'], force: true, limit: 10 },
    });
    assert.equal(synced.status, 202, '异步同步必须立即 202');
    assert.equal(synced.json.jobId, 'job_dlg_1');
    assert.equal(synced.json.ok, true);
    const trigger = scheduler.state.triggers.at(-1);
    assert.equal(trigger.trigger, 'api');
    assert.equal('force' in trigger, false, 'HTTP 面绝不透传 force');
    assert.deepEqual(trigger.providers, ['dsh']);
    assert.equal(trigger.limit, 10);

    /* ── 既有路由不受影响（回归哨兵） ── */
    const health = await callBridgeHttp(server, '/bridge/health');
    assert.equal(health.status, 200);
    const quote = await callBridgeHttp(server, '/bridge/quote', { body: {} });
    assert.equal(quote.status, 400, '/bridge/quote 的入参校验口径保持不变');
    assert.equal(quote.json.code, 'SESSION_ID_REQUIRED');

    /* ── 未开启 verbose 时环境变量也能全局打开 ── */
    process.env.DSH_BRIDGE_VERBOSE_RESPONSE = '1';
    try {
      const envVerbose = await callBridgeHttp(server, '/bridge/dialogue-library/list?scope=allowed');
      assert.equal(envVerbose.status, 200);
      assert.equal(typeof envVerbose.json._timing, 'object', 'DSH_BRIDGE_VERBOSE_RESPONSE=1 必须绕开稀疏');
    } finally {
      delete process.env.DSH_BRIDGE_VERBOSE_RESPONSE;
    }
  } finally {
    await server.close();
    store.dispose();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ *
 * 2. /bridge/cli-sessions：轻量 hostSessionsSummary
 * ------------------------------------------------------------------ */
test('/bridge/cli-sessions 回受鉴权过滤的 hostSessionsSummary，且绝不隐式触发 sync', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'p1-dlg-cli-'));
  const library = makeFakeLibrary();
  const scheduler = makeFakeScheduler();
  const { server, store } = await startIsolatedServer({
    tmpDir,
    dialogueLibrary: library,
    dialogueSyncScheduler: scheduler,
  });
  try {
    const anon = await callBridgeHttp(server, '/bridge/cli-sessions', { secret: '' });
    assert.equal(anon.status, 401, '会话索引同样受既有鉴权保护');

    const out = await callBridgeHttp(server, '/bridge/cli-sessions?limit=5&currentWorkspace=' + encodeURIComponent(REPO_ROOT));
    assert.equal(out.status, 200);
    assert.equal(out.json.ok, true);
    assert.ok(Array.isArray(out.json.sessions), 'sessions 始终是数组');
    assert.equal(out.json.limit, 5);
    assert.equal(out.json.hostSessionsSummary.ok, true);
    assert.equal(out.json.hostSessionsSummary.sessions, 2);
    // 摘要默认稀疏：内部计时不回传。
    assert.equal(out.json.hostSessionsSummary._timing, undefined);

    const summaryCall = library.calls.summary.at(-1);
    assert.equal(summaryCall.scope, 'current', '摘要默认按当前工作区');
    assert.equal(summaryCall.currentWorkspace, REPO_ROOT);
    assert.deepEqual(summaryCall.registeredRoots, [REPO_ROOT]);
    assert.equal(summaryCall.env, process.env);

    // 只读索引：既没有真跑 sync，也没有走 syncFn。
    assert.equal(scheduler.state.triggers.length, 0, 'cli-sessions 不得触发 sync');
    assert.equal(library.calls.sync, 0);

    const verbose = await callBridgeHttp(server, '/bridge/cli-sessions', {
      body: { verbose: true, limit: 1 },
    });
    assert.equal(verbose.status, 200);
    assert.equal(typeof verbose.json.hostSessionsSummary._timing, 'object', 'verbose 还原摘要完整字段');
  } finally {
    await server.close();
    store.dispose();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ *
 * 3. 构造失败 fail-soft：4 条路由显式 503
 * ------------------------------------------------------------------ */
test('对话库不可用时 4 条路由 fail-soft 返回 503（绝不拖垮桥的其它能力）', async (t) => {
  const modulePresent = await import('../dsh-plugin/lib/dialogue-library.mjs').then(
    () => true,
    () => false,
  );
  if (modulePresent) {
    t.diagnostic('内核 dialogue-library.mjs 已落地，本用例跳过「模块缺失」路径');
    return;
  }
  const tmpDir = mkdtempSync(join(tmpdir(), 'p1-dlg-503-'));
  const { server, store } = await startIsolatedServer({ tmpDir });
  try {
    assert.equal(server.dialogueLibrary, null);
    const cases = [
      { path: '/bridge/dialogue-library/list', code: 'LIBRARY_UNAVAILABLE' },
      { path: '/bridge/dialogue-library/search?query=x', code: 'LIBRARY_UNAVAILABLE' },
      { path: '/bridge/dialogue-library/status', code: 'LIBRARY_UNAVAILABLE' },
      { path: '/bridge/dialogue-library/sync', code: 'SCHEDULER_UNAVAILABLE', body: {} },
    ];
    for (const item of cases) {
      const out = await callBridgeHttp(server, item.path, item.body ? { body: item.body } : {});
      assert.equal(out.status, 503, `${item.path} 必须 503`);
      assert.equal(out.json.ok, false);
      assert.equal(out.json.code, item.code);
    }
    // 桥的其余能力不受影响。
    const health = await callBridgeHttp(server, '/bridge/health');
    assert.equal(health.status, 200);
    const cliSessions = await callBridgeHttp(server, '/bridge/cli-sessions');
    assert.equal(cliSessions.status, 200);
    assert.equal(cliSessions.json.hostSessionsSummary, null, '库缺失时摘要保持 null 而不是报错');
  } finally {
    await server.close();
    store.dispose();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ *
 * 4. close()：sockets + discovery + 有界 dispose
 * ------------------------------------------------------------------ */
test('close() 先销毁 sockets 与发现文件，再有界 dispose 调度器', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'p1-dlg-close-'));
  const library = makeFakeLibrary();
  const scheduler = makeFakeScheduler();
  const { server, store, discoveryFile } = await startIsolatedServer({
    tmpDir,
    dialogueLibrary: library,
    dialogueSyncScheduler: scheduler,
  });
  try {
    // 先建一条 keep-alive 连接：close() 若不销毁 sockets，server.close 会被拖住。
    const health = await callBridgeHttp(server, '/bridge/health');
    assert.equal(health.status, 200);
    assert.equal(existsSync(discoveryFile), true);

    await server.close();

    assert.equal(existsSync(discoveryFile), false, 'close() 必须摘掉发现文件');
    assert.equal(scheduler.state.disposed, 1, '调度器必须被 dispose（定时器不泄漏）');
    // 二次 close 幂等：不重复 dispose。
    await server.close();
    assert.equal(scheduler.state.disposed, 1);
  } finally {
    store.dispose();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ *
 * 5. DSH 工具出口：默认稀疏 + verbose + 契约字段保留
 * ------------------------------------------------------------------ */
test('DSH 工具默认稀疏回传，verbose:true 还原，双端契约字段即使为 false 也保留', async () => {
  const { tools, dispose } = registerTools();
  try {
    const planTool = tools.get('bridge_plan_chunks');
    assert.ok(planTool, 'bridge_plan_chunks 必须注册');
    assert.equal(planTool.parameters.properties.verbose.type, 'boolean', '每个工具都带 verbose 开关');

    const sparse = await planTool.execute({ contract: VALID_CONTRACT }, makeExec());
    assert.equal(sparse.data.ok, true);
    assert.equal(sparse.data.warnings, undefined, '空 warnings 属于噪声，默认省略');
    assert.equal(sparse.data.errors, undefined, '空 errors 同样按噪声省略');
    // 业务字段（哪怕空数组）不在噪声表里，必须原样保留。
    assert.ok(Array.isArray(sparse.data.sharedRecommendations));
    assert.equal(sparse.data.chunks.length, 1);

    const verbose = await planTool.execute({ contract: VALID_CONTRACT, verbose: true }, makeExec());
    assert.equal(verbose.data.ok, true);
    assert.deepEqual(verbose.data.warnings, [], 'verbose 必须还原完整 data');
    assert.ok(Array.isArray(verbose.data.sharedRecommendations));

    // `verbose` 是传输层开关：绝不能因为「未知参数」被白名单校验拒掉（上面两步已证明），
    // 同时真正的未知参数仍须报错（校验没有被削弱）。
    await assert.rejects(() => planTool.execute({ contract: VALID_CONTRACT, nope: 1 }, makeExec()), /unknown argument "nope"/);

    /* 异步 Job 契约字段：false 也携带信息，稀疏后必须原样补回。 */
    const waitTool = tools.get('agy_wait');
    const waited = await waitTool.execute({ jobId: 'job_dual_1', timeoutSec: 3 }, makeExec());
    assert.equal(waited.data.ok, true);
    assert.equal(waited.data.clamped, false, 'clamped=false 是契约字段，不得被否定布尔规则吃掉');
    assert.equal(waited.data.requestedWaitMs, undefined, '未发生收敛时预算字段按稀疏规则省略');
    assert.equal(waited.data.waitStatus, 'timeout');

    const waitedVerbose = await waitTool.execute({ jobId: 'job_dual_1', timeoutSec: 3, verbose: true }, makeExec());
    assert.equal(waitedVerbose.data.requestedWaitMs, 3000, 'verbose 下预算字段完整露出');
    assert.equal(waitedVerbose.data.clamped, false);
  } finally {
    dispose();
  }
});

/* ------------------------------------------------------------------ *
 * 6. AGY MCP：对话工具 + 默认稀疏（对 mock 桥）
 * ------------------------------------------------------------------ */
function startMockBridge(handlerState) {
  const mock = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = null;
      try {
        body = raw ? JSON.parse(raw) : null;
      } catch {
        body = { __raw: raw };
      }
      handlerState.seen.push({ method: req.method, url: req.url, body, secret: req.headers['x-bridge-secret'] });
      const send = (status, payload) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      const path = String(req.url || '').split('?')[0];
      switch (path) {
        case '/bridge/dialogue-library/list':
          return send(200, {
            ok: true,
            entries: [{ sessionId: 'dsh-1', provider: 'dsh' }],
            total: 1,
            _timing: { scanMs: 2 },
            stalled: false,
            running: true,
          });
        case '/bridge/dialogue-library/search':
          return send(200, {
            ok: true,
            query: body?.query ?? '',
            matches: [{ sessionId: 'dsh-1', hits: [] }],
            _timing: { ftsMs: 1 },
          });
        case '/bridge/dialogue-library/status':
          return send(200, { ok: true, entries: 1, scheduler: { running: false }, _timing: { probeMs: 1 } });
        case '/bridge/dialogue-library/sync':
          return send(202, {
            ok: true,
            accepted: true,
            jobId: 'job_dual_mcp',
            status: 'queued',
            _timing: { queueMs: 1 },
          });
        case '/bridge/quote': {
          const payload =
            typeof handlerState.quote === 'function' ? handlerState.quote(body || {}) : handlerState.quote;
          if (!payload) return send(404, { ok: false, error: 'no quote fixture' });
          return send(200, payload);
        }
        default:
          return send(404, { ok: false, error: `unmocked path ${path}` });
      }
    });
  });
  return mock;
}

/** 以子进程方式驱动 AGY MCP（stdio JSON-RPC）。 */
async function withAgyMcp(fn, options = {}) {
  const tmpDir = mkdtempSync(join(tmpdir(), 'p1-dlg-mcp-'));
  const state = { seen: [], quote: options.quote };
  const mock = startMockBridge(state);
  await new Promise((resolve) => mock.listen(0, '127.0.0.1', resolve));
  const bridgeFile = join(tmpDir, 'bridge.json');
  writeFileSync(
    bridgeFile,
    JSON.stringify({
      version: 1,
      instanceId: 'mock_instance',
      pid: process.pid,
      host: '127.0.0.1',
      port: mock.address().port,
      secret: 'test-secret',
      startedAt: new Date().toISOString(),
      endpoints: { rest: 'mock', mcp: 'mock' },
    }),
  );

  const env = { ...process.env, DSH_AGY_BRIDGE_FILE: bridgeFile };
  delete env.DSH_BRIDGE_VERBOSE_RESPONSE;
  delete env.ANTIGRAVITY_CONVERSATION_ID;
  if (options.env && typeof options.env === 'object') Object.assign(env, options.env);
  let child;
  try {
    child = spawn(process.execPath, [join(REPO_ROOT, 'agy-plugin', 'bin', 'dsh-bridge-mcp.mjs')], {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (error) {
    // 受限沙箱（如 DSH ops 沙箱）禁止 pipe 子进程（EPERM）：跳过子进程用例，
    // 绝不把它伪装成通过；正常宿主环境（CI / 主控统一跑测）会真正执行。
    await new Promise((resolve) => mock.close(resolve));
    rmSync(tmpDir, { recursive: true, force: true });
    return { skipped: `${error?.code || 'spawn-error'}: ${error?.message || error}` };
  }
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString('utf8');
  });

  const pending = new Map();
  const rl = createInterface({ input: child.stdout });
  rl.on('line', (line) => {
    const text = line.trim();
    if (text === '') return;
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (msg && msg.id !== undefined && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  });

  let nextId = 1;
  const request = (method, params) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        if (pending.delete(id)) reject(new Error(`MCP request timeout: ${method}${stderr ? ` | stderr: ${stderr.slice(-400)}` : ''}`));
      }, 20_000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  try {
    const initialized = await request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'p1-dialogue-dual-http-mcp', version: '1.0.0' },
    });
    const manifest = JSON.parse(readFileSync(join(REPO_ROOT, 'agy-plugin', 'plugin.json'), 'utf8'));
    assert.equal(initialized.result.serverInfo.version, manifest.version);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    await fn({ request, state });
    return { skipped: null };
  } finally {
    try {
      child.stdin.end();
    } catch {
      /* ignore */
    }
    child.kill();
    rl.close();
    await new Promise((resolve) => mock.close(resolve));
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

test('AGY MCP：dsh_dialogue_library / dsh_dialogue_sync 对 mock 桥（含 202、force 剥离、search fail-closed、稀疏与 verbose）', async (t) => {
  const outcome = await withAgyMcp(async ({ request, state }) => {
    /* ── tools/list：新工具存在，且 sync 的 schema 不暴露 force ── */
    const listed = await request('tools/list', {});
    const tools = listed.result.tools;
    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    const libTool = byName.get('dsh_dialogue_library');
    const syncTool = byName.get('dsh_dialogue_sync');
    assert.ok(libTool, 'dsh_dialogue_library 必须注册');
    assert.ok(syncTool, 'dsh_dialogue_sync 必须注册');
    assert.deepEqual(libTool.inputSchema.properties.action.enum, ['list', 'search', 'status']);
    assert.equal('force' in syncTool.inputSchema.properties, false, 'sync schema 绝不暴露 force');
    assert.equal(syncTool.inputSchema.additionalProperties, false);

    /* ── search 缺 query：本地 fail-closed，一个请求都不发 ── */
    const before = state.seen.length;
    const missingQuery = await request('tools/call', { name: 'dsh_dialogue_library', arguments: { action: 'search' } });
    assert.equal(missingQuery.result.isError, true);
    assert.match(missingQuery.result.content[0].text, /query/);
    assert.equal(missingQuery.result.structuredContent.code, 'QUERY_REQUIRED');
    assert.equal(state.seen.length, before, '缺 query 时不得向桥发请求');

    /* ── list：默认稀疏 ── */
    const listedRes = await request('tools/call', { name: 'dsh_dialogue_library', arguments: {} });
    assert.equal(listedRes.result.isError, undefined);
    const listPayload = JSON.parse(listedRes.result.content[0].text);
    assert.equal(listPayload.running, true);
    assert.equal(listPayload._timing, undefined, '默认稀疏必须剥掉 _timing');
    assert.equal(listPayload.stalled, undefined, '否定布尔默认省略');
    const listSeen = state.seen.at(-1);
    assert.equal(listSeen.url, '/bridge/dialogue-library/list');
    assert.equal(listSeen.body.currentWorkspace, process.cwd());
    assert.equal(listSeen.method, 'POST');
    assert.equal(listSeen.secret, 'test-secret', '沿用 discovery 文件里的 secret');
    assert.equal('verbose' in (listSeen.body || {}), false, 'verbose 绝不下发给桥');

    /* ── list + verbose：原样还原 ── */
    const verboseRes = await request('tools/call', {
      name: 'dsh_dialogue_library',
      arguments: { verbose: true },
    });
    const verbosePayload = JSON.parse(verboseRes.result.content[0].text);
    assert.equal(typeof verbosePayload._timing, 'object');
    assert.equal(verbosePayload.stalled, false);

    /* ── search：query 透传 ── */
    const searchRes = await request('tools/call', {
      name: 'dsh_dialogue_library',
      arguments: { action: 'search', query: '登录' },
    });
    const searchPayload = JSON.parse(searchRes.result.content[0].text);
    assert.equal(searchPayload.query, '登录');
    const searchSeen = state.seen.at(-1);
    assert.equal(searchSeen.url, '/bridge/dialogue-library/search');
    assert.equal(searchSeen.body.currentWorkspace, process.cwd());
    assert.equal(searchSeen.body.query, '登录');
    assert.equal('action' in searchSeen.body, false, 'action 只是路由判别符，不下发');

    /* ── status：GET + jobId 走 query ── */
    const statusRes = await request('tools/call', {
      name: 'dsh_dialogue_library',
      arguments: { action: 'status', jobId: 'job_dual_mcp' },
    });
    assert.equal(statusRes.result.isError, undefined);
    const statusSeen = state.seen.at(-1);
    assert.equal(statusSeen.method, 'GET');
    assert.match(statusSeen.url, /^\/bridge\/dialogue-library\/status\?/);
    assert.match(statusSeen.url, /jobId=job_dual_mcp/);

    /* ── sync：202 视为成功 + 客户端剥离 force ── */
    const syncRes = await request('tools/call', {
      name: 'dsh_dialogue_sync',
      arguments: { providers: ['dsh'], force: true },
    });
    assert.equal(syncRes.result.isError, undefined, 'HTTP 202 必须视为成功');
    assert.match(syncRes.result.content[0].text, /job_dual_mcp/);
    const syncSeen = state.seen.at(-1);
    assert.equal(syncSeen.url, '/bridge/dialogue-library/sync');
    assert.equal(syncSeen.body.trigger, 'api');
    assert.equal('force' in syncSeen.body, false, '客户端必须剥离 force（纵深防御）');
    assert.deepEqual(syncSeen.body.providers, ['dsh']);
    // 202 的异步信封在默认稀疏下仍保留 jobId（业务字段不被裁剪）。
    const syncPayload = JSON.parse(syncRes.result.content[0].text);
    assert.equal(syncPayload.jobId, 'job_dual_mcp');
  });
  if (outcome && outcome.skipped) {
    t.diagnostic(`AGY MCP 子进程用例已跳过（受限沙箱）：${outcome.skipped}`);
  }
});

/* ------------------------------------------------------------------ *
 * 6b. AGY MCP：dsh_quote_session 正文只留一份 + 截断续读 + verbose 还原
 * ------------------------------------------------------------------ */

/** 11 轮 ~13KB（UTF-8 字节）的 dialogue 回包：双端各一份，正文逐轮唯一标记。 */
function makeLongQuotePayload(provider, sessionId) {
  const turns = [];
  const chunks = [];
  for (let turn = 1; turn <= 11; turn += 1) {
    const heading = turn % 2 === 1 ? 'User' : provider === 'agy' ? 'AGY' : 'DSH';
    // 420 个汉字 ≈ 1260 UTF-8 字节/轮 → 11 轮约 14KB（按字节，不是按 UTF-16 长度）。
    const body = `第${turn}轮正文：${'甲乙丙丁戊己庚辛壬癸'.repeat(42)}`;
    chunks.push(`## ${heading} · ${turn}\n${body}`);
    turns.push({
      turn,
      role: turn % 2 === 1 ? 'user' : 'assistant',
      heading,
      startLine: 2 + (turn - 1) * 4,
      endLine: 3 + (turn - 1) * 4,
      startByte: (turn - 1) * 1200,
      endByte: turn * 1200,
    });
  }
  const base = `/archive/${provider}/${sessionId}`;
  return {
    ok: true,
    provider,
    sessionId,
    view: 'dialogue',
    title: `长会话 ${sessionId}`,
    dialoguePath: `${base}/dialogue.md`,
    manifestPath: `${base}/manifest.json`,
    reused: false,
    degraded: false,
    totalTurns: turns.length,
    returnedRange: { fromTurn: 1, toTurn: turns.length },
    truncated: false,
    maxChars: 12000,
    turns,
    text: `${chunks.join('\n\n')}\n`,
  };
}

test('AGY MCP：dsh_quote_session 11 轮 ~13KB 正文完整且只出现一份，默认 structuredContent 无 text/turns', async (t) => {
  const payloads = {
    agy: makeLongQuotePayload('agy', 'agy-long'),
    dsh: makeLongQuotePayload('dsh', 'dsh-long'),
  };
  const outcome = await withAgyMcp(
    async ({ request, state }) => {
      /* ── tools/list：description 必须说明 verbose 可还原完整 structuredContent ── */
      const listed = await request('tools/list', {});
      const quoteTool = listed.result.tools.find((tool) => tool.name === 'dsh_quote_session');
      assert.ok(quoteTool, 'dsh_quote_session 必须注册');
      assert.match(quoteTool.description, /verbose:true/i, 'description 必须提示 verbose:true 可还原完整回包');
      assert.ok(quoteTool.inputSchema.properties.verbose, 'schema 必须暴露 verbose 开关');
      assert.equal(quoteTool.inputSchema.additionalProperties, false);

      /* ── 双端各一次：正文完整、只出现一份、整包 < 20KB ── */
      for (const provider of ['agy', 'dsh']) {
        const payload = payloads[provider];
        assert.ok(
          Buffer.byteLength(payload.text, 'utf8') >= 13 * 1024,
          `fixture 必须是 ~13KB 正文：${Buffer.byteLength(payload.text, 'utf8')}`,
        );
        const res = await request('tools/call', {
          name: 'dsh_quote_session',
          arguments: { sessionId: payload.sessionId, provider },
        });
        assert.equal(res.result.isError, undefined);
        const text = res.result.content[0].text;

        // 正文原样（不 trim、不二次硬截断）且只出现一份。
        assert.ok(text.includes(payload.text), '正文必须原样透出（含结尾换行，说明没有 trim）');
        assert.equal(text.split(payload.text).length - 1, 1, '正文在回包里只能出现一份');

        // 极简头部：`[provider] sessionId · dialogue · turns a–b of n` + dialoguePath。
        assert.ok(
          text.startsWith(`[${provider}] ${payload.sessionId} · dialogue · turns 1–11 of 11\n`),
          `头部格式不符：${JSON.stringify(text.slice(0, 80))}`,
        );
        assert.equal(text.split('\n')[1], payload.dialoguePath, '头部第二行必须是 dialoguePath');

        // structuredContent 去重：text/turns 剔除，其余业务字段保留。
        const structured = res.result.structuredContent;
        assert.equal(structured.text, undefined, '默认回包不得再带一份 text');
        assert.equal(structured.turns, undefined, '默认回包不得再带 turns');
        assert.deepEqual(structured.returnedRange, { fromTurn: 1, toTurn: 11 });
        assert.equal(structured.totalTurns, 11);
        assert.equal(structured.maxChars, 12000);
        assert.equal(structured.dialoguePath, payload.dialoguePath);
        assert.equal(structured.view, 'dialogue');
        assert.equal(structured.provider, provider);

        // 体积预算：整条 MCP 回包 < 20KB（旧行为会把正文塞两遍）。
        const bytes = Buffer.byteLength(JSON.stringify(res.result), 'utf8');
        assert.ok(bytes < 20 * 1024, `MCP 回包必须 < 20KB，实际 ${bytes} 字节`);

        // 请求侧：verbose 绝不下发给桥。
        const seen = state.seen.at(-1);
        assert.equal(seen.url, '/bridge/quote');
        assert.equal(seen.body.sessionId, payload.sessionId);
        assert.equal(seen.body.provider, provider);
        assert.equal('verbose' in seen.body, false, 'verbose 只影响回包姿态，不下发');
      }

      /* ── verbose: true：完整 structuredContent 还原 ── */
      const verboseRes = await request('tools/call', {
        name: 'dsh_quote_session',
        arguments: { sessionId: payloads.agy.sessionId, provider: 'agy', verbose: true },
      });
      assert.equal(verboseRes.result.structuredContent.text, payloads.agy.text);
      assert.equal(verboseRes.result.structuredContent.turns.length, 11);
      assert.equal(verboseRes.result.structuredContent.returnedRange.fromTurn, 1);
      const verboseSeen = state.seen.at(-1);
      assert.equal('verbose' in verboseSeen.body, false, 'verbose 同样不下发');
    },
    { quote: (body) => payloads[body.provider] },
  );
  if (outcome && outcome.skipped) t.diagnostic(`AGY MCP 子进程用例已跳过（受限沙箱）：${outcome.skipped}`);
});

test('AGY MCP：dsh_quote_session 截断给精确续读提示（nextLine/nextTurn），verbose/env 恢复完整结构', async (t) => {
  const payload = {
    ok: true,
    provider: 'agy',
    sessionId: 'sess-truncated',
    view: 'dialogue',
    dialoguePath: '/archive/agy/sess-truncated/dialogue.md',
    totalTurns: 11,
    returnedRange: { fromTurn: 1, toTurn: 11 },
    truncated: true,
    nextLine: 37,
    nextTurn: 5,
    maxChars: 12000,
    turns: [{ turn: 1, role: 'user', heading: 'User' }],
    text: '## User · 1\n被截断的正文…',
  };
  const outcome = await withAgyMcp(
    async ({ request }) => {
      const res = await request('tools/call', {
        name: 'dsh_quote_session',
        arguments: { sessionId: payload.sessionId, provider: 'agy' },
      });
      const text = res.result.content[0].text;
      assert.ok(text.includes(payload.text), '截断时正文仍原样透出');
      assert.ok(
        text.includes('read_file("/archive/agy/sess-truncated/dialogue.md", StartLine=37)'),
        `缺少 read_file 精确续读提示：${text.slice(-300)}`,
      );
      assert.ok(
        text.includes('dsh_quote_session({ provider: "agy", sessionId: "sess-truncated", fromTurn: 5 })'),
        `缺少 fromTurn 续读提示：${text.slice(-300)}`,
      );
      assert.ok(text.includes('turns 1–11 of 11'), '头部仍给出请求区间');
      assert.ok(!text.includes('fromTurn: 12'), '严禁用 returnedRange.toTurn + 1 当续读轮次');
      assert.ok(!text.includes('StartLine=38'), 'nextLine 必须是 1-based 精确行号');

      const structured = res.result.structuredContent;
      assert.equal(structured.text, undefined);
      assert.equal(structured.turns, undefined);
      assert.equal(structured.nextLine, 37, '续读坐标必须留在 structuredContent 里');
      assert.equal(structured.nextTurn, 5);
      assert.equal(structured.truncated, true);
    },
    { quote: () => payload },
  );
  if (outcome && outcome.skipped) {
    t.diagnostic(`AGY MCP 子进程用例已跳过（受限沙箱）：${outcome.skipped}`);
    return;
  }

  /* ── DSH_BRIDGE_VERBOSE_RESPONSE=1：同样恢复完整结构（无需 verbose 参数） ── */
  const envOutcome = await withAgyMcp(
    async ({ request }) => {
      const res = await request('tools/call', {
        name: 'dsh_quote_session',
        arguments: { sessionId: payload.sessionId, provider: 'agy' },
      });
      assert.equal(res.result.structuredContent.text, payload.text, 'env 开关必须还原完整 text');
      assert.equal(res.result.structuredContent.turns.length, 1);
    },
    { quote: () => payload, env: { DSH_BRIDGE_VERBOSE_RESPONSE: '1' } },
  );
  if (envOutcome && envOutcome.skipped) {
    t.diagnostic(`AGY MCP 子进程用例（env verbose）已跳过（受限沙箱）：${envOutcome.skipped}`);
  }
});

test('AGY MCP：dsh_quote_session 旧版无 text / evidence / 错误候选会话保持原行为', async (t) => {
  const legacy = {
    ok: true,
    provider: 'dsh',
    sessionId: 'legacy-1',
    view: 'dialogue',
    totalTurns: 2,
    returnedRange: { fromTurn: 1, toTurn: 2 },
    truncated: false,
    turns: [
      { turn: 1, role: 'user', text: '旧版正文一' },
      { turn: 2, role: 'assistant', text: '旧版正文二' },
    ],
  };
  const evidence = {
    ok: true,
    provider: 'agy',
    sessionId: 'evidence-1',
    view: 'evidence',
    turn: 2,
    truncated: false,
    text: '  证据窗口正文  ',
    evidence: [{ turn: 2, toolCalls: [{ name: 'read_file', input: 'a.js' }] }],
  };
  const ambiguous = {
    ok: false,
    code: 'AMBIGUOUS_SESSION_ID',
    error: 'same session id on dsh and agy',
    sessionId: 'amb-1',
    candidates: [
      { provider: 'dsh', title: 'DSH 侧会话' },
      { provider: 'agy', title: 'AGY 侧会话' },
    ],
  };
  const fixture = { legacy, evidence, ambiguous };
  const outcome = await withAgyMcp(
    async ({ request }) => {
      /* ── 旧版无 text：保留旧的 turn 列表渲染，绝不吞掉 turns ── */
      const legacyRes = await request('tools/call', {
        name: 'dsh_quote_session',
        arguments: { sessionId: 'legacy-1', provider: 'dsh' },
      });
      const legacyText = legacyRes.result.content[0].text;
      assert.match(legacyText, /^session=legacy-1 · provider=dsh · view=dialogue/);
      assert.match(legacyText, /\[turn 1\] user: 旧版正文一/);
      assert.match(legacyText, /\[turn 2\] assistant: 旧版正文二/);
      assert.equal(legacyRes.result.isError, undefined);
      assert.equal(legacyRes.result.structuredContent.turns.length, 2, '旧版无 text 时不得剔除 turns');

      /* ── evidence：保持旧头部 + 原文渲染，structuredContent 仍带 text ── */
      const evidenceRes = await request('tools/call', {
        name: 'dsh_quote_session',
        arguments: { sessionId: 'evidence-1', provider: 'agy', view: 'evidence', turn: 2 },
      });
      const evidenceText = evidenceRes.result.content[0].text;
      assert.match(evidenceText, /^session=evidence-1 · provider=agy · view=evidence/);
      assert.ok(evidenceText.includes('证据窗口正文'), 'evidence 的 text 同样原样渲染');
      assert.equal(evidenceRes.result.structuredContent.text, evidence.text, 'evidence 不走去重黑名单');

      /* ── 错误 + 候选：isError 与 candidates 都不退化 ── */
      const ambiguousRes = await request('tools/call', {
        name: 'dsh_quote_session',
        arguments: { sessionId: 'amb-1' },
      });
      assert.equal(ambiguousRes.result.isError, true);
      const ambiguousText = ambiguousRes.result.content[0].text;
      assert.ok(ambiguousText.includes('AMBIGUOUS_SESSION_ID'));
      assert.ok(ambiguousText.includes('DSH 侧会话') && ambiguousText.includes('AGY 侧会话'));
      assert.match(ambiguousText, /重试：dsh_quote_session\(\{ sessionId: "amb-1"/);
      assert.equal(ambiguousRes.result.structuredContent.candidates.length, 2);
      assert.equal(ambiguousRes.result.structuredContent.code, 'AMBIGUOUS_SESSION_ID');
    },
    {
      quote: (body) => {
        if (body.sessionId === 'legacy-1') return fixture.legacy;
        if (body.sessionId === 'evidence-1') return fixture.evidence;
        return fixture.ambiguous;
      },
    },
  );
  if (outcome && outcome.skipped) t.diagnostic(`AGY MCP 子进程用例已跳过（受限沙箱）：${outcome.skipped}`);
});

/* ------------------------------------------------------------------ *
 * 7. 零 Codex 残留 + 两侧稀疏规则一致
 * ------------------------------------------------------------------ */
test('零 Codex 残留：D2 独占的实现文件不含任何 codex 概念；两侧稀疏规则一致', () => {
  // 注意：本测试文件自身要写「不含 codex」这条断言，故不扫描它自己。
  const owned = [
    'dsh-plugin/lib/bridge-server.mjs',
    'dsh-plugin/lib/dsh-tools.mjs',
    'agy-plugin/bin/lib/sparse-response.mjs',
    'agy-plugin/bin/dsh-bridge-mcp.mjs',
    'scripts/sync-installed-agy-plugin.mjs',
  ];
  for (const rel of owned) {
    const text = readFileSync(join(REPO_ROOT, rel), 'utf8');
    assert.doesNotMatch(text, /codex/i, `${rel} 不允许出现 codex 概念`);
  }

  // 受限沙箱会把 MCP 子进程用例跳过，这里做静态兜底：保证「两个工具 / 无 force /
  // 本地 fail-closed / 剥 force」四条契约不会被静默改掉。
  const mcpSource = readFileSync(join(REPO_ROOT, 'agy-plugin/bin/dsh-bridge-mcp.mjs'), 'utf8');
  assert.match(mcpSource, /name: 'dsh_dialogue_library'/, 'MCP 必须声明 dsh_dialogue_library');
  assert.match(mcpSource, /name: 'dsh_dialogue_sync'/, 'MCP 必须声明 dsh_dialogue_sync');
  assert.match(mcpSource, /QUERY_REQUIRED/, 'search 缺 query 必须本地 fail-closed');
  assert.match(mcpSource, /delete body\.force/, 'sync 必须在客户端剥离 force');
  assert.match(mcpSource, /QUOTE_STRUCTURED_DROP_KEYS/, '成功 dialogue 回包必须黑名单剔除 text/turns');
  assert.match(mcpSource, /isVerboseResponse/, 'verbose 判定必须复用稀疏模块的 isVerboseResponse');
  assert.match(mcpSource, /nextLine/, '截断续读必须透出 nextLine');
  assert.match(mcpSource, /nextTurn/, '截断续读必须透出 nextTurn');
  const syncSchema = mcpSource.match(/name: 'dsh_dialogue_sync',[\s\S]+?additionalProperties: false/);
  assert.ok(syncSchema, 'sync schema must disallow unlisted properties');
  assert.doesNotMatch(syncSchema[0], /force:\s*\{/, 'sync 的 schema 不得暴露 force 字段');

  const serverSource = readFileSync(join(REPO_ROOT, 'dsh-plugin/lib/bridge-server.mjs'), 'utf8');
  for (const route of [
    '/bridge/dialogue-library/list',
    '/bridge/dialogue-library/search',
    '/bridge/dialogue-library/status',
    '/bridge/dialogue-library/sync',
    '/bridge/cli-sessions',
  ]) {
    assert.ok(serverSource.includes(route), `${route} 必须注册`);
  }
  assert.match(serverSource, /product: 'dual'/, '对话库必须按双端口径构造');
  assert.match(serverSource, /DIALOGUE_DISPOSE_TIMEOUT_MS/, 'close() 必须有界收口调度器');

  // 冻结规则一致：AGY 薄客户端与 DSH 工具侧对同一 payload 必须给出同一结果。
  const payload = {
    ok: true,
    _timing: { a: 1 },
    traceId: 't-1',
    stalled: false,
    merged: false,
    clamped: false,
    accepted: false,
    ask: null,
    code: '',
    errors: [],
    running: true,
    lastSeq: 0,
    exitCode: 0,
    waitStatus: 'completed',
    status: 'completed',
    messages: [{ role: 'user', text: 'hi', meta: { seq: 1, source: 'dsh' } }],
  };
  const agySide = compactResponse(payload);
  const dshSide = compactResponseLocal(payload);
  assert.deepEqual(dshSide, agySide, '两端稀疏规则必须逐字段一致');

  // merged/false 属于否定布尔噪声；running=true、lastSeq=0、exitCode=0 必须保留。
  assert.equal(agySide.merged, undefined);
  assert.equal(agySide.stalled, undefined);
  assert.equal(agySide._timing, undefined);
  assert.equal(agySide.traceId, undefined);
  assert.equal(agySide.ask, undefined);
  assert.equal(agySide.errors, undefined);
  assert.equal(agySide.running, true);
  assert.equal(agySide.lastSeq, 0);
  assert.equal(agySide.exitCode, 0);
  assert.deepEqual(agySide.messages, [{ role: 'user', text: 'hi' }], '常规 meta 整块省掉');
  // verbose 开关：显式与 env 两条路都认。
  assert.equal(compactResponse(payload, { verbose: true }), payload);
  assert.equal(isVerboseResponse({ env: { DSH_BRIDGE_VERBOSE_RESPONSE: '1' } }), true);
  assert.equal(isVerboseResponse({ env: { DSH_BRIDGE_VERBOSE_RESPONSE: ' TRUE ' } }), true);
  assert.equal(isVerboseResponse({ env: { DSH_BRIDGE_VERBOSE_RESPONSE: '0' } }), false);

  // 新增瘦身规则（正常等满预算省略 / 批量折叠 / liveTextPreview 去重）双端一致。
  const slimmingPayload = {
    ok: true,
    timedOut: true,
    isNormalTimeout: true,
    requestedWaitMs: 1000,
    timeoutMs: 1000,
    results: [{ sessionId: 's1' }],
    targetCursors: [{ sessionId: 's1' }],
    observability: { waitId: 'w-1' },
    liveTextPreview: 'preview text',
    messages: [{ role: 'assistant', text: 'preview text' }],
  };
  const agySlim = compactResponse(slimmingPayload);
  const dshSlim = compactResponseDsh(slimmingPayload);
  assert.deepEqual(dshSlim, agySlim, '两端新增瘦身规则必须逐字段一致');
  assert.equal('targetCursors' in agySlim, false);
  assert.equal('observability' in agySlim, false);
  assert.equal('liveTextPreview' in agySlim, false);
  assert.equal(agySlim.requestedWaitMs, undefined);
  assert.equal(agySlim.timeoutMs, undefined);
  assert.equal(compactResponse(slimmingPayload, { verbose: true }), slimmingPayload);
});
