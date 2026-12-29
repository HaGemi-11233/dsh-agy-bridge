/**
 * T37：`POST /bridge/chunks/dispatch` 分块契约校验 + Wave 0 并发派发 + 双端回执瘦身规则。
 *
 * 纯内存用例：不启动子进程、不访问真实 ~/.dsh / ~/.gemini。
 * 运行方式（由主控统一执行）：
 *   node --test --test-isolation=none tests/t37-dispatch-chunks-and-slimming.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { BridgeStore } from '../dsh-plugin/lib/bridge-store.mjs';
import { startBridgeServer } from '../dsh-plugin/lib/bridge-server.mjs';
import { compactResponse as compactResponseDsh } from '../dsh-plugin/lib/sparse-response.mjs';
import { compactResponse as compactResponseAgy } from '../agy-plugin/bin/lib/sparse-response.mjs';

/* ------------------------------------------------------------------ *
 * 纯内存宿主：记录每次 create/prompt/rename，并统计 create 并发度
 * ------------------------------------------------------------------ */
function makeHost() {
  const sessions = new Map();
  const calls = { create: [], prompt: [], rename: [] };
  let seq = 0;
  let activeCreates = 0;
  let maxConcurrentCreates = 0;
  const policies = new Map();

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
      activeCreates += 1;
      maxConcurrentCreates = Math.max(maxConcurrentCreates, activeCreates);
      calls.create.push({ ...request });
      await new Promise((resolve) => setTimeout(resolve, 25));
      seq += 1;
      const sessionId = `s_disp_${seq}`;
      sessions.set(sessionId, { running: false, events: [], cwd: request.cwd || '' });
      activeCreates -= 1;
      return { sessionId };
    },
    async prompt(request) {
      calls.prompt.push(request);
      return { ok: true };
    },
    async rename(request) {
      calls.rename.push(request);
      return { title: request.title || '' };
    },
    async cancel(request) {
      const s = sessions.get(request.sessionId);
      if (s) s.running = false;
      return { ok: true, sessionId: request.sessionId };
    },
  };

  const sessionQuery = {
    async readSession(sessionId) {
      return { events: (sessions.get(sessionId)?.events || []).slice() };
    },
  };

  const permissionPresets = {
    names: ['workspace-write', 'read-only'],
    set: () => true,
    current: () => 'workspace-write',
  };

  const approval = {
    setPolicy: (agent, policy) => {
      policies.set(agent?.session?.id || '', policy);
      return true;
    },
    getPolicy: (agent) => policies.get(agent?.session?.id || '') || 'ask',
  };

  const ctx = {
    sessionController,
    sessionQuery,
    agents: { get: (id) => ({ session: { id } }) },
    permissionPresets,
    approval,
  };

  return {
    ctx,
    sessions,
    calls,
    get maxConcurrentCreates() {
      return maxConcurrentCreates;
    },
  };
}

