import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BridgeStore } from '../dsh-plugin/lib/bridge-store.mjs';
import { startBridgeServer } from '../dsh-plugin/lib/bridge-server.mjs';

// T27：批次 C Stage 2 —— 硬中断（dsh_cancel_turn / dsh_send_message interrupt）
// 与 dsh_wait 卡死早退（stall early-exit）。
//
// 纪律：本文件是**纯 mock**，绝不 import 或调用 child_process / spawn / execFile。
// 会话状态由 mock sessionController.list() 的 running 字段驱动，事件流由
// mock sessionQuery.readSession() 提供；不触碰任何真实进程或 DSH 宿主。

const SESSION_ID = 's1';

/** 极简 mock 宿主：running 是唯一真值源，calls 记录 prompt/cancel 实参。 */
function makeHost({ running = false, events = [], cancel = null } = {}) {
  const state = { running, events };
  const calls = { prompt: [], cancel: [] };

  const sessionController = {
    async list() {
      return { items: [{ sessionId: SESSION_ID, running: state.running, origin: 'user' }] };
    },
    async prompt(request) {
      calls.prompt.push(request);
      return { ok: true };
    },
  };

  // cancel 由各用例决定：同步函数（模拟宿主真实签名）、异步函数、或干脆不挂。
  if (cancel) {
    sessionController.cancel = (payload) => {
      calls.cancel.push(payload);
      return cancel(payload, state);
    };
  }

  const sessionQuery = {
    async readSession() {
      return { events: state.events.slice() };
    },
  };

  return { ctx: { sessionController, sessionQuery }, state, calls };
}

async function withServer({ ctx, config = {} }, fn) {
  const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-t27-'));
  const store = new BridgeStore();
  const srv = await startBridgeServer(ctx, store, {
    host: '127.0.0.1',
    port: 0,
    discoveryFile: join(tmpDir, 'bridge.json'),
    ...config,
  });
  const base = `http://127.0.0.1:${srv.port}`;
  const headers = { 'x-bridge-secret': srv.secret, 'content-type': 'application/json' };
  try {
    await fn({ srv, store, base, headers });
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

/** 毫秒级单测口径：把 stall 下限与各轮询间隔全部调到毫秒量级。 */
const FAST_CONFIG = { minStallTimeoutMs: 50, waitPollMs: 20, stallSeqPollMs: 20 };

// ── 1. 卡死早退：running 但长时间无活动 → status 'stalled' ────────────────────
test('dsh_wait 卡死早退：running 且无活动时返回 stalled', async () => {
  const host = makeHost({
    running: true,
    events: [
      { seq: 4, type: 'user/message', data: { content: [{ type: 'text', text: 'inflight question' }] }, time: 1 },
      { seq: 5, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'stuck' }] } }, time: 2 },
    ],
  });

  await withServer({ ctx: host.ctx, config: FAST_CONFIG }, async ({ base, headers }) => {
    const startedAt = Date.now();
    const { status, json } = await postJson(base, headers, '/bridge/wait-turn', {
      sessionId: SESSION_ID,
      sinceSeq: 5,
      timeoutSec: 30,
      stallTimeoutSec: 0.1,
    });
    const elapsedMs = Date.now() - startedAt;

    assert.equal(status, 200);
    assert.equal(json.ok, true);
    assert.equal(json.status, 'stalled');
    assert.equal(json.stalled, true);
    assert.equal(json.sessionId, SESSION_ID);
    assert.equal(json.sessionRunning, true);
    assert.equal(json.lastSeq, 5);
    assert.ok(json.stallTimeoutSec > 0, 'stallTimeoutSec 应回报生效值');
    assert.ok(Number(json.stalledForSec) >= 0.1, `stalledForSec 应 >= 0.1，实际 ${json.stalledForSec}`);
    // 必须远早于 timeoutSec=30 返回，否则「早退」没意义。
    assert.ok(elapsedMs < 5000, `应在超时前早退，实际耗时 ${elapsedMs}ms`);
  });
});

