/**
 * B1 — 双端仓 JobRuntime 跨实例隔离（F1 验收）。
 *
 * 被测：`dsh-plugin/lib/job-runtime.mjs` 的实例持有者租约与启动对账保护。
 *
 * 覆盖验收 B1：
 *   1. 两个不同 bootId 的运行时共用同一任务目录：实例 A 运行中的任务不被实例 B
 *      判为孤儿，A 完成后两方读到一致的 completed 终态；
 *   2. 对调启动顺序（B 先运行、A 后对账）结论仍一致；
 *   3. 持有者真实退出（注入 isPidAlive: () => false 且租约过期）后，新实例把
 *      遗留的运行中任务正确收口为 orphaned；
 *   4. PID 仍存活（即使租约过期）或租约仍新鲜（即使 PID 不可见）均不得收口；
 *   5. 共享 JobRuntime 按规范化 jobsRoot 复用同一实例（Host 内单一内存副本）。
 *
 * 纪律：全程只写 `os.tmpdir()` 下的独立临时目录，严禁触碰真实 `$HOME`；
 *       不 spawn 任何子进程，`killPid` 注入为抛错桩。
 */

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  createJobRuntime,
  getSharedRuntime,
  resetSharedRuntimes,
  resolveOwnerLeasePath,
} from '../dsh-plugin/lib/job-runtime.mjs';

const tempRoots = [];

after(() => {
  resetSharedRuntimes();
  for (const root of tempRoots) {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      /* 临时目录清理失败不影响测试结论 */
    }
  }
});

function makeJobsRoot(label) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `b1-job-runtime-${label}-`));
  tempRoots.push(root);
  return root;
}

function makeRuntime(jobsRoot, bootId, options = {}) {
  return createJobRuntime({
    jobsRoot,
    bootId,
    // 默认不跑心跳，避免测试结束后还有定时器写临时目录；需要新鲜租约时由 TTL 保证。
    leaseHeartbeatMs: 0,
    killPid: () => {
      throw new Error('B1 测试禁止终止真实 PID');
    },
    ...options,
  });
}

function readLease(jobsRoot, bootId) {
  const leasePath = resolveOwnerLeasePath(jobsRoot, bootId);
  return { leasePath, lease: JSON.parse(fs.readFileSync(leasePath, 'utf8')) };
}

function startRunningJob(runtime, label) {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const submitted = runtime.submitJob({
    provider: 'agy',
    action: 'exec',
    workspaceRoot: path.join(runtime.jobsRoot, 'workspace'),
    prompt: `b1 running job ${label}`,
    budgets: { submitTimeoutSec: 0, stallTimeoutSec: 0, executionTimeoutSec: 0, waitTimeoutSec: 0 },
    run: () => gate,
  });
  assert.equal(submitted.ok, true, `submitJob 失败: ${JSON.stringify(submitted)}`);
  assert.equal(submitted.status, 'running');
  return { jobId: submitted.jobId, release };
}

