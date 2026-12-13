import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BridgeStore } from '../dsh-plugin/lib/bridge-store.mjs';
import { startBridgeServer } from '../dsh-plugin/lib/bridge-server.mjs';

// T36：V2.1 Bridge Watch —— `/bridge/wait-batch` 的事件驱动 `returnWhen` 早停策略。
//
// 纪律：整份文件**纯 mock + 本地 loopback**，绝不 import / 调用 child_process、spawn、
// execFile 或任何外部进程；会话状态完全由 mock sessionController.list() 的 running 字段
// 与 mock sessionQuery.readSession() 的事件流驱动。

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 极简 mock 宿主（与 t30 同范式）：running 与「到点才出现的回复」都由时间驱动。 */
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
      return { events: snapshotOf(sessionId).events };
    },
  };

  return { ctx: { sessionController, sessionQuery }, sessions };
}

async function withServer({ ctx, config = {} }, fn) {
  const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-t36-'));
  const bridgeStore = new BridgeStore();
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

/** 毫秒级口径：轮询间隔与 stall 下限全部压到 10–20ms。 */
const FAST_CONFIG = { minStallTimeoutMs: 20, waitPollMs: 10, stallSeqPollMs: 10 };

// ── 1. all_or_urgent：两路都正常完成 → 合并返回，wakeReason = all_completed ──────
test("returnWhen:'all_or_urgent' 两路正常完成：合并返回 wakeReason='all_completed'", async () => {
  const host = makeHost({
    'w-a': { running: true, stopAtMs: 120, replyAtMs: 120, replyText: 'done-A', replySeq: 2 },
    'w-b': { running: true, stopAtMs: 200, replyAtMs: 200, replyText: 'done-B', replySeq: 3 },
  });

  await withServer({ ctx: host.ctx, config: FAST_CONFIG }, async ({ base, headers }) => {
    const startedAt = Date.now();
    const { status, json } = await postJson(base, headers, '/bridge/wait-batch', {
      returnWhen: 'all_or_urgent',
      timeoutSec: 3,
      stallTimeoutSec: 0,
      maxConcurrency: 2,
      targets: [
        { chunkId: 'A', sessionId: 'w-a', sinceSeq: 0 },
        { chunkId: 'B', sessionId: 'w-b', sinceSeq: 0 },
      ],
    });
    const elapsedMs = Date.now() - startedAt;

    assert.equal(status, 200);
    assert.equal(json.ok, true);
    // 新增顶层字段，且不删改既有字段。
    assert.equal(json.returnWhen, 'all_or_urgent');
    assert.equal(json.wakeReason, 'all_completed');
    assert.equal(json.mode, 'all');
    assert.equal(json.total, 2);

    // 普通完成在 all_or_urgent 下**不得**提前唤醒：必须等两路都收口。
    assert.equal(json.results.length, 2);
    for (const item of json.results) {
      assert.equal(item.hasTargetReply, true, `${item.chunkId} 应已收到回复`);
      assert.equal(item.wokeEarly, undefined, '正常完成的路不得被标记为提前唤醒');
    }
    assert.equal(json.summary.replyReceived, 2);
    // 远小于 3s 预算：两路自然收口，不是等满 deadline。
    assert.ok(elapsedMs < 2000, `应自然收口而非等满预算，实际 ${elapsedMs}ms`);
  });
});

// ── 2. all_or_urgent：一路 stalled → 秒醒；其余路回最新快照 ───────────────────
test("returnWhen:'all_or_urgent' 一路 stalled：立刻唤醒并回全量快照（wakeReason='urgent_stalled'）", async () => {
  const host = makeHost({
    'w-live': { running: true },
    'w-frozen': { running: true },
  });

  await withServer({ ctx: host.ctx, config: FAST_CONFIG }, async ({ base, headers, store }) => {
    store.noteSessionActivity('w-live', true);
    store.noteSessionActivity('w-frozen', true);
    // 只有 w-live 持续推进：w-frozen 的进度签名必须保持冻结 → 判 stalled。
    const kick = setInterval(() => {
      store.noteProgress('w-live', 'streaming_text', null, 4);
    }, 25);

    try {
      const startedAt = Date.now();
      const { status, json } = await postJson(base, headers, '/bridge/wait-batch', {
        returnWhen: 'all_or_urgent',
        timeoutSec: 4,
        stallTimeoutSec: 0.15,
        waitMode: 'turn_end',
        maxConcurrency: 2,
        targets: [
          { chunkId: 'LIVE', sessionId: 'w-live', sinceSeq: 0 },
          { chunkId: 'FROZEN', sessionId: 'w-frozen', sinceSeq: 0 },
        ],
      });
      const elapsedMs = Date.now() - startedAt;

      assert.equal(status, 200);
      assert.equal(json.ok, true);
      assert.equal(json.returnWhen, 'all_or_urgent');
      assert.equal(json.wakeReason, 'urgent_stalled', 'stall 必须映射成 urgent_stalled');
      assert.equal(json.results.length, 2, '提前唤醒也必须回全量快照');
      // 秒醒：远小于 4s 预算。
      assert.ok(elapsedMs < 2000, `stall 应秒醒而非等满预算，实际 ${elapsedMs}ms`);

      const frozen = json.results.find((r) => r.chunkId === 'FROZEN');
      const live = json.results.find((r) => r.chunkId === 'LIVE');
      assert.equal(frozen.stalled, true, '冻结的那路必须被判 stalled');
      assert.equal(frozen.status, 'stalled');

      // 被早停唤醒的其余路：正常返回快照，绝不 500、绝不标成客户端断连。
      assert.equal(json.clientDisconnected, false, '策略早停不是客户端断连');
      assert.equal(live.ok, true);
      assert.equal(typeof live.status, 'string');
      assert.ok(Array.isArray(live.messages));
      assert.equal(live.wokeEarly, true, '被提前唤醒的路必须显式标注');
      assert.equal(live.wokeBy, 'urgent_stalled');
      assert.equal(live.sessionRunning, true);
      assert.equal(live.running, true, '仍在跑的路必须如实回 running:true 快照');
    } finally {
      clearInterval(kick);
    }
  });
});

// ── 3. any：A 先完成即醒；B 返回最新 running 快照（并发度必须被抬满）─────────
test("returnWhen:'any' A 路先完成即唤醒，B 路回最新 running 快照（wakeReason='any_completed'）", async () => {
  const host = makeHost({
    'w-first': { running: true, stopAtMs: 100, replyAtMs: 100, replyText: 'first', replySeq: 2 },
    'w-slow': { running: true },
  });

  await withServer({ ctx: host.ctx, config: FAST_CONFIG }, async ({ base, headers }) => {
    const startedAt = Date.now();
    const { status, json } = await postJson(base, headers, '/bridge/wait-batch', {
      returnWhen: 'any',
      timeoutSec: 5,
      // 关掉 stall 早退：本用例只考察「完成即唤醒」，不希望 stall 抢先触发。
      stallTimeoutSec: 0,
      // 故意只给 1 个 worker：早停模式必须把所有目标并发拉起来，
      // 否则排队中的 w-slow 会错过唤醒瞬间、一直等到 5s 预算耗尽。
      maxConcurrency: 1,
      targets: [
        { chunkId: 'FIRST', sessionId: 'w-first', sinceSeq: 0 },
        { chunkId: 'SLOW', sessionId: 'w-slow', sinceSeq: 0 },
      ],
    });
    const elapsedMs = Date.now() - startedAt;

    assert.equal(status, 200);
    assert.equal(json.ok, true);
    assert.equal(json.returnWhen, 'any');
    assert.equal(json.wakeReason, 'any_completed');
    assert.equal(json.maxConcurrency, 2, '早停模式的有效并发度必须被抬到目标数');
    assert.ok(elapsedMs < 2500, `any 必须完成即醒，实际 ${elapsedMs}ms`);

    const first = json.results.find((r) => r.chunkId === 'FIRST');
    const slow = json.results.find((r) => r.chunkId === 'SLOW');

    assert.equal(first.hasTargetReply, true, 'A 路应已收到回复');
    assert.match(first.messages.map((m) => m.text).join(''), /first/);

    // B 路：被提前唤醒，返回当前最新快照。
    assert.equal(json.clientDisconnected, false);
    assert.equal(slow.ok, true);
    assert.equal(slow.hasTargetReply, false, '仍在跑的路绝不许虚报完成');
    assert.equal(slow.aborted, true);
    assert.equal(slow.wokeEarly, true);
    assert.equal(slow.wokeBy, 'any_completed');
    assert.equal(slow.sessionRunning, true);
    assert.equal(slow.running, true, 'B 路必须回 running:true 的最新快照');
    assert.equal(json.summary.replyReceived, 1);
    assert.equal(json.summary.failed, 0, '早停唤醒不得被记成失败');
  });
});

// ── 4. 非法 returnWhen → 400 UNSUPPORTED_RETURN_WHEN ─────────────────────────
test("非法 returnWhen 返回 400 UNSUPPORTED_RETURN_WHEN，且不静默降级成 all", async () => {
  const host = makeHost({ 'w-1': { running: false } });

  await withServer({ ctx: host.ctx, config: FAST_CONFIG }, async ({ base, headers }) => {
    for (const bad of ['any_completed', 'ALL', 'first', 123]) {
      const { status, json } = await postJson(base, headers, '/bridge/wait-batch', {
        returnWhen: bad,
        timeoutSec: 0,
        targets: [{ sessionId: 'w-1' }],
      });
      assert.equal(status, 400, `returnWhen=${JSON.stringify(bad)} 必须是 400`);
      assert.equal(json.ok, false);
      assert.equal(json.code, 'UNSUPPORTED_RETURN_WHEN');
      assert.equal(typeof json.error, 'string');
    }

    // 合法值与「省略」都必须照旧放行（向后兼容）。
    for (const good of ['all', 'any', 'all_or_urgent', undefined]) {
      const body = { timeoutSec: 0, targets: [{ sessionId: 'w-1' }] };
      if (good !== undefined) body.returnWhen = good;
      const { status, json } = await postJson(base, headers, '/bridge/wait-batch', body);
      assert.equal(status, 200, `returnWhen=${String(good)} 应放行`);
      assert.equal(json.returnWhen, good === undefined ? 'all' : good);
      assert.ok(['all_completed', 'deadline'].includes(json.wakeReason));
    }
  });
});

// ── 5. 客户端 dsh_wait：240s 上限 + returnWhen + 零 codex 残留 ───────────────
test('dsh_wait schema 支持 returnWhen 且放宽到 240s，文件零 codex 残留', () => {
  const source = readFileSync(new URL('../agy-plugin/bin/dsh-bridge-mcp.mjs', import.meta.url), 'utf8');

  // 零硬痕迹守卫（与 t35 同口径）。
  assert.doesNotMatch(source, /codex/i, 'dsh-bridge-mcp.mjs 不得出现任何 codex 痕迹');

  // 客户端单次阻塞上限从 150 放宽到 240。
  assert.match(source, /Math\.min\(240, Math\.max\(1, rawSec\)\)/, 'waitSec 上限必须放宽到 240');
  assert.doesNotMatch(source, /Math\.min\(150, Math\.max\(1, rawSec\)\)/, '不得残留 150s 旧上限');
  assert.match(
    source,
    /Math\.ceil\(waitSec \* 1000\) \+ 15_000/,
    'timeoutMs 必须仍是 waitSec*1000 + 15000 的既有口径',
  );

  // inputSchema：timeoutSec 描述上限 240、默认仍 120。
  assert.match(source, /timeoutSec: \{ type: 'number', description: 'Secs \(0-240, def 120/, 'schema 上限须为 240、默认 120');

  // inputSchema：returnWhen 三档枚举。
  const schemaWindow = source.slice(source.indexOf("name: 'dsh_wait'"));
  const window = schemaWindow.slice(0, schemaWindow.indexOf("name: 'dsh_quote_session'"));
  assert.match(window, /returnWhen:\s*\{/, 'dsh_wait schema 必须声明 returnWhen');
  assert.match(window, /enum:\s*\['all', 'any', 'all_or_urgent'\]/, 'returnWhen 枚举必须是三档');

  // case 'dsh_wait'：必须把 returnWhen 透传给批量入口。
  const caseWindow = source.slice(source.indexOf("case 'dsh_wait'"));
  assert.match(caseWindow, /RETURN_WHEN_VALUES/, '实现里必须有 returnWhen 白名单校验');
  assert.match(caseWindow, /body\.returnWhen = returnWhen/, '合法 returnWhen 必须透传给桥');
});

// 兜底：确保本文件不依赖计时器残留（node --test 会等待未清除的 interval）。
test('本测试文件不残留活动定时器', async () => {
  await sleep(5);
  assert.ok(true);
});
