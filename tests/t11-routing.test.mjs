import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ROUTING_QUOTA_THRESHOLDS,
  composeRoutingHint,
  evaluateQuota,
  formatRouteAdvice,
  normalizeLlmMode,
  routeTask,
  routeTaskAsync,
  shouldSkipRouterLlm,
} from '../dsh-plugin/lib/task-router.mjs';
import {
  DEFAULT_DENY_PROVIDERS,
  buildRouterPromptPayload,
  clearRouterLlmCache,
  parseRouterLlmDecision,
  resolveFlashRoutes,
} from '../dsh-plugin/lib/llm-router.mjs';
import { selectModelForTask } from '../dsh-plugin/lib/model-router.mjs';

const NORMAL_QUOTA = {
  ok: true,
  families: { gemini: { fiveHour: { remainingPct: 100 }, weekly: { remainingPct: 64 } } },
  buckets: {},
  lowestRemainingPct: 64,
};

const LOW_QUOTA = {
  ok: true,
  families: { gemini: { fiveHour: { remainingPct: 20 }, weekly: { remainingPct: 64 } } },
  buckets: {},
  lowestRemainingPct: 20,
};

test('routeTask: 浏览器/页面/截图 → DSH 本地，高置信度', () => {
  const r = routeTask({ task: '用浏览器打开这个页面并截图，核对按钮是否显示', quota: NORMAL_QUOTA });
  assert.equal(r.target, 'dsh');
  assert.equal(r.confidence, 'high');
  assert.match(r.rule, /浏览器/);
  assert.ok(r.matches.dsh.includes('browser'));
});

test('routeTask: 图像生成 → AGY，medium 档 hydrogen-medium', () => {
  const r = routeTask({ task: '帮我生图：一张蒸汽朋克风格的当铺招牌', quota: NORMAL_QUOTA });
  assert.equal(r.target, 'agy');
  assert.equal(r.complexity, 'medium');
  assert.equal(r.model, 'gemini-4-hydrogen-medium');
  assert.equal(r.engine, 'acp');
});

test('routeTask: 艺术审美与隐性 UI 品控判断 → AGY complex (neon-medium)', () => {
  const r = routeTask({ task: '这两版配色哪个更有质感？帮我做艺术审美判断', quota: NORMAL_QUOTA });
  assert.equal(r.target, 'agy');
  assert.equal(r.complexity, 'complex');
  assert.equal(r.model, 'gemini-4-neon-medium');
  assert.ok(r.matches.agy.includes('art'));

  const implicit = routeTask({
    task: '看看这个落地页的留白层次、字体排版质感与卡片圆角够不够高级',
    quota: NORMAL_QUOTA,
  });
  assert.equal(implicit.target, 'agy');
  assert.equal(implicit.complexity, 'complex');
  assert.equal(implicit.model, 'gemini-4-neon-medium');

  const combo = routeTask({
    task: '打开网页截图并判断主视觉配色与艺术审美风格',
    quota: NORMAL_QUOTA,
  });
  assert.equal(combo.target, 'dsh');
  assert.deepEqual(combo.steps, ['dsh', 'agy']);
  assert.equal(combo.complexity, 'complex');
  assert.equal(combo.model, 'gemini-4-neon-medium');
});

test('routeTask: 复杂架构/根因 → AGY complex → neon-medium', () => {
  const r = routeTask({ task: '分析这个跨模块的根因，给出重构方案与架构建议', quota: NORMAL_QUOTA });
  assert.equal(r.target, 'agy');
  assert.equal(r.complexity, 'complex');
  assert.equal(r.model, 'gemini-4-neon-medium');
  assert.equal(r.tier, 'daily');
});

test('routeTask: 审计任务 → AGY audit → carbon-medium', () => {
  const r = routeTask({ task: '对这份设计做合规审计，列出风险项', quota: NORMAL_QUOTA });
  assert.equal(r.target, 'agy');
  assert.equal(r.complexity, 'audit');
  assert.equal(r.model, 'gemini-4-carbon-medium');
  assert.equal(r.tier, 'audit');
});

