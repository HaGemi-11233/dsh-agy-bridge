/**
 * T31：内置 progress-rules 的运行时契约。
 *
 * 覆盖：默认挂载 + silentRun 提醒、连续未遵守熔断、禁止措辞拦截（findForbiddenProhibition）、
 * `config.progressRules: false` 禁用、以及独立安装 progress-rules 时的自动避让。
 *
 * 全部用假 ctx / 假 session 驱动，不启动宿主。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  PROGRESS_RULES_ACTIVE_KEY,
  detectStandaloneProgressRules,
  isProgressRulesActive,
  registerProgressRules,
  resolveProgressRulesConfig,
  shouldMountProgressRules,
} from '../dsh-plugin/lib/progress-rules/index.mjs';
import {
  DEFAULT_EVERY_STEPS,
  DEFAULT_REMINDER as STATE_DEFAULT_REMINDER,
  DEFAULT_SECTION_NAME,
  DEFAULT_SECTION_TEXT,
  HARD_GATE_EXEMPT_TOOLS,
  createState,
  decideReminder,
  decideToolBlock,
  isHardGateExemptTool,
  markInjected,
  normalizeConfig,
  observeAssistant,
} from '../dsh-plugin/lib/progress-rules/state.mjs';
import { DEFAULT_REMINDER, findForbiddenProhibition } from '../dsh-plugin/lib/progress-rules/templates.mjs';
import { BridgeStore } from '../dsh-plugin/lib/bridge-store.mjs';
import { createProgressSink } from '../dsh-plugin/lib/host-progress.mjs';

function resetActiveFlag() {
  try {
    delete globalThis[PROGRESS_RULES_ACTIVE_KEY];
  } catch {
    /* ignore */
  }
}

/** 假 ctx：记录 section、事件、日志与 disposer。 */
function createFakeCtx({ registry = null } = {}) {
  const listeners = new Map();
  const sections = [];
  const infos = [];
  const warnings = [];
  const disposers = [];

  const ctx = {
    root: registry ? { registry } : {},
    logger: {
      info: (line) => infos.push(line),
      warn: (line) => warnings.push(line),
    },
    systemPrompt: {
      section: (spec) => {
        sections.push(spec);
        return () => {
          const index = sections.indexOf(spec);
          if (index >= 0) sections.splice(index, 1);
        };
      },
    },
    on(event, handler) {
      const bucket = listeners.get(event) ?? [];
      bucket.push(handler);
      listeners.set(event, bucket);
      return () => {
        const index = bucket.indexOf(handler);
        if (index >= 0) bucket.splice(index, 1);
      };
    },
    effect(factory) {
      const disposer = factory();
      disposers.push(disposer);
      return () => {
        if (typeof disposer === 'function') disposer();
      };
    },
  };

  return { ctx, listeners, sections, infos, warnings, disposers };
}

/** 按注册顺序组合 waterfall 监听器，跑完返回最后一个 decision。 */
function emitWaterfall(rig, event, payload) {
  const handlers = [...(rig.listeners.get(event) ?? [])];
  let next = async () => ({ kind: 'allow', messages: [] });
  for (let index = handlers.length - 1; index >= 0; index -= 1) {
    const handler = handlers[index];
    const downstream = next;
    next = () => handler(payload, downstream);
  }
  return next();
}

/** 假 session：`surface.nodes` + `eventAt(seq)`，与宿主接缝一致。 */
function createSession() {
  const events = [];
  const nodes = [];
  let seq = 0;
  return {
    id: 'session-progress-rules-test',
    surface: { nodes },
    eventAt(at) {
      return events[at] ?? null;
    },
    push(event) {
      const stored = { ...event, seq };
      events[seq] = stored;
      nodes.push(seq);
      seq += 1;
      return stored;
    },
  };
}

const userMessage = (text = '开始任务') => ({
  type: 'user/message',
  data: { source: { kind: 'user' }, content: [{ type: 'text', text }] },
});

