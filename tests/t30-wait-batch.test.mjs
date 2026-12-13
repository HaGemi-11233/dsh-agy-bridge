import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BridgeStore } from '../dsh-plugin/lib/bridge-store.mjs';
import { startBridgeServer } from '../dsh-plugin/lib/bridge-server.mjs';
import { RunStore } from '../dsh-plugin/lib/run-store.mjs';

// T30：P1-A —— 有界并发批量 dsh_wait（首版仅 mode="all"）。
//
// 纪律：整份文件是**纯 mock**，绝不 import 或调用 child_process / spawn / execFile。
// 会话状态完全由 mock sessionController.list() 的 running 字段驱动，事件流由 mock
// sessionQuery.readSession() 提供；不触碰任何真实进程或 DSH 宿主。

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 极简 mock 宿主：running 与「到点才出现的回复」都由时间驱动。
 * - `stopAtMs`：到点后 running 变 false（回合结束）
 * - `replyAtMs`：到点后事件流里才出现该 assistant 回复（模拟「回复晚到」）
 */
function makeHost(specs = {}) {
  const sessions = new Map();
  for (const [sessionId, spec] of Object.entries(specs)) {
    sessions.set(sessionId, {
      sessionId,
      running: spec.running === true,
      stopAtMs: Number.isFinite(spec.stopAtMs) ? spec.stopAtMs : null,
      replyAtMs: Number.isFinite(spec.replyAtMs) ? spec.replyAtMs : null,
      replyText: typeof spec.replyText === 'string' ? spec.replyText : '',
      replySeq: Number.isFinite(spec.replySeq) ? spec.replySeq : 0,
      baseEvents: Array.isArray(spec.events) ? spec.events.map((e) => ({ ...e })) : [],
    });
  }
  const reads = { total: 0, bySession: {} };
  const t0 = Date.now();
  const elapsed = () => Date.now() - t0;

  const snapshotOf = (sessionId) => {
    const s = sessions.get(sessionId);
    if (!s) return { running: false, events: [] };
    const stopped = s.running && s.stopAtMs !== null && elapsed() >= s.stopAtMs;
    const events = s.baseEvents.slice();
    if (s.replyAtMs !== null && elapsed() >= s.replyAtMs && s.replyText) {
      events.push({
        seq: s.replySeq,
        type: 'assistant/message',
        data: { message: { content: [{ type: 'text', text: s.replyText }] } },
        time: elapsed(),
      });
    }
    return { running: s.running && !stopped, events };
  };

  const sessionController = {
    async list() {
      return {
        items: [...sessions.keys()].map((sessionId) => ({
          sessionId,
          running: snapshotOf(sessionId).running,
          origin: 'user',
        })),
      };
    },
    async prompt() {
      return { ok: true };
    },
  };

  const sessionQuery = {
    async readSession(sessionId) {
      reads.total += 1;
      reads.bySession[sessionId] = (reads.bySession[sessionId] || 0) + 1;
      return { events: snapshotOf(sessionId).events };
    },
  };

  return {
    ctx: { sessionController, sessionQuery },
    sessions,
    reads,
    /** 原始 running 意图（不经时间逻辑）：用于证明「后台 worker 未被取消」。 */
    isRunningRaw: (sessionId) => sessions.get(sessionId)?.running === true,
  };
}