test('routeTask: 高频 Shell/构建/日志 → DSH；多轮短步 → merge', () => {
  const shell = routeTask({ task: '跑一遍 npm test 并汇总日志里的报错', quota: NORMAL_QUOTA });
  assert.equal(shell.target, 'dsh');
  assert.equal(shell.confidence, 'high');

  const merge = routeTask({ task: '连续三次 dsh_ask 逐条确认，再 dsh_notify 汇报', quota: NORMAL_QUOTA });
  assert.equal(merge.target, 'merge');
  assert.equal(merge.confidence, 'high');
});

test('routeTask: 浏览器 + 复杂推理 → 分两步 dsh→agy', () => {
  const r = routeTask({ task: '打开页面截图，然后做跨模块根因分析', quota: NORMAL_QUOTA });
  assert.equal(r.target, 'dsh');
  assert.deepEqual(r.steps, ['dsh', 'agy']);
  assert.equal(r.complexity, 'complex');
});

test('routeTask: 低配额 5h<35% 时 audit 降为 hydrogen-medium 并标注原因', () => {
  const r = routeTask({ task: '对这份设计做审计', quota: LOW_QUOTA });
  assert.equal(r.target, 'agy');
  assert.equal(r.downgraded, true);
  assert.equal(r.downgradeReason, 'five-hour');
  assert.equal(r.tier, 'light');
  assert.equal(r.model, 'gemini-4-hydrogen-medium');
  const advice = formatRouteAdvice(r);
  assert.match(advice, /配额降档: 是/);
  assert.match(advice, /不能当作 Carbon 级审计结论/);
});

test('routeTask: 显式 model 不因低配额降档（原则 5）', () => {
  const r = routeTask({ task: '对这份设计做审计', model: 'gemini-4-carbon-medium', quota: LOW_QUOTA });
  assert.equal(r.model, 'gemini-4-carbon-medium');
  assert.equal(r.downgraded, false);
});

test('routeTask: 无信号默认 DSH 且低置信度；hint 可覆盖', () => {
  const plain = routeTask({ task: '帮我看看这句话怎么改', quota: NORMAL_QUOTA });
  assert.equal(plain.target, 'dsh');
  assert.equal(plain.confidence, 'low');

  const forced = routeTask({ task: '帮我看看这句话怎么改', hint: 'agy', quota: NORMAL_QUOTA });
  assert.equal(forced.target, 'agy');
  assert.equal(forced.confidence, 'high');
});

test('evaluateQuota: 7d<20 与 5h<35 同口径，无明细退回 lowestRemainingPct', () => {
  assert.equal(ROUTING_QUOTA_THRESHOLDS.fiveHour, 35);
  assert.equal(ROUTING_QUOTA_THRESHOLDS.weekly, 20);

  const weekly = evaluateQuota({ families: { gemini: { fiveHour: { remainingPct: 90 }, weekly: { remainingPct: 19 } } } });
  assert.equal(weekly.low, true);
  assert.equal(weekly.reason, 'weekly');

  const legacy = evaluateQuota({ lowestRemainingPct: 10 });
  assert.equal(legacy.low, true);
  assert.equal(legacy.reason, 'lowest');

  const normal = evaluateQuota(NORMAL_QUOTA);
  assert.equal(normal.low, false);

  // 失败快照或 lowestRemainingPct: null 绝不触发假阳性降档
  const failedProbe = evaluateQuota({ ok: false, buckets: {}, families: {}, lowestRemainingPct: null, error: 'usage probe timed out' });
  assert.equal(failedProbe.low, false);
  assert.equal(failedProbe.quotaUnknown, true);

  const nullPct = evaluateQuota({ ok: true, buckets: {}, families: {}, lowestRemainingPct: null });
  assert.equal(nullPct.low, false);
  assert.equal(nullPct.quotaUnknown, true);
});