async function startServer() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 't37-chunks-'));
  const workspace = path.join(tmpDir, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const host = makeHost();
  const store = new BridgeStore({ auditFile: path.join(tmpDir, 'audit.jsonl') });
  const srv = await startBridgeServer(host.ctx, store, {
    host: '127.0.0.1',
    port: 0,
    discoveryFile: path.join(tmpDir, 'bridge.json'),
    lifecycleFilePath: path.join(tmpDir, 'lifecycle.json'),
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
    allowedWorkspaces: [workspace],
  });
  return {
    tmpDir,
    workspace,
    host,
    srv,
    base: `http://127.0.0.1:${srv.port}`,
    async close() {
      try {
        srv.server.closeAllConnections?.();
        await srv.close();
      } catch {
        /* ignore */
      }
      try {
        store.dispose?.();
      } catch {
        /* ignore */
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

async function postJson(base, pathname, secret, body) {
  const res = await fetch(`${base}${pathname}`, {
    method: 'POST',
    headers: { 'x-bridge-secret': secret, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  let json = {};
  try {
    json = await res.json();
  } catch {
    json = {};
  }
  return { status: res.status, json };
}

const chunk = (chunkId, ownedFile, extra = {}) => ({
  chunkId,
  ownedFiles: [ownedFile],
  verifyCmd: `node --check ${ownedFile}`,
  prompt: `do ${chunkId}`,
  ...extra,
});

/* ------------------------------------------------------------------ *
 * 1. 安全域：/bridge/chunks/dispatch 属 exec 域，readSecret 403 且零副作用
 * ------------------------------------------------------------------ */
test('t37-1 /bridge/chunks/dispatch 按 exec 域鉴权：readSecret 403 且不建会话', async () => {
  const env = await startServer();
  try {
    const body = { contract: { chunks: [chunk('a', 'a.mjs')] } };
    const denied = await postJson(env.base, '/bridge/chunks/dispatch', env.srv.readSecret, body);
    assert.equal(denied.status, 403);
    assert.equal(denied.json.code, 'FORBIDDEN_CAPABILITY_DOMAIN');
    assert.equal(denied.json.requiredDomain, 'exec');
    assert.equal(denied.json.grantedDomain, 'read');
    assert.equal(env.host.calls.create.length, 0, '鉴权失败不得建会话');
    assert.equal(env.host.calls.prompt.length, 0, '鉴权失败不得派发 prompt');
  } finally {
    await env.close();
  }
});

/* ------------------------------------------------------------------ *
 * 2. 契约冲突 / Wave 0 缺 prompt：400 拒单且零副作用
 * ------------------------------------------------------------------ */
test('t37-2 契约冲突与 Wave 0 缺 prompt 均 400 拒单且零副作用', async () => {
  const env = await startServer();
  try {
    // 文件独占冲突（两块写同一文件）
    const conflict = await postJson(env.base, '/bridge/chunks/dispatch', env.srv.execSecret, {
      contract: {
        chunks: [
          chunk('a', 'src/shared.mjs', { prompt: 'write a' }),
          chunk('b', 'src/shared.mjs', { prompt: 'write b' }),
        ],
      },
    });
    assert.equal(conflict.status, 400);
    assert.equal(conflict.json.ok, false);
    assert.ok(
      Array.isArray(conflict.json.errors) &&
        conflict.json.errors.some((err) => err.code === 'FILE_OVERLAP'),
      '必须返回 FILE_OVERLAP 错误',
    );
    assert.deepEqual(conflict.json.dispatched, []);
    assert.deepEqual(conflict.json.targets, []);
    assert.equal(env.host.calls.create.length, 0, '契约冲突不得建会话');
    assert.equal(env.host.calls.prompt.length, 0);

    // Wave 0 有一块缺 prompt
    const missing = await postJson(env.base, '/bridge/chunks/dispatch', env.srv.execSecret, {
      contract: {
        chunks: [
          chunk('a', 'a.mjs', { prompt: 'do a' }),
          { chunkId: 'b', ownedFiles: ['b.mjs'], verifyCmd: 'node --check b.mjs' },
        ],
      },
    });
    assert.equal(missing.status, 400);
    assert.equal(missing.json.ok, false);
    assert.equal(missing.json.code, 'CHUNK_PROMPT_REQUIRED');
    assert.deepEqual(missing.json.missingChunkIds, ['b']);
    assert.deepEqual(missing.json.dispatched, []);
    assert.deepEqual(missing.json.targets, []);
    assert.equal(env.host.calls.create.length, 0, '缺 prompt 不得建会话');
    assert.equal(env.host.calls.prompt.length, 0);
    assert.equal(env.host.calls.rename.length, 0);
  } finally {
    await env.close();
  }
});

/* ------------------------------------------------------------------ *
 * 3. Wave 0 并发派发：成功返回 targets[]，后续波次留在 remainingWaves
 * ------------------------------------------------------------------ */
test('t37-3 Wave 0 并发派发：返回 targets[] 且后续波次不提前创建', async () => {
  const env = await startServer();
  try {
    const workspace = path.join(env.tmpDir, 'workspace');
    fs.mkdirSync(workspace, { recursive: true });
    const contract = {
      chunks: [
        chunk('a', 'a.mjs', { prompt: 'prompt-a', cwd: workspace }),
        chunk('b', 'b.mjs', { prompt: 'prompt-b', cwd: workspace }),
        chunk('c', 'c.mjs', { prompt: 'prompt-c', cwd: workspace }),
        chunk('d', 'd.mjs', { prompt: 'prompt-d', cwd: workspace, dependsOn: ['a'] }),
      ],
    };
    const res = await postJson(env.base, '/bridge/chunks/dispatch', env.srv.execSecret, {
      contract,
      maxConcurrency: 3,
      cwd: workspace,
      title: 't37-dispatch',
      permissionMode: 'workspace-write',
      approvalPolicy: 'ask',
    });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.ok, true);
    assert.deepEqual(res.json.waves, [['a', 'b', 'c'], ['d']]);
    assert.deepEqual(res.json.layers, [['a', 'b', 'c'], ['d']]);
    assert.equal(res.json.dispatchedWave, 0);
    assert.deepEqual(res.json.remainingWaves, [['d']]);
    assert.equal(res.json.targets.length, 3, '只有 Wave 0 三块被派发');
    assert.deepEqual(
      res.json.targets.map((target) => target.chunkId),
      ['a', 'b', 'c'],
      'targets 顺序与 Wave 0 一致',
    );
    for (const target of res.json.targets) {
      assert.ok(target.sessionId && env.host.sessions.has(target.sessionId));
    }
    const ids = new Set(res.json.targets.map((target) => target.sessionId));
    assert.equal(ids.size, 3, '三块必须各自新建独立会话');
    assert.equal(env.host.calls.create.length, 3, '后续波次 d 不得提前创建');
    assert.equal(env.host.calls.prompt.length, 3);
    assert.ok(env.host.maxConcurrentCreates >= 2, `Wave 0 应并发创建，实际峰值 ${env.host.maxConcurrentCreates}`);
    assert.deepEqual(
      env.host.calls.prompt.map((call) => call.content?.[0]?.text).sort(),
      ['prompt-a', 'prompt-b', 'prompt-c'],
    );
    for (const request of env.host.calls.create) {
      assert.equal(path.resolve(request.cwd), path.resolve(workspace));
    }
    assert.equal(res.json.dispatched.length, 3);
    assert.ok(res.json.dispatched.every((item) => item.ok === true));
  } finally {
    await env.close();
  }
});

/* ------------------------------------------------------------------ *
 * 3b. 任一 chunk 越界：整波 403 且零创建零派发
 * ------------------------------------------------------------------ */
test('t37-3b 任一 chunk 越界时整波返回 403 且零创建零派发', async () => {
  const env = await startServer();
  try {
    const workspace = env.workspace;
    const outside = path.join(env.tmpDir, 'outside');
    fs.mkdirSync(outside, { recursive: true });
    const contract = {
      chunks: [
        chunk('a', 'a.mjs', { prompt: 'prompt-a', cwd: workspace }),
        chunk('b', 'b.mjs', { prompt: 'prompt-b', cwd: outside }),
        chunk('c', 'c.mjs', { prompt: 'prompt-c', cwd: workspace }),
      ],
    };
    const res = await postJson(env.base, '/bridge/chunks/dispatch', env.srv.execSecret, {
      contract,
      maxConcurrency: 3,
      cwd: workspace,
      title: 't37-out-of-bounds',
      permissionMode: 'workspace-write',
      approvalPolicy: 'ask',
    });
    assert.equal(res.status, 403);
    assert.equal(res.json.ok, false);
    assert.equal(res.json.code, 'PATH_OUTSIDE_WORKSPACE');
    assert.equal(res.json.deniedChunkId, 'b');
    assert.deepEqual(res.json.dispatched, []);
    assert.deepEqual(res.json.targets, []);
    assert.equal(env.host.calls.create.length, 0, '越界时不得创建任何会话');
    assert.equal(env.host.calls.prompt.length, 0, '越界时不得派发任何 prompt');
    assert.equal(env.host.calls.rename.length, 0);
  } finally {
    await env.close();
  }
});

/* ------------------------------------------------------------------ *
 * 4. 双端 sparse-response 瘦身规则
 * ------------------------------------------------------------------ */
test('t37-4 双端 sparse-response：正常等满/批量折叠/liveTextPreview 去重', () => {
  for (const [label, compactResponse] of [
    ['dsh', compactResponseDsh],
    ['agy', compactResponseAgy],
  ]) {
    // (a) 正常等满不保留预算字段；clamped / 异常超时保留
    const normal = compactResponse({
      ok: true,
      timedOut: true,
      isNormalTimeout: true,
      requestedWaitMs: 1000,
      effectiveWaitMs: 1000,
      timeoutMs: 1000,
      elapsedMs: 1000,
      wakeReason: 'deadline',
    });
    for (const key of ['requestedWaitMs', 'effectiveWaitMs', 'timeoutMs', 'elapsedMs', 'wakeReason']) {
      assert.equal(normal[key], undefined, `${label}: 正常等满应省略 ${key}`);
    }
    assert.equal(normal.timedOut, true, `${label}: timedOut=true 必须保留`);

    const clamped = compactResponse({
      ok: true,
      clamped: true,
      requestedWaitMs: 900,
      timeoutMs: 500,
    });
    assert.equal(clamped.requestedWaitMs, 900, `${label}: clamped 保留预算字段`);
    assert.equal(clamped.timeoutMs, 500);

    const abnormal = compactResponse({
      ok: true,
      timedOut: true,
      isNormalTimeout: false,
      timeoutMs: 500,
    });
    assert.equal(abnormal.timeoutMs, 500, `${label}: 异常超时保留预算字段`);

    // (b) 批量 results 存在时折叠 targetCursors / observability；单路保留
    const batch = compactResponse({
      ok: true,
      results: [{ sessionId: 's1', running: false }],
      targetCursors: [{ sessionId: 's1' }],
      observability: { waitId: 'w-1' },
    });
    assert.equal('targetCursors' in batch, false, `${label}: 批量应折叠 targetCursors`);
    assert.equal('observability' in batch, false, `${label}: 批量应折叠 observability`);
    assert.equal(batch.results.length, 1);

    const single = compactResponse({
      ok: true,
      targetCursors: [{ sessionId: 's1' }],
      observability: { waitId: 'w-1' },
    });
    assert.ok(Array.isArray(single.targetCursors), `${label}: 非批量保留 targetCursors`);
    assert.equal(single.observability.waitId, 'w-1', `${label}: 非批量保留 observability`);

    // (c) liveTextPreview 与 messages[].text 重复时省略
    const duplicated = compactResponse({
      ok: true,
      liveTextPreview: 'hello world',
      messages: [{ role: 'assistant', text: 'prefix hello world suffix' }],
    });
    assert.equal('liveTextPreview' in duplicated, false, `${label}: 重复预览应省略`);
    const exact = compactResponse({
      ok: true,
      liveTextPreview: '  hello  ',
      messages: [{ role: 'assistant', text: 'hello' }],
    });
    assert.equal('liveTextPreview' in exact, false, `${label}: trim 后相等应省略`);

    const distinct = compactResponse({
      ok: true,
      liveTextPreview: 'other',
      messages: [{ role: 'assistant', text: 'hello' }],
    });
    assert.equal(distinct.liveTextPreview, 'other', `${label}: 不重复必须保留`);
    const noMessages = compactResponse({ ok: true, liveTextPreview: 'hello', messages: [] });
    assert.equal(noMessages.liveTextPreview, 'hello', `${label}: 无消息必须保留`);

    // (d) verbose 原样返回（含全部新规则字段）
    const verbosePayload = {
      ok: true,
      timedOut: true,
      isNormalTimeout: true,
      requestedWaitMs: 1000,
      results: [{ sessionId: 's1' }],
      targetCursors: [{ sessionId: 's1' }],
      observability: { waitId: 'w-1' },
      liveTextPreview: 'hello',
      messages: [{ role: 'assistant', text: 'hello' }],
    };
    const verbose = compactResponse(verbosePayload, { verbose: true });
    assert.equal(verbose, verbosePayload, `${label}: verbose 必须原引用返回`);
    assert.equal(verbose.requestedWaitMs, 1000);
    assert.ok(Array.isArray(verbose.targetCursors));
    assert.equal(verbose.observability.waitId, 'w-1');
    assert.equal(verbose.liveTextPreview, 'hello');
  }
});