async function withServer({ ctx, config = {}, store = null }, fn) {
  const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-t30-'));
  const bridgeStore = store || new BridgeStore();
  const srv = await startBridgeServer(ctx, bridgeStore, {
    host: '127.0.0.1',
    port: 0,
    discoveryFile: join(tmpDir, 'bridge.json'),
    runsDir: tmpDir,
    ...config,
  });
  const base = `http://127.0.0.1:${srv.port}`;
  const headers = { 'x-bridge-secret': srv.secret, 'content-type': 'application/json' };
  try {
    await fn({ srv, store: bridgeStore, base, headers, tmpDir });
  } finally {
    srv.server.closeAllConnections?.();
    await srv.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function postJson(base, headers, path, body) {
  const res = await fetch(`${base}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

/** 毫秒级单测口径：把轮询间隔与 stall 下限全部调到 10ms 量级。 */
const FAST_CONFIG = { minStallTimeoutMs: 20, waitPollMs: 10, stallSeqPollMs: 10 };

// ── 1. 三路不同完成时间：按输入顺序返回，总耗时受统一 deadline 约束 ────────────
test('批量 all：三路 100ms/250ms/永不完成，按输入顺序返回且总耗时受共享 deadline 约束', async () => {
  const runsDir = mkdtempSync(join(tmpdir(), 'dsh-t30-runs-'));
  const host = makeHost({
    's-fast': { running: true, stopAtMs: 100, replyAtMs: 100, replyText: 'reply-A', replySeq: 2 },
    's-slow': { running: true, stopAtMs: 250, replyAtMs: 250, replyText: 'reply-B', replySeq: 3 },
    's-quiet': { running: true },
  });

  await withServer({ ctx: host.ctx, config: { ...FAST_CONFIG, runsDir } }, async ({ base, headers }) => {
    const startedAt = Date.now();
    const { status, json } = await postJson(base, headers, '/bridge/wait-batch', {
      runId: 'run_t30_batch',
      mode: 'all',
      timeoutSec: 0.4,
      // 关掉 stall 早退：本用例只考察「共享 deadline」，不希望 90s 默认值干扰。
      stallTimeoutSec: 0,
      maxConcurrency: 3,
      targets: [
        { chunkId: 'W2-A', sessionId: 's-fast', sinceSeq: 0 },
        { chunkId: 'W2-B', sessionId: 's-slow', sinceSeq: 0 },
        { chunkId: 'W2-C', sessionId: 's-quiet', sinceSeq: 0 },
      ],
    });
    const elapsedMs = Date.now() - startedAt;

    assert.equal(status, 200);
    assert.equal(json.ok, true);
    assert.equal(json.mode, 'all');
    assert.equal(json.total, 3);

    // 顺序必须严格等于 targets 原始输入顺序，而不是「谁先完成谁在前」。
    assert.deepEqual(
      json.results.map((r) => r.chunkId),
      ['W2-A', 'W2-B', 'W2-C'],
    );
    assert.deepEqual(
      json.results.map((r) => r.sessionId),
      ['s-fast', 's-slow', 's-quiet'],
    );

    // 逐路结构契约。
    for (const item of json.results) {
      assert.equal(typeof item.ok, 'boolean');
      assert.equal(typeof item.status, 'string');
      assert.equal(typeof item.hasTargetReply, 'boolean');
      assert.equal(typeof item.elapsedSec, 'number');
      assert.ok(Array.isArray(item.messages));
      assert.ok('sinceSeqUsed' in item, 'must expose sinceSeqUsed');
      assert.ok('nextSeq' in item, 'must expose nextSeq');
    }

    assert.equal(json.results[0].ok, true);
    assert.equal(json.results[0].status, 'completed');
    assert.equal(json.results[0].hasTargetReply, true);
    assert.match(json.results[0].messages[0].text, /reply-A/);
    assert.equal(json.results[0].sinceSeqUsed, 0);
    assert.equal(json.results[0].nextSeq, 2);

    assert.equal(json.results[1].ok, true);
    assert.equal(json.results[1].hasTargetReply, true);
    assert.match(json.results[1].messages[0].text, /reply-B/);
    assert.equal(json.results[1].nextSeq, 3);

    // 第三路永不完成：只能是 still_running / timeout / aborted，绝不许标成完成。
    assert.equal(json.results[2].ok, true);
    assert.ok(
      ['still_running', 'timeout', 'aborted'].includes(json.results[2].status),
      `quiet 路状态应如实反映未完成，实际 ${json.results[2].status}`,
    );
    assert.equal(json.results[2].hasTargetReply, false);

    // 顶层 summary。
    assert.equal(json.summary.total, 3);
    assert.equal(json.summary.replyReceived, 2);
    assert.equal(json.summary.failed, 0);
    assert.equal(
      json.summary.replyReceived + json.summary.stillRunning + json.summary.stalled + json.summary.timeout +
        json.summary.failed + json.summary.stoppedNoReply,
      3,
    );

    // 共享 deadline：400ms 预算下必须 ≈400ms 收口；若退化成串行叠加（100+250+400）会 >700ms。
    assert.equal(json._timing.deadlineMs, 400);
    assert.ok(elapsedMs < 650, `总耗时应受统一 deadline 约束，实际 ${elapsedMs}ms`);
    assert.ok(elapsedMs >= 300, `应等满共享 deadline 才收口，实际 ${elapsedMs}ms`);

    // runId 回写：收到回复的分块前移游标并标 reply_received；未完成的分块保持 running。
    const runStore = new RunStore({ runsDir });
    const chunkA = runStore.getChunk('run_t30_batch', 'W2-A');
    const chunkB = runStore.getChunk('run_t30_batch', 'W2-B');
    const chunkC = runStore.getChunk('run_t30_batch', 'W2-C');
    assert.ok(chunkA, 'W2-A 应已持久化');
    assert.equal(chunkA.workerState, 'reply_received');
    assert.ok(chunkA.lastCollectedSeq >= 2, `W2-A 游标应前移，实际 ${chunkA.lastCollectedSeq}`);
    assert.equal(chunkB.workerState, 'reply_received');
    assert.ok(chunkC.lastCollectedSeq === 0, '未完成分块不得前移游标');
    assert.notEqual(chunkC.workerState, 'reply_received');
  });
  rmSync(runsDir, { recursive: true, force: true });
});

// ── 2. 一路 reject、一路快速完成、一路无回复：其余路结果完整保留 ──────────────
test('批量 all：单路异常不击穿整批，其余路结果完整保留且无未捕获异常', async () => {
  const host = makeHost({
    's-fast': { running: true, stopAtMs: 60, replyAtMs: 60, replyText: 'kept', replySeq: 7 },
    's-quiet': { running: true },
  });

  // 定向注入：只有这一路的会话解析会抛错，用来模拟「一路 reject」。
  const store = new BridgeStore();
  const originalResolve = store.resolveTargetSessionId.bind(store);
  store.resolveTargetSessionId = (args = {}) => {
    if (args?.sessionId === 's-reject') throw new Error('boom: target rejected');
    return originalResolve(args);
  };

  const unhandled = [];
  const onUnhandled = (err) => unhandled.push(err);
  process.on('unhandledRejection', onUnhandled);

  try {
    await withServer({ ctx: host.ctx, config: FAST_CONFIG, store }, async ({ base, headers }) => {
      const { status, json } = await postJson(base, headers, '/bridge/wait-batch', {
        mode: 'all',
        timeoutSec: 0.3,
        stallTimeoutSec: 0,
        maxConcurrency: 3,
        targets: [
          { chunkId: 'R1', sessionId: 's-reject' },
          { chunkId: 'R2', sessionId: 's-fast', sinceSeq: 0 },
          { chunkId: 'R3', sessionId: 's-quiet', sinceSeq: 0 },
        ],
      });

      // 整批仍是 200：单路失败是「数据」而不是「请求失败」。
      assert.equal(status, 200);
      assert.equal(json.ok, true);
      assert.equal(json.results.length, 3);

      assert.equal(json.results[0].ok, false);
      assert.match(String(json.results[0].error || ''), /boom|reject/i);
      assert.equal(json.results[0].hasTargetReply, false);

      // 快速完成的那一路结果必须完整保留（消息正文、游标、seq 都在）。
      assert.equal(json.results[1].ok, true);
      assert.equal(json.results[1].hasTargetReply, true);
      assert.match(json.results[1].messages[0].text, /kept/);
      assert.equal(json.results[1].nextSeq, 7);

      // 无回复的那一路照常收口成「未完成」，不因别路失败而丢失。
      assert.equal(json.results[2].ok, true);
      assert.equal(json.results[2].hasTargetReply, false);

      assert.equal(json.summary.failed, 1);
      assert.equal(json.summary.replyReceived, 1);
    });
    // 让可能的野 promise 落定后再判定。
    await sleep(50);
    assert.deepEqual(unhandled, [], '批量等待不得产生未捕获的 promise 异常');
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
  }
});

// ── 3. 客户端提前断开：服务端定时器/监听归零，后台 worker 仍在运行 ─────────────
test('批量 all：客户端断开后清理订阅与定时器（无泄漏），不取消后台 worker', async () => {
  const host = makeHost({
    's-one': { running: true },
    's-two': { running: true },
  });
  const store = new BridgeStore();

  await withServer({ ctx: host.ctx, config: FAST_CONFIG, store }, async ({ base, headers }) => {
    const ac = new AbortController();
    const pending = fetch(`${base}/bridge/wait-batch`, {
      method: 'POST',
      headers,
      signal: ac.signal,
      body: JSON.stringify({
        mode: 'all',
        timeoutSec: 30, // 长预算：证明清理来自「断开」而不是自然超时
        stallTimeoutSec: 0,
        maxConcurrency: 2,
        targets: [
          { chunkId: 'D1', sessionId: 's-one', sinceSeq: 0 },
          { chunkId: 'D2', sessionId: 's-two', sinceSeq: 0 },
        ],
      }),
    }).catch(() => null);

    // 等两路都订阅上（每路挂一个 store 监听）。
    await sleep(150);
    const peakListeners = store.sessionListeners.size;
    const readsBeforeAbort = host.reads.total;
    assert.equal(peakListeners, 2, `两路等待应各挂一个监听，实际 ${peakListeners}`);
    assert.ok(readsBeforeAbort > 0, '等待期间应发生过轮询读取');

    ac.abort();
    await pending;

    // 给服务端一点时间走完 abort → finish → 退订/清定时器。
    await sleep(200);
    assert.equal(store.sessionListeners.size, 0, '断开后事件监听必须归零');

    const readsAfterSettle = host.reads.total;
    await sleep(200);
    assert.equal(
      host.reads.total,
      readsAfterSettle,
      '断开后不得再有轮询读取（说明 poll/seq 定时器已清理，无泄漏）',
    );

    // 关键：桥上只清理订阅，**绝不取消后台 worker**。
    assert.equal(host.isRunningRaw('s-one'), true);
    assert.equal(host.isRunningRaw('s-two'), true);
  });
});

// ── 4. timeoutSec=0：立即返回当前快照，不落回 240s ────────────────────────────
test('单路 timeoutSec=0：立即返回当前快照（<200ms），不静默回落 240s', async () => {
  const host = makeHost({
    // 已有增量：快照应如实报 still_running 且带回消息。
    's-done': {
      running: true,
      events: [
        { seq: 1, type: 'user/message', data: { content: [{ type: 'text', text: 'q' }] }, time: 1 },
        {
          seq: 2,
          type: 'assistant/message',
          data: { message: { content: [{ type: 'text', text: 'snapshot reply' }] } },
          time: 2,
        },
      ],
    },
    // 无新增量且仍在跑：快照应如实报 still_running。
    's-wide': {
      running: true,
      events: [
        { seq: 2, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'old' }] } }, time: 2 },
      ],
    },
  });

  await withServer({ ctx: host.ctx, config: FAST_CONFIG }, async ({ base, headers }) => {
    const firstStarted = Date.now();
    const first = await postJson(base, headers, '/bridge/wait-turn', {
      sessionId: 's-done',
      sinceSeq: 0,
      timeoutSec: 0,
    });
    const firstElapsed = Date.now() - firstStarted;

    assert.equal(first.status, 200);
    assert.equal(first.json.ok, true);
    assert.equal(first.json.snapshotOnly, true);
    assert.equal(first.json.status, 'still_running');
    assert.equal(first.json.running, true, 'snapshot completion does not imply turn end');
    assert.equal(first.json.messages.length, 1);
    assert.match(first.json.messages[0].text, /snapshot reply/);
    assert.ok(firstElapsed < 200, `timeoutSec=0 必须立即返回，实际 ${firstElapsed}ms`);

    const secondStarted = Date.now();
    const second = await postJson(base, headers, '/bridge/wait-turn', {
      sessionId: 's-wide',
      sinceSeq: 5,
      timeoutSec: 0,
    });
    const secondElapsed = Date.now() - secondStarted;

    assert.equal(second.status, 200);
    assert.equal(second.json.snapshotOnly, true);
    assert.equal(second.json.messages.length, 0);
    assert.equal(second.json.status, 'still_running');
    assert.equal(second.json.sessionRunning, true);
    assert.ok(secondElapsed < 200, `timeoutSec=0 必须立即返回，实际 ${secondElapsed}ms`);
  });
});

// ── 5. 边界校验：首版只支持 all，且有界并发上限 ───────────────────────────────
test('批量接口边界：mode="any" 与超限 targets 明确返回 400', async () => {
  const host = makeHost({ 's-1': { running: true } });

  await withServer({ ctx: host.ctx, config: FAST_CONFIG }, async ({ base, headers }) => {
    const anyMode = await postJson(base, headers, '/bridge/wait-batch', {
      mode: 'any',
      targets: [{ sessionId: 's-1' }],
    });
    assert.equal(anyMode.status, 400);
    assert.equal(anyMode.json.ok, false);
    assert.match(String(anyMode.json.error || ''), /all/);

    const nineTargets = await postJson(base, headers, '/bridge/wait-batch', {
      mode: 'all',
      targets: Array.from({ length: 9 }, (_, i) => ({ sessionId: 's-1', chunkId: `C${i}` })),
    });
    assert.equal(nineTargets.status, 400);
    assert.equal(nineTargets.json.ok, false);
    assert.match(String(nineTargets.json.error || ''), /too many targets/);

    const noTargets = await postJson(base, headers, '/bridge/wait-batch', { mode: 'all', targets: [] });
    assert.equal(noTargets.status, 400);
    assert.equal(noTargets.json.ok, false);
  });
});

test('stream metadata survives context and batch snapshots without advancing seq', async () => {
  const {createProgressSink} = await import('../dsh-plugin/lib/host-progress.mjs');
  const host = makeHost({live:{running:true}});
  await withServer({ctx:host.ctx,config:FAST_CONFIG},async ({store,base,headers})=>{
    store.noteSessionActivity('live',true);
    const sink = createProgressSink(store);
    const agent = {session:{id:'live'}};
    const frame = {type:'chunk',revision:1,chunk:{type:'tool-call-delta',name:'write',argumentsDelta:'private'}};
    sink.stream({agent,frame});
    sink.stream({agent,frame});
    const context = await (await fetch(base+'/bridge/context?sessionId=live',{headers})).json();
    assert.equal(context.streamedChars,7);
    assert.equal(context.phase,'streaming_tool_call');
    const {json} = await postJson(base,headers,'/bridge/wait-batch',{targets:[{sessionId:'live'}],timeoutSec:0});
    assert.equal(json.results[0].streamedChars,7);
    assert.equal(json.results[0].running,true);
    assert.equal(json.results[0].timedOut,true);
    assert.doesNotMatch(JSON.stringify([context,json]),/private/);
    sink.stream({agent,frame:{type:'chunk',revision:2,chunk:{type:'text-delta',text:'visible'}}});
    const target = {sessionId:'live',sinceSeq:0};
    const single = await postJson(base,headers,'/bridge/wait-turn',{...target,timeoutSec:0});
    const batch = await postJson(base,headers,'/bridge/wait-batch',{targets:[target],timeoutSec:0});
    const next = await (await fetch(base+'/bridge/context?sessionId=live',{headers})).json();
    for (const result of [next,single.json,batch.json.results[0]]) {
      assert.equal(result.liveTextPreview,'visible');
      assert.equal(result.lastSeq,0);
    }
  });
});

test('intermediate snapshot never consumes final reply or advances disk cursor', async () => {
  const host=makeHost({worker:{running:true,replyAtMs:0,replySeq:3,replyText:'draft'}});
  await withServer({ctx:host.ctx},async ({base,headers,tmpDir})=>{
    const wait=async ()=> (await postJson(base,headers,'/bridge/wait-batch',{
      runId:'review',timeoutSec:0,targets:[{sessionId:'worker',chunkId:'A',sinceSeq:0}]})).json;
    const read=()=>new RunStore({runsDir:tmpDir}).getChunk('review','A');
    for(let i=0;i<2;i++){
      const snap=await wait();
      assert.equal(snap.summary.stillRunning,1);
      assert.equal(snap.summary.replyReceived,0);
      assert.equal(read().workerState,'running');
      assert.equal(read().lastCollectedSeq,0);
    }
    Object.assign(host.sessions.get('worker'),{running:false,replySeq:4,replyText:'final'});
    assert.equal((await wait()).summary.replyReceived,1);
    assert.equal(read().workerState,'reply_received');
    assert.equal(read().lastCollectedSeq,4);
  });
});

// ── 7. waitMode:'turn_end' 批量透传：增长续等、冻结必 stall、结果回显 ──────────
test("批量 waitMode:'turn_end'：进度增长的路继续等，冻结的路判 stalled", async () => {
  const host = makeHost({
    's-live': { running: true },
    's-frozen': { running: true },
  });

  await withServer({ ctx: host.ctx, config: FAST_CONFIG }, async ({ base, headers, store }) => {
    store.noteSessionActivity('s-live', true);
    store.noteSessionActivity('s-frozen', true);
    // 只有 s-live 持续推进：s-frozen 的进度签名必须保持冻结。
    const kick = setInterval(() => {
      store.noteProgress('s-live', 'streaming_text', null, 4);
    }, 25);

    try {
      const { status, json } = await postJson(base, headers, '/bridge/wait-batch', {
        mode: 'all',
        timeoutSec: 0.5,
        stallTimeoutSec: 0.15,
        waitMode: 'turn_end',
        maxConcurrency: 2,
        targets: [
          { chunkId: 'T-LIVE', sessionId: 's-live', sinceSeq: 0 },
          { chunkId: 'T-FROZEN', sessionId: 's-frozen', sinceSeq: 0 },
        ],
      });

      assert.equal(status, 200);
      assert.equal(json.ok, true);
      assert.equal(json.waitMode, 'turn_end', '批量信封必须回显 waitMode');
      assert.equal(json.results.length, 2);

      const [live, frozen] = json.results;
      assert.equal(live.chunkId, 'T-LIVE');
      assert.equal(live.waitMode, 'turn_end', '每路结果必须回显生效的 waitMode');
      assert.notEqual(live.status, 'stalled', '进度仍在增长的路不得判卡死');
      assert.ok(
        ['still_running', 'timeout', 'aborted'].includes(live.status),
        `增长路应如实在硬 deadline 收口，实际 ${live.status}`,
      );
      assert.equal(live.sessionRunning, true);
      assert.equal(typeof live.streamedChars, 'number', '未就绪结果必须带 progress 快照');

      assert.equal(frozen.chunkId, 'T-FROZEN');
      assert.equal(frozen.waitMode, 'turn_end');
      assert.equal(frozen.status, 'stalled', '签名冻结的路必须判 stalled');
      assert.equal(frozen.stalled, true);
      assert.equal(frozen.sessionRunning, true);

      assert.equal(json.summary.total, 2);
      assert.equal(json.summary.stalled, 1);
    } finally {
      clearInterval(kick);
    }
  });
});

// ── 8. compactUnsettled 批量透传：默认 true，target 级 false 可覆盖 ───────────
test('批量 compactUnsettled：默认与 target 级覆盖都不破坏等待结果结构', async () => {
  const host = makeHost({
    's-a': { running: true },
    's-b': { running: true },
  });

  await withServer({ ctx: host.ctx, config: FAST_CONFIG }, async ({ base, headers }) => {
    const { status, json } = await postJson(base, headers, '/bridge/wait-batch', {
      mode: 'all',
      timeoutSec: 0,
      stallTimeoutSec: 0,
      maxConcurrency: 2,
      targets: [
        { chunkId: 'C-DEFAULT', sessionId: 's-a', sinceSeq: 0 },
        { chunkId: 'C-FULL', sessionId: 's-b', sinceSeq: 0, compactUnsettled: false },
      ],
    });

    assert.equal(status, 200);
    assert.equal(json.ok, true);
    for (const item of json.results) {
      assert.equal(item.ok, true);
      assert.equal(typeof item.status, 'string');
      assert.ok(Array.isArray(item.messages));
      assert.equal(typeof item.hasTargetReply, 'boolean');
      assert.equal(item.hasTargetReply, false);
      // 批量结果永远保留 progress 快照，与单路一致。
      assert.equal(typeof item.streamedChars, 'number');
      assert.equal(typeof item.phase, 'string');
    }
    assert.equal(json.waitMode, undefined, 'legacy 批量不得新增 waitMode 字段');
  });
});