test('composeRoutingHint: 高置信度 DSH 场景只产出结构化提示，不拼正文', () => {
  const dsh = routeTask({ task: '浏览器打开页面并截图', quota: NORMAL_QUOTA });
  const hint = composeRoutingHint(dsh);
  assert.equal(hint?.suggestedTarget, 'dsh');
  assert.equal(hint?.confidence, 'high');
  assert.equal(typeof hint?.rule, 'string');
  const agy = routeTask({ task: '帮我生图', quota: NORMAL_QUOTA });
  assert.equal(composeRoutingHint(agy), null);
});

test('双路由器一致性：routeTask 与 selectModelForTask 在 AGY 专属场景零错配', () => {
  const agyTasks = [
    '评估一下这组海报配色的艺术审美方向',
    '看看这个落地页的留白层次、字体排版质感与卡片圆角够不够高级',
    '帮我画一张赛博朋克风格的四格熊猫漫画配图',
    '请做跨模块架构评审，排查状态机死锁根因并给出重构方案',
    '对权限白名单与凭据隔离做一次完整安全合规审计 (audit)',
  ];
  for (const task of agyTasks) {
    const rt = routeTask({ task, quota: NORMAL_QUOTA });
    const mr = selectModelForTask({ task, quotaSnapshot: NORMAL_QUOTA });
    assert.equal(rt.target, 'agy', `应路由至 AGY: ${task}`);
    assert.equal(rt.model, mr.model, `模型必须一致 (${rt.model} vs ${mr.model}): ${task}`);
  }
});

test('routeTaskAsync: 支持免费 DeepSeekFlash 小上下文判断、failover、缓存与失败回退', async () => {
  clearRouterLlmCache();
  const longTask = `${'上下文头部说明。'.repeat(150)}请评估这套组件阴影过渡与间距呼吸感是否协调${'尾部补充。'.repeat(80)}`;
  const payload = buildRouterPromptPayload({ task: longTask, files: ['src/Card.vue', 'src/theme.css'] });
  assert.equal(payload.truncated, true);
  assert.ok(payload.snippet.length <= 1050, '小上下文摘要必须有界');

  assert.equal(parseRouterLlmDecision('not json'), null);
  const parsedMd = parseRouterLlmDecision('```json\n{"target":"agy","complexity":"complex","confidence":"high","steps":["agy"],"reason":"隐性视觉审美评估"}\n```');
  assert.equal(parsedMd?.target, 'agy');
  assert.equal(parsedMd?.complexity, 'complex');

  // 模拟 DSH ctx.llm：opencode-go 报 422，自动切 ustc-llm/deepseek-flash，且绝不触碰付费路由
  const attempted = [];
  const mockLlm = {
    async listModels(provider) {
      if (provider === 'opencode-go') return [{ id: 'deepseek-v4.1-flash' }];
      if (provider === 'ustc-llm') return [{ id: 'deepseek-flash' }];
      if (provider === 'ustc-llm-borrow') return [{ id: 'deepseek-v4-flash-ascend' }];
      return [{ id: 'deepseek-chat' }];
    },
    stream(opts) {
      attempted.push(`${opts.provider}/${opts.model}`);
      if (opts.provider === 'opencode-go') {
        return (async function* () {
          throw new Error('422 rate limited');
        })();
      }
      return (async function* () {
        yield {
          type: 'text-delta',
          index: 0,
          text: '{"target":"agy","complexity":"audit","confidence":"high","steps":["agy"],"reason":"隐性安全边界审查"}',
        };
        yield { type: 'finish', reason: { kind: 'stop' } };
      })();
    },
  };

  const r1 = await routeTaskAsync({
    task: '帮我逐项核查这套 token 存储策略会不会泄露给子进程',
    quota: NORMAL_QUOTA,
    llm: mockLlm,
    useLlm: true,
  });
  assert.equal(r1.routerSource, 'deepseek-flash');
  assert.equal(r1.llmRoute, 'ustc-llm/deepseek-flash');
  assert.equal(r1.target, 'agy');
  assert.equal(r1.complexity, 'audit');
  assert.equal(r1.model, 'gemini-4-carbon-medium');
  assert.deepEqual(attempted, ['opencode-go/deepseek-v4.1-flash', 'ustc-llm/deepseek-flash']);
  // 可观测：供应商 / 模型 / 是否回退 / 外发数据类别（只有类别，无原文）
  assert.equal(r1.routerLlm.enabled, true);
  assert.equal(r1.routerLlm.provider, 'ustc-llm');
  assert.equal(r1.routerLlm.model, 'deepseek-flash');
  assert.equal(r1.routerLlm.fallback, false);
  assert.deepEqual(r1.routerLlm.sentData.categories, ['task-text']);

  // 同任务再次调用命中 LRU 缓存（且低配额确定性降档依然生效）
  const r2 = await routeTaskAsync({
    task: '帮我逐项核查这套 token 存储策略会不会泄露给子进程',
    quota: LOW_QUOTA,
    llm: mockLlm,
    useLlm: true,
  });
  assert.equal(attempted.length, 2, '应命中缓存不重复发流式请求');
  assert.equal(r2.downgraded, true);
  assert.equal(r2.model, 'gemini-4-hydrogen-medium');
  assert.equal(r2.routerLlm.reason, 'classified-cache');

  // LLM 全部报错时静默回退确定性规则
  clearRouterLlmCache();
  const brokenLlm = {
    stream() {
      return (async function* () {
        throw new Error('network down');
      })();
    },
  };
  const fallback = await routeTaskAsync({
    task: '帮我看看这个改动有没有什么隐患',
    quota: NORMAL_QUOTA,
    llm: brokenLlm,
    useLlm: true,
  });
  assert.equal(fallback.routerSource, 'rules');
  assert.equal(fallback.target, 'dsh');
  assert.equal(fallback.routerLlm.reason, 'llm-unavailable');
  assert.deepEqual(fallback.routerLlm.sentData.categories, []);
});

