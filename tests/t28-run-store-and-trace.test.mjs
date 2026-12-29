import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BridgeStore } from '../dsh-plugin/lib/bridge-store.mjs';
import { RunStore } from '../dsh-plugin/lib/run-store.mjs';
import { startBridgeServer } from '../dsh-plugin/lib/bridge-server.mjs';

// T28：批次 P0-A —— `runId` 分块派发凭证 + 跨层排队时间戳探针。
//
// 纪律：本文件是**纯 mock**，绝不 import 或调用 child_process / spawn / execFile。
// 会话状态由 mock sessionController.list() 的 running 字段驱动，事件流由
// mock sessionQuery.readSession() 提供；不触碰任何真实进程或 DSH 宿主。
//
// 覆盖的 4 项验收（Handoff §2.4）：
//   1. Worker 在首次 dsh_wait 之前即完成回合，凭 runId + chunkId 仍 100% 找回回复。
//   2. 会话从 running 变为停止但无新增 assistant 回复 → `stopped_no_reply`（不是完成）。
//   3. 换仓/重建客户端后经 `/bridge/runs/:runId` 恢复 sessionId 与游标，重复回收幂等。
//   4. `_timing` 完整记录 traceId 与各阶段单调耗时（含 MCP 侧起止透传）。

const SESSION_ID = 's1';
const RUN_ID = 'run_p0a_unit';
const CHUNK_ID = 'P0A-C1';

/** 极简事件构造器：seq 单调，assistant 回复走真实 summarizeSessionEvents 形状。 */
function ev(seq, role, text) {
  return role === 'assistant'
    ? { seq, type: 'assistant/message', data: { message: { content: [{ type: 'text', text }] } } }
    : { seq, type: 'user/message', data: { content: [{ type: 'text', text }] } };
}

function makeHost({ running = false, events = [], cwd = '' } = {}) {
  const state = { running, events };
  const calls = { create: [], prompt: [] };

  const sessionController = {
    async list() {
      return {
        items: [{ sessionId: SESSION_ID, running: state.running, origin: 'user', cwd }],
      };
    },
    async create(request) {
      calls.create.push(request);
      return { sessionId: SESSION_ID };
    },
    async prompt(request) {
      calls.prompt.push(request);
      return { ok: true };
    },
  };

  const sessionQuery = {
    async readSession() {
      return { events: state.events.slice() };
    },
  };

  return { ctx: { sessionController, sessionQuery,
    agents: { get: id => ({session:{id}}) },
    permissionPresets: {names:['workspace-write'], set:()=>true, current:()=> 'workspace-write'},
    approval: {setPolicy:()=>true},
  }, state, calls };
}

/** 毫秒级单测口径：轮询与 stall 下限全部压到毫秒量级。 */
const FAST_CONFIG = { minStallTimeoutMs: 50, waitPollMs: 20, stallSeqPollMs: 20 };