const silentAssistant = (name = 'ops_bash') => ({
  type: 'assistant/message',
  data: { message: { content: [{ type: 'tool-call', id: 'call-1', name, arguments: '{"command":"ls"}' }] } },
});

test('t31-1 默认挂载：注册 systemPrompt 段，并在连续 silentRun 后注入提醒', async () => {
  resetActiveFlag();
  const rig = createFakeCtx();
  const dispose = registerProgressRules(rig.ctx);

  assert.equal(rig.sections.length, 1, '默认必须注册过程纪律 section');
  assert.equal(rig.sections[0].name, DEFAULT_SECTION_NAME);
  assert.match(String(rig.sections[0].text), /过程纪律/);
  assert.equal(isProgressRulesActive(), true);

  const session = createSession();
  session.push(userMessage());

  // 每回合第一步是用户边界，不提醒。
  let decision = await emitWaterfall(rig, 'agent/pre-step', { agent: { session }, step: 2 });
  assert.equal(decision.messages.length, 0);

  const perStepReminders = [];
  for (let index = 0; index < DEFAULT_EVERY_STEPS; index += 1) {
    session.push(silentAssistant());
    decision = await emitWaterfall(rig, 'agent/pre-step', { agent: { session }, step: 3 + index });
    perStepReminders.push(decision.messages.length);
  }
  assert.deepEqual(perStepReminders, [0, 0, 1], `第 ${DEFAULT_EVERY_STEPS} 个静默步才提醒`);

  assert.equal(STATE_DEFAULT_REMINDER, DEFAULT_REMINDER, 'state.mjs 与 templates.mjs 的 DEFAULT_REMINDER 必须逐字一致');
  assert.match(DEFAULT_SECTION_TEXT, /可见回复正文/);
  assert.match(DEFAULT_SECTION_TEXT, /思考链|thinking/);
  const reminder = decision.messages[0];
  assert.equal(reminder.role, 'user');
  assert.equal(reminder.source.kind, 'progress-rules');
  assert.match(reminder.content[0].text, /过程纪律提醒/);
  assert.match(reminder.content[0].text, /可见正文/);
  assert.match(reminder.content[0].text, /thinking|reasoning/);

  dispose();
  assert.equal(isProgressRulesActive(), false, 'dispose 必须清理全局激活标记');
  assert.equal(rig.sections.length, 0, 'dispose 必须注销 section');
  assert.equal((rig.listeners.get('agent/pre-step') ?? []).length, 0, 'dispose 必须注销事件监听');
});

test('t31-2 连续未遵守熔断：streak 达到 maxConsecutiveMisses 后停止注入', async () => {
  resetActiveFlag();
  const config = normalizeConfig({ everySteps: 1, maxConsecutiveMisses: 2 });

  // 纯状态机层：两次提醒都被无视后熔断。
  const state = createState();
  const observation = (seq) => ({ seq, hasText: false, hasReasoning: false, textLength: 0 });
  observeAssistant(state, observation(1), config);
  assert.equal(decideReminder(state, config).inject, true);
  markInjected(state, { level: 1 });
  observeAssistant(state, observation(2), config);
  assert.equal(decideReminder(state, config).inject, true);
  markInjected(state, { level: 2 });
  observeAssistant(state, observation(3), config);
  const broken = decideReminder(state, config);
  assert.equal(broken.inject, false);
  assert.equal(broken.reason, 'circuit-broken');
  assert.equal(state.circuitBrokenCount, 1);

  // 运行时层：同样只注入两次，之后静默。
  const rig = createFakeCtx();
  const dispose = registerProgressRules(rig.ctx, { everySteps: 1, maxConsecutiveMisses: 2 });
  const session = createSession();
  session.push(userMessage());
  await emitWaterfall(rig, 'agent/pre-step', { agent: { session }, step: 2 });

  const counts = [];
  for (let index = 1; index <= 4; index += 1) {
    session.push(silentAssistant());
    const decision = await emitWaterfall(rig, 'agent/pre-step', { agent: { session }, step: 2 + index });
    counts.push(decision.messages.length);
  }
  assert.deepEqual(counts, [1, 1, 0, 0], '熔断后不得继续刷提醒');
  dispose();
});