test('llmMode: 默认 ambiguous 只在高置信度规则拿不准时才问 LLM（热路径 0 网络）', async () => {
  clearRouterLlmCache();
  let calls = 0;
  const countingLlm = {
    async listModels() {
      return [{ id: 'deepseek-flash' }];
    },
    stream() {
      calls += 1;
      return (async function* () {
        yield {
          type: 'text-delta',
          index: 0,
          text: '{"target":"agy","complexity":"complex","confidence":"high","steps":["agy"],"reason":"x"}',
        };
        yield { type: 'finish', reason: { kind: 'stop' } };
      })();
    },
  };

  // 高置信度信号：shell / 生图 / 审计 / 联网检索 -> 确定性规则直出，0 次 LLM
  const highConfidenceTasks = [
    '跑一遍 npm test 检查结果',
    '帮我画一张赛博朋克插画',
    '做一次安全合规审计',
    '联网搜索一下这个库的官方文档',
  ];
  for (const task of highConfidenceTasks) {
    const rt = await routeTaskAsync({ task, quota: NORMAL_QUOTA, llm: countingLlm, useLlm: true });
    assert.equal(rt.routerSource, 'rules', `不应调用 LLM: ${task}`);
    assert.equal(rt.routerLlm.reason, 'high-confidence-rules');
  }
  assert.equal(calls, 0, '高置信度任务必须 0 次 LLM 调用');

  // 模糊任务（规则 low）：允许问一次
  const fuzzy = await routeTaskAsync({
    task: '帮我看看这个改动有没有什么隐患',
    quota: NORMAL_QUOTA,
    llm: countingLlm,
    useLlm: true,
  });
  assert.equal(fuzzy.routerSource, 'deepseek-flash');
  assert.equal(calls, 1);

  // always 强制问
  const forced = await routeTaskAsync({
    task: '跑一遍 npm test 检查结果',
    quota: NORMAL_QUOTA,
    llm: countingLlm,
    llmMode: 'always',
    useLlm: true,
  });
  assert.equal(forced.routerSource, 'deepseek-flash');
  assert.equal(calls, 2);

  // off 从不问
  const off = await routeTaskAsync({
    task: '帮我看看这个改动有没有什么隐患',
    quota: NORMAL_QUOTA,
    llm: countingLlm,
    llmMode: 'off',
    useLlm: true,
  });
  assert.equal(off.routerSource, 'rules');
  assert.equal(off.routerLlm.reason, 'mode-off');
  assert.equal(calls, 2, 'off 档不得再发请求');

  assert.equal(normalizeLlmMode('ALWAYS'), 'always');
  assert.equal(normalizeLlmMode('weird'), 'ambiguous');
});