// ── 2. 活跃重置：中途有 noteSessionActivity → 不早退，最终 completed ───────────
test('dsh_wait 活跃重置：noteSessionActivity 刷新后不误判卡死，最终 completed', async () => {
  const host = makeHost({
    running: true,
    events: [
      { seq: 4, type: 'user/message', data: { content: [{ type: 'text', text: 'q' }] }, time: 1 },
      { seq: 5, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'part' }] } }, time: 2 },
    ],
  });

  await withServer({ ctx: host.ctx, config: FAST_CONFIG }, async ({ base, headers, store }) => {
    const waitPromise = postJson(base, headers, '/bridge/wait-turn', {
      sessionId: SESSION_ID,
      sinceSeq: 5,
      timeoutSec: 30,
      stallTimeoutSec: 0.2,
    });

    // 100ms：会话「有活动」，刷新 lastEventAt（双保险之一）。
    const t1 = setTimeout(() => store.noteSessionActivity(SESSION_ID, true), 100);
    // 250ms：回合结束 → 应走 completed，而不是 stalled。
    const t2 = setTimeout(() => {
      host.state.running = false;
      host.state.events = [
        ...host.state.events,
        { seq: 6, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'done' }] } }, time: 3 },
      ];
      store.noteSessionActivity(SESSION_ID, false);
    }, 250);

    try {
      const { json } = await waitPromise;
      assert.notEqual(json.status, 'stalled', '有活动时不得误判卡死');
      assert.equal(json.status, 'completed');
      assert.equal(json.sessionRunning, false);
      assert.equal(json.lastSeq, 6);
      assert.ok(json.messages.some((m) => m.text === 'done'));
    } finally {
      clearTimeout(t1);
      clearTimeout(t2);
    }
  });
});

// ── 3. stallTimeoutSec: 0 关闭早退 → 按普通 timeoutSec 返回 still_running ──────
test('dsh_wait stallTimeoutSec:0 禁用早退，超时返回 still_running', async () => {
  const host = makeHost({
    running: true,
    events: [{ seq: 1, type: 'user/message', data: { content: [{ type: 'text', text: 'q' }] }, time: 1 }],
  });

  await withServer({ ctx: host.ctx, config: FAST_CONFIG }, async ({ base, headers }) => {
    const { json } = await postJson(base, headers, '/bridge/wait-turn', {
      sessionId: SESSION_ID,
      sinceSeq: 1,
      timeoutSec: 1,
      stallTimeoutSec: 0,
    });

    assert.equal(json.ok, true);
    assert.equal(json.stalled, undefined, '禁用时不应带 stalled 标记');
    assert.equal(json.status, 'still_running');
    assert.equal(json.sessionRunning, true);
  });
});

// ── 4a. cancel-turn：running + 同步 cancel → 正常取消 ─────────────────────────
test('POST /bridge/cancel-turn 运行中：同步 sessionController.cancel 生效', async () => {
  const host = makeHost({
    running: true,
    cancel: (_payload, state) => {
      state.running = false; // 同步副作用：宿主 cancel 是同步方法
      return { accepted: true, requestId: 'req-1' };
    },
  });

  await withServer({ ctx: host.ctx, config: FAST_CONFIG }, async ({ base, headers }) => {
    const { status, json } = await postJson(base, headers, '/bridge/cancel-turn', {
      sessionId: SESSION_ID,
      reason: 'user_abort',
    });

    assert.equal(status, 200);
    assert.equal(json.ok, true);
    assert.equal(json.cancelled, true);
    assert.equal(json.sessionId, SESSION_ID);
    assert.equal(json.method, 'sessionController.cancel');
    assert.equal(json.wasRunning, true);
    assert.equal(json.stillRunning, false);
    assert.ok(json.receipt && json.receipt.accepted === true, '同步返回值应回传为 receipt');
    assert.equal(host.calls.cancel.length, 1);
    assert.equal(host.calls.cancel[0].sessionId, SESSION_ID);
    assert.equal(host.calls.cancel[0].reason, 'user_abort');
  });
});