test('t31-3 禁止措辞拦截：findForbiddenProhibition 与加载期告警', () => {
  resetActiveFlag();
  assert.equal(findForbiddenProhibition('继续执行，不得调用工具'), '不得调用工具');
  assert.equal(findForbiddenProhibition('停止工具调用，先解释'), '停止工具调用');
  assert.equal(findForbiddenProhibition('先说明进展，然后继续调用工具'), null);
  assert.equal(findForbiddenProhibition(''), null);
  assert.equal(findForbiddenProhibition(undefined), null);

  const rig = createFakeCtx();
  const dispose = registerProgressRules(rig.ctx, { reminder: '本步不得调用工具，直接继续' });
  assert.ok(
    rig.warnings.some((line) => line.includes('不得调用工具')),
    '配置文案含禁止措辞时必须在加载期告警',
  );
  dispose();
});

test('t31-4 config.progressRules:false 完全禁用，true/对象按默认规则归一', () => {
  resetActiveFlag();
  assert.equal(resolveProgressRulesConfig(false), null);
  assert.deepEqual(resolveProgressRulesConfig(true), {});
  assert.deepEqual(resolveProgressRulesConfig(undefined), {});
  assert.deepEqual(resolveProgressRulesConfig(null), {});
  const custom = { everySteps: 5, reminder: '自定义文案' };
  assert.equal(resolveProgressRulesConfig(custom), custom);

  const rig = createFakeCtx();
  assert.equal(shouldMountProgressRules(rig.ctx, false), false);
  const dispose = registerProgressRules(rig.ctx, false);
  assert.equal(rig.sections.length, 0, '禁用时不得注册 section');
  assert.equal((rig.listeners.get('agent/pre-step') ?? []).length, 0, '禁用时不得注册监听');
  assert.equal(isProgressRulesActive(), false);
  dispose();
});

test('t31-5 自动避让：独立 progress-rules 已激活时跳过内置注册', () => {
  resetActiveFlag();
  const rig = createFakeCtx();
  assert.equal(detectStandaloneProgressRules(rig.ctx), false);
  assert.equal(shouldMountProgressRules(rig.ctx), true);

  // 1) 全局激活标记（独立插件与本插件共用的锁）
  globalThis[PROGRESS_RULES_ACTIVE_KEY] = true;
  assert.equal(isProgressRulesActive(), true);
  assert.equal(detectStandaloneProgressRules(rig.ctx), true);
  assert.equal(shouldMountProgressRules(rig.ctx), false);
  resetActiveFlag();

  // 2) 注册表里出现 progress-rules 插件名
  const withRegistry = createFakeCtx({
    registry: new Map([['@local/dsh-progress-rules', { name: '@local/dsh-progress-rules' }]]),
  });
  assert.equal(detectStandaloneProgressRules(withRegistry.ctx), true);
  assert.equal(shouldMountProgressRules(withRegistry.ctx), false);

  const nestedRegistry = createFakeCtx({ registry: { plugins: [{ id: 'x', name: 'progress-rules' }] } });
  assert.equal(detectStandaloneProgressRules(nestedRegistry.ctx), true);

  // 3) 同名以外的插件不得误判
  const clean = createFakeCtx({ registry: new Map([['dsh-agy-bridge', { name: '@local/dsh-agy-bridge' }]]) });
  assert.equal(detectStandaloneProgressRules(clean.ctx), false);

  // 4) 已注册后再次注册必须自动避让（不产生第二个 section/监听）
  resetActiveFlag();
  const twice = createFakeCtx();
  const disposeFirst = registerProgressRules(twice.ctx, {});
  const sectionCount = twice.sections.length;
  const disposeSecond = registerProgressRules(twice.ctx, {});
  assert.equal(twice.sections.length, sectionCount, '重复注册必须被自动避让');
  assert.equal((twice.listeners.get('agent/pre-step') ?? []).length, 1);
  disposeSecond();
  disposeFirst();
});

