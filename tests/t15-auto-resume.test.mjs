import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { pickAutoResumeConversation } from '../dsh-plugin/lib/bridge-store.mjs';
import {
  composeAgyRunText,
  mergeAddDirs,
  registerDshBridgeTools,
} from '../dsh-plugin/lib/dsh-tools.mjs';

// 防测试污染：换仓会落 handoff-*.md，必须指到临时目录，绝不能写进用户真实的 ~/.dsh/agy-outputs。
// （2026-12-04 实测：不注入 outputDir 会把 handoff-conv-aut.md 写进用户目录。）
const TEST_OUTPUT_DIR = mkdtempSync(join(tmpdir(), 't15-outputs-'));
process.on('exit', () => {
  try {
    rmSync(TEST_OUTPUT_DIR, { recursive: true, force: true });
  } catch {
    /* 清理失败不影响测试结论 */
  }
});

const WORK_CWD = 'D:\\workspace\\demo\\repo';
// 命中 AGY 的确定性路由文本（task-router 规则：agy 专属信号 → target agy / complex）。
const AGY_TASK = '重构 agy 的续接逻辑';
const ROUTED_MODEL = 'gemini-4-neon-medium';

function makeStore({ lastAgyRun = null } = {}) {
  const audits = [];
  const notes = [];
  return {
    audits,
    notes,
    getLastAgyRun() {
      return lastAgyRun;
    },
    recordAudit(record) {
      audits.push(record);
    },
    noteAgyRun(input) {
      notes.push(input);
      return 1;
    },
    noteAgySuccess() {},
    noteSessionActivity() {},
    bindConversation() {},
    getBoundConversation() {
      return '';
    },
  };
}

function registerTool(store, config = {}, deps = {}) {
  const tools = new Map();
  const ctx = {
    tools: {
      register(tool) {
        tools.set(tool.name, tool);
        return () => tools.delete(tool.name);
      },
    },
  };
  const dispose = registerDshBridgeTools(ctx, {
    store,
    serverInfo: () => ({ host: '127.0.0.1', port: 1, discoveryFile: 'mock' }),
    config: { routerLlm: false, outputDir: TEST_OUTPUT_DIR, ...config },
    deps,
  });
  return { tool: tools.get('agy_run'), dispose };
}

function freshSnapshot(overrides = {}) {
  return {
    conversationId: 'conv-auto-1',
    cwd: WORK_CWD,
    model: ROUTED_MODEL,
    lastCompletedAt: Date.now(),
    turnCount: 1,
    ...overrides,
  };
}

function agyRunAudit(store) {
  return store.audits.find((item) => item.type === 'agy_run');
}

// ---------------------------------------------------------------------------
// T2：agy_run 审计里的续接统计
// engine:'hub' 已移除，runAgy 在触碰 conversationId 前直接返回 HUB_REMOVED；
// 审计写在 ok 判断之前，因此这条快速失败路径能完整覆盖 recordAudit 的字段。
// ---------------------------------------------------------------------------

test('agy_run: 命中自动续接时审计记录 resume/autoResumed/autoResumeReason 与路由档位', async () => {
  const store = makeStore({ lastAgyRun: freshSnapshot() });
  const { tool, dispose } = registerTool(store, { autoResumeIdleMs: 300_000 });
  try {
    const res = await tool.execute({
      task: AGY_TASK,
      cwd: WORK_CWD,
      engine: 'hub',
      llmMode: 'off',
    });

    // hub 通道已移除 → 失败路径，同时证明失败分支仍写审计。
    assert.equal(res.data.ok, false);
    const audit = agyRunAudit(store);
    assert.ok(audit, '必须写出一条 type=agy_run 审计');
    assert.equal(audit.resume, true, '自动续接命中时 resume 必须为 true');
    assert.equal(audit.autoResumed, true);
    assert.equal(audit.autoResumeReason, 'auto');
    assert.equal(audit.complexity, 'complex', '未显式传 complexity 时应记录路由档位');
    assert.equal(audit.llmMode, 'off');
    // Issue #1：审计必须能区分请求模型 / 已确认模型 / 模型级回退 / 切换失败。
    assert.equal(audit.requestedModel, '');
    assert.equal(audit.modelConfirmed, false);
    assert.equal(audit.modelFallbackFrom, '');
    assert.equal(audit.modelSwitchFailed, false);
    assert.equal(audit.modelSwitchFailureKind, '');
  } finally {
    dispose();
  }
});

test('agy_run: 无快照未命中时 resume=false、给出 no-snapshot 且仍记录路由档位', async () => {
  const store = makeStore({ lastAgyRun: null });
  const { tool, dispose } = registerTool(store);
  try {
    const res = await tool.execute({
      task: AGY_TASK,
      cwd: WORK_CWD,
      engine: 'hub',
      llmMode: 'off',
    });

    assert.equal(res.data.ok, false);
    const audit = agyRunAudit(store);
    assert.ok(audit);
    assert.notEqual(audit.resume, true, '未命中时不得标记为续接');
    assert.equal(audit.resume, false);
    assert.equal(audit.autoResumed, false);
    assert.equal(audit.autoResumeReason, 'no-snapshot');
    assert.equal(audit.complexity, 'complex', '失败路径也必须记录路由档位');
  } finally {
    dispose();
  }
});