// ── 4b. cancel-turn：idle → 幂等 alreadyIdle，不调用 cancel ───────────────────
test('POST /bridge/cancel-turn 已空闲：幂等返回 alreadyIdle', async () => {
  const host = makeHost({
    running: false,
    cancel: () => {
      throw new Error('idle 时不应调用 cancel');
    },
  });

  await withServer({ ctx: host.ctx, config: FAST_CONFIG }, async ({ base, headers }) => {
    const { status, json } = await postJson(base, headers, '/bridge/cancel-turn', { sessionId: SESSION_ID });

    assert.equal(status, 200);
    assert.equal(json.ok, true);
    assert.equal(json.cancelled, false);
    assert.equal(json.alreadyIdle, true);
    assert.equal(json.wasRunning, false);
    assert.equal(json.stillRunning, false);
    assert.equal(json.method, 'sessionController.cancel');
    assert.equal(host.calls.cancel.length, 0, '幂等路径不得触碰宿主 cancel');
  });
});

// ── 4c. cancel-turn：宿主无取消能力 → 501 CANCEL_UNSUPPORTED ──────────────────
test('POST /bridge/cancel-turn 无取消能力：501 CANCEL_UNSUPPORTED', async () => {
  const host = makeHost({ running: true }); // 不挂 cancel，也没有 agents

  await withServer({ ctx: host.ctx, config: FAST_CONFIG }, async ({ base, headers }) => {
    const { status, json } = await postJson(base, headers, '/bridge/cancel-turn', { sessionId: SESSION_ID });

    assert.equal(status, 501);
    assert.equal(json.ok, false);
    assert.equal(json.code, 'CANCEL_UNSUPPORTED');
    assert.equal(json.sessionId, SESSION_ID);
    assert.equal(json.wasRunning, true);
    assert.match(json.error, /does not expose/i);
  });
});

// ── 4d. cancel-turn：找不到会话 → 409 TARGET_REQUIRED ───────────────────────
test('POST /bridge/cancel-turn 无会话：409 TARGET_REQUIRED', async () => {
  const ctx = {
    sessionController: { async list() { return { items: [] }; } },
    sessionQuery: { async readSession() { return { events: [] }; } },
  };

  await withServer({ ctx, config: FAST_CONFIG }, async ({ base, headers }) => {
    const { status, json } = await postJson(base, headers, '/bridge/cancel-turn', {});

    assert.equal(status, 409);
    assert.equal(json.ok, false);
    assert.equal(json.code, 'TARGET_REQUIRED');
  });
});

// ── 5a. send_message(interrupt:true)：先 cancel，等退出 running 再投递 ────────
test('dsh_send_message interrupt:true 正常运行中：先取消再投递', async () => {
  const host = makeHost({
    running: true,
    cancel: (_payload, state) => {
      state.running = false;
      return { accepted: true };
    },
  });

  await withServer(
    { ctx: host.ctx, config: { ...FAST_CONFIG, interruptWaitMs: 1000, interruptPollMs: 20 } },
    async ({ base, headers }) => {
      const { status, json } = await postJson(base, headers, '/bridge/prompt-dsh', {
        sessionId: SESSION_ID,
        text: 'replacement instruction',
        interrupt: true,
      });

      assert.equal(status, 200);
      assert.equal(json.ok, true);
      assert.equal(json.interrupted, true);
      assert.equal(json.cancelMethod, 'sessionController.cancel');
      assert.equal(json.interruptFallbackReason, undefined);
      // 已退出 running → 默认按 queue 投递新消息。
      assert.equal(json.mode, 'queue');
      assert.equal(host.calls.cancel.length, 1);
      assert.equal(host.calls.cancel[0].reason, 'interrupt_before_send');
      assert.equal(host.calls.prompt.length, 1);
      assert.equal(host.calls.prompt[0].mode, 'queue');
      assert.equal(host.calls.prompt[0].content[0].text, 'replacement instruction');
    },
  );
});

