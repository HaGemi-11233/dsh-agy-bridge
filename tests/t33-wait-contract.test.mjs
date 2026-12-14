/**
 * T33 unified wait contract suite (dual bridge: AGY + DSH).
 *
 * Mirrors the shared-core contract that the three-end bridge publishes, adapted
 * to this bridge's two drivers:
 *   - `runOrdered` / `waitStatus` behave exactly as the pre-contract protocol
 *     (`bridge-server.mjs` imports both by name);
 *   - `normalizeWaitOutcome` keeps "did this wait call end?" separate from
 *     "what is the task doing?" and flags timeout-while-running as normal;
 *   - `computeEffectiveWaitBudget` clamps per caller cap and host deadline and
 *     never returns less than the min-wait floor;
 *   - `waitForTarget` finishes fast, times out without cancelling, honours
 *     AbortSignal, and surfaces poll / predicate failures;
 *   - the module carries no third caller and no driver dependency.
 *
 * Everything is in-process: `node:test` + `node:assert/strict`, no child
 * process, no network, no sandbox writes.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import {
  ACTIVE_TASK_STATUSES,
  CALLER_WAIT_CAPS,
  DEFAULT_MIN_WAIT_MS,
  DEFAULT_REQUESTED_WAIT_MS,
  DEFAULT_TRANSPORT_MARGIN_MS,
  TASK_STATUSES,
  TERMINAL_TASK_STATUSES,
  WAIT_STATUSES,
  computeEffectiveWaitBudget,
  isTerminalTaskStatus,
  normalizeWaitOutcome,
  runOrdered,
  waitForTarget,
  waitStatus,
} from '../dsh-plugin/lib/wait-contract.mjs';

const CONTRACT_URL = new URL('../dsh-plugin/lib/wait-contract.mjs', import.meta.url);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// --- Legacy exports: 100% backward compatible ------------------------------

test('legacy waitStatus keeps the pre-contract protocol values', () => {
  assert.equal(waitStatus.length, 2, 'default `stalled` must stay the third param');

  const cases = [
    [true, false, false, 'still_running'],
    [true, true, false, 'still_running'],
    [false, true, false, 'completed'],
    [false, false, false, 'timeout'],
    [true, false, true, 'stalled'],
    [true, true, true, 'stalled'],
    [false, false, true, 'stalled'],
  ];
  for (const [running, hasReply, stalled, expected] of cases) {
    assert.equal(waitStatus(running, hasReply, stalled), expected);
  }

  // Omitted `stalled` defaults to false.
  assert.equal(waitStatus(false, true), 'completed');
  assert.equal(waitStatus(true, false), 'still_running');
});

test('legacy runOrdered keeps order, isolates throwers, and caps concurrency', async () => {
  assert.equal(runOrdered.length, 3);

  let inFlight = 0;
  let peak = 0;
  const started = [];
  const results = await runOrdered([1, 2, 3, 4, 5], 2, async (value) => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    started.push(value);
    await sleep(5);
    inFlight -= 1;
    if (value === 3) throw new Error('target 3 blew up');
    return value * 10;
  });

  assert.deepEqual(results, [10, 20, null, 40, 50]);
  assert.deepEqual(started, [1, 2, 3, 4, 5], 'targets are dispatched in order');
  assert.ok(peak >= 1 && peak <= 2, `peak concurrency was ${peak}`);

  assert.deepEqual(await runOrdered([], 4, async () => 'never'), []);
  const single = await runOrdered(['only'], 8, async (value) => value.toUpperCase());
  assert.deepEqual(single, ['ONLY']);
});

// --- Status enums ----------------------------------------------------------

test('exports frozen wait and task status enums', () => {
  assert.ok(Object.isFrozen(WAIT_STATUSES));
  assert.ok(Object.isFrozen(TASK_STATUSES));
  assert.ok(Object.isFrozen(TERMINAL_TASK_STATUSES));
  assert.ok(TERMINAL_TASK_STATUSES instanceof Set);

  assert.deepEqual([...WAIT_STATUSES], ['completed', 'timeout', 'stalled', 'interrupted', 'error']);
  assert.deepEqual([...TASK_STATUSES], [
    'queued',
    'starting',
    'running',
    'waiting_input',
    'finalizing',
    'completed',
    'failed',
    'cancelled',
    'timed_out',
    'orphaned',
  ]);
  assert.deepEqual(
    [...TERMINAL_TASK_STATUSES].sort(),
    ['cancelled', 'completed', 'failed', 'orphaned', 'timed_out'].sort(),
  );
  assert.deepEqual(
    [...ACTIVE_TASK_STATUSES],
    ['queued', 'starting', 'running', 'waiting_input', 'finalizing'],
  );

  for (const status of TERMINAL_TASK_STATUSES) {
    assert.equal(isTerminalTaskStatus(status), true, status);
  }
  for (const status of ACTIVE_TASK_STATUSES) {
    assert.equal(isTerminalTaskStatus(status), false, status);
  }
  assert.equal(isTerminalTaskStatus('bogus'), false);
  assert.equal(isTerminalTaskStatus(undefined), false);

  assert.equal(DEFAULT_MIN_WAIT_MS, 1_000);
  assert.equal(DEFAULT_TRANSPORT_MARGIN_MS, 15_000);
  assert.equal(DEFAULT_REQUESTED_WAIT_MS, 120_000);
});

// --- Layered time budget ---------------------------------------------------

test('computeEffectiveWaitBudget clamps AGY to its caller cap', () => {
  assert.equal(CALLER_WAIT_CAPS.agy.defaultMs, 120_000);
  assert.equal(CALLER_WAIT_CAPS.agy.capMs, 240_000);
  assert.equal(CALLER_WAIT_CAPS.agy.hostDeadlineMs, 360_000);

  const budget = computeEffectiveWaitBudget({ caller: 'agy', requestedWaitMs: 300_000 });

  assert.equal(budget.requestedWaitMs, 300_000);
  assert.equal(budget.effectiveWaitMs, 240_000);
  assert.equal(budget.clamped, true);
  assert.equal(budget.clampReason, 'caller_wait_cap');
  assert.equal(budget.caller, 'agy');
  assert.equal(budget.callerWaitCapMs, 240_000);
  assert.equal(budget.remainingHostDeadlineMs, 360_000);
  assert.equal(budget.transportMarginMs, 15_000);

  // 210s 落在 240s 上限之内：不得被夹紧，也不得虚报 clampReason。
  const underCap = computeEffectiveWaitBudget({ caller: 'agy', requestedWaitMs: 210_000 });
  assert.equal(underCap.requestedWaitMs, 210_000);
  assert.equal(underCap.effectiveWaitMs, 210_000);
  assert.equal(underCap.clamped, false);
  assert.equal(underCap.clampReason, '');
  assert.equal(underCap.callerWaitCapMs, 240_000);

  const secondsForm = computeEffectiveWaitBudget({ caller: 'agy', requestedWaitSec: 300 });
  assert.equal(secondsForm.requestedWaitMs, 300_000);
  assert.equal(secondsForm.effectiveWaitMs, 240_000);
  assert.equal(secondsForm.clampReason, 'caller_wait_cap');

  const underCapSeconds = computeEffectiveWaitBudget({ caller: 'agy', requestedWaitSec: 210 });
  assert.equal(underCapSeconds.effectiveWaitMs, 210_000);
  assert.equal(underCapSeconds.clamped, false);

  // Caller matching is case/space tolerant.
  const noisy = computeEffectiveWaitBudget({ caller: '  AGY ', requestedWaitMs: 300_000 });
  assert.equal(noisy.caller, 'agy');
  assert.equal(noisy.effectiveWaitMs, 240_000);
});

test('computeEffectiveWaitBudget clamps DSH against both its cap and host margin', () => {
  assert.equal(CALLER_WAIT_CAPS.dsh.defaultMs, 240_000);
  assert.equal(CALLER_WAIT_CAPS.dsh.capMs, 600_000);
  assert.equal(CALLER_WAIT_CAPS.dsh.hostDeadlineMs, 600_000);

  // DSH's own host deadline is tighter than its declared caller cap.
  const capped = computeEffectiveWaitBudget({ caller: 'dsh', requestedWaitMs: 700_000 });
  assert.equal(capped.requestedWaitMs, 700_000);
  assert.equal(capped.caller, 'dsh');
  assert.equal(capped.callerWaitCapMs, 600_000);
  assert.equal(capped.effectiveWaitMs, 585_000);
  assert.equal(capped.clamped, true);
  assert.equal(capped.clampReason, 'host_deadline_margin');

  // An explicit cap larger than the host allowance still loses to the margin.
  const tightHost = computeEffectiveWaitBudget({
    caller: 'dsh',
    requestedWaitMs: 500_000,
    remainingHostDeadlineMs: 200_000,
  });
  assert.equal(tightHost.effectiveWaitMs, 185_000);
  assert.equal(tightHost.clampReason, 'host_deadline_margin');
});

test('computeEffectiveWaitBudget honours an explicit host deadline margin', () => {
  const budget = computeEffectiveWaitBudget({
    caller: 'agy',
    requestedWaitMs: 200_000,
    remainingHostDeadlineMs: 100_000,
  });

  assert.equal(budget.effectiveWaitMs, 85_000);
  assert.equal(budget.clamped, true);
  assert.equal(budget.clampReason, 'host_deadline_margin');

  const customMargin = computeEffectiveWaitBudget({
    caller: 'dsh',
    requestedWaitMs: 295_000,
    remainingHostDeadlineMs: 300_000,
    transportMarginMs: 40_000,
  });
  assert.equal(customMargin.effectiveWaitMs, 260_000);
  assert.equal(customMargin.transportMarginMs, 40_000);
  assert.equal(customMargin.clampReason, 'host_deadline_margin');
});

test('computeEffectiveWaitBudget leaves safe waits untouched', () => {
  const agy = computeEffectiveWaitBudget({ caller: 'agy', requestedWaitMs: 90_000 });
  assert.equal(agy.effectiveWaitMs, 90_000);
  assert.equal(agy.clamped, false);
  assert.equal(agy.clampReason, '');

  const agyDefault = computeEffectiveWaitBudget({ caller: 'agy' });
  assert.equal(agyDefault.requestedWaitMs, 120_000);
  assert.equal(agyDefault.effectiveWaitMs, 120_000);
  assert.equal(agyDefault.clamped, false);
  assert.equal(agyDefault.clampReason, '');

  const dshDefault = computeEffectiveWaitBudget({ caller: 'dsh' });
  assert.equal(dshDefault.requestedWaitMs, 240_000);
  assert.equal(dshDefault.effectiveWaitMs, 240_000);
  assert.equal(dshDefault.clamped, false);

  const noCaller = computeEffectiveWaitBudget({ requestedWaitMs: 5_000 });
  assert.equal(noCaller.caller, null);
  assert.equal(noCaller.requestedWaitMs, 5_000);
  assert.equal(noCaller.effectiveWaitMs, 5_000);
  assert.equal(noCaller.clamped, false);
  assert.equal(noCaller.callerWaitCapMs, Infinity);
  assert.equal(noCaller.remainingHostDeadlineMs, Infinity);

  // An unknown caller is unbounded (no guessing at another bridge's caps).
  const unknown = computeEffectiveWaitBudget({ caller: 'nobody', requestedWaitMs: 900_000 });
  assert.equal(unknown.caller, null);
  assert.equal(unknown.effectiveWaitMs, 900_000);
  assert.equal(unknown.clamped, false);

  // Explicit cap without a known caller.
  const explicitCap = computeEffectiveWaitBudget({ requestedWaitMs: 500_000, callerWaitCapMs: 50_000 });
  assert.equal(explicitCap.effectiveWaitMs, 50_000);
  assert.equal(explicitCap.clampReason, 'caller_wait_cap');
});

test('computeEffectiveWaitBudget applies the min wait floor', () => {
  const floored = computeEffectiveWaitBudget({ caller: 'agy', requestedWaitMs: 10 });
  assert.equal(floored.requestedWaitMs, 10);
  assert.equal(floored.effectiveWaitMs, 1_000);
  assert.equal(floored.clamped, true);
  assert.equal(floored.clampReason, 'min_wait_floor');

  const customFloor = computeEffectiveWaitBudget({ requestedWaitMs: 10, minWaitMs: 250 });
  assert.equal(customFloor.effectiveWaitMs, 250);
  assert.equal(customFloor.clampReason, 'min_wait_floor');

  const expiringHost = computeEffectiveWaitBudget({
    caller: 'agy',
    requestedWaitMs: 30_000,
    remainingHostDeadlineMs: 5_000,
  });
  assert.equal(expiringHost.effectiveWaitMs, 1_000);
  assert.equal(expiringHost.clampReason, 'min_wait_floor');
});

// --- Dual status mapping ---------------------------------------------------

test('normalizeWaitOutcome separates wait outcome from task lifecycle', () => {
  const stillRunning = normalizeWaitOutcome({ running: true, hasReply: false, taskStatus: 'running' });
  assert.deepEqual(stillRunning, {
    waitStatus: 'timeout',
    taskStatus: 'running',
    legacyStatus: 'still_running',
    isNormalTimeout: true,
  });

  const queued = normalizeWaitOutcome({ running: true, timedOut: true, taskStatus: 'queued' });
  assert.equal(queued.waitStatus, 'timeout');
  assert.equal(queued.taskStatus, 'queued');
  assert.equal(queued.isNormalTimeout, true);

  const finalizing = normalizeWaitOutcome({ timedOut: true, taskStatus: 'finalizing' });
  assert.equal(finalizing.waitStatus, 'timeout');
  assert.equal(finalizing.isNormalTimeout, true);

  const waitingInput = normalizeWaitOutcome({ timedOut: true, taskStatus: 'waiting_input' });
  assert.equal(waitingInput.taskStatus, 'waiting_input');
  assert.equal(waitingInput.isNormalTimeout, true);

  const finished = normalizeWaitOutcome({ running: false, hasReply: true });
  assert.deepEqual(finished, {
    waitStatus: 'completed',
    taskStatus: 'completed',
    legacyStatus: 'completed',
    isNormalTimeout: false,
  });

  const died = normalizeWaitOutcome({ running: false, hasReply: false, timedOut: true });
  assert.equal(died.waitStatus, 'timeout');
  assert.equal(died.taskStatus, 'timed_out');
  assert.equal(died.isNormalTimeout, false, 'a dead task is not a normal wait timeout');

  const stalled = normalizeWaitOutcome({ running: true, stalled: true });
  assert.equal(stalled.waitStatus, 'stalled');
  assert.equal(stalled.taskStatus, 'running');
  assert.equal(stalled.legacyStatus, 'stalled');
  assert.equal(stalled.isNormalTimeout, false);

  const orphan = normalizeWaitOutcome({ running: false, stalled: true });
  assert.equal(orphan.waitStatus, 'stalled');
  assert.equal(orphan.taskStatus, 'orphaned');

  const interrupted = normalizeWaitOutcome({ interrupted: true });
  assert.equal(interrupted.waitStatus, 'interrupted');
  assert.equal(interrupted.taskStatus, 'cancelled');
  assert.equal(interrupted.isNormalTimeout, false);

  const failed = normalizeWaitOutcome({ error: new Error('poll exploded'), running: true });
  assert.equal(failed.waitStatus, 'error');
  assert.equal(failed.taskStatus, 'failed');
  assert.equal(failed.isNormalTimeout, false);

  const unknownStatus = normalizeWaitOutcome({ hasReply: true, taskStatus: 'not_a_status' });
  assert.equal(unknownStatus.taskStatus, 'completed');

  // Defensive: no argument, and a non-object argument.
  assert.equal(normalizeWaitOutcome().waitStatus, 'timeout');
  assert.equal(normalizeWaitOutcome(null).waitStatus, 'timeout');

  // `isNormalTimeout` is exactly "timeout against a still-active task".
  for (const status of TASK_STATUSES) {
    const outcome = normalizeWaitOutcome({ timedOut: true, taskStatus: status });
    assert.equal(
      outcome.isNormalTimeout,
      ACTIVE_TASK_STATUSES.includes(status),
      `isNormalTimeout for ${status}`,
    );
  }
});

// --- Shared wait engine ----------------------------------------------------

test('waitForTarget returns completed as soon as a terminal snapshot appears', async () => {
  let calls = 0;
  const result = await waitForTarget({
    poll: async () => {
      calls += 1;
      return calls < 3 ? { taskStatus: 'running' } : { taskStatus: 'completed' };
    },
    budget: { requestedWaitMs: 4_000 },
    pollIntervalMs: 5,
  });

  assert.equal(result.ok, true);
  assert.equal(result.waitStatus, 'completed');
  assert.equal(result.taskStatus, 'completed');
  assert.equal(result.isNormalTimeout, false);
  assert.equal(result.polls, 3);
  assert.equal(result.snapshot.taskStatus, 'completed');
  assert.ok(result.elapsedMs < 2_000);
});

test('waitForTarget accepts a pre-computed budget and a custom isDone', async () => {
  const budget = computeEffectiveWaitBudget({ caller: 'agy', requestedWaitMs: 3_000 });
  let calls = 0;
  const result = await waitForTarget({
    poll: async () => ({ taskStatus: 'running', reply: ++calls >= 2 }),
    isDone: (snapshot) => snapshot.reply === true,
    budget,
    pollIntervalMs: 5,
  });

  assert.equal(result.ok, true);
  assert.equal(result.waitStatus, 'completed');
  assert.equal(result.taskStatus, 'running');
  assert.equal(result.effectiveWaitMs, 3_000);
  assert.equal(result.caller, 'agy');
  assert.equal(result.requestedWaitMs, 3_000);
  assert.equal(result.clamped, false);
});

test('waitForTarget defaults to snapshot.done and to caller-informed budgets', async () => {
  let calls = 0;
  const result = await waitForTarget({
    poll: async () => ({ taskStatus: 'running', done: ++calls >= 2 }),
    budget: { requestedWaitMs: 2_000 },
    pollIntervalMs: 5,
  });

  assert.equal(result.waitStatus, 'completed');
  assert.equal(result.taskStatus, 'running');
  assert.equal(result.isNormalTimeout, false);

  // Raw caller knobs instead of a prepared budget object.
  const viaCaller = await waitForTarget({
    caller: 'agy',
    requestedWaitMs: 7_000,
    poll: async () => ({ taskStatus: 'completed' }),
    pollIntervalMs: 5,
  });
  assert.equal(viaCaller.waitStatus, 'completed');
  assert.equal(viaCaller.caller, 'agy');
  assert.equal(viaCaller.effectiveWaitMs, 7_000);
});

test('waitForTarget reports timeout + running without cancelling', async (t) => {
  // A busy Windows runner can oversleep the entire 45 ms budget on its first timer.
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'setTimeout', (finish, ms) => {
    now += ms;
    queueMicrotask(finish);
  });
  let polls = 0;
  const result = await waitForTarget({
    poll: async () => {
      polls += 1;
      return { taskStatus: 'running' };
    },
    budget: { requestedWaitMs: 45, minWaitMs: 10 },
    pollIntervalMs: 10,
  });
  assert.equal(result.ok, true);
  assert.equal(result.waitStatus, 'timeout');
  assert.equal(result.taskStatus, 'running');
  assert.equal(result.isNormalTimeout, true);
  assert.equal(result.effectiveWaitMs, 45);
  assert.equal(result.elapsedMs, 45);
  assert.equal(result.snapshot.taskStatus, 'running');
  assert.equal(result.snapshot.cancelled, undefined);
  assert.equal(polls, result.polls);
  assert.equal(result.polls, 5); // 0, 10, 20, 30, 40 ms, then a final 5 ms wait.
});

test('waitForTarget stops with interrupted on AbortSignal', async () => {
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 30);

  const startedAt = Date.now();
  const result = await waitForTarget({
    poll: async () => ({ taskStatus: 'running' }),
    budget: { requestedWaitMs: 5_000 },
    pollIntervalMs: 10,
    signal: controller.signal,
  });
  const elapsed = Date.now() - startedAt;

  assert.equal(result.ok, true);
  assert.equal(result.waitStatus, 'interrupted');
  // Only our wait was interrupted; the task itself is still running and the
  // engine reports its real state instead of pretending it was cancelled.
  assert.equal(result.taskStatus, 'running');
  assert.equal(result.isNormalTimeout, false);
  assert.ok(elapsed < 1_000, `run took ${elapsed}ms`);

  // An already-aborted signal never polls at all.
  const preAborted = new AbortController();
  preAborted.abort();
  let prePolls = 0;
  const immediate = await waitForTarget({
    poll: async () => {
      prePolls += 1;
      return { taskStatus: 'running' };
    },
    budget: { requestedWaitMs: 5_000 },
    signal: preAborted.signal,
  });
  assert.equal(immediate.waitStatus, 'interrupted');
  assert.equal(prePolls, 0);
});

test('waitForTarget surfaces poll and predicate errors as waitStatus error', async () => {
  let calls = 0;
  const pollError = await waitForTarget({
    poll: async () => {
      calls += 1;
      if (calls === 3) throw new Error('transport closed');
      return { taskStatus: 'running' };
    },
    budget: { requestedWaitMs: 4_000 },
    pollIntervalMs: 2,
  });

  assert.equal(pollError.ok, false);
  assert.equal(pollError.waitStatus, 'error');
  assert.equal(pollError.taskStatus, 'running');
  assert.equal(pollError.isNormalTimeout, false);
  assert.equal(pollError.error.message, 'transport closed');
  assert.equal(pollError.polls, 2);

  const predicateError = await waitForTarget({
    poll: async () => ({ taskStatus: 'running' }),
    isDone: () => {
      throw new Error('bad predicate');
    },
    budget: { requestedWaitMs: 4_000 },
    pollIntervalMs: 2,
  });
  assert.equal(predicateError.ok, false);
  assert.equal(predicateError.waitStatus, 'error');
  assert.equal(predicateError.taskStatus, 'running');
  assert.equal(predicateError.error.message, 'bad predicate');
});

test('waitForTarget rejects a missing poll function', async () => {
  await assert.rejects(() => waitForTarget({}), /`poll` must be a function/);
  await assert.rejects(() => waitForTarget(), /`poll` must be a function/);
});

// --- Shared-core boundary --------------------------------------------------

test('wait contract is dependency-free and carries only the two local callers', () => {
  const source = fs.readFileSync(CONTRACT_URL, 'utf8');
  // Built from fragments so this assertion never plants the token it bans.
  const absentCaller = ['co', 'dex'].join('');

  assert.equal(source.toLowerCase().includes(absentCaller), false,
    'this bridge must carry no third-caller residue');
  assert.equal(/^\s*import\s/m.test(source), false, 'must not import anything');
  assert.equal(/require\s*\(/.test(source), false, 'must not require() anything');
  assert.equal(/from\s+['"][^'"]*drivers/.test(source), false, 'must not import lib/drivers');
  assert.equal(source.includes('child_process'), false);

  assert.deepEqual(Object.keys(CALLER_WAIT_CAPS).sort(), ['agy', 'dsh']);
  for (const caller of Object.keys(CALLER_WAIT_CAPS)) {
    const caps = CALLER_WAIT_CAPS[caller];
    assert.ok(Object.isFrozen(caps), `${caller} caps must be frozen`);
    assert.equal(caps.defaultMs <= caps.capMs, true, `${caller} default must fit its cap`);
    assert.equal(caps.hostDeadlineMs >= caps.capMs, true, `${caller} host deadline must cover its cap`);
    assert.equal(computeEffectiveWaitBudget({ caller }).caller, caller);
  }
});
