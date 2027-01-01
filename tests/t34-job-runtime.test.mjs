/**
 * t34 — 双端桥 Job Runtime 门禁（B3-dual-job-runtime）。
 *
 * 被测：`dsh-plugin/lib/job-runtime.mjs`（由三端桥 `lib/core/job-runtime.mjs` 完整移植）。
 *
 * 覆盖：
 *   1. 模块边界：零外部依赖、零 Codex 依赖（只 import Node 内置模块，无相对导入）；
 *   2. 任务创建：queued → starting → running → finalizing → completed，三文件原子落盘；
 *   3. 幂等 requestId：同输入复用、异输入 IDEMPOTENCY_CONFLICT、跨 boot 扫描；
 *   4. 四类预算：submit / wait / stall / execution；
 *   5. 三层并发锁：requestId（global）/ thread（target）/ session（workspace 维度）；
 *   6. 终态屏障：终态不可逆、迟到回调被拦截、落盘先于唤醒等待者；
 *   7. cancelJob：运行中取消（abort + 注入 killPid）、终态幂等、跨重启 detached 收口；
 *   8. reconcileOrphanedJobs：旧 boot 残留 running/queued → orphaned，且不碰 PID；
 *   9. ackEvent 幂等消费、事件回放、shutdownAll。
 *
 * 纪律：全程不 spawn 任何真实子进程——取消/对账路径均注入 `killPid` 桩函数；
 *       每个用例在 `fs.mkdtempSync` 的独立临时目录里跑，`after` 统一清理。
 */

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ACTIVE_JOB_STATUSES,
  DEFAULT_JOB_BUDGETS,
  JOB_STATUSES,
  JobRuntime,
  JobRuntimeError,
  TERMINAL_JOB_STATUSES,
  ackEvent,
  bindThreadId,
  cancelJob,
  computeRequestHash,
  createJobRuntime,
  formatJobNotification,
  getJob,
  getPendingEvents,
  getSharedRuntime,
  isSafeJobId,
  isTerminalStatus,
  listJobs,
  mergeBudgets,
  normalizeWorkspaceRoot,
  reconcileOrphanedJobs,
  resetSharedRuntimes,
  resolveJobsRoot,
  safeJobId,
  shutdownAll,
  submitJob,
  touchActivity,
  waitJob,
} from '../dsh-plugin/lib/job-runtime.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MODULE_PATH = path.join(ROOT, 'dsh-plugin', 'lib', 'job-runtime.mjs');
const MODULE_SOURCE = fs.readFileSync(MODULE_PATH, 'utf8');

/* ------------------------------------------------------------------ *
 * 沙箱与工具
 * ------------------------------------------------------------------ */

/** @type {string[]} */
const sandboxes = [];

/** 建一个独立沙箱；jobsRoot 目录本身不预创建，交给运行时。 */
function tempJobsRoot(label) {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), `t34-${label}-`));
  sandboxes.push(sandbox);
  return {
    sandbox,
    jobsRoot: path.join(sandbox, 'jobs'),
    workspaceRoot: path.join(sandbox, 'workspace'),
  };
}