test('agy_run: 快照超出续接窗口时 autoResumeReason=idle-window', async () => {
  const store = makeStore({
    lastAgyRun: freshSnapshot({ lastCompletedAt: Date.now() - 301_000 }),
  });
  const { tool, dispose } = registerTool(store, { autoResumeIdleMs: 300_000 });
  try {
    await tool.execute({ task: AGY_TASK, cwd: WORK_CWD, engine: 'hub', llmMode: 'off' });

    const audit = agyRunAudit(store);
    assert.ok(audit);
    assert.equal(audit.resume, false);
    assert.equal(audit.autoResumed, false);
    assert.equal(audit.autoResumeReason, 'idle-window');
    assert.ok(audit.complexity, 'complexity 不得为空');
  } finally {
    dispose();
  }
});

// ---------------------------------------------------------------------------
// T3：autoResumeIdleMs 默认 180s → 300s（用固定 now 与快照，避免时间抖动）
// ---------------------------------------------------------------------------

test('pickAutoResumeConversation: 默认续接窗口为 300s（299s 命中 / 301s 过期）', () => {
  const now = 1_700_000_000_000;
  const base = {
    conversationId: 'conv-window',
    cwd: 'E:\\ws',
    model: 'm',
    turnCount: 1,
  };

  const hit = pickAutoResumeConversation({
    last: { ...base, lastCompletedAt: now - 299_000 },
    now,
    cwd: 'E:\\ws',
    model: 'm',
    expectedModel: 'm',
    maxTurns: 4,
  });
  assert.deepEqual(hit, { conversationId: 'conv-window', reason: 'auto' });

  const expired = pickAutoResumeConversation({
    last: { ...base, lastCompletedAt: now - 301_000 },
    now,
    cwd: 'E:\\ws',
    model: 'm',
    expectedModel: 'm',
    maxTurns: 4,
  });
  // T16 契约变更：同 cwd 因空闲过期时会带回上一轮快照，供「当轮」桥接使用
  // （晚一轮补指针救不了本轮，见 docs/handoff-batch7-2026-12-04.md）。
  assert.equal(expired.conversationId, '');
  assert.equal(expired.reason, 'idle-window');
  assert.equal(expired.rotatedFrom, 'conv-window');
  assert.equal(expired.priorSnapshot.conversationId, 'conv-window');
  assert.ok(expired.priorSnapshot, '同 cwd 必须带 priorSnapshot');
});

test('pickAutoResumeConversation: 4 条硬护栏（resume/cwd/model/turn）保持不变', () => {
  const now = 1_700_000_000_000;
  const last = {
    conversationId: 'conv-guard',
    cwd: 'E:\\ws',
    model: 'm',
    lastCompletedAt: now - 1000,
    turnCount: 1,
  };
  const common = { last, now, cwd: 'E:\\ws', model: 'm', expectedModel: 'm', maxTurns: 4 };

  assert.equal(
    pickAutoResumeConversation({ ...common, resume: false }).reason,
    'resume-disabled',
  );
  assert.equal(
    pickAutoResumeConversation({ ...common, cwd: 'E:\\other' }).reason,
    'cwd-mismatch',
  );
  assert.equal(
    pickAutoResumeConversation({ ...common, model: 'other-model' }).reason,
    'model-mismatch',
  );
  assert.equal(
    pickAutoResumeConversation({ ...common, expectedModel: 'other-model' }).reason,
    'complexity-model-mismatch',
  );
  assert.equal(
    pickAutoResumeConversation({ ...common, last: { ...last, turnCount: 4 } }).reason,
    'turn-cap',
  );
});

// ---------------------------------------------------------------------------
// Batch 9：P-05 心跳接线 / F-2 尾注 / P-01 快照目录挂载
// ---------------------------------------------------------------------------

function okRunResult(overrides = {}) {
  return {
    ok: true,
    text: 'done',
    engine: 'acp',
    model: ROUTED_MODEL,
    conversationId: 'conv-batch9',
    elapsedMs: 1200,
    usage: { totalTokens: 12, inputTokens: 9, outputTokens: 3 },
    ...overrides,
  };
}