test('shouldSkipRouterLlm: 续接会话 / 显式档位 / 显式模型 均跳过 LLM', () => {
  assert.equal(shouldSkipRouterLlm({}), false);
  assert.equal(shouldSkipRouterLlm({ conversationId: 'conv-1' }), true);
  assert.equal(shouldSkipRouterLlm({ complexity: 'complex' }), true);
  assert.equal(shouldSkipRouterLlm({ complexity: 'auto' }), false);
  assert.equal(shouldSkipRouterLlm({ model: 'gemini-4-neon-medium' }), true);
});

test('resolveFlashRoutes: opencode-go 优先；默认拒付 deepseek-official/account', async () => {
  clearRouterLlmCache();
  const probed = [];
  const llm = {
    async listModels(provider) {
      probed.push(provider);
      if (provider === 'opencode-go') return [{ id: 'deepseek-v4.1-flash' }];
      if (provider === 'ustc-llm') return [{ id: 'deepseek-flash' }, { id: 'deepseek-v4-pro' }];
      if (provider === 'ustc-llm-borrow') return [{ id: 'deepseek-flash' }];
      if (provider === 'deepseek-official') return [{ id: 'deepseek-flash' }];
      return [];
    },
  };

  const routes = await resolveFlashRoutes(llm);
  assert.deepEqual(routes, [
    { provider: 'opencode-go', model: 'deepseek-v4.1-flash' },
    { provider: 'ustc-llm', model: 'deepseek-flash' },
    { provider: 'ustc-llm-borrow', model: 'deepseek-flash' },
  ]);
  assert.ok(!probed.includes('deepseek-official'), '默认不得探测按量计费 provider');
  assert.ok(DEFAULT_DENY_PROVIDERS.includes('deepseek-official'));

  // 显式放开：只有显式配置才允许付费 provider
  clearRouterLlmCache();
  const withPaid = await resolveFlashRoutes(llm, null, {
    providers: ['deepseek-official'],
    denyProviders: [],
  });
  assert.deepEqual(withPaid, [{ provider: 'deepseek-official', model: 'deepseek-flash' }]);
});

test('routeTask: 联网检索/抓网页归 DSH；与复杂推理复合时走 dsh→agy', () => {
  const simple = routeTask({ task: '联网搜索一下这个库的最新官方文档' });
  assert.equal(simple.target, 'dsh');
  assert.equal(simple.confidence, 'high');
  assert.ok(simple.matches.dsh.includes('web-research'));

  const combined = routeTask({ task: '联网查官方文档并做跨模块架构评审' });
  assert.equal(combined.target, 'dsh');
  assert.deepEqual(combined.steps, ['dsh', 'agy']);
});