function delay(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function assertCrossInstanceIsolation({ firstBoot, secondBoot, label }) {
  const jobsRoot = makeJobsRoot(label);
  const first = makeRuntime(jobsRoot, firstBoot);
  const running = startRunningJob(first, label);

  // 持有者租约必须先在共享任务目录落盘，且字段齐全。
  const { lease } = readLease(jobsRoot, firstBoot);
  assert.equal(lease.bootId, firstBoot);
  assert.equal(lease.pid, process.pid);
  assert.equal(Number.isFinite(lease.startedAt), true);
  assert.equal(Number.isFinite(lease.heartbeatAt), true);
  assert.equal(typeof lease.instanceTag, 'string');
  assert.notEqual(lease.instanceTag.length, 0);
  assert.equal(lease.released, false);

  // 第二个实例启动对账：必须识别出 owner 仍存活，跳过接管。
  const second = makeRuntime(jobsRoot, secondBoot);
  const report = second.reconcileOrphanedJobs();
  assert.equal(report.ok, true);
  assert.equal(report.orphanedCount, 0);
  assert.equal(report.orphanedIds.includes(running.jobId), false);
  assert.equal(report.ownerAliveIds.includes(running.jobId), true);
  const skip = report.skipped.find((entry) => entry.jobId === running.jobId);
  assert.ok(skip, '对账结果必须记录被跳过的任务');
  assert.equal(skip.reason, 'owner_alive');
  assert.equal(skip.ownerPidAlive, true);
  assert.equal(skip.ownerReleased, false);
  assert.equal(second.getJob(running.jobId).status, 'running');
  assert.equal(first.getJob(running.jobId).status, 'running');

  // A 完成：两方从各自视角都必须读到一致 completed 终态。
  running.release('b1 result');
  const waited = await first.waitJob(running.jobId, { timeoutMs: 5000 });
  assert.equal(waited.ok, true);
  assert.equal(waited.waitStatus, 'completed');
  assert.equal(first.getJob(running.jobId).status, 'completed');
  assert.equal(second.getJob(running.jobId).status, 'completed');
  const listed = second.listJobs({});
  const listedJob = listed.find((job) => job.jobId === running.jobId);
  assert.ok(listedJob, '第二个实例的 listJobs 必须能看到该任务');
  assert.equal(listedJob.status, 'completed');

  first.shutdownAll();
  second.shutdownAll();
}

test('B1-1 实例 A 先运行、实例 B 后启动对账：不误判孤儿，A 完成后两方一致 completed', async () => {
  await assertCrossInstanceIsolation({
    firstBoot: 'boot-b1-a',
    secondBoot: 'boot-b1-b',
    label: 'a-then-b',
  });
});

test('B1-2 对调启动顺序：实例 B 先运行、实例 A 后启动对账，结论仍一致', async () => {
  await assertCrossInstanceIsolation({
    firstBoot: 'boot-b1-b-rev',
    secondBoot: 'boot-b1-a-rev',
    label: 'b-then-a',
  });
});

test('B1-3 持有者真实退出（PID 不存活 + 租约过期）后，新实例正确收口为 orphaned', async () => {
  const jobsRoot = makeJobsRoot('expired');
  const dead = makeRuntime(jobsRoot, 'boot-b1-dead', { leaseTtlMs: 30, leaseHeartbeatMs: 0 });
  const running = startRunningJob(dead, 'expired');
  const { lease } = readLease(jobsRoot, 'boot-b1-dead');
  assert.equal(lease.released, false);

  // 模拟进程已退出：心跳停止 → 等待租约自然过期，并让观察者看不到存活 PID。
  await delay(80);
  const successor = makeRuntime(jobsRoot, 'boot-b1-successor', {
    isPidAlive: () => false,
  });
  const report = successor.reconcileOrphanedJobs();
  assert.equal(report.ok, true);
  assert.equal(report.ownerAliveCount, 0);
  assert.equal(report.orphanedCount, 1);
  assert.deepEqual([...report.orphanedIds], [running.jobId]);

  const job = successor.getJob(running.jobId);
  assert.equal(job.status, 'orphaned');
  assert.equal(job.error.code, 'ORPHANED_AFTER_RESTART');

  const meta = JSON.parse(fs.readFileSync(path.join(jobsRoot, running.jobId, 'meta.json'), 'utf8'));
  assert.equal(meta.status, 'orphaned');
  assert.equal(meta.error.code, 'ORPHANED_AFTER_RESTART');
});

test('B1-4 租约过期但持有者 PID 仍存活：不得收口', async () => {
  const jobsRoot = makeJobsRoot('pid-alive');
  const holder = makeRuntime(jobsRoot, 'boot-b1-pid-alive', { leaseTtlMs: 25, leaseHeartbeatMs: 0 });
  const running = startRunningJob(holder, 'pid-alive');
  await delay(70);

  const observer = makeRuntime(jobsRoot, 'boot-b1-pid-observer', {
    isPidAlive: () => true,
  });
  const report = observer.reconcileOrphanedJobs();
  assert.equal(report.orphanedCount, 0);
  assert.equal(report.ownerAliveIds.includes(running.jobId), true);
  const skip = report.skipped.find((entry) => entry.jobId === running.jobId);
  assert.equal(skip.reason, 'owner_alive');
  assert.equal(skip.ownerPidAlive, true);
  assert.equal(skip.ownerLeaseFresh, false);
  assert.equal(observer.getJob(running.jobId).status, 'running');

  holder.shutdownAll();
  observer.shutdownAll();
});

test('B1-5 PID 不存活但租约仍新鲜：不得收口', async () => {
  const jobsRoot = makeJobsRoot('lease-fresh');
  const holder = makeRuntime(jobsRoot, 'boot-b1-fresh', { leaseTtlMs: 30_000, leaseHeartbeatMs: 0 });
  const running = startRunningJob(holder, 'lease-fresh');

  const observer = makeRuntime(jobsRoot, 'boot-b1-fresh-observer', {
    isPidAlive: () => false,
  });
  const report = observer.reconcileOrphanedJobs();
  assert.equal(report.orphanedCount, 0);
  assert.equal(report.ownerAliveIds.includes(running.jobId), true);
  const skip = report.skipped.find((entry) => entry.jobId === running.jobId);
  assert.equal(skip.reason, 'owner_alive');
  assert.equal(skip.ownerPidAlive, false);
  assert.equal(skip.ownerLeaseFresh, true);
  assert.equal(observer.getJob(running.jobId).status, 'running');

  holder.shutdownAll();
  observer.shutdownAll();
});

test('B1-6 共享 JobRuntime 按规范化 jobsRoot 复用同一实例（Host 内单一内存副本）', () => {
  const jobsRoot = makeJobsRoot('shared');
  resetSharedRuntimes();
  const first = getSharedRuntime({ jobsRoot });
  const trailingSeparator = getSharedRuntime({ jobsRoot: `${jobsRoot}${path.sep}` });
  assert.equal(trailingSeparator, first);
  if (process.platform === 'win32') {
    assert.equal(getSharedRuntime({ jobsRoot: jobsRoot.toUpperCase() }), first);
  }
  resetSharedRuntimes();
});