test('t31-6 可选硬闸：streak 达标后按步原子拦截静默步的工具调用', async () => {
  resetActiveFlag();
  const rig = createFakeCtx();
  const dispose = registerProgressRules(rig.ctx, {
    everySteps: 1,
    hardGate: { enabled: true, triggerStreak: 1, maxPerTurn: 1 },
  });

  const session = createSession();
  session.push(userMessage());
  await emitWaterfall(rig, 'agent/pre-step', { agent: { session }, step: 2 });
  session.push(silentAssistant());
  await emitWaterfall(rig, 'agent/pre-step', { agent: { session }, step: 3 });
  session.push(silentAssistant());
  await emitWaterfall(rig, 'agent/pre-step', { agent: { session }, step: 4 });

  const blocked = await emitWaterfall(rig, 'tools/pre-execute', { agent: { session }, name: 'ops_bash' });
  assert.equal(blocked.kind, 'deny');
  assert.match(blocked.reason, /正文/);

  const repeated = await emitWaterfall(rig, 'tools/pre-execute', { agent: { session }, name: 'ops_bash' });
  assert.equal(repeated.kind, 'deny', '同一步的并发调用必须同样被拦（原子）');
  dispose();
});

/** 真实 sink + store：运行期 liveTextPreview 只收 text-delta，尾部≤512，空闲为空。 */
test('t31-7 liveTextPreview 仅收公开正文、尾部≤512、空闲为空', () => {
  resetActiveFlag();
  const store = new BridgeStore({ auditFile: '' });
  try {
    const sink = createProgressSink(store);
    const id = 'session-live-preview';
    const agent = { session: { id } };
    const frame = (revision, chunk) => ({ agent, frame: { type: 'chunk', revision, chunk } });

    // 回合未开始：text-delta 也不得产生预览，字段为空（null 或 undefined）。
    sink.stream(frame(0, { type: 'text-delta', text: '空闲期必须丢弃' }));
    assert.equal(store.progressFor(id).liveTextPreview ?? null, null);

    store.noteSessionActivity(id, true);
    // 推理与工具参数不得进入预览（只有 text-delta 有入径）。
    sink.stream(frame(1, { type: 'reasoning-delta', text: 'THINK-SECRET' }));
    sink.stream(frame(2, { type: 'tool-call-delta', name: 'ops_bash', argumentsDelta: '{"command":"SECRET"}' }));
    assert.equal(store.progressFor(id).liveTextPreview ?? null, null, '推理/工具参数不得泄漏到预览');

    sink.stream(frame(3, { type: 'text-delta', text: '公开正文' }));
    assert.equal(store.progressFor(id).liveTextPreview, '公开正文');

    const long = 'x'.repeat(900);
    sink.stream(frame(4, { type: 'text-delta', text: long }));
    const preview = store.progressFor(id).liveTextPreview;
    assert.equal(typeof preview, 'string');
    assert.ok(preview.length <= 512, `预览必须≤512，实际 ${preview.length}`);
    assert.equal(preview, `公开正文${long}`.slice(-512), '只保留最新正文尾部');

    // 回合结束即清空；结束后的迟到帧不得复活预览。
    store.noteSessionActivity(id, false);
    assert.equal(store.progressFor(id).liveTextPreview ?? null, null);
    sink.stream(frame(9, { type: 'text-delta', text: '迟到帧' }));
    assert.equal(store.progressFor(id).liveTextPreview ?? null, null, '空闲期不得复活预览');
    store.noteSessionActivity(id, true);
    sink.stream(frame(0, {type:'text-delta',text:'next'}));
    assert.equal(store.progressFor(id).liveTextPreview, 'next');
  } finally {
    store.dispose();
  }
});