test('resolveFlashRoutes: 默认不探测可能收费的默认 provider；显式 allowDefaultFallback:true 才回退', async () => {
  clearRouterLlmCache();
  const probed = [];
  const llm = {
    async listProviders() {
      probed.push('listProviders');
      return [{ id: 'deepseek-official' }, { name: 'local-llama' }];
    },
    async listModels(provider) {
      probed.push(provider);
      if (provider === 'deepseek-official') return [{ id: 'deepseek-v4-pro' }, { id: 'deepseek-chat' }];
      if (provider === 'local-llama') return [{ id: 'llama-3-chat' }];
      return [];
    },
    getDefaultModel() {
      return { provider: 'deepseek-official', model: 'deepseek-chat' };
    },
  };

  // 默认（未显式开启兜底）：绝不探测 DSH 默认 provider，退回声明的免费首选
  const byDefault = await resolveFlashRoutes(llm);
  assert.ok(!probed.includes('listProviders'), '默认不得探测 DSH 已配置的 provider');
  assert.deepEqual(byDefault, [
    { provider: 'opencode-go', model: 'deepseek-v4.1-flash' },
    { provider: 'ustc-llm', model: 'deepseek-flash' },
    { provider: 'ustc-llm-borrow', model: 'deepseek-flash' },
  ]);

  // 只有显式 allowDefaultFallback:true 才允许回退 DSH 已配置的轻量模型
  clearRouterLlmCache();
  const routes = await resolveFlashRoutes(llm, null, { allowDefaultFallback: true });
  assert.deepEqual(routes, [{ provider: 'deepseek-official', model: 'deepseek-chat', fallback: true }]);
  assert.ok(probed.includes('deepseek-official'), '显式开启后才应探测 DSH 已配置的 provider');
  assert.ok(!routes.some((r) => /pro|reason/i.test(r.model)), '兜底必须避开 pro/reasoner 高价慢模型');
});

test('resolveFlashRoutes: 显式 denyProviders 仍严格拦截，且不触发默认兜底探测', async () => {
  clearRouterLlmCache();
  let probedFallback = false;
  const llm = {
    async listProviders() {
      probedFallback = true;
      return [{ id: 'deepseek-official' }];
    },
    async listModels() {
      return [];
    },
  };

  const routes = await resolveFlashRoutes(llm, null, {
    providers: ['opencode-go', 'ustc-llm'],
    denyProviders: ['opencode-go', 'ustc-llm'],
  });
  assert.deepEqual(routes, []);
  assert.equal(probedFallback, false, '显式 deny 名单下不得探测兜底 provider');
});

test('resolveFlashRoutes: allowDefaultFallback:false 关闭兜底并退回静态默认', async () => {
  clearRouterLlmCache();
  let probed = false;
  const llm = {
    async listProviders() {
      probed = true;
      return [{ id: 'deepseek-official' }];
    },
    async listModels() {
      return [];
    },
  };

  const routes = await resolveFlashRoutes(llm, null, { allowDefaultFallback: false });
  assert.equal(probed, false, '关闭兜底后不得探测 DSH provider');
  assert.deepEqual(routes, [
    { provider: 'opencode-go', model: 'deepseek-v4.1-flash' },
    { provider: 'ustc-llm', model: 'deepseek-flash' },
    { provider: 'ustc-llm-borrow', model: 'deepseek-flash' },
  ]);
});

test('routeTaskAsync: 首选调用全部失败后兜底 DSH 默认轻量模型', async () => {
  clearRouterLlmCache();
  const attempted = [];
  const llm = {
    async listProviders() {
      return [{ id: 'deepseek-official' }];
    },
    async listModels(provider) {
      if (provider === 'opencode-go') return [{ id: 'deepseek-v4.1-flash' }];
      if (provider === 'deepseek-official') return [{ id: 'deepseek-v4-pro' }, { id: 'deepseek-chat' }];
      return [];
    },
    stream(opts) {
      attempted.push(`${opts.provider}/${opts.model}`);
      if (opts.provider !== 'deepseek-official') {
        return (async function* () {
          throw new Error('422 rate limited');
        })();
      }
      return (async function* () {
        yield {
          type: 'text-delta',
          index: 0,
          text: '{"target":"agy","complexity":"medium","confidence":"high","steps":["agy"],"reason":"视觉评估"}',
        };
        yield { type: 'finish', reason: { kind: 'stop' } };
      })();
    },
  };

  const routed = await routeTaskAsync({
    task: '帮我看看这个改动有没有什么隐患',
    quota: NORMAL_QUOTA,
    llm,
    useLlm: true,
    llmAllowDefaultFallback: true,
  });
  assert.equal(routed.routerSource, 'deepseek-flash');
  assert.equal(routed.llmRoute, 'deepseek-official/deepseek-chat');
  assert.deepEqual(attempted, ['opencode-go/deepseek-v4.1-flash', 'deepseek-official/deepseek-chat']);
  // 回退必须显式可见：供应商/模型/是否回退，便于判断费用与数据去向
  assert.equal(routed.routerLlm.provider, 'deepseek-official');
  assert.equal(routed.routerLlm.model, 'deepseek-chat');
  assert.equal(routed.routerLlm.fallback, true);
});

