import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  isSqliteAvailable,
  SqliteDeltaLedger,
  evaluateKeepaliveBenefit,
} from '../dsh-plugin/lib/sqlite-ledger.mjs';
import {
  readCircuitBreakerConfig,
  evaluateForwardCircuitBreaker,
  evaluateReverseCircuitBreaker,
  observeCircuitBreaker as observeCircuitBreakerRaw,
} from '../agy-plugin/bin/lib/circuit-breaker.mjs';
import { handlePreToolUse as handlePreToolUseRaw } from '../agy-plugin/bin/hook-pre-tool-use.mjs';

// 测试强制隔离真实 ~/.dsh 健康文件与 discovery，只走注入/deps 路径。
const ISOLATED_DISCOVERY_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), 'wave-b2-isolated-discovery-'),
);
after(() => {
  try {
    fs.rmSync(ISOLATED_DISCOVERY_DIR, { recursive: true, force: true });
  } catch {
    // Best-effort temp cleanup on Windows.
  }
});
const HEALTH_ISOLATION = Object.freeze({
  skipDefaultHealthFile: true,
  healthFile: false,
  discoveryDir: ISOLATED_DISCOVERY_DIR,
});

function observeCircuitBreaker(context, env, deps = {}) {
  return observeCircuitBreakerRaw(context, env, { ...HEALTH_ISOLATION, ...(deps || {}) });
}

function handlePreToolUse(input, env, deps = {}) {
  return handlePreToolUseRaw(input, env, { ...HEALTH_ISOLATION, ...(deps || {}) });
}

const ALLOWED_PRE_TOOL_USE_KEYS = new Set([
  'decision',
  'reason',
  'permissionOverrides',
  'overwrite',
]);