test('agy_run（P-05）：ACP 心跳经 onEvent 转发给 exec.onProgress 与 config.onAgyEvent', async () => {
  const progress = [];
  const events = [];
  const store = makeStore({ lastAgyRun: null });
  const runAgy = async (opts) => {
    // 模拟 acp-driver 的 #emitHeartbeat：阶段变化时回调 onEvent。
    opts.onEvent({ type: 'heartbeat', phase: 'thinking', toolCount: 0, lastToolName: '', elapsedMs: 1200 });
    opts.onEvent({ type: 'heartbeat', phase: 'tool_call', toolCount: 2, lastToolName: 'read_file', elapsedMs: 3400 });
    // 非心跳事件不得混进进度通道。
    opts.onEvent({ type: 'text_delta', text: '片段' });
    return okRunResult({ conversationId: 'conv-heartbeat' });
  };
  const { tool, dispose } = registerTool(store, { onAgyEvent: (ev) => events.push(ev) }, { runAgy });
  try {
    const res = await tool.execute(
      { task: AGY_TASK, cwd: WORK_CWD, llmMode: 'off' },
      { agent: { session: { id: 'sess-hb' } }, onProgress: (text) => progress.push(String(text)) },
    );
    assert.equal(res.data.ok, true);
    assert.equal(progress.length, 2, '两次心跳都必须转发到 exec.onProgress');
    assert.match(progress[0], /thinking/);
    assert.match(progress[1], /tool_call/);
    assert.match(progress[1], /read_file/);
    assert.equal(events.length, 2, 'config.onAgyEvent 只收心跳');
    assert.equal(events[1].phase, 'tool_call');
  } finally {
    dispose();
  }
});

test('agy_run（P-05）：onProgress 抛错不得打断回合', async () => {
  const store = makeStore({ lastAgyRun: null });
  const runAgy = async (opts) => {
    opts.onEvent({ type: 'heartbeat', phase: 'thinking', toolCount: 0, lastToolName: '', elapsedMs: 10 });
    return okRunResult({ conversationId: 'conv-hb-throw' });
  };
  const { tool, dispose } = registerTool(store, {}, { runAgy });
  try {
    const res = await tool.execute(
      { task: AGY_TASK, cwd: WORK_CWD, llmMode: 'off' },
      {
        agent: { session: { id: 'sess-hb2' } },
        onProgress: () => {
          throw new Error('host progress channel exploded');
        },
      },
    );
    assert.equal(res.data.ok, true, '心跳是遥测，异常必须被吞掉');
  } finally {
    dispose();
  }
});

test('composeAgyRunText（F-2）：超轮告警进 [agy/...] 尾注，不只是留在 data', () => {
  const withWarn = composeAgyRunText({
    text: '正文',
    res: {
      engine: 'acp',
      model: 'm',
      conversationId: 'conv-budget',
      elapsedMs: 1000,
      budgetWarning: 'explicit-conversation-over-turn-cap',
    },
  });
  assert.match(withWarn, /budgetWarn=explicit-conversation-over-turn-cap/);
  assert.match(withWarn, /\[agy\/acp\]/);

  const without = composeAgyRunText({
    text: '正文',
    res: { engine: 'acp', model: 'm', conversationId: 'conv-budget', elapsedMs: 1000 },
  });
  assert.equal(without.includes('budgetWarn='), false, '无告警时不得出现空尾注');
});

test('mergeAddDirs（P-01）：快照目录并入 addDirs，大小写与斜杠变体只留一份', () => {
  const merged = mergeAddDirs(
    ['E:\\ws\\extra', 'E:/WS/EXTRA/', ''],
    ['E:\\ws\\extra', 'C:\\Users\\tester\\.dsh\\agy-outputs'],
  );
  assert.deepEqual(merged, ['E:\\ws\\extra', 'C:\\Users\\tester\\.dsh\\agy-outputs']);
  assert.deepEqual(mergeAddDirs(undefined, undefined), []);
});

test('agy_run（P-01 尾项）：换仓快照的父目录自动挂进 addDirs（workspace 沙箱可读）', async () => {
  const seen = [];
  const store = makeStore({
    lastAgyRun: freshSnapshot({ conversationId: 'conv-rot', cwd: WORK_CWD, turnCount: 4 }),
  });
  const runAgy = async (opts) => {
    seen.push(opts);
    return okRunResult({ conversationId: 'conv-rot-new' });
  };
  const { tool, dispose } = registerTool(store, { autoResumeIdleMs: 300_000 }, { runAgy });
  try {
    const res = await tool.execute(
      { task: AGY_TASK, cwd: WORK_CWD, llmMode: 'off' },
      { agent: { session: { id: 'sess-rot' } } },
    );
    assert.equal(res.data.ok, true);
    assert.ok(res.data.handoffFile, 'turn-cap 换仓必须落交接快照');
    assert.equal(seen.length, 1);
    assert.ok(
      seen[0].addDirs.includes(TEST_OUTPUT_DIR),
      `快照父目录必须并入 addDirs，实际: ${JSON.stringify(seen[0].addDirs)}`,
    );
    assert.ok(seen[0].files.includes(res.data.handoffFile), '快照文件仍须挂进 files');
  } finally {
    dispose();
  }
});