test('routeTaskAsync: llmAllowDefaultFallback:false 时不再兜底，失败静默回退规则', async () => {
  clearRouterLlmCache();
  let probed = false;
  const llm = {
    async listProviders() {
      probed = true;
      return [{ id: 'deepseek-official' }];
    },
    async listModels() {
      return [];
    },
    stream() {
      return (async function* () {
        throw new Error('network down');
      })();
    },
  };

  const routed = await routeTaskAsync({
    task: '帮我看看这个改动有没有什么隐患',
    quota: NORMAL_QUOTA,
    llm,
    useLlm: true,
    llmAllowDefaultFallback: false,
  });
  assert.equal(routed.routerSource, 'rules');
  assert.equal(probed, false);
});

test('routeTaskAsync: 显式 llmDenyProviders 下调用失败不触发兜底', async () => {
  clearRouterLlmCache();
  let probed = false;
  const llm = {
    async listProviders() {
      probed = true;
      return [{ id: 'deepseek-official' }];
    },
    async listModels(provider) {
      return provider === 'opencode-go' ? [{ id: 'deepseek-v4.1-flash' }] : [];
    },
    stream() {
      return (async function* () {
        throw new Error('429 rate limited');
      })();
    },
  };

  const routed = await routeTaskAsync({
    task: '帮我看看这个改动有没有什么隐患',
    quota: NORMAL_QUOTA,
    llm,
    useLlm: true,
    llmProviders: ['opencode-go'],
    llmDenyProviders: ['ustc-llm'],
  });
  assert.equal(routed.routerSource, 'rules');
  assert.equal(probed, false);
});

test('默认纯规则：不传 useLlm 时 0 网络，routerLlm 关闭且无外发数据', async () => {
  clearRouterLlmCache();
  let modelCalls = 0;
  let providerProbes = 0;
  const llm = {
    async listProviders() {
      providerProbes += 1;
      return [{ id: 'deepseek-official' }];
    },
    async listModels() {
      modelCalls += 1;
      return [{ id: 'deepseek-flash' }];
    },
    stream() {
      modelCalls += 1;
      return (async function* () {
        yield { type: 'text-delta', index: 0, text: '{"target":"agy"}' };
        yield { type: 'finish', reason: { kind: 'stop' } };
      })();
    },
  };

  const routed = await routeTaskAsync({ task: '帮我看看这个改动有没有什么隐患', quota: NORMAL_QUOTA, llm });
  assert.equal(routed.routerSource, 'rules');
  assert.equal(modelCalls, 0, '默认纯规则不得发模型请求');
  assert.equal(providerProbes, 0, '默认不得探测 provider');
  assert.equal(routed.routerLlm.enabled, false);
  assert.equal(routed.routerLlm.reason, 'llm-disabled');
  assert.deepEqual(routed.routerLlm.sentData.categories, []);
  assert.match(formatRouteAdvice(routed), /纯规则，未调用模型、0 外发/);

  // 即使 useLlm:true，未显式允许兜底时也绝不探测可能收费的默认 provider
  clearRouterLlmCache();
  const noFallbackLlm = {
    async listProviders() {
      providerProbes += 1;
      return [{ id: 'deepseek-official' }];
    },
    async listModels() {
      modelCalls += 1;
      return [];
    },
    stream() {
      modelCalls += 1;
      return (async function* () {
        throw new Error('network down');
      })();
    },
  };
  const noFallback = await routeTaskAsync({
    task: '帮我看看这个改动有没有什么隐患',
    quota: NORMAL_QUOTA,
    llm: noFallbackLlm,
    useLlm: true,
  });
  assert.equal(noFallback.routerSource, 'rules');
  assert.equal(providerProbes, 0, '默认不得回退可能收费的默认 provider');
  assert.equal(noFallback.routerLlm.reason, 'llm-unavailable');
});

