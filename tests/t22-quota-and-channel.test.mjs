/**
 * T22：P-02 配额降档判定视图 + P-07 会话通道来源映射 + LT-6 服务端闭环。
 *
 * 全部为确定性单测：不调 AGY、不读真实配额、不写用户目录（审计日志落临时目录）。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { BridgeStore } from '../dsh-plugin/lib/bridge-store.mjs';
import { buildQuotaView, startBridgeServer } from '../dsh-plugin/lib/bridge-server.mjs';

function withTmpDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 't22-quota-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function snapshot({ fiveHourPct = null, sevenDayPct = null, lowest = null, ok = true } = {}) {
  const gemini = {};
  if (fiveHourPct !== null) gemini.fiveHour = { remainingPct: fiveHourPct, resetText: '3h' };
  if (sevenDayPct !== null) gemini.weekly = { remainingPct: sevenDayPct, resetText: '4d' };
  return {
    ok,
    families: { gemini },
    ...(lowest !== null ? { lowestRemainingPct: lowest } : {}),
    fetchedAt: Date.now(),
  };
}

test('t22-1 BridgeStore: agy_run 审计折算为会话元数据（engine/source/降档/最近优先）', () => {
  const store = new BridgeStore();
  store.recordAudit({
    type: 'agy_run',
    conversationId: 'conv-acp',
    engine: 'acp',
    ok: true,
  });
  store.recordAudit({ type: 'ask_created', id: 'ask_1' }); // 非 agy_run 必须忽略
  store.recordAudit({
    type: 'agy_run',
    conversationId: 'conv-panel',
    engine: 'cli',
    source: 'cli_sessions_app',
    quotaDowngraded: true,
    at: '2026-12-04T03:00:00.000Z',
  });

  const map = store.getConversationMetaMap();
  assert.equal(Object.keys(map).length, 2);
  assert.deepEqual(map['conv-acp'], {
    engine: 'acp',
    source: 'dsh',
    quotaDowngraded: false,
    updatedAt: map['conv-acp'].updatedAt,
  });
  assert.equal(map['conv-panel'].engine, 'cli');
  assert.equal(map['conv-panel'].source, 'cli_sessions_app');
  assert.equal(map['conv-panel'].quotaDowngraded, true);
  assert.equal(map['conv-panel'].updatedAt, Date.parse('2026-12-04T03:00:00.000Z'));
  // Map 插入顺序即「最近使用顺序」，最近一条排在最后。
  assert.deepEqual(Object.keys(map), ['conv-acp', 'conv-panel']);
});

test('t22-2 BridgeStore: 进程重启后从审计日志重建通道映射', () => {
  withTmpDir((dir) => {
    const auditFile = join(dir, 'audit.jsonl');
    const lines = [
      { at: '2026-12-04T01:00:00.000Z', type: 'agy_run', conversationId: 'conv-old', engine: 'cli' },
      { at: '2026-12-04T01:01:00.000Z', type: 'session_created', sessionId: 's1' },
      {
        at: '2026-12-04T01:02:00.000Z',
        type: 'agy_run',
        conversationId: 'conv-new',
        engine: 'acp',
        quotaDowngraded: true,
      },
    ];
    writeFileSync(auditFile, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`, 'utf8');

    const store = new BridgeStore({ auditFile });
    const map = store.getConversationMetaMap();
    assert.equal(Object.keys(map).length, 2);
    assert.equal(map['conv-old'].engine, 'cli');
    assert.equal(map['conv-new'].engine, 'acp');
    assert.equal(map['conv-new'].quotaDowngraded, true);
    // 计数重建保持原语义（跨进程持久）
    assert.equal(store.getAgyRunStats('conv-new').total, 1);
  });
});

test('t22-3 buildQuotaView: 与 model-router 同源的降档判定（5h<35 / 7d<20 / 旧快照）', () => {
  const five = buildQuotaView(snapshot({ fiveHourPct: 28, sevenDayPct: 80 }));
  assert.equal(five.downgradeActive, true);
  assert.equal(five.downgradeReason, 'five-hour');

  const week = buildQuotaView(snapshot({ fiveHourPct: 80, sevenDayPct: 10 }));
  assert.equal(week.downgradeActive, true);
  assert.equal(week.downgradeReason, 'weekly');

  const healthy = buildQuotaView(snapshot({ fiveHourPct: 60, sevenDayPct: 80 }));
  assert.equal(healthy.downgradeActive, false);
  assert.equal(healthy.downgradeReason, '');

  // 旧快照只有 lowestRemainingPct：退回 7d 阈值单一口径，且不得把 null 当 0。
  const legacy = buildQuotaView(snapshot({ lowest: 12 }));
  assert.equal(legacy.downgradeActive, true);
  assert.equal(legacy.downgradeReason, 'weekly');

  const nullish = buildQuotaView(snapshot({ fiveHourPct: 0, sevenDayPct: 0 }));
  assert.equal(nullish.downgradeActive, true, '0% 是真实水位，必须判定为降档');

  const unavailable = buildQuotaView(null);
  assert.equal(unavailable.downgradeActive, false);
  assert.equal(unavailable.stale, true);
});

test('t22-4 /bridge/cli/warm 带回会话通道映射（0 额外往返）', async () => {
  await withTmpDir(async (dir) => {
    const store = new BridgeStore();
    store.recordAudit({ type: 'agy_run', conversationId: 'conv-warm', engine: 'acp' });
    const srv = await startBridgeServer({}, store, {
      host: '127.0.0.1',
      port: 0,
      discoveryFile: join(dir, 'bridge.json'),
    });
    try {
      const res = await fetch(`http://127.0.0.1:${srv.port}/bridge/cli/warm`, {
        headers: { 'x-bridge-secret': srv.secret },
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.ok, true);
      assert.equal(body.channels['conv-warm'].engine, 'acp');
      assert.equal(body.channels['conv-warm'].source, 'dsh');
      assert.equal(body.warmPool.warmCount, 0);
    } finally {
      await srv.close();
    }
  });
});

test('t22-5 /bridge/cli/quota 走注入快照：5h=28% 必须报降档（LT-6 服务端）', async () => {
  await withTmpDir(async (dir) => {
    const store = new BridgeStore();
    const srv = await startBridgeServer({}, store, {
      host: '127.0.0.1',
      port: 0,
      discoveryFile: join(dir, 'bridge.json'),
      // LT-6 接缝：生产默认 getCachedAgyUsage，这里注入确定性快照。
      getQuotaSnapshot: () => snapshot({ fiveHourPct: 28, sevenDayPct: 90 }),
    });
    try {
      const res = await fetch(`http://127.0.0.1:${srv.port}/bridge/cli/quota`, {
        headers: { 'x-bridge-secret': srv.secret },
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.fiveHourPct, 28);
      assert.equal(body.downgradeActive, true);
      assert.equal(body.downgradeReason, 'five-hour');
    } finally {
      await srv.close();
    }
  });
});

test('t22-6 /bridge/cli/quota 未授权必须 401（接缝不新增放行口子）', async () => {
  await withTmpDir(async (dir) => {
    const store = new BridgeStore();
    const srv = await startBridgeServer({}, store, {
      host: '127.0.0.1',
      port: 0,
      discoveryFile: join(dir, 'bridge.json'),
      getQuotaSnapshot: () => snapshot({ fiveHourPct: 28 }),
    });
    try {
      const res = await fetch(`http://127.0.0.1:${srv.port}/bridge/cli/quota`);
      assert.equal(res.status, 401);
    } finally {
      await srv.close();
    }
  });
});
