/**
 * economy-core + hook-pre-tool-use conversation budget isolation tests.
 *
 * Covers:
 *   - unified economy-core watermark boundaries (65k / 120k / 150k), TTL,
 *     K* break-even and slim handoff cap;
 *   - alternating conversations do not cross-talk;
 *   - explicit DSH_BRIDGE_HOOK_STATE keeps one file with conversations[..]
 *     buckets + top-level mirror, including legacy single-conversation migration;
 *   - default per-conversation state path under tmpdir/dsh-bridge/hook-budget;
 *   - concurrent atomic state writes via worker threads leave valid JSON and no
 *     temporary files behind;
 *   - DSH_BRIDGE_HOOK_BUDGET=off disables budget state/prompt entirely.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as core from '../agy-plugin/bin/lib/economy-core.mjs';
import {
  CONTEXT_WATERMARK_DEFAULTS,
  WAIT_DEADLINE_DEFAULTS,
  handlePreToolUse,
  readContextWatermarkConfig as hookReadContextWatermarkConfig,
} from '../agy-plugin/bin/hook-pre-tool-use.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOOK_PATH = path.resolve(HERE, '..', 'agy-plugin', 'bin', 'hook-pre-tool-use.mjs');
const HOOK_URL = pathToFileURL(HOOK_PATH).href;
const ALLOW_CALL = { name: 'mcp_dsh-bridge_dsh_dsh_context', args: {} };

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-economy-isolation-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function quietEnv(extra = {}) {
  return {
    DSH_BRIDGE_READ_GUARD_METRICS: 'off',
    DSH_BRIDGE_CIRCUIT_BREAKER_MODE: 'off',
    DSH_BRIDGE_HOOK_WAIT_CONTINUE: 'off',
    ...extra,
  };
}

function shortHash(value) {
  return createHash('sha256').update(String(value ?? '')).digest('hex').slice(0, 16);
}

function runHookWorker({ env, conversationId, iterations }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };
    const worker = new Worker(
      `
      const { parentPort, workerData } = require('node:worker_threads');
      (async () => {
        const mod = await import(workerData.hookUrl);
        for (let i = 0; i < workerData.iterations; i += 1) {
          mod.handlePreToolUse(
            {
              conversationId: workerData.conversationId,
              toolCall: { name: 'mcp_dsh-bridge_dsh_dsh_context', args: {} },
            },
            workerData.env,
          );
        }
        parentPort.postMessage({ ok: true });
      })().catch((error) =>
        parentPort.postMessage({ ok: false, error: String((error && error.stack) || error) }),
      );
      `,
      {
        eval: true,
        workerData: { hookUrl: HOOK_URL, env, conversationId, iterations },
      },
    );
    worker.once('message', (message) => {
      if (message && message.ok) finish(resolve);
      else finish(reject, new Error((message && message.error) || 'worker failed'));
    });
    worker.once('error', (error) => finish(reject, error));
    worker.once('exit', (code) => {
      if (code !== 0) finish(reject, new Error(`worker exited with code ${code}`));
    });
  });
}

test('economy-core: watermark boundaries, provider TTL, K* and slim handoff cap', () => {
  assert.deepEqual(core.CONTEXT_WATERMARKS, {
    softWarnMin: 65_000,
    softWarnMax: 80_000,
    hardStopMin: 120_000,
    hardStopMax: 150_000,
  });
  assert.equal(core.SLIM_HANDOFF_TOKEN_BUDGET, 4_000);
  assert.equal(core.SLIM_HANDOFF_MAX_BYTES, 4_096);
  assert.equal(core.resolveProviderCacheTtlSec('agy'), 300);
  assert.equal(core.resolveProviderCacheTtlSec('codex-astra'), 1_800);
  assert.equal(core.resolveProviderCacheTtlSec('codex'), 1_800);
  assert.equal(core.resolveProviderCacheTtlSec('unknown-provider'), 300);

  assert.deepEqual(core.readContextWatermarkConfig({}), {
    softWarnTokens: 65_000,
    softWarnMaxTokens: 80_000,
    hardStopTokens: 120_000,
    hardStopMaxTokens: 150_000,
    slimHandoffMaxBytes: 4_096,
  });
  const aliases = core.readContextWatermarkConfig({
    DSH_BRIDGE_CONTEXT_SOFT_WARN_TOKENS: '500',
    DSH_BRIDGE_CONTEXT_HARD_STOP_TOKENS: '900',
  });
  assert.equal(aliases.softWarnTokens, 500);
  assert.equal(aliases.hardStopTokens, 900);
  const clamped = core.readContextWatermarkConfig({
    DSH_BRIDGE_CONTEXT_SOFT_TOKENS: '5000',
    DSH_BRIDGE_CONTEXT_HARD_TOKENS: '5000',
  });
  assert.equal(clamped.softWarnTokens, 5_000);
  assert.equal(clamped.hardStopTokens, 5_001);

  const below = core.evaluateContextWatermark({ contextTokens: 64_999 });
  assert.equal(below.level, 'ok');
  assert.equal(below.reason, 'below_soft_warn');
  assert.equal(below.shouldHandoff, false);
  assert.equal(below.allowNewBranch, true);

  const soft = core.evaluateContextWatermark({ contextTokens: 65_000 });
  assert.equal(soft.level, 'soft_warn');
  assert.equal(soft.reason, 'soft_warn_threshold_reached');
  assert.equal(soft.shouldHandoff, false);
  assert.equal(soft.shouldCompact, true);
  assert.equal(soft.allowNewBranch, false);
  assert.equal(soft.interruptAllowed, false);

  assert.equal(core.evaluateContextWatermark({ contextTokens: 79_999 }).reason, 'soft_warn_threshold_reached');
  const softHigh = core.evaluateContextWatermark({ contextTokens: 80_000 });
  assert.equal(softHigh.level, 'soft_warn');
  assert.equal(softHigh.reason, 'soft_warn_high');

  assert.equal(core.evaluateContextWatermark({ contextTokens: 119_999 }).level, 'soft_warn');
  const hard = core.evaluateContextWatermark({ contextTokens: 120_000 });
  assert.equal(hard.level, 'hard_stop');
  assert.equal(hard.reason, 'hard_stop_threshold_reached');
  assert.equal(hard.shouldHandoff, true);
  assert.equal(hard.interruptAllowed, true);
  assert.equal(hard.atHardLimit, false);

  const midHigh = core.evaluateContextWatermark({ contextTokens: 149_999 });
  assert.equal(midHigh.level, 'hard_stop');
  assert.equal(midHigh.reason, 'hard_stop_threshold_reached');
  assert.equal(midHigh.atHardLimit, false);
  const hardLimit = core.evaluateContextWatermark({ contextTokens: 150_000 });
  assert.equal(hardLimit.level, 'hard_stop');
  assert.equal(hardLimit.reason, 'hard_stop_limit_reached');
  assert.equal(hardLimit.atHardLimit, true);

  const inFlight = core.evaluateContextWatermark({ contextTokens: 120_000, inFlightStep: true });
  assert.equal(inFlight.interruptAllowed, false);
  assert.equal(inFlight.requiresSafeCheckpoint, true);
  assert.equal(inFlight.deferUntilSafeCheckpoint, true);

  const expired = core.evaluateContextWatermark({ contextTokens: 0, ttlExpired: true });
  assert.equal(expired.level, 'hard_stop');
  assert.equal(expired.reason, 'ttl_expired');
  assert.equal(expired.atHardLimit, true);

  assert.equal(
    core.computeSwitchBreakEvenSteps({ rereadUncachedTokens: 30_000, droppedContextTokens: 20_000 }),
    36,
  );
  assert.equal(core.computeSwitchBreakEvenSteps({ rereadUncachedTokens: 30_000, droppedContextTokens: 0 }), Infinity);

  const routeSwitch = core.evaluateHandoffRoute({
    rereadUncachedTokens: 30_000,
    droppedContextTokens: 20_000,
    expectedRemainingSteps: 40,
    slimHandoffTokens: 2_400,
    contextTokens: 70_000,
  });
  assert.equal(routeSwitch.route, 'switch');
  assert.equal(routeSwitch.reason, 'economics_remaining_steps_exceed_break_even');

  const routeKeep = core.evaluateHandoffRoute({
    rereadUncachedTokens: 30_000,
    droppedContextTokens: 20_000,
    expectedRemainingSteps: 10,
    slimHandoffTokens: 2_400,
    contextTokens: 70_000,
  });
  assert.equal(routeKeep.route, 'keep');

  const overBudget = core.evaluateHandoffRoute({
    rereadUncachedTokens: 30_000,
    droppedContextTokens: 20_000,
    expectedRemainingSteps: 100,
    slimHandoffTokens: 4_001,
    contextTokens: 70_000,
  });
  assert.equal(overBudget.route, 'keep');
  assert.equal(overBudget.reason, 'slim_handoff_over_budget');

  const hardRoute = core.evaluateHandoffRoute({ contextTokens: 120_000 });
  assert.equal(hardRoute.route, 'switch');
  assert.equal(hardRoute.reason, 'context_hard_stop');

  const lru = new Map([
    ['a', 1],
    ['b', 2],
    ['c', 3],
  ]);
  core.touchLruEntry(lru, 'a', 10, 3);
  assert.deepEqual([...lru.keys()], ['b', 'c', 'a']);
  core.touchLruEntry(lru, 'd', 4, 3);
  assert.deepEqual([...lru.keys()], ['c', 'a', 'd']);
});

test('hook-pre-tool-use: economy-core defaults and exports are wired', () => {
  assert.deepEqual(hookReadContextWatermarkConfig({}), core.readContextWatermarkConfig({}));
  assert.deepEqual(CONTEXT_WATERMARK_DEFAULTS, {
    softWarnTokens: core.CONTEXT_WATERMARKS.softWarnMin,
    softWarnMaxTokens: core.CONTEXT_WATERMARKS.softWarnMax,
    hardStopTokens: core.CONTEXT_WATERMARKS.hardStopMin,
    hardStopMaxTokens: core.CONTEXT_WATERMARKS.hardStopMax,
    slimHandoffMaxBytes: core.SLIM_HANDOFF_MAX_BYTES,
  });
  assert.equal(WAIT_DEADLINE_DEFAULTS.defaultCacheTtlSec, core.PROVIDER_CACHE_TTL_SEC.agy - 30);
  assert.ok(WAIT_DEADLINE_DEFAULTS.defaultCacheTtlSec < core.resolveProviderCacheTtlSec('agy'));
});

test('hook-pre-tool-use: explicit state path buckets conversations and mirrors latest', (t) => {
  const dir = makeTempDir(t);
  const statePath = path.join(dir, 'shared-budget.json');
  const env = quietEnv({
    DSH_BRIDGE_HOOK_STATE: statePath,
    DSH_BRIDGE_HANDOFF_DIR: dir,
    DSH_BRIDGE_RUN_ID: 'run-alternate',
    DSH_BRIDGE_ROUND_LIMIT: '3',
    DSH_BRIDGE_HANDOFF_EVERY: '1',
  });
  const call = (conversationId) =>
    handlePreToolUse({ conversationId, toolCall: ALLOW_CALL }, env);

  const alpha1 = call('conv-alpha');
  const beta1 = call('conv-beta');
  const alpha2 = call('conv-alpha');
  const beta2 = call('conv-beta');
  assert.equal(alpha1.decision, 'allow');
  assert.equal(beta1.decision, 'allow');
  assert.equal(String(alpha1.reason || '').includes('[预算前置交接'), false);
  assert.equal(String(beta1.reason || '').includes('[预算前置交接'), false);
  assert.equal(String(alpha2.reason || '').includes('[预算前置交接'), false);
  assert.equal(String(beta2.reason || '').includes('[预算前置交接'), false);

  const alpha3 = call('conv-alpha');
  assert.equal(alpha3.decision, 'allow');
  assert.match(alpha3.reason || '', /\[预算前置交接/);
  assert.match(alpha3.reason || '', /rounds_hard/);

  const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  assert.equal(state.conversations['conv-alpha'].toolRounds, 3);
  assert.equal(state.conversations['conv-beta'].toolRounds, 2);
  assert.equal(state.conversations['conv-alpha'].lastHandoffTrigger, 'rounds_hard');
  assert.equal(state.conversations['conv-alpha'].lastHandoffRounds, 3);
  assert.equal(state.conversations['conv-alpha'].handoffCount, 1);
  assert.equal(state.conversations['conv-beta'].handoffCount, 0);
  // Top-level fields mirror the latest (alpha) conversation for legacy readers.
  assert.equal(state.conversationId, 'conv-alpha');
  assert.equal(state.toolRounds, 3);
  assert.equal(state.lastHandoff.trigger, 'rounds_hard');
});

test('hook-pre-tool-use: legacy single-conversation state migrates into its bucket', (t) => {
  const dir = makeTempDir(t);
  const statePath = path.join(dir, 'legacy-budget.json');
  fs.writeFileSync(
    statePath,
    `${JSON.stringify(
      {
        conversationId: 'conv-legacy',
        toolRounds: 1,
        lastHandoffTrigger: '',
        handoffCount: 0,
        schemaVersion: 1,
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
      null,
      2,
    )}\n`,
  );
  const env = quietEnv({
    DSH_BRIDGE_HOOK_STATE: statePath,
    DSH_BRIDGE_HANDOFF_DIR: dir,
    DSH_BRIDGE_RUN_ID: 'run-legacy',
    DSH_BRIDGE_ROUND_LIMIT: '3',
    DSH_BRIDGE_HANDOFF_EVERY: '1',
  });

  const second = handlePreToolUse({ conversationId: 'conv-legacy', toolCall: ALLOW_CALL }, env);
  assert.equal(second.decision, 'allow');
  assert.equal(String(second.reason || '').includes('[预算前置交接'), false);

  const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  assert.equal(state.conversations['conv-legacy'].toolRounds, 2);
  assert.equal(state.toolRounds, 2);
  assert.equal(state.conversationId, 'conv-legacy');
});

test('hook-pre-tool-use: default path isolates per-conversation state files', (t) => {
  const idA = `cid-default-a-${randomUUID()}`;
  const idB = `cid-default-b-${randomUUID()}`;
  const env = quietEnv({ DSH_BRIDGE_ROUND_LIMIT: '10' });
  const call = (conversationId) =>
    handlePreToolUse({ conversationId, toolCall: ALLOW_CALL }, env);

  call(idA);
  call(idB);
  call(idA);
  call(idB);

  const stateDir = path.join(os.tmpdir(), 'dsh-bridge', 'hook-budget');
  const files = fs.existsSync(stateDir)
    ? fs.readdirSync(stateDir).filter((name) => name.endsWith('.json'))
    : [];
  const matched = [];
  for (const file of files) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(stateDir, file), 'utf8'));
      const ids = new Set([
        parsed.conversationId,
        ...Object.keys(parsed.conversations && typeof parsed.conversations === 'object' ? parsed.conversations : {}),
      ]);
      if (ids.has(idA) || ids.has(idB)) matched.push({ file, parsed });
    } catch {
      // Ignore unrelated/corrupt files in the shared temp directory.
    }
  }
  t.after(() => {
    for (const item of matched) {
      fs.rmSync(path.join(stateDir, item.file), { force: true });
    }
  });

  assert.equal(matched.length, 2, 'each conversation must own a separate default state file');
  const fileA = matched.find((item) => item.parsed.conversationId === idA);
  const fileB = matched.find((item) => item.parsed.conversationId === idB);
  assert.ok(fileA && fileB);
  assert.notEqual(fileA.file, fileB.file);
  assert.equal(fileA.file, `${shortHash(idA)}.json`);
  assert.equal(fileB.file, `${shortHash(idB)}.json`);
  assert.match(fileA.file, /^[0-9a-f]{16}\.json$/);
  assert.match(fileB.file, /^[0-9a-f]{16}\.json$/);
  assert.equal(fileA.parsed.toolRounds, 2);
  assert.equal(fileB.parsed.toolRounds, 2);
  assert.equal(fileA.parsed.conversations[idA].toolRounds, 2);
  assert.equal(fileB.parsed.conversations[idB].toolRounds, 2);
  assert.equal(Object.prototype.hasOwnProperty.call(fileA.parsed.conversations, idB), false);
  assert.equal(Object.prototype.hasOwnProperty.call(fileB.parsed.conversations, idA), false);
  assert.equal(fs.readdirSync(stateDir).some((name) => name.endsWith('.tmp')), false);
});

test('hook-pre-tool-use: concurrent atomic writes keep shared state valid', async (t) => {
  const dir = makeTempDir(t);
  const statePath = path.join(dir, 'concurrent-budget.json');
  const env = quietEnv({
    DSH_BRIDGE_HOOK_STATE: statePath,
    DSH_BRIDGE_HANDOFF_DIR: dir,
    DSH_BRIDGE_ROUND_LIMIT: '100000',
    DSH_BRIDGE_HANDOFF_EVERY: '1000',
  });

  await Promise.all(
    Array.from({ length: 4 }, (_, index) =>
      runHookWorker({
        env,
        conversationId: `conv-concurrent-${index}`,
        iterations: 15,
      }),
    ),
  );

  const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  assert.equal(parsed.schemaVersion, 1);
  assert.equal(typeof parsed.conversations, 'object');
  assert.ok(Object.keys(parsed.conversations).length >= 1);
  for (const bucket of Object.values(parsed.conversations)) {
    assert.equal(typeof bucket.toolRounds, 'number');
    assert.ok(bucket.toolRounds >= 1);
  }
  const latestBucket = parsed.conversations[parsed.conversationId];
  if (latestBucket) assert.equal(parsed.toolRounds, latestBucket.toolRounds);
  assert.equal(fs.readdirSync(dir).some((name) => name.endsWith('.tmp')), false);
});

test('hook-pre-tool-use: DSH_BRIDGE_HOOK_BUDGET=off disables budget state and prompt', (t) => {
  const dir = makeTempDir(t);
  const statePath = path.join(dir, 'off-budget.json');
  const env = quietEnv({
    DSH_BRIDGE_HOOK_BUDGET: 'off',
    DSH_BRIDGE_HOOK_STATE: statePath,
    DSH_BRIDGE_HANDOFF_DIR: dir,
    DSH_BRIDGE_ROUND_LIMIT: '1',
    DSH_BRIDGE_TOOL_ROUNDS: '100',
  });

  const first = handlePreToolUse({ conversationId: 'conv-off', toolCall: ALLOW_CALL }, env);
  const second = handlePreToolUse({ conversationId: 'conv-off', toolCall: ALLOW_CALL }, env);
  for (const result of [first, second]) {
    assert.equal(result.decision, 'allow');
    assert.equal(String(result.reason || '').includes('预算前置交接'), false);
    assert.equal(String(result.reason || '').includes('handoff-required'), false);
  }
  assert.equal(fs.existsSync(statePath), false, 'budget-off must not create budget state');
});