after(() => {
  resetSharedRuntimes();
  for (const sandbox of sandboxes) {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
  sandboxes.length = 0;
});

function makeGate() {
  let resolve;
  const promise = new Promise((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

/**
 * 提交一个“永不自然结束”的 Job，并把 ctx / gate 暴露给用例。
 * run 只由 gate 决定何时收口，因此可以稳定地观察中间态。
 */
function runningJob(runtime, overrides = {}) {
  const gate = makeGate();
  const captured = { ctx: null, calls: 0 };
  const result = runtime.submitJob({
    provider: 'agy',
    action: 'exec',
    workspaceRoot: overrides.workspaceRoot ?? '/tmp/t34-workspace',
    prompt: 'do the thing',
    budgets: { submitTimeoutSec: 60, waitTimeoutSec: 60, stallTimeoutSec: 60, executionTimeoutSec: 120 },
    ...overrides,
    run: (ctx) => {
      captured.ctx = ctx;
      captured.calls += 1;
      return gate.promise;
    },
  });
  return { result, gate, captured };
}

/** 结束一个 runningJob 并等待终态。 */
async function settle(runtime, job, value = 'done') {
  job.gate.resolve(value);
  const waited = await runtime.waitJob(job.result.jobId, { timeoutMs: 5000 });
  assert.equal(waited.ok, true, `waitJob 失败：${JSON.stringify(waited)}`);
  return waited;
}

function jobDir(jobsRoot, jobId) {
  return path.join(jobsRoot, jobId);
}

function readMeta(jobsRoot, jobId) {
  return JSON.parse(fs.readFileSync(path.join(jobDir(jobsRoot, jobId), 'meta.json'), 'utf8'));
}

function readJobFile(jobsRoot, jobId, name) {
  const filePath = path.join(jobDir(jobsRoot, jobId), name);
  return fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : null;
}

function jobDirEntries(jobsRoot, jobId) {
  return fs.readdirSync(jobDir(jobsRoot, jobId)).sort();
}

function tempResidue(directory) {
  return fs.existsSync(directory) ? fs.readdirSync(directory).filter((name) => name.endsWith('.tmp')) : [];
}

/** 手工落一个“上一次 boot 遗留”的 meta.json（模拟重启前残留）。 */
function writeRawJob(jobsRoot, jobId, patch = {}) {
  const directory = path.join(jobsRoot, jobId);
  fs.mkdirSync(directory, { recursive: true });
  const now = Date.now();
  const meta = {
    version: 1,
    jobId,
    provider: 'agy',
    action: 'exec',
    workspaceRoot: path.join(jobsRoot, '..', 'workspace'),
    normalizedWorkspace: normalizeWorkspaceRoot(path.join(jobsRoot, '..', 'workspace')),
    sessionKey: null,
    effectiveSessionKey: null,
    threadId: null,
    requestId: null,
    requestHash: `hash-${jobId}`,
    prompt: `prompt of ${jobId}`,
    promptSha256: crypto.createHash('sha256').update(`prompt of ${jobId}`).digest('hex'),
    metadata: {},
    budgets: { ...DEFAULT_JOB_BUDGETS },
    status: 'running',
    statusHistory: [{ status: 'running', at: new Date(now).toISOString(), atMs: now }],
    createdAt: now,
    updatedAt: now,
    startedAt: now,
    finishedAt: null,
    durationMs: null,
    bootId: 'boot-old',
    pids: [],
    progress: null,
    taskPath: path.join(directory, 'task.md'),
    resultPath: null,
    metaPath: path.join(directory, 'meta.json'),
    resultBytes: null,
    error: null,
    cancelReason: null,
    notification: null,
    ...patch,
  };
  fs.writeFileSync(path.join(directory, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
  fs.writeFileSync(path.join(directory, 'task.md'), `${meta.prompt}\n`, 'utf8');
  return meta;
}

function waitNoop() {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

/* ------------------------------------------------------------------ *
 * 1. 模块边界：零外部依赖 / 零 Codex 依赖
 * ------------------------------------------------------------------ */

test('源码零 Codex 依赖：只 import Node 内置模块，无相对导入、无 require/动态 import', () => {
  // 移植位置必须是双端桥 lib 根目录，不允许再出现三端桥的 core/ 布局。
  assert.equal(fs.existsSync(MODULE_PATH), true, '缺少 dsh-plugin/lib/job-runtime.mjs');
  assert.equal(fs.existsSync(path.join(ROOT, 'dsh-plugin', 'lib', 'core')), false, '不得沿用 core/ 子目录布局');

  const specifiers = [...MODULE_SOURCE.matchAll(/\bfrom\s+'([^']+)'/g)].map((match) => match[1]);
  assert.equal(specifiers.length > 0, true, '应当至少 import Node 内置模块');
  const allowed = new Set(['node:crypto', 'node:fs', 'node:os', 'node:path', 'node:child_process']);
  for (const specifier of specifiers) {
    assert.equal(allowed.has(specifier), true, `非白名单导入：${specifier}`);
  }

  // 零 Codex 依赖：任何 import 说明符都不得指向 Codex 或桥内模块。
  for (const specifier of specifiers) {
    assert.equal(/codex/i.test(specifier), false, `不得依赖 Codex 模块：${specifier}`);
    assert.equal(specifier.startsWith('node:'), true, `只允许 Node 内置模块：${specifier}`);
  }
  assert.equal(/from\s+'\.\.?\//.test(MODULE_SOURCE), false, '不得有相对导入（本模块自带全部实现）');
  assert.equal(/\brequire\s*\(/.test(MODULE_SOURCE), false, '纯 ESM，不得使用 require');
  assert.equal(/\bimport\s*\(/.test(MODULE_SOURCE), false, '不得使用动态 import');
  assert.equal(/lib[\\/]drivers/.test(MODULE_SOURCE), false, '不得引用 lib/drivers');
  assert.equal(/drivers[\\/]/.test(MODULE_SOURCE), false, '不得引用 drivers 目录');
  assert.equal(/codex-bridge|dsh-plugin[\\/]lib[\\/]core/i.test(MODULE_SOURCE), false, '不得引用三端桥路径');

  // 导出面完整：双端桥宿主接线所需的全部入口都在。
  for (const [name, value] of Object.entries({
    JobRuntime,
    JobRuntimeError,
    createJobRuntime,
    getSharedRuntime,
    resetSharedRuntimes,
    submitJob,
    getJob,
    listJobs,
    waitJob,
    cancelJob,
    bindThreadId,
    touchActivity,
    reconcileOrphanedJobs,
    ackEvent,
    getPendingEvents,
    shutdownAll,
    resolveJobsRoot,
    normalizeWorkspaceRoot,
    safeJobId,
    isSafeJobId,
    mergeBudgets,
    computeRequestHash,
    formatJobNotification,
    isTerminalStatus,
  })) {
    assert.equal(typeof value, 'function', `缺少导出：${name}`);
  }
  assert.deepEqual([...TERMINAL_JOB_STATUSES], ['completed', 'failed', 'cancelled', 'timed_out', 'orphaned']);
  assert.deepEqual([...ACTIVE_JOB_STATUSES], ['queued', 'starting', 'running', 'waiting_input', 'finalizing']);
  assert.equal(JOB_STATUSES.length, ACTIVE_JOB_STATUSES.length + TERMINAL_JOB_STATUSES.length);
  assert.equal(new Set(JOB_STATUSES).size, JOB_STATUSES.length, '状态枚举不得重复');
  assert.equal(isTerminalStatus('orphaned'), true);
  assert.equal(isTerminalStatus('running'), false);
  assert.equal(new JobRuntime({ jobsRoot: os.tmpdir() }).jobsRoot, path.resolve(os.tmpdir()));
});

/* ------------------------------------------------------------------ *
 * 2. 四类预算与 ID 安全
 * ------------------------------------------------------------------ */

test('四类预算：默认值、显式 0 关闭计时器、非法值回落默认', () => {
  assert.deepEqual(Object.keys(DEFAULT_JOB_BUDGETS).sort(), [
    'executionTimeoutSec',
    'stallTimeoutSec',
    'submitTimeoutSec',
    'waitTimeoutSec',
  ]);
  assert.deepEqual({ ...DEFAULT_JOB_BUDGETS }, {
    submitTimeoutSec: 10,
    waitTimeoutSec: 120,
    stallTimeoutSec: 120,
    executionTimeoutSec: 900,
  });
  assert.equal(Object.isFrozen(DEFAULT_JOB_BUDGETS), true);

  const defaults = mergeBudgets(undefined);
  assert.deepEqual({ ...defaults }, { ...DEFAULT_JOB_BUDGETS });
  assert.equal(Object.isFrozen(defaults), true);

  const merged = mergeBudgets({
    submitTimeoutSec: 0,
    waitTimeoutSec: 2.5,
    stallTimeoutSec: -1,
    executionTimeoutSec: 'not-a-number',
  });
  assert.equal(merged.submitTimeoutSec, 0, '显式 0 表示关闭计时器，必须保留');
  assert.equal(merged.waitTimeoutSec, 2.5, '预算单位是秒，允许小数');
  assert.equal(merged.stallTimeoutSec, DEFAULT_JOB_BUDGETS.stallTimeoutSec, '负数回落默认');
  assert.equal(merged.executionTimeoutSec, DEFAULT_JOB_BUDGETS.executionTimeoutSec, '非数值回落默认');
  assert.equal(Object.isFrozen(merged), true);

  // requestHash：语义等价的 prompt（换行/行尾空白）得到同一哈希，workspace 参与哈希。
  const base = { provider: 'agy', action: 'exec', workspaceRoot: '/tmp/t34-hash', prompt: 'line1  \r\nline2' };
  assert.equal(computeRequestHash(base), computeRequestHash({ ...base, prompt: 'line1\nline2' }));
  assert.notEqual(computeRequestHash(base), computeRequestHash({ ...base, prompt: 'line1\nline2!' }));
  assert.notEqual(computeRequestHash(base), computeRequestHash({ ...base, workspaceRoot: '/tmp/t34-other' }));
  assert.match(computeRequestHash(base), /^[0-9a-f]{64}$/);
});

test('safeJobId 拒绝路径穿越与 Windows 保留名；formatJobNotification 生成紧凑摘要', () => {
  assert.equal(safeJobId('job_001'), 'job_001');
  assert.equal(safeJobId(' agj_001 '), 'agj_001');
  for (const unsafe of ['', '  ', '../escape', 'a/b', 'a\\b', '..', '.', '_events', '.hidden', 'con', 'LPT1', 'trailing.']) {
    assert.throws(() => safeJobId(unsafe), /jobId/, `应当拒绝：${JSON.stringify(unsafe)}`);
    assert.equal(isSafeJobId(unsafe), false);
  }
  assert.throws(() => safeJobId('x'.repeat(200)), /jobId/);
  assert.equal(isSafeJobId('job_001'), true);

  const completed = formatJobNotification({
    provider: 'agy',
    status: 'completed',
    jobId: 'agj_001',
    durationMs: 12345,
    resultPath: '/tmp/x/result.md',
  });
  assert.equal(completed, '[AGY 完成] agj_001 | 12.3s | /tmp/x/result.md');

  const failed = formatJobNotification({
    provider: 'dsh',
    status: 'failed',
    jobId: 'job_002',
    durationMs: 1000,
    error: { message: 'boom\nwhile running' },
    resultPath: '/tmp/y/result.md',
  });
  assert.equal(failed, '[DSH 失败] job_002 | 1.0s | /tmp/y/result.md | boom while running');

  assert.match(formatJobNotification({}), /^\[Job 未知\] unknown \| n\/a/);
  assert.match(formatJobNotification({ job: { provider: 'dsh', status: 'cancelled', jobId: 'job_9', durationMs: 0 } }), /^\[DSH 已取消\] job_9 \| 0\.0s/);
});

/* ------------------------------------------------------------------ *
 * 3. 任务创建与终态屏障
 * ------------------------------------------------------------------ */

test('任务创建：状态序列 queued→starting→running→finalizing→completed，三文件原子落盘无 .tmp', async () => {
  const { jobsRoot, workspaceRoot } = tempJobsRoot('happy');
  const runtime = createJobRuntime({ jobsRoot, bootId: 'boot-happy' });
  const prompt = 'LINE-1  \r\nLINE-2\n';
  const job = runningJob(runtime, {
    workspaceRoot,
    prompt,
    metadata: { ticket: 'B3', tags: ['dual'] },
    sessionKey: 'sess-happy',
    requestId: 'req-happy',
  });

  assert.equal(job.result.ok, true);
  assert.equal(job.result.reused, false);
  const jobId = job.result.jobId;
  assert.equal(isSafeJobId(jobId), true);
  assert.match(jobId, /^agj_/);
  assert.equal(job.result.status, 'running');
  assert.equal(job.result.job.status, 'running');
  assert.equal(job.result.sessionKey, 'sess-happy');
  assert.equal(job.captured.calls, 1);

  // 运行中：task.md 逐字节保留原始 prompt；result.md 尚不存在。
  assert.equal(readJobFile(jobsRoot, jobId, 'task.md'), prompt);
  assert.equal(fs.existsSync(path.join(jobDir(jobsRoot, jobId), 'result.md')), false);
  const runningMeta = readMeta(jobsRoot, jobId);
  assert.equal(runningMeta.status, 'running');
  assert.equal(runningMeta.prompt, prompt);
  assert.deepEqual(runningMeta.metadata, { ticket: 'B3', tags: ['dual'] });
  assert.equal(runningMeta.bootId, 'boot-happy');

  // ctx 提供的最小能力面。
  const ctx = job.captured.ctx;
  assert.equal(ctx.jobId, jobId);
  assert.equal(ctx.provider, 'agy');
  assert.equal(ctx.action, 'exec');
  assert.equal(ctx.signal.aborted, false);
  assert.equal(ctx.registerPid(4321).ok, true);
  assert.equal(ctx.touchActivity('half way').ok, true);
  assert.equal(runtime.getJob(jobId).job.progress, 'half way');

  const waited = await settle(runtime, job, { text: 'final answer' });
  assert.equal(waited.waitStatus, 'completed');
  assert.equal(waited.taskStatus, 'completed');
  assert.equal(waited.status, 'completed');

  // 屏障落盘先于唤醒：waitJob resolve 的同一 tick 里三个文件必须齐备。
  assert.equal(readJobFile(jobsRoot, jobId, 'result.md'), 'final answer');
  const meta = readMeta(jobsRoot, jobId);
  assert.equal(meta.status, 'completed');
  assert.deepEqual(
    meta.statusHistory.map((entry) => entry.status),
    ['queued', 'starting', 'running', 'finalizing', 'completed'],
  );
  assert.equal(Number.isFinite(meta.finishedAt), true);
  assert.equal(meta.finishedAtIso.endsWith('Z'), true);
  assert.equal(Number.isFinite(meta.durationMs), true);
  assert.equal(meta.durationMs >= 0, true);
  assert.equal(meta.resultBytes, Buffer.byteLength('final answer', 'utf8'));
  assert.equal(meta.promptSha256, crypto.createHash('sha256').update(prompt, 'utf8').digest('hex'));
  assert.equal(meta.resultPath, path.join(jobDir(jobsRoot, jobId), 'result.md'));
  assert.match(meta.notification, /^\[AGY 完成\]/);
  assert.equal(meta.pids.includes(4321), true);

  // 目录里只有三件套，且全库无 .tmp 残留。
  assert.deepEqual(jobDirEntries(jobsRoot, jobId), ['meta.json', 'result.md', 'task.md']);
  assert.deepEqual(tempResidue(jobDir(jobsRoot, jobId)), []);
  assert.deepEqual(tempResidue(jobsRoot), []);
  assert.equal(fs.existsSync(path.join(jobsRoot, '_events.json')), true);

  // 列表视图默认不带完整 prompt。
  const listed = runtime.listJobs({ provider: 'agy' }).find((candidate) => candidate.jobId === jobId);
  assert.equal(listed.status, 'completed');
  assert.equal(listed.prompt, undefined);
  assert.equal(listed.promptPreview, prompt.slice(0, 200));
  assert.equal(runtime.listJobs({ status: 'terminal' }).some((candidate) => candidate.jobId === jobId), true);
  assert.equal(runtime.listJobs({ status: 'active' }).some((candidate) => candidate.jobId === jobId), false);
  assert.equal(runtime.listJobs({ workspaceRoot }).some((candidate) => candidate.jobId === jobId), true);

  // 查询错误面。
  assert.equal(runtime.getJob('job_missing_xyz').code, 'JOB_NOT_FOUND');
  assert.equal(runtime.getJob('../escape').code, 'INVALID_JOB_ID');
  assert.equal(runtime.submitJob({ action: 'exec', workspaceRoot, prompt: 'x', run: () => 'x' }).code, 'INVALID_ARGUMENT');
  assert.equal(runtime.submitJob({ provider: 'agy', workspaceRoot, prompt: 'x', run: () => 'x' }).code, 'INVALID_ARGUMENT');
  assert.equal(runtime.submitJob({ provider: 'agy', action: 'exec', prompt: 'x', run: () => 'x' }).code, 'INVALID_ARGUMENT');
  assert.equal(runtime.submitJob({ provider: 'agy', action: 'exec', workspaceRoot, prompt: 'x' }).code, 'INVALID_ARGUMENT');
  assert.equal(runtime.submitJob({ provider: 'agy', action: 'exec', workspaceRoot, run: () => 'x' }).code, 'INVALID_ARGUMENT');
});

test('失败收口：run 抛出与 {ok:false} 都进入 failed，结果正文可读', async () => {
  const { jobsRoot, workspaceRoot } = tempJobsRoot('failed');
  const runtime = createJobRuntime({ jobsRoot, bootId: 'boot-failed' });

  const thrown = runtime.submitJob({
    provider: 'agy',
    action: 'exec',
    workspaceRoot,
    prompt: 'explode',
    run: () => {
      throw new Error('kaboom');
    },
  });
  assert.equal(thrown.ok, true);
  assert.equal(thrown.status, 'failed');
  const thrownMeta = readMeta(jobsRoot, thrown.jobId);
  assert.equal(thrownMeta.status, 'failed');
  assert.equal(thrownMeta.error.code, 'RUN_FAILED');
  assert.equal(thrownMeta.error.message, 'kaboom');
  assert.match(readJobFile(jobsRoot, thrown.jobId, 'result.md'), /^# Job failed/);
  assert.match(readJobFile(jobsRoot, thrown.jobId, 'result.md'), /kaboom/);

  const rejected = runtime.submitJob({
    provider: 'agy',
    action: 'exec',
    workspaceRoot,
    prompt: 'reject',
    run: () => Promise.reject(new Error('async boom')),
  });
  const rejectedWait = await runtime.waitJob(rejected.jobId, { timeoutMs: 5000 });
  assert.equal(rejectedWait.status, 'failed');
  assert.equal(rejectedWait.error.code, 'RUN_FAILED');

  const okFalse = runtime.submitJob({
    provider: 'agy',
    action: 'exec',
    workspaceRoot,
    prompt: 'ok false',
    run: () => ({ ok: false, code: 'PROVIDER_ERROR', message: 'upstream said no' }),
  });
  const okFalseWait = await runtime.waitJob(okFalse.jobId, { timeoutMs: 5000 });
  assert.equal(okFalseWait.status, 'failed');
  assert.equal(okFalseWait.error.code, 'PROVIDER_ERROR');
  assert.match(readJobFile(jobsRoot, okFalse.jobId, 'result.md'), /^# Job failed \(PROVIDER_ERROR\)/);
  assert.match(readJobFile(jobsRoot, okFalse.jobId, 'result.md'), /upstream said no/);
});

test('终态屏障：终态不可逆，迟到回调 / 迟到完成一律被拦截', async () => {
  const { jobsRoot, workspaceRoot } = tempJobsRoot('barrier');
  const runtime = createJobRuntime({ jobsRoot, bootId: 'boot-barrier' });
  const job = runningJob(runtime, { workspaceRoot, prompt: 'barrier' });
  const jobId = job.result.jobId;
  const ctx = job.captured.ctx;

  await settle(runtime, job, 'settled text');

  // 终态后 run 回调的任何写入都必须失败，且磁盘状态不变。
  assert.deepEqual(ctx.setStatus('completed'), {
    ok: false,
    code: 'TERMINAL_STATUS_RESERVED',
    status: 'completed',
    detail: '终态与 finalizing 只能由终态屏障写入',
  });
  assert.equal(ctx.setStatus('finalizing').code, 'TERMINAL_STATUS_RESERVED');
  assert.equal(ctx.setStatus('failed').code, 'TERMINAL_STATUS_RESERVED');
  assert.equal(ctx.setStatus('running').code, 'JOB_TERMINAL');
  assert.equal(ctx.setStatus('bogus').code, 'INVALID_TRANSITION');
  assert.equal(ctx.registerPid(9999).code, 'JOB_TERMINAL');
  assert.equal(ctx.touchActivity('late').code, 'JOB_TERMINAL');

  // 幂等重放：再次 cancel 不改变终态。
  const again = runtime.cancelJob(jobId, { reason: 'too late' });
  assert.equal(again.ok, true);
  assert.equal(again.alreadyTerminal, true);
  assert.equal(again.status, 'completed');
  assert.equal(runtime.getJob(jobId).job.cancelReason, null);
  assert.equal(readMeta(jobsRoot, jobId).status, 'completed');
  assert.equal(readJobFile(jobsRoot, jobId, 'result.md'), 'settled text');

  // 迟到完成：取消后 run 的 promise 才 resolve，不得覆盖 cancelled。
  const late = runningJob(runtime, { workspaceRoot, prompt: 'late' });
  const lateId = late.result.jobId;
  assert.equal(runtime.cancelJob(lateId, { reason: 'stop now' }).status, 'cancelled');
  late.gate.resolve('late result');
  await waitNoop();
  assert.equal(runtime.getJob(lateId).job.status, 'cancelled');
  assert.equal(readMeta(jobsRoot, lateId).status, 'cancelled');
  assert.match(readJobFile(jobsRoot, lateId, 'result.md'), /^# Job cancelled/);
  assert.doesNotMatch(readJobFile(jobsRoot, lateId, 'result.md'), /late result/);

  // 终态等待立即返回（不挂起、不轮询）。
  const immediate = await runtime.waitJob(lateId);
  assert.equal(immediate.waitStatus, 'cancelled');
  assert.equal(immediate.status, 'cancelled');
});

/* ------------------------------------------------------------------ *
 * 4. 幂等 requestId
 * ------------------------------------------------------------------ */

test('幂等 requestId：同输入复用、异输入 IDEMPOTENCY_CONFLICT、跨 boot 扫描磁盘', async () => {
  const { jobsRoot, workspaceRoot } = tempJobsRoot('idem');
  const runtime = createJobRuntime({ jobsRoot, bootId: 'boot-idem' });
  const base = {
    provider: 'agy',
    action: 'exec',
    workspaceRoot,
    prompt: 'idempotent task',
    requestId: 'req-1',
    sessionKey: 'sess-idem',
  };

  const first = runningJob(runtime, base);
  assert.equal(first.result.ok, true);
  const jobId = first.result.jobId;

  let secondRunCalls = 0;
  const reused = runtime.submitJob({
    ...base,
    prompt: 'idempotent task\r\n', // 规范化后与首次相同
    run: () => {
      secondRunCalls += 1;
      return 'should not run';
    },
  });
  assert.equal(reused.ok, true);
  assert.equal(reused.reused, true);
  assert.equal(reused.jobId, jobId);
  assert.equal(secondRunCalls, 0, '复用请求不得再次执行 run');
  assert.equal(runtime.listJobs({ provider: 'agy' }).length, 1, '复用不得新建 Job');

  const conflict = runtime.submitJob({ ...base, prompt: 'different task', run: () => 'x' });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, 'IDEMPOTENCY_CONFLICT');
  assert.equal(conflict.existingJobId, jobId);
  assert.equal(conflict.requestId, 'req-1');

  await settle(runtime, first, 'idempotent result');

  // 跨 boot：新运行时从 meta.json 重建 requestIndex。
  const restarted = createJobRuntime({ jobsRoot, bootId: 'boot-idem-2' });
  let crossRunCalls = 0;
  const crossReuse = restarted.submitJob({
    ...base,
    run: () => {
      crossRunCalls += 1;
      return 'should not run';
    },
  });
  assert.equal(crossReuse.ok, true);
  assert.equal(crossReuse.reused, true);
  assert.equal(crossReuse.jobId, jobId);
  assert.equal(crossReuse.status, 'completed');
  assert.equal(crossRunCalls, 0);
  assert.equal(restarted.listJobs({ provider: 'agy' }).length, 1);
});

/* ------------------------------------------------------------------ *
 * 5. 三层并发锁
 * ------------------------------------------------------------------ */

test('三层并发锁：session（workspace 维度）/ thread（target）/ requestId 幂等，终态自动释放', async () => {
  const { jobsRoot, workspaceRoot } = tempJobsRoot('locks');
  const runtime = createJobRuntime({ jobsRoot, bootId: 'boot-locks' });

  /* --- 第二层：逻辑会话锁，锁键含 provider + workspace + sessionKey --- */
  const a = runningJob(runtime, { workspaceRoot, sessionKey: 'sess-1', prompt: 'A' });
  assert.equal(a.result.ok, true);

  const sessionBusy = runtime.submitJob({
    provider: 'agy',
    action: 'exec',
    workspaceRoot,
    sessionKey: 'sess-1',
    prompt: 'B',
    run: () => 'must not run',
  });
  assert.equal(sessionBusy.ok, false);
  assert.equal(sessionBusy.code, 'SESSION_BUSY');
  assert.equal(sessionBusy.busyJobId, a.result.jobId);

  // workspace 不同 → 同一 sessionKey 允许并发。
  const otherWorkspace = runningJob(runtime, {
    workspaceRoot: path.join(workspaceRoot, 'other'),
    sessionKey: 'sess-1',
    prompt: 'C',
  });
  assert.equal(otherWorkspace.result.ok, true);

  // provider 不同 → 同一 sessionKey 允许并发。
  const otherProvider = runningJob(runtime, {
    workspaceRoot,
    sessionKey: 'sess-1',
    provider: 'dsh',
    prompt: 'D',
  });
  assert.equal(otherProvider.result.ok, true);

  /* --- 第三层：物理线程锁，锁键含 provider + threadId --- */
  const threadOwner = runningJob(runtime, { workspaceRoot, threadId: 'th-1', prompt: 'E' });
  assert.equal(threadOwner.result.ok, true);

  const threadBusy = runtime.submitJob({
    provider: 'agy',
    action: 'exec',
    workspaceRoot,
    threadId: 'th-1',
    prompt: 'F',
    run: () => 'must not run',
  });
  assert.equal(threadBusy.ok, false);
  assert.equal(threadBusy.code, 'THREAD_BUSY');
  assert.equal(threadBusy.busyJobId, threadOwner.result.jobId);

  const threadOtherProvider = runningJob(runtime, {
    workspaceRoot,
    threadId: 'th-1',
    provider: 'dsh',
    prompt: 'G',
  });
  assert.equal(threadOtherProvider.result.ok, true);

  /* --- 运行中绑定线程：被占用则 THREAD_BUSY，释放后可绑定 --- */
  const binder = runningJob(runtime, { workspaceRoot, prompt: 'H' });
  const threadHolder = runningJob(runtime, { workspaceRoot, threadId: 'th-2', prompt: 'I' });
  const bindBusy = runtime.bindThreadId(binder.result.jobId, 'th-2');
  assert.equal(bindBusy.ok, false);
  assert.equal(bindBusy.code, 'THREAD_BUSY');
  assert.equal(bindBusy.busyJobId, threadHolder.result.jobId);

  await settle(runtime, threadHolder, 'i done');
  const bindOk = runtime.bindThreadId(binder.result.jobId, 'th-2');
  assert.equal(bindOk.ok, true);
  assert.equal(bindOk.threadId, 'th-2');
  assert.equal(runtime.getJob(binder.result.jobId).job.threadId, 'th-2');
  assert.equal(runtime.bindThreadId(binder.result.jobId, 'th-2').ok, true, '同线程重复绑定幂等');
  assert.equal(runtime.bindThreadId(binder.result.jobId, '   ').code, 'INVALID_ARGUMENT');
  assert.equal(runtime.bindThreadId('job_missing_xyz', 'th-9').code, 'JOB_NOT_FOUND');

  /* --- 终态统一释放锁 --- */
  await settle(runtime, a, 'a done');
  const sessionReuse = runningJob(runtime, { workspaceRoot, sessionKey: 'sess-1', prompt: 'A2' });
  assert.equal(sessionReuse.result.ok, true, '终态必须释放会话锁');

  await settle(runtime, threadOwner, 'e done');
  const threadReuse = runningJob(runtime, { workspaceRoot, threadId: 'th-1', prompt: 'E2' });
  assert.equal(threadReuse.result.ok, true, '终态必须释放线程锁');

  await settle(runtime, binder, 'h done');
  const threadReuse2 = runningJob(runtime, { workspaceRoot, threadId: 'th-2', prompt: 'H2' });
  assert.equal(threadReuse2.result.ok, true, '绑定线程的 Job 终态后也必须释放');

  // 已终态 Job 不能再绑定线程。
  assert.equal(binder.captured.ctx.bindThreadId('th-after-completion').code, 'JOB_TERMINAL');
  const terminalBind = runtime.bindThreadId(a.result.jobId, 'th-100');
  assert.equal(terminalBind.ok, false);
  assert.equal(terminalBind.code, 'JOB_TERMINAL');

  // 收尾：把剩余活跃 Job 全部结束。
  await settle(runtime, otherWorkspace, 'c done');
  await settle(runtime, otherProvider, 'd done');
  await settle(runtime, threadOtherProvider, 'g done');
  await settle(runtime, sessionReuse, 'a2 done');
  await settle(runtime, threadReuse, 'e2 done');
  await settle(runtime, threadReuse2, 'h2 done');
  assert.equal(runtime.listJobs({ status: 'active' }).length, 0);
});

/* ------------------------------------------------------------------ *
 * 6. waitJob 与四类预算
 * ------------------------------------------------------------------ */

test('waitJob 预算：超时返回 waitStatus=timeout 且不取消任务；signal 中止返回 WAIT_ABORTED', async () => {
  const { jobsRoot, workspaceRoot } = tempJobsRoot('wait');
  const runtime = createJobRuntime({ jobsRoot, bootId: 'boot-wait' });

  // waitTimeoutSec 预算生效（未显式传 timeoutMs）。
  const budgetJob = runningJob(runtime, {
    workspaceRoot,
    prompt: 'wait budget',
    budgets: { submitTimeoutSec: 0, waitTimeoutSec: 0.05, stallTimeoutSec: 60, executionTimeoutSec: 120 },
  });
  const startedAt = Date.now();
  const timedOut = await runtime.waitJob(budgetJob.result.jobId);
  assert.equal(timedOut.ok, true);
  assert.equal(timedOut.waitStatus, 'timeout');
  assert.equal(timedOut.taskStatus, 'running');
  assert.equal(timedOut.job.status, 'running', '超时结果只带 taskStatus 与快照，不展开终态字段');
  assert.equal(Date.now() - startedAt >= 40, true, '必须真的等满 waitTimeoutSec 预算');
  assert.equal(fs.existsSync(path.join(jobDir(jobsRoot, budgetJob.result.jobId), 'result.md')), false);

  // 超时不取消任务：任务仍可跑完。
  const budgetDone = await settle(runtime, budgetJob, 'budget done');
  assert.equal(budgetDone.waitStatus, 'completed');

  // 显式 timeoutMs 优先于预算。
  const explicit = runningJob(runtime, { workspaceRoot, prompt: 'explicit timeout' });
  const explicitTimeout = await runtime.waitJob(explicit.result.jobId, { timeoutMs: 30 });
  assert.equal(explicitTimeout.waitStatus, 'timeout');
  assert.equal(runtime.getJob(explicit.result.jobId).job.status, 'running');

  // signal 中止：拒绝等待但不取消 Job。
  const controller = new AbortController();
  const pending = runtime.waitJob(explicit.result.jobId, { signal: controller.signal, timeoutMs: 5000 });
  controller.abort('human gave up');
  const aborted = await pending;
  assert.equal(aborted.ok, false);
  assert.equal(aborted.code, 'WAIT_ABORTED');
  assert.equal(aborted.reason, 'human gave up');
  assert.equal(aborted.taskStatus, 'running');
  assert.equal(runtime.getJob(explicit.result.jobId).job.status, 'running');

  // 已中止的 signal 立即返回。
  const preAborted = new AbortController();
  preAborted.abort();
  const immediateAbort = await runtime.waitJob(explicit.result.jobId, { signal: preAborted.signal });
  assert.equal(immediateAbort.code, 'WAIT_ABORTED');

  // 错误面。
  assert.equal((await runtime.waitJob('job_missing_xyz')).code, 'JOB_NOT_FOUND');
  assert.equal((await runtime.waitJob('../escape')).code, 'INVALID_JOB_ID');

  await settle(runtime, explicit, 'explicit done');
});

test('execution and stall deadlines abort work and terminate owned PIDs before unlocking', async () => {
  for (const budget of ['executionTimeoutSec', 'stallTimeoutSec']) {
    const { jobsRoot, workspaceRoot } = tempJobsRoot(budget);
    const steps = [];
    const sameTarget = { provider: 'agy', action: 'run', workspaceRoot, prompt: 'test', sessionKey: 'one', threadId: 'two' };
    const submitAgain = () => runtime.submitJob({ ...sameTarget, run: () => 'next' });
    const runtime = createJobRuntime({ jobsRoot, killPid(pid) {
      steps.push(pid, submitAgain().code);
    } });
    const late = makeGate();
    const job = runtime.submitJob({
      ...sameTarget,
      budgets: { [budget]: 0.05 },
      run(ctx) {
        ctx.signal.addEventListener('abort', () => steps.push('abort'), { once: true });
        ctx.registerPid(12345);
        ctx.registerPid(12346);
        ctx.unregisterPid(12346);
        return late.promise;
      },
    });
    const waited = await runtime.waitJob(job.jobId, { timeoutMs: 3000 });
    assert.equal(waited.taskStatus, 'timed_out');
    assert.deepEqual(steps, ['abort', 12345, 'SESSION_BUSY']);
    late.resolve('too late');
    const next = submitAgain();
    assert.equal(next.ok, true);
    assert.equal((await runtime.waitJob(next.jobId, { timeoutMs: 3000 })).taskStatus, 'completed');
    assert.equal(runtime.getJob(job.jobId).status, 'timed_out');
  }
});

test('budgets 生效：executionTimeoutSec → EXECUTION_TIMEOUT，stallTimeoutSec → STALL_TIMEOUT，0 关闭', async () => {
  const { jobsRoot, workspaceRoot } = tempJobsRoot('budgets');
  const runtime = createJobRuntime({ jobsRoot, bootId: 'boot-budgets' });

  // execution 预算到期。
  const execJob = runningJob(runtime, {
    workspaceRoot,
    prompt: 'exec budget',
    budgets: { submitTimeoutSec: 0, waitTimeoutSec: 60, stallTimeoutSec: 60, executionTimeoutSec: 0.05 },
  });
  const execWait = await runtime.waitJob(execJob.result.jobId, { timeoutMs: 5000 });
  assert.equal(execWait.waitStatus, 'timed_out');
  assert.equal(execWait.error.code, 'EXECUTION_TIMEOUT');
  const execMeta = readMeta(jobsRoot, execJob.result.jobId);
  assert.equal(execMeta.status, 'timed_out');
  assert.equal(execMeta.error.code, 'EXECUTION_TIMEOUT');
  assert.match(readJobFile(jobsRoot, execJob.result.jobId, 'result.md'), /^# Job timed_out/);
  assert.equal(runtime.listJobs({ status: 'active' }).length, 0, 'timed_out 必须释放并发锁');

  // stall 预算到期（无活动）。
  const stallJob = runningJob(runtime, {
    workspaceRoot,
    prompt: 'stall budget',
    budgets: { submitTimeoutSec: 0, waitTimeoutSec: 60, stallTimeoutSec: 0.05, executionTimeoutSec: 60 },
  });
  const stallWait = await runtime.waitJob(stallJob.result.jobId, { timeoutMs: 5000 });
  assert.equal(stallWait.waitStatus, 'timed_out');
  assert.equal(stallWait.error.code, 'STALL_TIMEOUT');

  // stallTimeoutSec=0 关闭失速计时器。
  const noStall = runningJob(runtime, {
    workspaceRoot,
    prompt: 'no stall',
    budgets: { submitTimeoutSec: 0, waitTimeoutSec: 60, stallTimeoutSec: 0, executionTimeoutSec: 0 },
  });
  const stillRunning = await runtime.waitJob(noStall.result.jobId, { timeoutMs: 120 });
  assert.equal(stillRunning.waitStatus, 'timeout');
  assert.equal(runtime.getJob(noStall.result.jobId).job.status, 'running');
  const touched = runtime.touchActivity(noStall.result.jobId, 'progress note');
  assert.equal(touched.ok, true);
  assert.equal(runtime.getJob(noStall.result.jobId).job.progress, 'progress note');
  await settle(runtime, noStall, 'no stall done');
});

/* ------------------------------------------------------------------ *
 * 7. cancelJob
 * ------------------------------------------------------------------ */

test('cancelJob：abort + 注入 killPid + 原子落盘 cancelled + 释放锁 + 终态幂等', async () => {
  const { jobsRoot, workspaceRoot } = tempJobsRoot('cancel');
  const killed = [];
  const runtime = createJobRuntime({
    jobsRoot,
    bootId: 'boot-cancel',
    killPid: (pid) => {
      killed.push(pid);
      return { ok: true, pid };
    },
  });

  const job = runningJob(runtime, { workspaceRoot, sessionKey: 'sess-cancel', prompt: 'cancel me' });
  const jobId = job.result.jobId;
  assert.equal(job.captured.ctx.registerPid(4343).ok, true);
  assert.equal(job.captured.ctx.signal.aborted, false);

  const cancelled = runtime.cancelJob(jobId, { reason: 'user_stop' });
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.alreadyTerminal, false);
  assert.equal(cancelled.status, 'cancelled');
  assert.deepEqual(killed, [4343], '只终止本 Job 登记过的 PID');
  assert.equal(job.captured.ctx.signal.aborted, true);
  assert.equal(job.captured.ctx.signal.reason, 'user_stop');

  const meta = readMeta(jobsRoot, jobId);
  assert.equal(meta.status, 'cancelled');
  assert.equal(meta.cancelReason, 'user_stop');
  assert.equal(meta.error.code, 'CANCELLED');
  assert.match(readJobFile(jobsRoot, jobId, 'result.md'), /^# Job cancelled/);
  assert.match(readJobFile(jobsRoot, jobId, 'result.md'), /user_stop/);

  // 终态幂等：不重复 kill。
  const twice = runtime.cancelJob(jobId, { reason: 'again' });
  assert.equal(twice.alreadyTerminal, true);
  assert.deepEqual(killed, [4343]);
  assert.equal(readMeta(jobsRoot, jobId).cancelReason, 'user_stop');

  // 取消释放会话锁。
  const afterCancel = runningJob(runtime, { workspaceRoot, sessionKey: 'sess-cancel', prompt: 'next' });
  assert.equal(afterCancel.result.ok, true);

  // 错误面。
  assert.equal(runtime.cancelJob('job_missing_xyz').code, 'JOB_NOT_FOUND');
  assert.equal(runtime.cancelJob('../escape').code, 'INVALID_JOB_ID');

  await settle(runtime, afterCancel, 'next done');

  // killPid 抛错也必须完成终态收口。
  const throwRuntime = createJobRuntime({
    jobsRoot: tempJobsRoot('cancel-throw').jobsRoot,
    bootId: 'boot-cancel-throw',
    killPid: () => {
      throw new Error('access denied');
    },
  });
  const throwJob = runningJob(throwRuntime, { prompt: 'kill throws' });
  assert.equal(throwJob.captured.ctx.registerPid(5151).ok, true);
  const throwCancelled = throwRuntime.cancelJob(throwJob.result.jobId, { reason: 'forced' });
  assert.equal(throwCancelled.status, 'cancelled');
});

test('cancelJob detached：跨重启只收口磁盘状态，绝不按 PID 杀进程', () => {
  const { jobsRoot } = tempJobsRoot('cancel-detached');
  const jobId = 'job_detached_running';
  writeRawJob(jobsRoot, jobId, { status: 'running', bootId: 'boot-previous', pids: [777001] });

  const killed = [];
  const runtime = createJobRuntime({
    jobsRoot,
    bootId: 'boot-detached',
    killPid: (pid) => {
      killed.push(pid);
      return { ok: true, pid };
    },
  });

  const cancelled = runtime.cancelJob(jobId, { reason: 'restart cleanup' });
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.detached, true);
  assert.equal(cancelled.status, 'cancelled');
  assert.deepEqual(killed, [], '跨重启遗留 PID 不属于本流程，不得杀');
  const meta = readMeta(jobsRoot, jobId);
  assert.equal(meta.status, 'cancelled');
  assert.equal(meta.cancelReason, 'restart cleanup');
  assert.equal(meta.error.code, 'CANCELLED');

  // 磁盘上的终态 Job：幂等返回 alreadyTerminal。
  writeRawJob(jobsRoot, 'job_detached_done', { status: 'completed', bootId: 'boot-previous' });
  const done = runtime.cancelJob('job_detached_done');
  assert.equal(done.ok, true);
  assert.equal(done.alreadyTerminal, true);
  assert.equal(done.status, 'completed');
  assert.deepEqual(killed, []);
});

/* ------------------------------------------------------------------ *
 * 8. 重启对账
 * ------------------------------------------------------------------ */

test('reconcileOrphanedJobs：旧 boot 残留 running/queued → orphaned，终态与当前 boot 不动，且不碰 PID', () => {
  const { jobsRoot } = tempJobsRoot('reconcile');
  writeRawJob(jobsRoot, 'job_left_running', { status: 'running', bootId: 'boot-previous', pids: [777002] });
  writeRawJob(jobsRoot, 'job_left_queued', { status: 'queued', bootId: 'boot-previous', startedAt: null });
  writeRawJob(jobsRoot, 'job_already_done', { status: 'completed', bootId: 'boot-previous' });

  const killed = [];
  const runtime = createJobRuntime({
    jobsRoot,
    bootId: 'boot-current',
    killPid: (pid) => {
      killed.push(pid);
      return { ok: true, pid };
    },
  });
  writeRawJob(jobsRoot, 'job_current_boot', { status: 'running', bootId: runtime.bootId });

  const report = runtime.reconcileOrphanedJobs();
  assert.equal(report.ok, true);
  assert.equal(report.bootId, 'boot-current');
  assert.deepEqual([...report.orphanedIds].sort(), ['job_left_queued', 'job_left_running']);
  assert.equal(report.orphanedCount, 2);
  assert.equal(report.scannedCount, 4);
  assert.equal(report.skipped.some((entry) => entry.jobId === 'job_already_done' && entry.reason === 'terminal'), true);
  assert.equal(report.skipped.some((entry) => entry.jobId === 'job_current_boot' && entry.reason === 'current_boot'), true);
  assert.deepEqual(killed, [], '对账只改状态，不得杀任何 PID');

  for (const jobId of ['job_left_running', 'job_left_queued']) {
    const meta = readMeta(jobsRoot, jobId);
    assert.equal(meta.status, 'orphaned');
    assert.equal(meta.error.code, 'ORPHANED_AFTER_RESTART');
    assert.match(readJobFile(jobsRoot, jobId, 'result.md'), /^# Job orphaned/);
    assert.equal(runtime.getJob(jobId).status, 'orphaned');
  }

  // 终态 Job 与当前 boot 的 Job 均不受影响。
  assert.equal(readMeta(jobsRoot, 'job_already_done').status, 'completed');
  assert.equal(fs.existsSync(path.join(jobDir(jobsRoot, 'job_already_done'), 'result.md')), false);
  assert.equal(readMeta(jobsRoot, 'job_current_boot').status, 'running');

  // 对账幂等：已 orphaned 的 Job 不会被再次处理。
  const second = runtime.reconcileOrphanedJobs();
  assert.equal(second.orphanedCount, 0);
  assert.equal(second.skipped.filter((entry) => entry.reason === 'terminal').length >= 3, true);

  // 对账发布的终态事件可被消费。
  const events = runtime.getPendingEvents();
  assert.equal(events.length, 2);
  assert.deepEqual(events.map((event) => event.jobId).sort(), ['job_left_queued', 'job_left_running']);
});

/* ------------------------------------------------------------------ *
 * 9. 终态事件 / ack / 回放
 * ------------------------------------------------------------------ */

test('终态事件：eventId/eventSeq 幂等 ack、按 jobId 过滤、跨重启回放', async () => {
  const { jobsRoot, workspaceRoot } = tempJobsRoot('events');
  const runtime = createJobRuntime({ jobsRoot, bootId: 'boot-events' });

  const first = runningJob(runtime, { workspaceRoot, prompt: 'event one' });
  await settle(runtime, first, 'event one result');

  const pending = runtime.getPendingEvents();
  assert.equal(pending.length, 1);
  const event = pending[0];
  assert.match(event.eventId, /^evt_/);
  assert.equal(event.eventSeq, 1);
  assert.equal(event.jobId, first.result.jobId);
  assert.equal(event.provider, 'agy');
  assert.equal(event.status, 'completed');
  assert.equal(event.acknowledgedAt, null);
  assert.equal(event.bootId, 'boot-events');
  assert.match(event.title, new RegExp(first.result.jobId));
  assert.equal(event.resultPath, path.join(jobDir(jobsRoot, first.result.jobId), 'result.md'));
  assert.equal(typeof event.deliveredAt, 'string');

  const ack1 = runtime.ackEvent(event.eventId);
  assert.equal(ack1.ok, true);
  assert.equal(ack1.alreadyAcknowledged, false);
  assert.equal(ack1.event.eventId, event.eventId);
  assert.equal(typeof ack1.event.acknowledgedAt, 'string');

  const ack2 = runtime.ackEvent(event.eventId);
  assert.equal(ack2.ok, true);
  assert.equal(ack2.alreadyAcknowledged, true);
  assert.equal(ack2.event.acknowledgedAt, ack1.event.acknowledgedAt, '重复 ack 不得改写首次时间');

  assert.equal(runtime.getPendingEvents().length, 0);
  const acknowledged = runtime.getPendingEvents({ includeAcknowledged: true });
  assert.equal(acknowledged.length, 1);
  assert.equal(acknowledged[0].acknowledgedAt, ack1.event.acknowledgedAt);

  assert.equal(runtime.ackEvent('evt_missing').code, 'EVENT_NOT_FOUND');
  assert.equal(runtime.ackEvent('').code, 'INVALID_ARGUMENT');

  // 事件序号单调递增，且可按 jobId 过滤。
  const second = runningJob(runtime, { workspaceRoot, prompt: 'event two' });
  await settle(runtime, second, 'event two result');
  const pendingSecond = runtime.getPendingEvents();
  assert.equal(pendingSecond.length, 1);
  assert.equal(pendingSecond[0].jobId, second.result.jobId);
  assert.equal(pendingSecond[0].eventSeq > event.eventSeq, true);
  assert.equal(runtime.getPendingEvents({ jobId: second.result.jobId }).length, 1);
  assert.equal(runtime.getPendingEvents({ jobId: first.result.jobId }).length, 0);

  // 事件落盘在 jobsRoot 根级，不污染 Job 目录。
  const eventsPath = path.join(jobsRoot, '_events.json');
  assert.equal(fs.existsSync(eventsPath), true);
  const eventsFile = JSON.parse(fs.readFileSync(eventsPath, 'utf8'));
  assert.equal(eventsFile.version, 1);
  assert.equal(eventsFile.lastEventSeq >= 2, true);
  assert.deepEqual(jobDirEntries(jobsRoot, first.result.jobId), ['meta.json', 'result.md', 'task.md']);

  // 跨重启回放：新运行时从 _events.json 恢复事件与 ack 状态。
  const restarted = createJobRuntime({ jobsRoot, bootId: 'boot-events-2' });
  const replay = restarted.getPendingEvents({ includeAcknowledged: true });
  assert.equal(replay.length, 2);
  const replayed = replay.find((candidate) => candidate.eventId === event.eventId);
  assert.equal(replayed.acknowledgedAt, ack1.event.acknowledgedAt, 'ack 状态必须持久化');
  assert.equal(restarted.getPendingEvents().length, 1, '仅未确认事件计入 pending');
});

/* ------------------------------------------------------------------ *
 * 10. shutdownAll 与共享运行时
 * ------------------------------------------------------------------ */

test('shared runtime key survives creation of a jobs directory under an aliased parent', () => {
  const { jobsRoot } = tempJobsRoot('alias');
  const parent = path.dirname(jobsRoot);
  const real = path.join(parent, 'real');
  const alias = path.join(parent, 'alias');
  fs.mkdirSync(real);
  fs.symlinkSync(real, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const options = { jobsRoot: path.join(alias, 'nested', 'jobs') };
  const before = getSharedRuntime(options);
  fs.mkdirSync(options.jobsRoot, { recursive: true });
  assert.equal(getSharedRuntime(options), before);
  assert.equal(getSharedRuntime({ jobsRoot: path.join(real, 'nested', 'jobs') }), before);
  resetSharedRuntimes();
});

test('shutdownAll 取消全部活跃 Job；共享运行时按 jobsRoot 缓存', async () => {
  const { jobsRoot, workspaceRoot } = tempJobsRoot('shutdown');
  const runtime = createJobRuntime({ jobsRoot, bootId: 'boot-shutdown' });

  const done = runningJob(runtime, { workspaceRoot, prompt: 'already done' });
  await settle(runtime, done, 'done');
  const a = runningJob(runtime, { workspaceRoot, sessionKey: 'sess-a', prompt: 'active A' });
  const b = runningJob(runtime, { workspaceRoot, sessionKey: 'sess-b', prompt: 'active B' });
  assert.equal(runtime.listJobs({ status: 'active' }).length, 2);

  const report = runtime.shutdownAll({ reason: 'bridge_away' });
  assert.equal(report.ok, true);
  assert.equal(report.reason, 'bridge_away');
  assert.equal(report.count, 2);
  assert.deepEqual([...report.cancelledIds].sort(), [a.result.jobId, b.result.jobId].sort());
  assert.deepEqual(report.failed, []);
  assert.equal(runtime.listJobs({ status: 'active' }).length, 0);

  for (const job of [a, b]) {
    const waited = await runtime.waitJob(job.result.jobId);
    assert.equal(waited.waitStatus, 'cancelled');
    assert.equal(readMeta(jobsRoot, job.result.jobId).cancelReason, 'bridge_away');
  }
  assert.equal(runtime.shutdownAll().count, 0, '无活跃 Job 时幂等返回空列表');

  // 共享运行时：同一 jobsRoot 复用同一实例，reset 后重建。
  resetSharedRuntimes();
  const sharedA = getSharedRuntime({ jobsRoot });
  const sharedB = getSharedRuntime({ jobsRoot });
  assert.equal(sharedA instanceof JobRuntime, true);
  assert.equal(sharedA, sharedB);
  assert.notEqual(getSharedRuntime({ jobsRoot: path.join(jobsRoot, 'other') }), sharedA);
  resetSharedRuntimes();
  assert.notEqual(getSharedRuntime({ jobsRoot }), sharedA);

  // 模块级便捷函数走共享运行时。
  const sharedJobsRoot = tempJobsRoot('shared').jobsRoot;
  resetSharedRuntimes();
  const submitted = submitJob({
    jobsRoot: sharedJobsRoot,
    provider: 'agy',
    action: 'exec',
    workspaceRoot,
    prompt: 'module level',
    run: () => 'module result',
  });
  assert.equal(submitted.ok, true);
  const sharedWait = await waitJob(submitted.jobId, { jobsRoot: sharedJobsRoot, timeoutMs: 5000 });
  assert.equal(sharedWait.status, 'completed');
  assert.equal(sharedWait.waitStatus, 'completed');
  assert.equal(getJob(submitted.jobId, { jobsRoot: sharedJobsRoot }).status, 'completed');
  assert.equal(listJobs({ jobsRoot: sharedJobsRoot }).some((job) => job.jobId === submitted.jobId), true);
  assert.equal(touchActivity(submitted.jobId, 'late', { jobsRoot: sharedJobsRoot }).code, 'JOB_TERMINAL');
  assert.equal(bindThreadId(submitted.jobId, 'th-x', { jobsRoot: sharedJobsRoot }).code, 'JOB_TERMINAL');
  assert.equal(cancelJob(submitted.jobId, { jobsRoot: sharedJobsRoot }).alreadyTerminal, true);
  assert.equal(reconcileOrphanedJobs({ jobsRoot: sharedJobsRoot }).orphanedCount, 0);
  assert.equal(shutdownAll({ jobsRoot: sharedJobsRoot }).count, 0);
  assert.equal(ackEvent('evt_missing', { jobsRoot: sharedJobsRoot }).code, 'EVENT_NOT_FOUND');
  assert.equal(getPendingEvents({ jobsRoot: sharedJobsRoot }).length, 1);
});