function assertProtojsonPayload(payload) {
  assert.ok(payload && typeof payload === 'object' && !Array.isArray(payload));
  for (const key of Object.keys(payload)) {
    assert.ok(
      ALLOWED_PRE_TOOL_USE_KEYS.has(key),
      `unexpected PreToolUse top-level key: ${key} in ${JSON.stringify(payload)}`,
    );
  }
}

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wave-b2-circuit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test(
  'test 1: SqliteDeltaLedger 幂等迁移 + 保活字段读写 + controller metrics + 收益评估',
  { skip: !isSqliteAvailable() },
  async (t) => {
    const dir = makeTempDir(t);
    const dbPath = path.join(dir, 'legacy-ledger.sqlite');

    // 先构造旧版 schema（无 W3 四列）并写入一条旧记录
    const sqlite = await import('node:sqlite');
    const legacyDb = new sqlite.DatabaseSync(dbPath);
    legacyDb.exec(`
      CREATE TABLE request_deltas (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_type TEXT NOT NULL DEFAULT 'request_delta',
        provider TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        ts_ms INTEGER NOT NULL,
        session_id TEXT,
        thread_id TEXT,
        turn_id TEXT,
        task_id TEXT,
        workspace_root TEXT,
        mode TEXT,
        phase TEXT,
        model TEXT,
        requested_model TEXT,
        reasoning_effort TEXT,
        request_seq INTEGER NOT NULL DEFAULT 0,
        source_layer TEXT NOT NULL,
        cohort TEXT,
        experiment_tag TEXT,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        cached_input_tokens INTEGER NOT NULL DEFAULT 0,
        uncached_input_tokens INTEGER NOT NULL DEFAULT 0,
        reasoning_output_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        estimated_input_tokens INTEGER NOT NULL DEFAULT 0,
        estimated_output_tokens INTEGER NOT NULL DEFAULT 0,
        elapsed_ms INTEGER NOT NULL DEFAULT 0,
        tool_calls_count INTEGER NOT NULL DEFAULT 0,
        meta_json TEXT
      );
    `);
    legacyDb
      .prepare(
        `INSERT INTO request_deltas (
          event_type, provider, timestamp, ts_ms, session_id, turn_id,
          source_layer, input_tokens, cached_input_tokens, uncached_input_tokens, output_tokens
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        'request_delta',
        'agy',
        '2026-12-15T00:00:00.000Z',
        Date.parse('2026-12-15T00:00:00.000Z'),
        'legacy-session',
        'legacy-turn',
        'L1_usage',
        100,
        40,
        60,
        10,
      );
    legacyDb.close();

    // 打开旧库：幂等补齐 4 列
    const upgraded = new SqliteDeltaLedger({ dbPath });
    const columns = upgraded.db
      .prepare('PRAGMA table_info(request_deltas)')
      .all()
      .map((row) => String(row.name));
    for (const col of ['cache_write_tokens', 'prefix_hash', 'heartbeat_cost', 'cold_reentry_cost']) {
      assert.ok(columns.includes(col), `missing migrated column ${col}`);
    }
    const legacyRows = upgraded.queryDeltas({ provider: 'agy' });
    assert.equal(legacyRows.length, 1);
    assert.equal(legacyRows[0].cacheWriteTokens, 0);
    assert.equal(legacyRows[0].prefixHash, null);
    assert.equal(legacyRows[0].heartbeatCost, 0);
    assert.equal(legacyRows[0].coldReentryCost, 0);
    upgraded.close();

    // 再次打开同一库验证迁移幂等 + 新字段写入/读回
    const ledger = new SqliteDeltaLedger({ dbPath });
    const nowMs = Date.parse('2026-12-15T12:00:00.000Z');
    const row1 = ledger.recordRequestDelta({
      provider: 'agy',
      timestamp: new Date(nowMs - 800_000).toISOString(),
      inputTokens: 1000,
      cachedInputTokens: 400,
      uncachedInputTokens: 600,
      outputTokens: 100,
      cacheWriteTokens: 100,
      prefixHash: 'prefix-aaa',
      heartbeatCost: 0.1,
      coldReentryCost: 0.2,
    });
    assert.equal(row1.writeError, undefined);
    assert.equal(row1.cacheWriteTokens, 100);
    assert.equal(row1.prefixHash, 'prefix-aaa');
    assert.equal(row1.heartbeatCost, 0.1);
    assert.equal(row1.coldReentryCost, 0.2);

    ledger.recordRequestDelta({
      provider: 'agy',
      timestamp: new Date(nowMs - 100_000).toISOString(),
      inputTokens: 1000,
      cachedInputTokens: 800,
      uncachedInputTokens: 200,
      outputTokens: 200,
      cacheWriteTokens: 50,
      prefix_hash: 'prefix-bbb',
      heartbeat_cost: 0.3,
      cold_reentry_cost: 0.4,
    });
    // 窗口外/其他 provider 干扰项
    ledger.recordRequestDelta({
      provider: 'agy',
      timestamp: new Date(nowMs - 1_000_000).toISOString(),
      inputTokens: 9999,
      cachedInputTokens: 0,
      uncachedInputTokens: 9999,
      outputTokens: 1,
    });
    ledger.recordRequestDelta({
      provider: 'codex',
      timestamp: new Date(nowMs - 50_000).toISOString(),
      inputTokens: 5000,
      cachedInputTokens: 0,
      uncachedInputTokens: 5000,
      outputTokens: 1,
    });

    const readBack = ledger.queryDeltas({ provider: 'agy' }).find((row) => row.prefixHash === 'prefix-bbb');
    assert.ok(readBack);
    assert.equal(readBack.cacheWriteTokens, 50);
    assert.equal(readBack.heartbeatCost, 0.3);
    assert.equal(readBack.coldReentryCost, 0.4);

    const metrics = ledger.getRecentControllerMetrics({
      provider: 'agy',
      windowMs: 15 * 60 * 1000,
      nowMs,
    });
    assert.equal(metrics.requestCount, 2);
    assert.equal(metrics.totalInputTokens, 2000);
    assert.equal(metrics.totalCachedInputTokens, 1200);
    assert.equal(metrics.totalUncachedInputTokens, 800);
    assert.equal(metrics.totalCacheWriteTokens, 150);
    assert.equal(metrics.totalOutputTokens, 300);
    assert.equal(metrics.cacheHitRate, 0.6);
    assert.equal(metrics.uncachedSlope, 0.3333);
    assert.equal(metrics.totalHeartbeatCost, 0.4);
    assert.equal(metrics.totalColdReentryCost, 0.6);
    ledger.close();

    // 新库（内存）同样自带 4 列
    const fresh = new SqliteDeltaLedger({ inMemory: true });
    const freshCols = fresh.db
      .prepare('PRAGMA table_info(request_deltas)')
      .all()
      .map((row) => String(row.name));
    assert.ok(freshCols.includes('cache_write_tokens'));
    assert.equal(fresh.getRecentControllerMetrics({ provider: 'agy', nowMs }).requestCount, 0);
    fresh.close();

    // evaluateKeepaliveBenefit 正/负收益与 tier0 覆盖裁剪
    const positive = evaluateKeepaliveBenefit({
      coldWakeProb: 0.5,
      keepaliveSuccessRate: 0.8,
      avoidableRecomputeCost: 1000,
      totalHeartbeatCost: 50,
      contextGrowthCost: 30,
    });
    assert.equal(positive.incrementalAvoidable, 1000);
    assert.equal(positive.expectedBenefit, 320);
    assert.equal(positive.recommendation, 'keepalive');

    const tier0 = evaluateKeepaliveBenefit({
      coldWakeProb: 0.5,
      keepaliveSuccessRate: 0.8,
      avoidableRecomputeCost: 1000,
      totalHeartbeatCost: 50,
      contextGrowthCost: 30,
      tier0CoveredRatio: 0.25,
    });
    assert.equal(tier0.incrementalAvoidable, 750);
    assert.equal(tier0.expectedBenefit, 220);
    assert.equal(tier0.recommendation, 'keepalive');

    const negative = evaluateKeepaliveBenefit({
      coldWakeProb: 0.5,
      keepaliveSuccessRate: 0.8,
      avoidableRecomputeCost: 1000,
      totalHeartbeatCost: 350,
      contextGrowthCost: 100,
    });
    assert.ok(negative.expectedBenefit < 0);
    assert.equal(negative.recommendation, 'natural_wait_or_handoff');

    const clamped = evaluateKeepaliveBenefit({
      coldWakeProb: 1,
      keepaliveSuccessRate: 1,
      avoidableRecomputeCost: 1000,
      totalHeartbeatCost: 1,
      contextGrowthCost: 1,
      tier0CoveredRatio: 2,
    });
    assert.equal(clamped.incrementalAvoidable, 0);
    assert.equal(clamped.expectedBenefit, -2);
    assert.equal(clamped.recommendation, 'natural_wait_or_handoff');
  },
);

test('test 2: 正向熔断器 5 级演进与委派后 streak 清零', () => {
  const cfg = readCircuitBreakerConfig({ DSH_BRIDGE_CIRCUIT_BREAKER_MODE: 'observe' });
  assert.equal(cfg.mode, 'observe');
  const state = { heavyIoStreak: 0 };
  const heavy = { name: 'read_file', args: { Path: '/virtual/a.txt' } };
  const expectedLevels = [
    'normal',
    'normal',
    'normal',
    'advisory',
    'advisory',
    'throttle',
    'throttle',
    'recommend_delegate',
    'recommend_delegate',
    'recommend_delegate',
    'recommend_delegate',
    'trip_budget',
  ];
  for (let i = 0; i < expectedLevels.length; i += 1) {
    const result = evaluateForwardCircuitBreaker(state, heavy, cfg);
    assert.equal(result.level, expectedLevels[i], `call ${i + 1}`);
    assert.equal(result.triggered, expectedLevels[i] !== 'normal');
    assert.equal(result.action, expectedLevels[i] === 'normal' ? 'allow' : 'warn');
    assert.ok(Array.isArray(result.signals));
    if (result.triggered) assert.ok(result.reason.length > 0);
  }
  assert.equal(state.heavyIoStreak, 12);

  const delegated = evaluateForwardCircuitBreaker(
    state,
    {
      name: 'call_mcp_tool',
      args: {
        ServerName: 'dsh-agy-bridge_dsh',
        ToolName: 'dsh_send_message',
        Arguments: { text: '继续' },
      },
    },
    cfg,
  );
  assert.equal(delegated.level, 'normal');
  assert.equal(delegated.triggered, false);
  assert.equal(state.heavyIoStreak, 0);

  const execDelegated = evaluateForwardCircuitBreaker(
    state,
    { name: 'mcp_dsh-bridge_dsh__dsh_exec', args: {} },
    cfg,
  );
  assert.equal(execDelegated.level, 'normal');
  assert.equal(state.heavyIoStreak, 0);
});

test('test 3: observe 仅告警不阻断 vs enforce 达到 trip_budget 阻断重 I/O', (t) => {
  const dir = makeTempDir(t);
  const cfgObserve = readCircuitBreakerConfig({
    DSH_BRIDGE_CIRCUIT_BREAKER_MODE: 'observe',
    DSH_BRIDGE_CIRCUIT_STATE_PATH: path.join(dir, 'unused-observe.json'),
  });
  const state = {};
  let last;
  for (let i = 0; i < 12; i += 1) {
    last = evaluateForwardCircuitBreaker(state, { name: 'batch_search', args: { Query: 'x' } }, cfgObserve);
  }
  assert.equal(last.level, 'trip_budget');
  assert.equal(last.triggered, true);
  assert.equal(last.action, 'warn');

  const cfgEnforce = readCircuitBreakerConfig({ DSH_BRIDGE_CIRCUIT_BREAKER_MODE: 'enforce' });
  const enforceState = {};
  let enforceLast;
  for (let i = 0; i < 12; i += 1) {
    enforceLast = evaluateForwardCircuitBreaker(
      enforceState,
      { name: 'run_command', args: { Command: 'dir' } },
      cfgEnforce,
    );
    if (i < 11) assert.notEqual(enforceLast.action, 'deny');
  }
  assert.equal(enforceLast.level, 'trip_budget');
  assert.equal(enforceLast.action, 'deny');

  // 非重 I/O 工具不会被 deny
  const nonHeavy = evaluateForwardCircuitBreaker(
    enforceState,
    { name: 'web_search', args: {} },
    cfgEnforce,
  );
  assert.equal(nonHeavy.action, 'allow');
  assert.equal(nonHeavy.triggered, false);

  // observeCircuitBreaker 端到端：持久化状态、observe 不阻断 / enforce 阻断
  const observeStatePath = path.join(dir, 'observe-state.json');
  const observeEnv = {
    DSH_BRIDGE_CIRCUIT_BREAKER_MODE: 'observe',
    DSH_BRIDGE_CIRCUIT_BREAKER_STATE_PATH: observeStatePath,
  };
  let observeResult;
  for (let i = 0; i < 12; i += 1) {
    observeResult = observeCircuitBreaker(
      { conversationId: 'conv-observe', toolCall: { name: 'grep_search', args: {} } },
      observeEnv,
    );
  }
  assert.equal(observeResult.level, 'trip_budget');
  assert.equal(observeResult.action, 'warn');
  assert.ok(fs.existsSync(observeStatePath));

  const enforceStatePath = path.join(dir, 'enforce-state.json');
  const enforceEnv = {
    DSH_BRIDGE_CIRCUIT_BREAKER_MODE: 'enforce',
    DSH_BRIDGE_CIRCUIT_BREAKER_STATE_PATH: enforceStatePath,
  };
  let enforceResult;
  for (let i = 0; i < 12; i += 1) {
    enforceResult = observeCircuitBreaker(
      { conversationId: 'conv-enforce', toolCall: { name: 'read_file', args: { Path: '/virtual/x' } } },
      enforceEnv,
    );
  }
  assert.equal(enforceResult.level, 'trip_budget');
  assert.equal(enforceResult.action, 'deny');
  assert.ok(fs.existsSync(enforceStatePath));

  // mode=off 永不触发
  const offResult = observeCircuitBreaker(
    { conversationId: 'conv-off', toolCall: { name: 'read_file', args: {} } },
    { DSH_BRIDGE_CIRCUIT_BREAKER_MODE: 'off' },
  );
  assert.equal(offResult.action, 'allow');
  assert.equal(offResult.triggered, false);
});

test('test 4: 反向熔断器识别极小改动（observe/enforce/forceDelegate/不误报）', (t) => {
  const dir = makeTempDir(t);
  const observeCfg = readCircuitBreakerConfig({ DSH_BRIDGE_CIRCUIT_BREAKER_MODE: 'observe' });
  const enforceCfg = readCircuitBreakerConfig({ DSH_BRIDGE_CIRCUIT_BREAKER_MODE: 'enforce' });
  const tinyCall = {
    name: 'call_mcp_tool',
    args: {
      ServerName: 'dsh-bridge_dsh',
      ToolName: 'dsh_create_session',
      Arguments: {
        cwd: '/virtual/repo',
        title: 'tiny fix',
        prompt: '把配置里的默认常量改成 42（单行改动）',
      },
    },
  };

  const observeResult = evaluateReverseCircuitBreaker(tinyCall, observeCfg);
  assert.equal(observeResult.overDelegation, true);
  assert.equal(observeResult.action, 'warn');
  assert.ok(observeResult.signals.includes('prompt_tiny_edit'));
  assert.match(observeResult.reason, /ab-04-negative-tiny-edit/);

  const enforceResult = evaluateReverseCircuitBreaker(tinyCall, enforceCfg);
  assert.equal(enforceResult.overDelegation, true);
  assert.equal(enforceResult.action, 'deny');

  const forceCall = {
    name: 'dsh_create_session',
    args: { prompt: '单行常量改动', forceDelegate: true },
  };
  const forced = evaluateReverseCircuitBreaker(forceCall, enforceCfg);
  assert.equal(forced.overDelegation, false);
  assert.equal(forced.action, 'allow');

  const hintCall = {
    name: 'dsh_create_session',
    args: { prompt: 'please fix', taskHint: 'tiny_edit' },
  };
  assert.equal(evaluateReverseCircuitBreaker(hintCall, enforceCfg).overDelegation, true);

  const scopeCall = {
    name: 'dsh_create_session',
    args: { prompt: 'please fix', estimatedLines: 8, fileCount: 1 },
  };
  assert.equal(evaluateReverseCircuitBreaker(scopeCall, enforceCfg).overDelegation, true);

  const normalCall = {
    name: 'dsh_create_session',
    args: {
      prompt: '重构整个模块并跨文件修改多文件，调查全仓引用（不是单行常量注释改动）',
      estimatedLines: 400,
      fileCount: 12,
    },
  };
  const normal = evaluateReverseCircuitBreaker(normalCall, enforceCfg);
  assert.equal(normal.overDelegation, false);
  assert.equal(normal.action, 'allow');

  const longPromptCall = {
    name: 'dsh_create_session',
    args: {
      prompt: `单行改动 ${'填充说明'.repeat(80)}`,
    },
  };
  assert.equal(evaluateReverseCircuitBreaker(longPromptCall, enforceCfg).overDelegation, false);

  const nonCreate = evaluateReverseCircuitBreaker(
    { name: 'dsh_send_message', args: { text: '单行' } },
    enforceCfg,
  );
  assert.equal(nonCreate.overDelegation, false);

  // observeCircuitBreaker 包装 create_session：observe 告警、enforce 阻断
  const observeStatePath = path.join(dir, 'reverse-observe.json');
  const wrappedObserve = observeCircuitBreaker(
    { conversationId: 'conv-rev', toolCall: tinyCall },
    {
      DSH_BRIDGE_CIRCUIT_BREAKER_MODE: 'observe',
      DSH_BRIDGE_CIRCUIT_BREAKER_STATE_PATH: observeStatePath,
    },
  );
  assert.equal(wrappedObserve.direction, 'reverse');
  assert.equal(wrappedObserve.overDelegation, true);
  assert.equal(wrappedObserve.action, 'warn');

  const wrappedEnforce = observeCircuitBreaker(
    { conversationId: 'conv-rev', toolCall: tinyCall },
    {
      DSH_BRIDGE_CIRCUIT_BREAKER_MODE: 'enforce',
      DSH_BRIDGE_CIRCUIT_BREAKER_STATE_PATH: observeStatePath,
    },
  );
  assert.equal(wrappedEnforce.action, 'deny');
});

test('test 5: hook-pre-tool-use 端到端集成，严格 protojson 顶层键', (t) => {
  const dir = makeTempDir(t);
  const statePath = path.join(dir, 'circuit-state.json');
  const baseEnv = {
    DSH_BRIDGE_HOOK_BUDGET: 'off',
    DSH_BRIDGE_READ_GUARD_METRICS: 'off',
    DSH_BRIDGE_CIRCUIT_BREAKER_STATE_PATH: statePath,
  };

  const tinyCreate = {
    name: 'call_mcp_tool',
    args: {
      ServerName: 'dsh-bridge_dsh',
      ToolName: 'dsh_create_session',
      Arguments: { prompt: '把这一行常量改成 42（单行）' },
    },
  };

  // 反向 observe：保持 ask，附 reason，不放宽安全决策
  const reverseObserve = handlePreToolUse(
    { conversationId: 'hook-rev-observe', toolCall: tinyCreate },
    { ...baseEnv, DSH_BRIDGE_CIRCUIT_BREAKER_MODE: 'observe' },
  );
  assertProtojsonPayload(reverseObserve);
  assert.equal(reverseObserve.decision, 'ask');
  assert.match(reverseObserve.reason || '', /circuit-breaker/);

  // 反向 enforce：deny 阻断不必要远程会话
  const reverseEnforce = handlePreToolUse(
    { conversationId: 'hook-rev-enforce', toolCall: tinyCreate },
    { ...baseEnv, DSH_BRIDGE_CIRCUIT_BREAKER_MODE: 'enforce' },
  );
  assertProtojsonPayload(reverseEnforce);
  assert.equal(reverseEnforce.decision, 'deny');
  assert.match(reverseEnforce.reason || '', /circuit-breaker/);

  // forceDelegate 豁免：enforce 下仍回 ask，不误杀
  const forcedDelegate = handlePreToolUse(
    {
      conversationId: 'hook-rev-force',
      toolCall: {
        name: 'dsh_create_session',
        args: { prompt: '单行常量改动', forceDelegate: true },
      },
    },
    { ...baseEnv, DSH_BRIDGE_CIRCUIT_BREAKER_MODE: 'enforce' },
  );
  assertProtojsonPayload(forcedDelegate);
  assert.equal(forcedDelegate.decision, 'ask');

  // 正向 observe：连续 12 次 run_command 仅告警，仍为 ask，不阻断
  let forwardObserve;
  for (let i = 0; i < 12; i += 1) {
    forwardObserve = handlePreToolUse(
      {
        conversationId: 'hook-fwd-observe',
        toolCall: { name: 'run_command', args: { Command: 'ls' } },
      },
      { ...baseEnv, DSH_BRIDGE_CIRCUIT_BREAKER_MODE: 'observe' },
    );
    assertProtojsonPayload(forwardObserve);
    assert.notEqual(forwardObserve.decision, 'deny');
  }
  assert.equal(forwardObserve.decision, 'ask');
  assert.match(forwardObserve.reason || '', /circuit-breaker/);

  // 正向 enforce：达到 trip_budget 后 deny 重 I/O
  let forwardEnforce;
  for (let i = 0; i < 12; i += 1) {
    forwardEnforce = handlePreToolUse(
      {
        conversationId: 'hook-fwd-enforce',
        toolCall: { name: 'run_command', args: { Command: 'ls' } },
      },
      { ...baseEnv, DSH_BRIDGE_CIRCUIT_BREAKER_MODE: 'enforce' },
    );
    assertProtojsonPayload(forwardEnforce);
    if (i < 11) assert.notEqual(forwardEnforce.decision, 'deny');
  }
  assert.equal(forwardEnforce.decision, 'deny');
  assert.match(forwardEnforce.reason || '', /circuit-breaker/);

  // 正常 DSH 放行与第三方工具 ask 仍保持兼容
  const normalAllow = handlePreToolUse(
    {
      conversationId: 'hook-normal',
      toolCall: { name: 'mcp_dsh-bridge_dsh__dsh_context', args: {} },
    },
    { ...baseEnv, DSH_BRIDGE_CIRCUIT_BREAKER_MODE: 'observe' },
  );
  assertProtojsonPayload(normalAllow);
  assert.equal(normalAllow.decision, 'allow');

  const normalAsk = handlePreToolUse(
    { conversationId: 'hook-other', toolCall: { name: 'other_tool', args: {} } },
    { ...baseEnv, DSH_BRIDGE_CIRCUIT_BREAKER_MODE: 'observe' },
  );
  assertProtojsonPayload(normalAsk);
  assert.deepEqual(normalAsk, { decision: 'ask' });
});

test('test 6: readGuardDenyCount 仅保留兼容统计，不再升级档位或阻断派发/委派', (t) => {
  const dir = makeTempDir(t);
  const statePath = path.join(dir, 'read-guard-decouple.json');
  const enforceEnv = {
    DSH_BRIDGE_CIRCUIT_BREAKER_MODE: 'enforce',
    DSH_BRIDGE_CIRCUIT_BREAKER_STATE_PATH: statePath,
  };
  const cfgEnforce = readCircuitBreakerConfig(enforceEnv);
  // 配置字段保留兼容。
  assert.equal(cfgEnforce.readDenyRecommendThreshold, 2);

  // 高 readGuardDenyCount 单独存在时：正向仍为 normal/allow，不触发 trip/recommend。
  const highDenyOnly = evaluateForwardCircuitBreaker(
    { heavyIoStreak: 0, readGuardDenyCount: 100 },
    { name: 'read_file', args: { Path: '/virtual/a.txt' } },
    cfgEnforce,
  );
  assert.equal(highDenyOnly.level, 'normal');
  assert.equal(highDenyOnly.triggered, false);
  assert.equal(highDenyOnly.action, 'allow');
  assert.equal(highDenyOnly.signals.includes('read_guard_deny_threshold'), false);

  // 与无 readGuardDenyCount 的正常状态在同样 streak 下档位完全一致。
  const withDenies = evaluateForwardCircuitBreaker(
    { heavyIoStreak: 3, readGuardDenyCount: 50 },
    { name: 'read_file', args: { Path: '/virtual/a.txt' } },
    cfgEnforce,
  );
  const withoutDenies = evaluateForwardCircuitBreaker(
    { heavyIoStreak: 3 },
    { name: 'read_file', args: { Path: '/virtual/a.txt' } },
    cfgEnforce,
  );
  assert.equal(withDenies.level, 'advisory');
  assert.equal(withDenies.action, 'warn');
  assert.equal(withoutDenies.level, withDenies.level);
  assert.equal(withoutDenies.action, withDenies.action);
  assert.equal(withDenies.signals.includes('read_guard_deny_threshold'), false);

  // 委派身份不受高 readGuardDenyCount 影响，保持 allow 并清零 streak。
  const delegateState = { heavyIoStreak: 9, readGuardDenyCount: 99 };
  const delegated = evaluateForwardCircuitBreaker(
    delegateState,
    {
      name: 'call_mcp_tool',
      args: {
        ServerName: 'dsh-bridge_dsh',
        ToolName: 'dsh_send_message',
        Arguments: { text: '继续' },
      },
    },
    cfgEnforce,
  );
  assert.equal(delegated.level, 'normal');
  assert.equal(delegated.action, 'allow');
  assert.equal(delegateState.heavyIoStreak, 0);

  // observeCircuitBreaker 仍累计并持久化 readGuardDenyCount，但返回 allow。
  for (let i = 0; i < 10; i += 1) {
    const observed = observeCircuitBreaker(
      {
        conversationId: 'conv-read-guard-stats',
        toolCall: { name: 'bridge_status_check', args: {} },
        readGuardAction: i % 2 === 0 ? 'deny_duplicate_read' : 'deny_ranged_oversize',
      },
      enforceEnv,
    );
    assert.equal(observed.action, 'allow');
    assert.equal(observed.level, 'normal');
    assert.equal(observed.triggered, false);
  }
  const persisted = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  assert.equal(persisted.conversations['conv-read-guard-stats'].readGuardDenyCount, 10);

  // enforce 下正常委派（非极小改动）在已有高 readGuardDenyCount 的会话仍 allow。
  const reverseDelegation = observeCircuitBreaker(
    {
      conversationId: 'conv-read-guard-stats',
      toolCall: {
        name: 'dsh_create_session',
        args: { prompt: '实现一个新功能模块并补充完整测试覆盖，跨文件整合验证。' },
      },
    },
    enforceEnv,
  );
  assert.equal(reverseDelegation.direction, 'reverse');
  assert.equal(reverseDelegation.action, 'allow');
  assert.equal(reverseDelegation.triggered, false);
  const persistedAfter = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  assert.equal(persistedAfter.conversations['conv-read-guard-stats'].readGuardDenyCount, 10);
});

test('test 7: stale snapshot / null probe fail closed; refused probe lifts only economy', (t) => {
  const dir = makeTempDir(t);
  const workspace = path.join(dir, 'ws');
  fs.mkdirSync(workspace, { recursive: true });
  const staleEnv = {
    DSH_BRIDGE_CIRCUIT_BREAKER_MODE: 'enforce',
    DSH_BRIDGE_CIRCUIT_BREAKER_STATE_PATH: path.join(dir, 'stale-state.json'),
  };
  let staleResult;
  for (let i = 0; i < 12; i += 1) {
    staleResult = observeCircuitBreaker(
      {
        conversationId: 'conv-stale-bridge',
        cwd: workspace,
        toolCall: { name: 'read_file', args: {} },
      },
      staleEnv,
      {
        bridgeHealth: {
          reachable: false,
          bootId: 'stale-bridge-boot',
          expiresAt: Date.now() - 1000,
        },
      },
    );
    assert.notEqual(staleResult.suspended, true);
  }
  assert.equal(staleResult.level, 'trip_budget');
  assert.equal(staleResult.action, 'deny');

  const probeNull = observeCircuitBreaker(
    {
      conversationId: 'conv-probe-null-bridge',
      cwd: workspace,
      toolCall: { name: 'run_command', args: {} },
    },
    {
      DSH_BRIDGE_CIRCUIT_BREAKER_MODE: 'enforce',
      DSH_BRIDGE_CIRCUIT_BREAKER_STATE_PATH: path.join(dir, 'probe-null-state.json'),
    },
    {
      bridgeHealth: {
        reachable: false,
        bootId: 'stale-probe-null-bridge',
        expiresAt: Date.now() - 1000,
      },
      probe: () => null,
    },
  );
  assert.notEqual(probeNull.suspended, true);

  const refused = observeCircuitBreaker(
    {
      conversationId: 'conv-refused-bridge',
      cwd: workspace,
      toolCall: { name: 'read_file', args: {} },
    },
    {
      DSH_BRIDGE_CIRCUIT_BREAKER_MODE: 'enforce',
      DSH_BRIDGE_CIRCUIT_BREAKER_STATE_PATH: path.join(dir, 'refused-state.json'),
    },
    { probe: () => false },
  );
  assert.equal(refused.action, 'allow');
  assert.equal(refused.suspended, true);
  assert.equal(refused.suspendedReason, 'offline');

  const refusedSecurity = observeCircuitBreaker(
    {
      conversationId: 'conv-refused-security-bridge',
      cwd: workspace,
      toolCall: { name: 'read_file', args: { Path: '~/.ssh/id_rsa' } },
      securityDenied: true,
      securityReason: 'credential path denied',
    },
    {
      DSH_BRIDGE_CIRCUIT_BREAKER_MODE: 'enforce',
      DSH_BRIDGE_CIRCUIT_BREAKER_STATE_PATH: path.join(dir, 'refused-security-state.json'),
    },
    { probe: () => false },
  );
  assert.equal(refusedSecurity.action, 'deny');
  assert.equal(refusedSecurity.securityDenied, true);
  assert.deepEqual(refusedSecurity.signals, ['security_deny_preserved']);
});