// ── 5b. send_message(interrupt:true)：宿主不支持 cancel → 禁止投递 ──────
test('dsh_send_message interrupt:true 无取消能力：禁止投递', async () => {
  const host = makeHost({ running: true }); // 无 cancel、无 agents

  await withServer(
    { ctx: host.ctx, config: { ...FAST_CONFIG, interruptWaitMs: 200, interruptPollMs: 20 } },
    async ({ base, headers }) => {
      const { status, json } = await postJson(base, headers, '/bridge/prompt-dsh', {
        sessionId: SESSION_ID,
        text: 'still delivered',
        interrupt: true,
      });

      assert.equal(status, 501);
      assert.equal(json.code, 'CANCEL_UNSUPPORTED');
      assert.equal(host.calls.prompt.length, 0);
    },
  );
});

// ── 6. 静态契约：hook 白名单与 AGY MCP 工具表都已收录新能力 ───────────────────
test('静态契约：hook 排除取消，AGY MCP 工具表包含 dsh_cancel_turn / interrupt / stallTimeoutSec', () => {
  const hookSrc = readFileSync(new URL('../agy-plugin/bin/hook-pre-tool-use.mjs', import.meta.url), 'utf8');
  assert.ok(!hookSrc.includes("'dsh_cancel_turn'"), 'hook-pre-tool-use 的 ALLOWED_DSH_TOOLS 不得包含 dsh_cancel_turn');

  const permSrc = readFileSync(new URL('../dsh-plugin/lib/permission-policy.mjs', import.meta.url), 'utf8');
  assert.ok(permSrc.includes("'dsh_cancel_turn'"), 'permission-policy 的 BRIDGE_TOOL_NAMES 必须包含 dsh_cancel_turn');

  const mcpSrc = readFileSync(new URL('../agy-plugin/bin/dsh-bridge-mcp.mjs', import.meta.url), 'utf8');
  assert.ok(mcpSrc.includes("name: 'dsh_cancel_turn'"), 'AGY MCP 必须暴露 dsh_cancel_turn 工具');
  assert.ok(mcpSrc.includes("pathname === '/bridge/cancel-turn'") === false, 'MCP 侧应通过 callBridge 调 /bridge/cancel-turn');
  assert.ok(mcpSrc.includes("'/bridge/cancel-turn'"), 'AGY MCP 应把 dsh_cancel_turn 映射到 /bridge/cancel-turn');
  assert.ok(/interrupt:\s*\{/.test(mcpSrc), 'dsh_send_message 的 inputSchema 必须包含 interrupt');
  assert.ok(/stallTimeoutSec:\s*\{/.test(mcpSrc), 'dsh_wait 的 inputSchema 必须包含 stallTimeoutSec');
});

// ── 7. store 只读查询：getSessionActivity / getLastEventAt ───────────────────
test('BridgeStore 活跃快照：noteSessionActivity 维护 lastEventAt 且查询只读', () => {
  const store = new BridgeStore();

  assert.equal(store.getSessionActivity('unknown'), null);
  assert.equal(store.getLastEventAt('unknown'), 0);

  store.noteSessionActivity(SESSION_ID, true);
  const snap = store.getSessionActivity(SESSION_ID);
  assert.equal(snap.running, true);
  assert.ok(snap.updatedAt > 0);
  assert.ok(snap.lastEventAt > 0);
  assert.equal(store.getLastEventAt(SESSION_ID), snap.lastEventAt);

  // 查询不得创建条目或翻动状态。
  const before = store.getSessionActivity('never-seen');
  assert.equal(before, null);
  assert.equal(store.getSessionActivity('never-seen'), null);
});

// ── 8. messagesMode：默认 final_only 只回最后一条，all 回全量 ─────────────────
test('dsh_wait messagesMode：默认 final_only 裁剪中间消息并回报 omittedIntermediateCount', async () => {
  const host = makeHost({
    running: false,
    events: [
      { seq: 1, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'intermediate-1' }] } }, time: 1 },
      { seq: 2, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'intermediate-2' }] } }, time: 2 },
      { seq: 3, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'final-answer' }] } }, time: 3 },
    ],
  });

  await withServer({ ctx: host.ctx, config: FAST_CONFIG }, async ({ base, headers }) => {
    const def = await postJson(base, headers, '/bridge/wait-turn', {
      sessionId: SESSION_ID,
      sinceSeq: 0,
      timeoutSec: 5,
    });

    assert.equal(def.status, 200);
    assert.equal(def.json.ok, true);
    assert.equal(def.json.status, 'completed');
    assert.equal(def.json.messages.length, 1, '默认 final_only 必须只回最后 1 条');
    assert.equal(def.json.messages[0].text, 'final-answer');
    assert.equal(def.json.omittedIntermediateCount, 2, '必须回报被裁掉的中间消息数');

    const all = await postJson(base, headers, '/bridge/wait-turn', {
      sessionId: SESSION_ID,
      sinceSeq: 0,
      timeoutSec: 5,
      messagesMode: 'all',
    });

    assert.equal(all.status, 200);
    assert.equal(all.json.messages.length, 3, 'messagesMode=all 必须返回全量消息');
    assert.deepEqual(
      all.json.messages.map((m) => m.text),
      ['intermediate-1', 'intermediate-2', 'final-answer'],
    );
    assert.equal(all.json.omittedIntermediateCount, undefined, 'all 模式不得带裁剪计数');
  });
});