async function withServer({ ctx, config }, fn) {
  const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-t28-'));
  const workspace = join(tmpDir, 'workspace');
  mkdirSync(workspace, { recursive: true });
  const auditFile = join(tmpDir, 'audit.jsonl');
  const store = new BridgeStore({ auditFile });
  const srv = await startBridgeServer(ctx, store, {
    host: '127.0.0.1',
    port: 0,
    discoveryFile: join(tmpDir, 'bridge.json'),
    allowedWorkspaces: [workspace],
    colabWorkspacePath: workspace,
    ...config,
  });
  const base = `http://127.0.0.1:${srv.port}`;
  const headers = { 'x-bridge-secret': srv.secret, 'content-type': 'application/json' };
  try {
    await fn({ srv, store, base, headers, auditFile });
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

async function getJson(base, headers, path) {
  const res = await fetch(`${base}${path}`, { method: 'GET', headers });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

function withRunsDir(fn) {
  const runsDir = mkdtempSync(join(tmpdir(), 'dsh-t28-runs-'));
  return Promise.resolve(fn(runsDir)).finally(() => rmSync(runsDir, { recursive: true, force: true }));
}

// ── 1. 快速完成不漏收 ────────────────────────────────────────────────────────
test('P0-A/1 快速完成：首次 dsh_wait 之前回复已在，凭 runId+chunkId 仍能找回', async () => {
  await withRunsDir(async (runsDir) => {
    // 回复（seq=7）在 create-session 之前就已存在，模拟 worker 秒回。
    const host = makeHost({
      running: false,
      events: [ev(1, 'user', 'go'), ev(7, 'assistant', 'DONE: fast reply')],
    });
    const runStore = new RunStore({ runsDir });

    await withServer({ ctx: host.ctx, config: { ...FAST_CONFIG, runsDir } }, async ({ base, headers }) => {
      const created = await postJson(base, headers, '/bridge/create-session', {
        runId: RUN_ID,
        chunkId: CHUNK_ID,
        conversationId: 'new-conversation',
        prompt: 'do the thing',
        wait: false,
      });
      assert.equal(created.status, 200, JSON.stringify(created.json));
      // 派发前基线：新会话必须为 0，不能把已存在的 seq=7 当历史。
      assert.equal(created.json._run.baselineSeq, 0, '新会话 baselineSeq 必须是 0');

      const dispatched = runStore.getChunk(RUN_ID, CHUNK_ID);
      assert.ok(dispatched, 'create-session 必须已登记 chunk');
      assert.equal(dispatched.baselineSeq, 0);
      assert.equal(dispatched.sessionId, SESSION_ID);

      // 不传 sinceSeq，只绑 runId+chunkId。
      const waited = await postJson(base, headers, '/bridge/wait-turn', {
        runId: RUN_ID,
        chunkId: CHUNK_ID,
        timeoutSec: 5,
      });
      assert.equal(waited.status, 200);
      assert.equal(waited.json.status, 'completed');
      assert.equal(waited.json.messages.length, 1, '快速完成的回复绝不能漏收');
      assert.match(waited.json.messages[0].text, /DONE: fast reply/);
      assert.equal(waited.json._timing.sinceSeqUsed, 0);
      assert.equal(waited.json._timing.sinceSeqSource, 'run-store');

      const collected = runStore.getChunk(RUN_ID, CHUNK_ID);
      assert.equal(collected.workerState, 'reply_received');
      assert.equal(collected.lastCollectedSeq, 7);
      assert.equal(collected.gateState, 'pending', 'wait 不得越权写 gateState');
      assert.equal(collected.artifactState, 'pending', 'wait 不得越权写 artifactState');
    });
  });
});

// ── 2. 无回复停止 → stopped_no_reply ────────────────────────────────────────
test('P0-A/2 停止但无回复：workerState 落 stopped_no_reply，游标不前移', async () => {
  await withRunsDir(async (runsDir) => {
    // 只有 user 事件、会话已停止：roles 默认只收 assistant，因此增量为空。
    const host = makeHost({ running: false, events: [ev(1, 'user', 'go')] });
    const runStore = new RunStore({ runsDir });

    await withServer({ ctx: host.ctx, config: { ...FAST_CONFIG, runsDir } }, async ({ base, headers }) => {
      const created = await postJson(base, headers, '/bridge/create-session', {
        runId: RUN_ID,
        chunkId: CHUNK_ID,
        prompt: 'do the thing',
        wait: false,
      });
      assert.equal(created.status, 200, JSON.stringify(created.json));

      const waited = await postJson(base, headers, '/bridge/wait-turn', {
        runId: RUN_ID,
        chunkId: CHUNK_ID,
        timeoutSec: 1,
        stallTimeoutSec: 0,
      });
      assert.equal(waited.status, 200);
      assert.equal(waited.json.messages.length, 0);
      assert.equal(waited.json.status, 'timeout');

      const chunk = runStore.getChunk(RUN_ID, CHUNK_ID);
      assert.equal(chunk.workerState, 'stopped_no_reply', '停止且无回复严禁标成完成');
      assert.notEqual(chunk.workerState, 'reply_received');
      assert.equal(chunk.lastCollectedSeq, 0, '无回复时游标必须不动，留给后续补收');
      assert.equal(chunk.gateState, 'pending');
    });
  });
});

// ── 3. 换仓/重建客户端恢复游标 + 幂等 ───────────────────────────────────────
test('P0-A/3 重建客户端：经 /bridge/runs 恢复游标，重复回收幂等且不丢新回复', async () => {
  await withRunsDir(async (runsDir) => {
    const events = [ev(1, 'user', 'go'), ev(7, 'assistant', 'DONE: first')];
    const hostA = makeHost({ running: false, events });

    // 阶段一：旧客户端（store A）派发 + 收口一次。
    await withServer({ ctx: hostA.ctx, config: { ...FAST_CONFIG, runsDir } }, async ({ base, headers }) => {
      const created = await postJson(base, headers, '/bridge/create-session', {
        runId: RUN_ID,
        chunkId: CHUNK_ID,
        prompt: 'chunk',
        wait: false,
      });
      assert.equal(created.status, 200, JSON.stringify(created.json));
      const first = await postJson(base, headers, '/bridge/wait-turn', {
        runId: RUN_ID,
        chunkId: CHUNK_ID,
        timeoutSec: 5,
      });
      assert.equal(first.json.messages.length, 1);
      assert.equal(first.json._timing.sinceSeqUsed, 0);
    });

    // 阶段二：换仓 —— 全新 BridgeStore + 全新服务进程实例，只共享 runsDir。
    const hostB = makeHost({ running: false, events });
    await withServer({ ctx: hostB.ctx, config: { ...FAST_CONFIG, runsDir } }, async ({ base, headers }) => {
      const recovered = await getJson(base, headers, `/bridge/runs/${RUN_ID}`);
      assert.equal(recovered.status, 200, JSON.stringify(recovered.json));
      const chunk = recovered.json.chunks.find((c) => c.chunkId === CHUNK_ID);
      assert.ok(chunk, '恢复视图必须带齐分块');
      assert.equal(chunk.sessionId, SESSION_ID, '恢复必须带回 sessionId');
      assert.equal(chunk.sinceSeq, 7, '恢复必须带回游标');
      assert.equal(chunk.workerState, 'reply_received');

      // 幂等：连续两次恢复视图完全一致。
      const again = await getJson(base, headers, `/bridge/runs/${RUN_ID}/resume`);
      assert.equal(again.status, 200);
      assert.deepEqual(again.json.chunks, recovered.json.chunks, '重复恢复必须幂等');

      // 新回复（seq=9）到达：新客户端凭旧游标只收新增，不重复也不丢失。
      hostB.state.events = [...events, ev(9, 'assistant', 'DONE: second')];
      const waited = await postJson(base, headers, '/bridge/wait-turn', {
        runId: RUN_ID,
        chunkId: CHUNK_ID,
        timeoutSec: 5,
      });
      assert.equal(waited.status, 200);
      assert.equal(waited.json._timing.sinceSeqUsed, 7, '必须从恢复出的游标继续');
      assert.equal(waited.json.messages.length, 1, '只收新增，不重复旧回复');
      assert.match(waited.json.messages[0].text, /DONE: second/);

      // 重复回收同一状态：幂等，不报错、不回退游标。
      const repeat = await postJson(base, headers, `/bridge/runs/${RUN_ID}/chunks/${CHUNK_ID}/collect`, {
        lastSeq: 9,
        status: 'completed',
        hasReply: true,
      });
      assert.equal(repeat.status, 200);
      assert.equal(repeat.json.chunk.lastCollectedSeq, 9);
      const after = await getJson(base, headers, `/bridge/runs/${RUN_ID}/chunks/${CHUNK_ID}`);
      assert.equal(after.json.chunk.lastCollectedSeq, 9);
      assert.equal(after.json.sinceSeq, 9);
    });
  });
});

// ── 4. `_timing` 完整性 + MCP 层透传契约 ────────────────────────────────────
test('P0-A/4 _timing 记录 traceId 与各阶段单调耗时，MCP 层透传 runId/chunkId/traceId', async () => {
  await withRunsDir(async (runsDir) => {
    const host = makeHost({ running: false, events: [ev(1, 'user', 'go'), ev(3, 'assistant', 'DONE')] });
    const traceId = 'trace-p0a-0001';
    // 模拟 MCP 侧起始时刻（与桥进程同口径的 performance.now）。
    const mcpStartedMonoMs = 1;

    await withServer(
      { ctx: host.ctx, config: { ...FAST_CONFIG, runsDir } },
      async ({ base, headers, auditFile }) => {
        await postJson(base, headers, '/bridge/create-session', {
          runId: RUN_ID,
          chunkId: CHUNK_ID,
          prompt: 'go',
          wait: false,
        });

        const waited = await postJson(base, headers, '/bridge/wait-turn', {
          runId: RUN_ID,
          chunkId: CHUNK_ID,
          traceId,
          mcpStartedMonoMs,
          timeoutSec: 5,
        });
        assert.equal(waited.status, 200);
        const timing = waited.json._timing;
        assert.ok(timing && typeof timing === 'object', '_timing 必须随响应返回');
        assert.equal(timing.traceId, traceId, 'traceId 必须原样透传');
        assert.equal(timing.runId, RUN_ID);
        assert.equal(timing.chunkId, CHUNK_ID);

        // 四个阶段的单调时钟必须齐备且单调不减。
        for (const key of [
          'mcpStartedMonoMs',
          'bridgeReceivedMonoMs',
          'waitLoopStartedMonoMs',
          'waitFinishedMonoMs',
        ]) {
          assert.equal(typeof timing[key], 'number', `_timing.${key} 必须是数字`);
          assert.ok(Number.isFinite(timing[key]), `_timing.${key} 必须有限`);
        }
        assert.ok(
          timing.mcpStartedMonoMs <= timing.bridgeReceivedMonoMs,
          'MCP 起点不得晚于桥接收',
        );
        assert.ok(
          timing.bridgeReceivedMonoMs <= timing.waitLoopStartedMonoMs,
          '桥接收不得晚于等待循环开始',
        );
        assert.ok(
          timing.waitLoopStartedMonoMs <= timing.waitFinishedMonoMs,
          '等待循环开始不得晚于收口',
        );
        // 各阶段耗时非负，且总耗时不小于等待循环耗时。
        for (const key of ['bridgeQueueMs', 'waitLoopMs', 'totalMs']) {
          assert.equal(typeof timing[key], 'number', `_timing.${key} 必须是数字`);
          assert.ok(timing[key] >= 0, `_timing.${key} 不得为负`);
        }
        assert.ok(timing.totalMs >= timing.waitLoopMs, 'totalMs 必须覆盖 waitLoopMs');

        // 审计旁路：只记聚合与时间戳，绝不落消息原文。
        const auditRaw = readFileSync(auditFile, 'utf8');
        const traceLines = auditRaw
          .split('\n')
          .filter(Boolean)
          .map((line) => {
            try {
              return JSON.parse(line);
            } catch {
              return null;
            }
          })
          .filter((entry) => entry && entry.type === 'dsh_wait_trace');
        assert.ok(traceLines.length >= 1, '必须写入 dsh_wait_trace 审计');
        const traceLine = traceLines[traceLines.length - 1];
        assert.equal(traceLine.traceId, traceId);
        assert.equal(traceLine.runId, RUN_ID);
        assert.equal(typeof traceLine.bridgeReceivedMonoMs, 'number');
        assert.equal(typeof traceLine.waitFinishedMonoMs, 'number');
        assert.ok(!JSON.stringify(traceLines).includes('DONE'), '审计链路严禁落消息原文');
      },
    );

    // MCP 层契约（源级校验，不启动 stdio 服务器）：可选入参 + 起止时间戳合并。
    const mcpSource = readFileSync(new URL('../agy-plugin/bin/dsh-bridge-mcp.mjs', import.meta.url), 'utf8');
    const createSessionSchema = mcpSource.slice(
      mcpSource.indexOf("name: 'dsh_create_session'"),
      mcpSource.indexOf("name: 'dsh_cancel_turn'"),
    );
    assert.match(createSessionSchema, /runId: \{ type: 'string'/, 'dsh_create_session 必须透传 runId');
    assert.match(createSessionSchema, /chunkId: \{ type: 'string'/, 'dsh_create_session 必须透传 chunkId');

    const waitSchema = mcpSource.slice(
      mcpSource.indexOf("name: 'dsh_wait'"),
      mcpSource.indexOf("name: 'dsh_cancel_turn'"),
    );
    assert.match(waitSchema, /runId: \{ type: 'string'/);
    assert.match(waitSchema, /chunkId: \{ type: 'string'/);
    assert.match(waitSchema, /traceId: \{ type: 'string'/);

    assert.match(mcpSource, /mcpStartedMonoMs/, 'dsh_wait 必须记录 mcpStartedMonoMs');
    assert.match(mcpSource, /mcpReturnedMonoMs/, 'dsh_wait 必须记录 mcpReturnedMonoMs');
    assert.match(mcpSource, /mergeMcpTiming\(/, '必须把 MCP 起止合并进 _timing');
    assert.match(mcpSource, /randomUUID\(\)/, '缺省必须自动生成 traceId');
  });
});

// ── 状态分离与产物核对（补充护栏，防三类状态串写）─────────────────────────
test('P0-A/5 三类状态分离：artifactState 只由产物核对更新，gateState 只由门禁写入', async () => {
  await withRunsDir(async (runsDir) => {
    const runStore = new RunStore({ runsDir });
    runStore.ensureRun(RUN_ID, { contractRef: { path: 'contracts/p0a.md', gitHead: 'de0f4c7' } });
    runStore.beginChunk({
      runId: RUN_ID,
      chunkId: CHUNK_ID,
      sessionId: SESSION_ID,
      baselineSeq: 0,
      expectedOutputs: ['dsh-plugin/lib/run-store.mjs'],
    });

    // 产物齐备 → ready
    const ready = runStore.verifyArtifacts(RUN_ID, CHUNK_ID, {
      produced: ['dsh-plugin/lib/run-store.mjs'],
    });
    assert.equal(ready.artifactState, 'ready');
    assert.equal(runStore.getChunk(RUN_ID, CHUNK_ID).workerState, 'dispatched', '产物核对不得改 workerState');

    // 越界改动 → scope_violation
    const violation = runStore.verifyArtifacts(RUN_ID, CHUNK_ID, {
      produced: ['dsh-plugin/lib/run-store.mjs'],
      changed: ['dsh-plugin/lib/bridge-store.mjs'],
    });
    assert.equal(violation.artifactState, 'scope_violation');

    // gateState 只能经 setGateState 写入；wait 收口不收口都不影响它。
    assert.equal(runStore.getChunk(RUN_ID, CHUNK_ID).gateState, 'pending');
    runStore.collectResult({
      runId: RUN_ID,
      chunkId: CHUNK_ID,
      lastSeq: 4,
      status: 'completed',
      hasReply: true,
    });
    assert.equal(runStore.getChunk(RUN_ID, CHUNK_ID).gateState, 'pending', '收口不得写 gateState');
    assert.equal(runStore.setGateState(RUN_ID, CHUNK_ID, 'passed').gateState, 'passed');
    assert.equal(runStore.setGateState(RUN_ID, CHUNK_ID, 'bogus'), null, '非法 gateState 必须拒绝');
  });
});