test('显式 denyProviders 是硬限制：显式 routes 与放开兜底都绕不过', async () => {
  clearRouterLlmCache();
  const llm = {
    async listProviders() {
      return [{ id: 'deepseek-official' }];
    },
    async listModels() {
      return [{ id: 'deepseek-flash' }];
    },
    stream() {
      throw new Error('denied provider must never be called');
    },
  };

  // 显式 routes 命中 deny -> 返回空，绝不下发
  const deniedRoutes = await resolveFlashRoutes(
    llm,
    [{ provider: 'deepseek-official', model: 'deepseek-flash' }],
    { denyProviders: ['deepseek-official'], allowDefaultFallback: true },
  );
  assert.deepEqual(deniedRoutes, []);

  // 显式 deny + 放开兜底 -> 仍不探测、不调用被 deny 的 provider
  clearRouterLlmCache();
  let probed = false;
  const probingLlm = {
    async listProviders() {
      probed = true;
      return [{ id: 'deepseek-official' }];
    },
    async listModels() {
      return [];
    },
    stream() {
      throw new Error('must not be called');
    },
  };
  const routed = await routeTaskAsync({
    task: '帮我看看这个改动有没有什么隐患',
    quota: NORMAL_QUOTA,
    llm: probingLlm,
    useLlm: true,
    llmAllowDefaultFallback: true,
    llmDenyProviders: ['deepseek-official'],
  });
  assert.equal(routed.routerSource, 'rules');
  assert.equal(probed, false, '显式 deny 下不得探测默认 provider');
});

test('路由结果可观测：供应商/模型/是否回退/外发数据类别，且不泄露任务原文', async () => {
  clearRouterLlmCache();
  const SECRET = '绝密原文_token_9f3b';
  const llm = {
    async listModels(provider) {
      return provider === 'opencode-go' ? [{ id: 'deepseek-v4.1-flash' }] : [{ id: 'deepseek-flash' }];
    },
    stream() {
      return (async function* () {
        yield {
          type: 'text-delta',
          index: 0,
          text: '{"target":"agy","complexity":"medium","confidence":"high","steps":["agy"],"reason":"视觉评估"}',
        };
        yield { type: 'finish', reason: { kind: 'stop' } };
      })();
    },
  };
  const routed = await routeTaskAsync({
    task: `${SECRET} 帮我看看这个卡片入场缓动曲线柔不柔和`,
    files: ['src/Card.vue', 'src/theme.css'],
    quota: NORMAL_QUOTA,
    llm,
    useLlm: true,
  });

  assert.equal(routed.routerSource, 'deepseek-flash');
  assert.equal(routed.routerLlm.enabled, true);
  assert.equal(routed.routerLlm.provider, 'opencode-go');
  assert.equal(routed.routerLlm.model, 'deepseek-v4.1-flash');
  assert.equal(routed.routerLlm.fallback, false);
  assert.deepEqual(routed.routerLlm.sentData.categories, ['task-text', 'file-names', 'file-count']);
  assert.ok(routed.routerLlm.sentData.chars > 0);
  // 只回传类别/规模，绝不回显任务原文
  assert.ok(!JSON.stringify(routed.routerLlm).includes(SECRET), '路由元数据不得泄露任务原文');
  const advice = formatRouteAdvice(routed);
  assert.match(advice, /路由器: opencode-go\/deepseek-v4\.1-flash（回退=否；外发数据=task-text, file-names, file-count/);
  assert.ok(!advice.includes(SECRET));
});