test('mutations never guess an unbound or stale target', async () => {
  const host = makeHost({running:true,cancel:()=>true});
  await withServer({ctx:host.ctx}, async ({base,headers,store}) => {
    store.noteSessionActivity(SESSION_ID,true);
    await postJson(base,headers,'/bridge/notify',{conversationId:'new',sessionId:SESSION_ID,title:'info',message:'note'});
    store.bindConversation('old','missing');
    for (const conversationId of ['new','old','']) {
      for (const path of ['/bridge/prompt-dsh','/bridge/cancel-turn']) {
        const res = await postJson(base,headers,path,{conversationId,text:'no'});
        assert.equal(res.status,409);
      }
    }
    assert.equal(host.calls.cancel.length+host.calls.prompt.length,0);
    store.bindConversation('bound',SESSION_ID);
    const sent = await postJson(base,headers,'/bridge/prompt-dsh',{conversationId:'bound',text:'ok'});
    assert.equal(sent.json.accepted,true);
  });
});

test('rejected, pending and unknown cancellation cannot trigger replacement', async () => {
  for (const fault of ['rejected','pending','unknown']) {
    const host=makeHost({running:true,cancel:()=>{
      if (fault==='unknown') host.ctx.sessionController.list=()=>{throw Error('offline')};
      return {ok:fault!=='rejected'};
    }});
    await withServer({ctx:host.ctx,config:{interruptWaitMs:0}},async ({base,headers})=>{
      const body={sessionId:SESSION_ID};
      const res=await postJson(base,headers,'/bridge/cancel-turn',body);
      assert.equal(res.json.cancelled,false);
      assert.equal(res.json.code, {rejected:'CANCEL_REJECTED',pending:'CANCEL_PENDING',unknown:'SESSION_STATE_UNKNOWN'}[fault]);
      const send=await postJson(base,headers,'/bridge/prompt-dsh',{...body,interrupt:true,text:'replace'});
      assert.equal(send.status,409);
      assert.equal(host.calls.prompt.length,0);
    });
  }
});

test('rejected steer is never retried and stale turn cannot be cancelled', async () => {
  const host = makeHost({running:true, cancel: () => true});
  let count = 0;
  host.ctx.sessionController.prompt = () => { count++; return {accepted:false}; };
  await withServer(host, async ({base, headers}) => {
    const sessionId = SESSION_ID;
    const post = (path, args) => postJson(base, headers, '/bridge/' + path, {sessionId, ...args});
    assert.equal((await post('prompt-dsh', {text:'x'})).json.code, 'PROMPT_REJECTED');
    assert.equal(count, 1);
    host.ctx.sessionController.prompt = () => { count++; throw Error('lost receipt'); };
    assert.equal((await post('prompt-dsh',{text:'x'})).json.code, 'PROMPT_UNCONFIRMED');
    assert.equal(count, 2);
    assert.equal((await post('cancel-turn', {expectedTurnId:'old'})).json.code, 'TURN_CHANGED');
    assert.equal(host.calls.cancel.length, 0);
  });
});

