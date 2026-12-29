import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BridgeStore } from '../dsh-plugin/lib/bridge-store.mjs';
import { RunStore } from '../dsh-plugin/lib/run-store.mjs';
import { startBridgeServer } from '../dsh-plugin/lib/bridge-server.mjs';
import {
  VERIFY_STATES,
  VerifyStateMachine,
  captureFrozenTestHashes,
  detectTamperedTestFiles,
  normalizeFailureFingerprint,
} from '../dsh-plugin/lib/verify-fsm.mjs';

// Wave B2 Chunk 1：Zero-Wakeup 冻结 verifyCmd 状态机单测。
// 全部使用 mock verifyRunner，不触发任何子进程。

function makeTempDir(t, prefix = 'dsh-verify-fsm-') {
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

test('1. normalizeFailureFingerprint: 路径/行号/时间戳/地址/UUID 不同但同类断言指纹一致', () => {
  const a = normalizeFailureFingerprint(
    [
      'AssertionError: expected 1 to equal 2',
      '    at TestContext.<anonymous> (/tmp/run-a/proj/tests/foo.test.mjs:12:5)',
      '2026-12-15T10:00:00.123Z 11111111-2222-3333-4444-555555555555 at 0x7ffd1234',
    ].join('\n'),
    1,
  );
  const b = normalizeFailureFingerprint(
    [
      'AssertionError: expected 1 to equal 2',
      '    at TestContext.<anonymous> (C:\\Users\\someone\\proj\\tests\\foo.test.mjs:987:41)',
      '2025-01-01 03:04:05 aabbccdd-1122-3344-5566-77889900aabb at 0x0000000abcde',
    ].join('\r\n'),
    1,
  );
  assert.match(a, /^e1:[0-9a-f]{12}$/);
  assert.equal(a, b);
  assert.notEqual(normalizeFailureFingerprint('AssertionError: expected 1 to equal 2', 2), a);
  assert.notEqual(normalizeFailureFingerprint('AssertionError: expected 3 to equal 4', 1), a);
  assert.ok(VERIFY_STATES.includes('verifying'));
  assert.equal(VERIFY_STATES.length, 8);
});

test('2. 冻结测试文件篡改：allowTestEdit=false 直接 escalated 且不执行 runner；true 放行', async (t) => {
  const root = makeTempDir(t);
  writeFile(root, 'tests/a.test.mjs', 'assert.equal(1, 1);\n');
  writeFile(root, 'tests/b.test.mjs', 'assert.equal(2, 2);\n');

  const hashes = captureFrozenTestHashes(root, ['tests/a.test.mjs', 'tests/b.test.mjs', 'tests/missing.test.mjs']);
  assert.equal(typeof hashes['tests/a.test.mjs'], 'string');
  assert.equal(hashes['tests/a.test.mjs'].length, 64);
  assert.equal(hashes['tests/b.test.mjs'].length, 64);
  assert.equal(hashes['tests/missing.test.mjs'], null);
  // 不存在文件后被创建也属于基线变化（新增）
  writeFile(root, 'tests/missing.test.mjs', 'new;');
  assert.deepEqual(detectTamperedTestFiles(root, hashes), ['tests/missing.test.mjs']);
  fs.rmSync(path.join(root, 'tests', 'missing.test.mjs'));
  // LF 归一化：CRLF 与 LF 内容哈希一致
  assert.deepEqual(detectTamperedTestFiles(root, { ...hashes, 'tests/a.test.mjs': captureFrozenTestHashes(root, ['tests/a.test.mjs'])['tests/a.test.mjs'] }), []);
  writeFile(root, 'tests/a.test.mjs', 'assert.equal(1, 2);\n');
  assert.deepEqual(detectTamperedTestFiles(root, hashes), ['tests/a.test.mjs']);
  // 恢复原始内容再登记冻结契约，随后再篡改以触发拦截
  writeFile(root, 'tests/a.test.mjs', 'assert.equal(1, 1);\n');

  const fsm = new VerifyStateMachine();
  const c = fsm.admit({
    runId: 'r_tamper',
    chunkId: 'c1',
    workspaceRoot: root,
    verifyCmd: 'echo verify',
    frozenTestFiles: ['tests/a.test.mjs', 'tests/b.test.mjs'],
    allowTestEdit: false,
  });
  writeFile(root, 'tests/a.test.mjs', 'assert.equal(1, 9);\n');
  let calls = 0;
  const runner = async () => {
    calls += 1;
    return { ok: true, exitCode: 0, stdout: 'ok' };
  };
  const res = await fsm.triggerAsyncVerify(c.key, { runner });
  assert.equal(res.state, 'escalated');
  assert.equal(res.escalationReason, 'test_baseline_tampered');
  assert.equal(calls, 0, '篡改基线时绝不执行 verifyCmd');

  // allowTestEdit=true：重新 admit 当前内容，再改动后放行
  const allowFsm = new VerifyStateMachine();
  const allowContract = allowFsm.admit({
    runId: 'r_allow',
    chunkId: 'c1',
    workspaceRoot: root,
    verifyCmd: 'echo verify',
    frozenTestFiles: ['tests/a.test.mjs'],
    allowTestEdit: true,
  });
  writeFile(root, 'tests/a.test.mjs', 'assert.equal(1, 3);\n');
  const allowRes = await allowFsm.triggerAsyncVerify(allowContract.key, {
    runner: async () => ({ ok: true, exitCode: 0 }),
  });
  assert.equal(allowRes.state, 'passed');
});

test('3. 连续相同失败指纹禁止盲重试：无 review → escalated；有 review → 最多 1 次后 escalated', async (t) => {
  const root = makeTempDir(t);
  const runFail = async () => ({
    ok: false,
    exitCode: 1,
    stderr: 'AssertionError: expected 1 to equal 2\n    at file.js:10:2',
  });

  const fsm = new VerifyStateMachine();
  const c = fsm.admit({ runId: 'r_dup', chunkId: 'c1', workspaceRoot: root, verifyCmd: 'x', maxAttempts: 4 });
  let calls = 0;
  const runner = async () => {
    calls += 1;
    return runFail();
  };
  const r1 = await fsm.triggerAsyncVerify(c.key, { runner });
  assert.equal(r1.state, 'failed');
  assert.equal(r1.nextAction, 'retry');
  const r2 = await fsm.triggerAsyncVerify(c.key, { runner });
  assert.equal(r2.state, 'escalated');
  assert.equal(r2.escalationReason, 'duplicate_failure_fingerprint');
  assert.equal(calls, 2);

  const reviewFsm = new VerifyStateMachine();
  const rc = reviewFsm.admit({
    runId: 'r_review',
    chunkId: 'c1',
    workspaceRoot: root,
    verifyCmd: 'x',
    maxAttempts: 4,
    reviewAvailable: true,
  });
  let reviewCalls = 0;
  const reviewRunner = async () => {
    reviewCalls += 1;
    return runFail();
  };
  const s1 = await reviewFsm.triggerAsyncVerify(rc.key, { runner: reviewRunner });
  assert.equal(s1.state, 'failed');
  const s2 = await reviewFsm.triggerAsyncVerify(rc.key, { runner: reviewRunner });
  assert.equal(s2.state, 'review');
  assert.equal(s2.nextAction, 'review');
  const s3 = await reviewFsm.triggerAsyncVerify(rc.key, { runner: reviewRunner });
  assert.equal(s3.state, 'escalated');
  assert.equal(s3.escalationReason, 'duplicate_failure_fingerprint');
  assert.equal(reviewCalls, 3);
});

test('4. 预算耗尽（maxAttempts / wallSeconds）与 scopeViolation 直接升级', async (t) => {
  const root = makeTempDir(t);

  // maxAttempts 耗尽
  const fsmMax = new VerifyStateMachine();
  const cm = fsmMax.admit({ runId: 'r_max', chunkId: 'c1', workspaceRoot: root, verifyCmd: 'x', maxAttempts: 1 });
  const maxRes = await fsmMax.triggerAsyncVerify(cm.key, {
    runner: async () => ({ ok: false, exitCode: 1, stderr: 'boom' }),
  });
  assert.equal(maxRes.state, 'escalated');
  assert.equal(maxRes.escalationReason, 'budget_exhausted');

  // wallSeconds 耗尽（注入时钟）
  let nowMs = 1_000_000;
  const fsmWall = new VerifyStateMachine({ now: () => nowMs });
  const cw = fsmWall.admit({
    runId: 'r_wall',
    chunkId: 'c1',
    workspaceRoot: root,
    verifyCmd: 'x',
    maxAttempts: 5,
    wallSeconds: 10,
  });
  nowMs += 10_500;
  const wallRes = await fsmWall.triggerAsyncVerify(cw.key, {
    runner: async () => ({ ok: false, exitCode: 1, stderr: 'boom2' }),
  });
  assert.equal(wallRes.state, 'escalated');
  assert.equal(wallRes.escalationReason, 'budget_exhausted');

  // scopeViolation：不执行 runner 直接 escalated
  const fsmScope = new VerifyStateMachine();
  const cs = fsmScope.admit({ runId: 'r_scope', chunkId: 'c1', workspaceRoot: root, verifyCmd: 'x' });
  let calls = 0;
  const scopeRes = await fsmScope.triggerAsyncVerify(cs.key, {
    workspaceAudit: { ok: false, scopeViolation: true },
    runner: async () => {
      calls += 1;
      return { ok: true, exitCode: 0 };
    },
  });
  assert.equal(scopeRes.state, 'escalated');
  assert.equal(scopeRes.escalationReason, 'scope_violation');
  assert.equal(calls, 0, 'scopeViolation 时绝不执行 verifyCmd');
});

test('5. 异步验收不阻塞保活：超时立即 verifying，后台完成后幂等查询 passed 并写 runStore', async (t) => {
  const root = makeTempDir(t);
  const runsDir = makeTempDir(t, 'dsh-verify-runs-');
  const runStore = new RunStore({ runsDir });
  runStore.ensureRun('run_async');
  runStore.beginChunk({ runId: 'run_async', chunkId: 'c1', sessionId: 's_async' });

  const fsm = new VerifyStateMachine({ runStore });
  const c = fsm.admit({
    runId: 'run_async',
    chunkId: 'c1',
    sessionId: 's_async',
    workspaceRoot: root,
    verifyCmd: 'mock slow verify',
    maxAttempts: 2,
  });
  let calls = 0;
  let release = null;
  const slowRunner = () => {
    calls += 1;
    return new Promise((resolve) => {
      release = () => resolve({ ok: true, exitCode: 0, stdout: 'ok' });
    });
  };

  const started = Date.now();
  const first = await fsm.triggerAsyncVerify(c.key, { runner: slowRunner, waitBudgetMs: 30 });
  assert.ok(Date.now() - started < 500, '必须立即返回，不能被慢 runner 拖住');
  assert.equal(first.state, 'verifying');
  assert.equal(first.pending, true);
  assert.equal(first.attempt, 1);
  assert.equal(first.runId, 'run_async');
  assert.equal(first.chunkId, 'c1');
  assert.equal(calls, 1);

  const mid = fsm.getStatus(c.key);
  assert.equal(mid.pending, true);
  assert.equal(mid.state === 'executing' || mid.state === 'verifying', true);

  // 进行中再次触发：复用同一 Promise，不重复启动 runner
  const again = await fsm.triggerAsyncVerify(c.key, { runner: slowRunner, waitBudgetMs: 20 });
  assert.equal(again.pending, true);
  assert.equal(calls, 1);

  release();
  const done = await fsm.triggerAsyncVerify(c.key, { runner: slowRunner, waitBudgetMs: 500 });
  assert.equal(done.state, 'passed');
  assert.equal(calls, 1);

  const status = fsm.getStatus(c.key);
  assert.equal(status.state, 'passed');
  assert.equal(status.pending, false);
  assert.equal(status.attemptCount, 1);

  const chunk = runStore.getChunk('run_async', 'c1');
  assert.equal(chunk.verifyState, 'passed');
  assert.equal(chunk.gateState, 'passed');
  assert.equal(chunk.verifyAttempts.length, 1);
  assert.equal(chunk.verifyContract.runId, 'run_async');

  // 去重追加：重复写入同一 attempt 不会膨胀；上限 16 条
  runStore.recordVerifyAttempt('run_async', 'c1', {
    verifyState: 'passed',
    attempt: chunk.verifyAttempts[0],
  });
  assert.equal(runStore.getChunk('run_async', 'c1').verifyAttempts.length, 1);
  for (let i = 0; i < 20; i += 1) {
    runStore.recordVerifyAttempt('run_async', 'c1', {
      verifyState: 'failed',
      attempt: { attempt: i + 100 },
    });
  }
  const capped = runStore.getChunk('run_async', 'c1');
  assert.equal(capped.verifyAttempts.length, 16);
  assert.equal(capped.verifyState, 'failed');

  // escalated 时 gateState 标 failed
  runStore.recordVerifyAttempt('run_async', 'c1', {
    verifyState: 'escalated',
    attempt: { attempt: 999, escalationReason: 'budget_exhausted' },
    escalationReason: 'budget_exhausted',
  });
  assert.equal(runStore.getChunk('run_async', 'c1').gateState, 'failed');
});

function ev(seq, role, text) {
  return role === 'assistant'
    ? { seq, type: 'assistant/message', data: { message: { content: [{ type: 'text', text }] } } }
    : { seq, type: 'user/message', data: { content: [{ type: 'text', text }] } };
}

function makeHost() {
  const sessions = new Map();
  const presets = new Map();
  let counter = 0;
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
      const sessionId = `s${++counter}`;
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
  return { ctx, sessions };
}

test('6. bridge-server HTTP 集成：createSession 契约 → waitForTurn 终态验收 → GET /bridge/verify', async (t) => {
  const root = makeTempDir(t);
  writeFile(root, 'tests/frozen.test.mjs', 'assert.ok(true);\n');
  const host = makeHost();
  const tmpDir = makeTempDir(t, 'dsh-verify-http-');
  const runsDir = path.join(tmpDir, 'runs');
  const store = new BridgeStore({ auditFile: path.join(tmpDir, 'audit.jsonl') });
  let runnerCalls = 0;
  const srv = await startBridgeServer(host.ctx, store, {
    host: '127.0.0.1',
    port: 0,
    discoveryFile: path.join(tmpDir, 'bridge.json'),
    bridgeStateDir: path.join(tmpDir, 'state'),
    runsDir,
    jobsRoot: path.join(tmpDir, 'jobs'),
    allowedWorkspaces: [root],
    reconcileJobs: false,
    dialogueLibrary: {},
    dialogueSyncScheduler: {},
    minStallTimeoutMs: 50,
    waitPollMs: 20,
    stallSeqPollMs: 20,
    minWaitTurnMs: 50,
    verifyRunner: async () => {
      runnerCalls += 1;
      return { ok: true, exitCode: 0, stdout: 'mock verify ok', stderr: '' };
    },
  });
  const base = `http://127.0.0.1:${srv.port}`;
  const headers = { 'x-bridge-secret': srv.secret, 'content-type': 'application/json' };
  const runStore = new RunStore({ runsDir });
  try {
    const createRes = await fetch(`${base}/bridge/session/create`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        runId: 'run_v1',
        chunkId: 'chunk_v1',
        cwd: root,
        prompt: 'implement something',
        wait: false,
        verifyContract: {
          verifyCmd: 'echo verify',
          frozenTestFiles: ['tests/frozen.test.mjs'],
          allowTestEdit: false,
          maxAttempts: 2,
          wallSeconds: 300,
        },
      }),
    });
    const created = await createRes.json();
    assert.equal(createRes.status, 200, JSON.stringify(created));
    assert.equal(created.ok, true);
    const sessionId = created.sessionId;
    assert.ok(sessionId);
    const admittedChunk = runStore.getChunk('run_v1', 'chunk_v1');
    assert.equal(admittedChunk.verifyState, 'admitted');
    assert.equal(admittedChunk.verifyContract.verifyCmd, 'echo verify');

    // 模拟回合结束事件
    const session = host.sessions.get(sessionId);
    session.events.push(ev(1, 'assistant', 'DONE: implemented'));
    session.running = false;

    const waitRes = await fetch(`${base}/bridge/wait-turn`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ sessionId, sinceSeq: 0, timeoutSec: 5, runId: 'run_v1', chunkId: 'chunk_v1' }),
    });
    const waited = await waitRes.json();
    assert.equal(waitRes.status, 200, JSON.stringify(waited));
    assert.equal(waited.status, 'completed');
    assert.equal(waited.verifyState, 'passed');
    assert.equal(waited.verifyResult.state, 'passed');
    assert.equal(runnerCalls, 1);

    // 同级鉴权：无 secret 拒绝
    const unauth = await fetch(`${base}/bridge/verify/run_v1/chunk_v1`);
    assert.equal(unauth.status, 401);

    const verifyRes = await fetch(`${base}/bridge/verify/run_v1/chunk_v1`, { headers });
    const verifyJson = await verifyRes.json();
    assert.equal(verifyRes.status, 200, JSON.stringify(verifyJson));
    assert.equal(verifyJson.ok, true);
    assert.equal(verifyJson.state, 'passed');
    assert.equal(verifyJson.verifyState, 'passed');

    const chunk = runStore.getChunk('run_v1', 'chunk_v1');
    assert.equal(chunk.verifyState, 'passed');
    assert.equal(chunk.gateState, 'passed');
    assert.equal(chunk.verifyAttempts.length, 1);

    // sessionId 查询路由
    const bySession = await fetch(
      `${base}/bridge/verify?sessionId=${encodeURIComponent(sessionId)}`,
      { headers },
    );
    const bySessionJson = await bySession.json();
    assert.equal(bySession.status, 200, JSON.stringify(bySessionJson));
    assert.equal(bySessionJson.state, 'passed');

    // 无契约会话不附加 verifyState（保持稀疏）
    const plainRes = await fetch(`${base}/bridge/session/create`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ runId: 'run_plain', chunkId: 'chunk_plain', cwd: root, prompt: 'plain', wait: false }),
    });
    const plainCreated = await plainRes.json();
    assert.equal(plainRes.status, 200, JSON.stringify(plainCreated));
    const plainSession = plainCreated.sessionId;
    host.sessions.get(plainSession).events.push(ev(1, 'assistant', 'DONE: plain'));
    const plainWaitRes = await fetch(`${base}/bridge/wait-turn`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ sessionId: plainSession, sinceSeq: 0, timeoutSec: 5 }),
    });
    const plainWaited = await plainWaitRes.json();
    assert.equal(plainWaited.status, 'completed');
    assert.equal(plainWaited.verifyState, undefined);
    assert.equal(plainWaited.verifyResult, undefined);
  } finally {
    srv.server.closeAllConnections?.();
    await srv.close();
  }
});