/** 重复 revision 由 sink 丢弃；不同 revision 的相同文本必须保留（正文确实重复）。 */
test('t31-8 重复 revision 去重，不同 revision 相同文本保留', () => {
  const store = new BridgeStore({ auditFile: '' });
  try {
    const sink = createProgressSink(store);
    const id = 'session-live-dedupe';
    const agent = { session: { id } };
    const frame = (revision, text) => ({ agent, frame: { type: 'chunk', revision, chunk: { type: 'text-delta', text } } });

    store.noteSessionActivity(id, true);
    sink.stream(frame(0, '第一次'));
    assert.equal(store.progressFor(id).liveTextPreview, '第一次');

    sink.stream(frame(0, '重复帧'));
    assert.equal(store.progressFor(id).liveTextPreview, '第一次', '同 revision 重复帧必须丢弃');

    sink.stream(frame(-1, '迟到帧'));
    assert.equal(store.progressFor(id).liveTextPreview, '第一次', '更小 revision 的迟到帧必须丢弃');

    sink.stream(frame(1, '相同'));
    sink.stream(frame(2, '相同'));
    assert.equal(store.progressFor(id).liveTextPreview, '第一次相同相同', '不同 revision 的相同文本必须保留');
  } finally {
    store.dispose();
  }
});

test('t31-9 冷却后低频恢复与硬闸白名单豁免', () => {
  const config = normalizeConfig({
    everySteps: 1,
    maxConsecutiveMisses: 1,
    cooldownSteps: 2,
    recoveryEverySteps: 2,
  });
  const state = createState();
  const observation = (seq) => ({ seq, hasText: false, hasReasoning: false, textLength: 0 });

  observeAssistant(state, observation(1), config);
  const first = decideReminder(state, config);
  assert.equal(first.inject, true);
  assert.equal(first.reason, 'due');
  markInjected(state, first);

  observeAssistant(state, observation(2), config);
  const broken = decideReminder(state, config);
  assert.equal(broken.inject, false);
  assert.equal(broken.reason, 'circuit-broken');
  assert.equal(state.coolingDown, true);
  assert.equal(state.circuitBrokenCount, 1);

  observeAssistant(state, observation(3), config);
  const recovery = decideReminder(state, config);
  assert.equal(recovery.inject, true);
  assert.equal(recovery.reason, 'recovery');
  assert.equal(recovery.recovery, true);
  markInjected(state, recovery);
  assert.equal(state.cooldownRecovered, true);

  observeAssistant(state, observation(4), config);
  assert.equal(decideReminder(state, config).inject, false, '恢复提醒后再次进入低频冷却');
  observeAssistant(state, observation(5), config);
  assert.equal(decideReminder(state, config).inject, true, '低频恢复间隔到达后再次提醒');

  assert.ok(HARD_GATE_EXEMPT_TOOLS.includes('ask_user_question'));
  assert.equal(isHardGateExemptTool('job_kill'), true);
  assert.equal(isHardGateExemptTool('goal_cancel'), true);
  assert.equal(isHardGateExemptTool('ops_bash'), false);

  const gateState = createState();
  gateState.streak = 5;
  const gateConfig = normalizeConfig({ hardGate: { enabled: true, triggerStreak: 1 } });
  assert.equal(
    decideToolBlock(gateState, { stepKey: 1, hasText: false, toolName: 'ask_user_question' }, gateConfig).reason,
    'exempt',
  );
  assert.equal(
    decideToolBlock(gateState, { stepKey: 1, hasText: false, toolName: 'ops_bash' }, gateConfig).deny,
    true,
  );
});