// ── 9. waitMode:'turn_end'：进度签名持续增长 → 不判卡死，继续内部等待 ──────────
test("dsh_wait waitMode:'turn_end'：进度签名仍在增长时继续等待，不误判 stalled", async () => {
  const host = makeHost({ running: true, events: [] });

  await withServer({ ctx: host.ctx, config: FAST_CONFIG }, async ({ base, headers, store }) => {
    store.noteSessionActivity(SESSION_ID, true);
    // 每 30ms 推进一次 streamedChars：聚合时钟可能静默，但回合内容仍在产出。
    const kick = setInterval(() => {
      store.noteProgress(SESSION_ID, 'streaming_text', null, 8);
    }, 30);

    try {
      const { status, json } = await postJson(base, headers, '/bridge/wait-turn', {
        sessionId: SESSION_ID,
        sinceSeq: 0,
        timeoutSec: 0.6,
        stallTimeoutSec: 0.1,
        waitMode: 'turn_end',
      });

      assert.equal(status, 200);
      assert.equal(json.ok, true);
      assert.equal(json.waitMode, 'turn_end', 'turn_end 模式必须回显 waitMode');
      assert.notEqual(json.status, 'stalled', '进度仍在增长时不得判卡死');
      assert.equal(json.status, 'still_running', '增长期间只能被硬 timeout 收口');
      assert.equal(json.sessionRunning, true);
      assert.equal(json.messages.length, 0);
    } finally {
      clearInterval(kick);
    }
  });
});

// ── 10. waitMode:'turn_end'：进度签名冻结 → 仍在 stallTimeoutSec 内判 stalled ──
test("dsh_wait waitMode:'turn_end'：进度签名冻结后必须判 stalled（不无限等待）", async () => {
  const host = makeHost({ running: true, events: [] });

  await withServer({ ctx: host.ctx, config: FAST_CONFIG }, async ({ base, headers, store }) => {
    store.noteSessionActivity(SESSION_ID, true);
    // 一次性推进后彻底冻结：签名不再变化。
    store.noteProgress(SESSION_ID, 'streaming_text', null, 4);

    const startedAt = Date.now();
    const { json } = await postJson(base, headers, '/bridge/wait-turn', {
      sessionId: SESSION_ID,
      sinceSeq: 0,
      timeoutSec: 30,
      stallTimeoutSec: 0.1,
      waitMode: 'turn_end',
    });
    const elapsedMs = Date.now() - startedAt;

    assert.equal(json.ok, true);
    assert.equal(json.status, 'stalled', '签名冻结必须判卡死');
    assert.equal(json.stalled, true);
    assert.equal(json.waitMode, 'turn_end');
    assert.ok(Number(json.stalledForSec) >= 0.1, `stalledForSec 应 >= 0.1，实际 ${json.stalledForSec}`);
    assert.ok(elapsedMs < 5000, `必须在硬超时前早退，实际 ${elapsedMs}ms`);
  });
});

// ── 11. 默认 legacy 模式不受 turn_end 影响：冻结行为与旧版一致 ────────────────
test('dsh_wait 默认 legacy：不传 waitMode 时信封不带 waitMode 字段', async () => {
  const host = makeHost({ running: true, events: [] });

  await withServer({ ctx: host.ctx, config: FAST_CONFIG }, async ({ base, headers, store }) => {
    store.noteSessionActivity(SESSION_ID, true);
    const { json } = await postJson(base, headers, '/bridge/wait-turn', {
      sessionId: SESSION_ID,
      sinceSeq: 0,
      timeoutSec: 30,
      stallTimeoutSec: 0.1,
    });

    assert.equal(json.status, 'stalled');
    assert.equal(json.waitMode, undefined, 'legacy 模式不得新增 waitMode 字段');
  });
});

// ── 12. compactUnsettled：未就绪信封瘦身，显式 false 保留完整占位 ─────────────
test('dsh_wait compactUnsettled：默认省略空占位，显式 false 保留完整字段', async () => {
  const host = makeHost({
    running: true,
    events: [
      { seq: 1, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'old' }] } }, time: 1 },
    ],
  });

  await withServer({ ctx: host.ctx, config: FAST_CONFIG }, async ({ base, headers }) => {
    // timeoutSec:0 → 立即快照；sinceSeq 越过最后一条 → 未就绪且无消息。
    const lean = await postJson(base, headers, '/bridge/wait-turn', {
      sessionId: SESSION_ID,
      sinceSeq: 5,
      timeoutSec: 0,
    });
    const leanJson = lean.json;

    assert.equal(leanJson.ok, true);
    assert.equal(leanJson.status, 'still_running');
    assert.equal(leanJson.messages.length, 0);
    assert.equal(leanJson.compacted, true, '未就绪且无消息时必须标记 compacted');
    assert.equal(Object.prototype.hasOwnProperty.call(leanJson, 'ask'), false, '空占位 ask 必须省略');
    assert.equal(Object.prototype.hasOwnProperty.call(leanJson, 'approval'), false, '空占位 approval 必须省略');
    assert.equal(
      Object.prototype.hasOwnProperty.call(leanJson, 'omittedIntermediateCount'),
      false,
      'omittedIntermediateCount:0 必须省略',
    );
    // 核心字段与 progress 快照一个都不能少。
    for (const key of [
      'ok',
      'status',
      'sessionId',
      'sessionRunning',
      'lastSeq',
      'elapsedSec',
      'messages',
      'running',
      'timedOut',
      'phase',
      'streamedChars',
    ]) {
      assert.ok(Object.prototype.hasOwnProperty.call(leanJson, key), `核心字段 ${key} 必须保留`);
    }

    const full = await postJson(base, headers, '/bridge/wait-turn', {
      sessionId: SESSION_ID,
      sinceSeq: 5,
      timeoutSec: 0,
      compactUnsettled: false,
    });
    const fullJson = full.json;

    assert.equal(fullJson.ok, true);
    assert.equal(fullJson.status, 'still_running');
    assert.equal(fullJson.compacted, undefined, '显式关闭时不得带 compacted 标记');
    assert.equal(fullJson.ask, null);
    assert.equal(fullJson.approval, null);
    assert.equal(fullJson.omittedIntermediateCount, 0, '显式关闭时保留完整占位字段');
    assert.equal(fullJson.messages.length, 0);
  });
});

// ── 13. send 别名梯子：严格 text > message > prompt，且优先非空字符串 ────────
test('dsh_send_message 别名优先级：text > message > prompt', async () => {
  const host = makeHost({ running: false });

  await withServer({ ctx: host.ctx, config: FAST_CONFIG }, async ({ base, headers }) => {
    const send = (body) => postJson(base, headers, '/bridge/prompt-dsh', { sessionId: SESSION_ID, ...body });
    const sentText = () => host.calls.prompt.at(-1)?.content?.[0]?.text;

    const all = await send({ text: 'from-text', message: 'from-message', prompt: 'from-prompt' });
    assert.equal(all.status, 200);
    assert.equal(sentText(), 'from-text', 'text 必须压过 message/prompt');

    await send({ message: 'from-message', prompt: 'from-prompt' });
    assert.equal(sentText(), 'from-message', '缺 text 时 message 优先');

    await send({ prompt: 'from-prompt' });
    assert.equal(sentText(), 'from-prompt', '只有 prompt 时回落到 prompt');

    await send({ text: '   ', message: 'fallback-message' });
    assert.equal(sentText(), 'fallback-message', '空白 text 必须让位给非空别名');
  });
});
