import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  capOutputWithSpill,
  cleanupSpillOutputs,
  composeAgyRunText,
  extractToolCommand,
  normalizeUsage,
  registerDshBridgeTools,
  resetSpillCleanupThrottle,
  resolveSteerTarget,
} from '../dsh-plugin/lib/dsh-tools.mjs';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

function makeExec(sessionId = 'sess-1') {
  return { agent: { session: { id: sessionId } } };
}

function makeStore({ boundConversationId } = {}) {
  const steers = [];
  return {
    steers,
    getBoundConversation() {
      return boundConversationId;
    },
    enqueueSteer(input) {
      const item = { id: `str_test_${steers.length + 1}`, ...input };
      steers.push(item);
      return item;
    },
    noteSessionActivity() {},
    bindConversation() {},
    recordAudit() {},
  };
}

function registerTools(store) {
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
    config: {},
  });
  return { tools, dispose };
}

function makeSpillDir() {
  return mkdtempSync(join(tmpdir(), 't5-spill-'));
}

function seedFile(dir, name, mtimeMs) {
  const filePath = join(dir, name);
  writeFileSync(filePath, 'seed');
  const at = new Date(mtimeMs);
  utimesSync(filePath, at, at);
  return filePath;
}

function listMarkdown(dir) {
  return readdirSync(dir).filter((name) => name.toLowerCase().endsWith('.md'));
}

// ---------------------------------------------------------------------------
// resolveSteerTarget（纯函数）
// ---------------------------------------------------------------------------

test('resolveSteerTarget: 具体 conversationId 定向，广播标记被忽略', () => {
  const target = resolveSteerTarget({
    conversationId: ' conv-x ',
    broadcast: true,
    mode: 'terminate',
    boundConversationId: 'conv-bound',
  });
  assert.equal(target.ok, true);
  assert.equal(target.conversationId, 'conv-x');
  assert.equal(target.broadcast, false);
  assert.equal(target.mode, 'terminate');
  assert.equal(target.source, 'explicit');
});

test('resolveSteerTarget: terminate 不允许 "*" 广播', () => {
  const viaStar = resolveSteerTarget({ conversationId: '*', mode: 'terminate' });
  assert.equal(viaStar.ok, false);
  assert.match(viaStar.error, /terminate/);
  assert.match(viaStar.error, /广播/);

  const viaFlag = resolveSteerTarget({ broadcast: true, mode: 'terminate' });
  assert.equal(viaFlag.ok, false);
  assert.match(viaFlag.error, /terminate/);
});

test('resolveSteerTarget: user/system 允许显式广播', () => {
  const viaStar = resolveSteerTarget({ conversationId: '*', mode: 'system' });
  assert.deepEqual(
    { ok: viaStar.ok, conversationId: viaStar.conversationId, broadcast: viaStar.broadcast, mode: viaStar.mode },
    { ok: true, conversationId: '*', broadcast: true, mode: 'system' },
  );

  const viaFlag = resolveSteerTarget({ broadcast: true, mode: 'user' });
  assert.equal(viaFlag.ok, true);
  assert.equal(viaFlag.conversationId, '*');
  assert.equal(viaFlag.source, 'broadcast-flag');
});

test('resolveSteerTarget: 省略 conversationId 时回落到绑定会话', () => {
  const target = resolveSteerTarget({ message: 'x', boundConversationId: 'conv-bound' });
  assert.equal(target.ok, true);
  assert.equal(target.conversationId, 'conv-bound');
  assert.equal(target.broadcast, false);
  assert.equal(target.source, 'bound');
});

test('resolveSteerTarget: 无绑定且未广播时报清晰错误', () => {
  const target = resolveSteerTarget({ message: 'x', boundConversationId: '' });
  assert.equal(target.ok, false);
  assert.match(target.error, /conversationId/);
  assert.match(target.error, /broadcast/);
});

// ---------------------------------------------------------------------------
// agy_steer（mock store + mock ctx/exec 走真实 execute 分支）
// ---------------------------------------------------------------------------

test('agy_steer: terminate + "*" 直接拒绝且不入队', async () => {
  const store = makeStore({ boundConversationId: 'conv-bound' });
  const { tools, dispose } = registerTools(store);
  try {
    const tool = tools.get('agy_steer');
    assert.ok(tool, 'agy_steer 应已注册');
    await assert.rejects(
      tool.execute({ message: 'stop', conversationId: '*', mode: 'terminate' }, makeExec()),
      /terminate|广播/,
    );
    assert.equal(store.steers.length, 0);
  } finally {
    dispose();
  }
});

test('agy_steer: 无绑定且无 broadcast 返回错误（不再默认 "*"）', async () => {
  const store = makeStore({ boundConversationId: undefined });
  const { tools, dispose } = registerTools(store);
  try {
    const tool = tools.get('agy_steer');
    await assert.rejects(tool.execute({ message: 'go' }, makeExec()), /conversationId/);
    assert.equal(store.steers.length, 0);
    assert.equal(tool.parameters.properties.broadcast.type, 'boolean');
  } finally {
    dispose();
  }
});

test('agy_steer: 有绑定时省略 conversationId 自动定向绑定会话', async () => {
  const store = makeStore({ boundConversationId: 'conv-bound' });
  const { tools, dispose } = registerTools(store);
  try {
    const tool = tools.get('agy_steer');
    const res = await tool.execute({ message: 'go' }, makeExec('sess-1'));
    assert.equal(store.steers.length, 1);
    assert.equal(store.steers[0].conversationId, 'conv-bound');
    assert.equal(store.steers[0].mode, 'user');
    assert.equal(store.steers[0].fromSessionId, 'sess-1');
    assert.match(res.text, /target=conv-bound/);
  } finally {
    dispose();
  }
});

test('agy_steer: broadcast:true 显式广播（user 模式）', async () => {
  const store = makeStore({ boundConversationId: 'conv-bound' });
  const { tools, dispose } = registerTools(store);
  try {
    const tool = tools.get('agy_steer');
    const res = await tool.execute({ message: 'go', broadcast: true, mode: 'system' }, makeExec());
    assert.equal(store.steers.length, 1);
    assert.equal(store.steers[0].conversationId, '*');
    assert.equal(store.steers[0].mode, 'system');
    assert.match(res.text, /broadcast=\*/);
  } finally {
    dispose();
  }
});

test('agy_run: permissionProfile 枚举含 collab（显式档位）', () => {
  const store = makeStore();
  const { tools, dispose } = registerTools(store);
  try {
    const tool = tools.get('agy_run');
    assert.deepEqual(tool.parameters.properties.permissionProfile.enum, ['collab', 'full', 'workspace', 'bridge-only']);
    assert.match(tool.parameters.properties.permissionProfile.description, /collab/);
  } finally {
    dispose();
  }
});

// ---------------------------------------------------------------------------
// agy_bridge_inbox：expired_wait 审批显示 [迟到可批]
// ---------------------------------------------------------------------------

test('agy_bridge_inbox: expired_wait 审批带 [迟到可批]，pending 不带', async () => {
  const store = makeStore();
  store.listNotifications = () => [];
  store.listPendingAsks = () => [];
  store.listPendingApprovals = () => [
    {
      id: 'apr_late',
      status: 'expired_wait',
      canLateReply: true,
      lateReplyUntil: Date.now() + 60000,
      risk: 'low',
      action: 'read_file',
      detail: 'late',
      conversationId: 'conv-1',
      sessionId: 'sess-1',
      createdAt: 0,
      prompted: true,
    },
    {
      id: 'apr_live',
      status: 'pending',
      canLateReply: false,
      lateReplyUntil: 0,
      risk: 'low',
      action: 'read_file',
      detail: 'live',
      conversationId: 'conv-1',
      sessionId: 'sess-1',
      createdAt: 0,
      prompted: true,
    },
  ];
  const { tools, dispose } = registerTools(store);
  try {
    const tool = tools.get('agy_bridge_inbox');
    const res = await tool.execute({}, makeExec());
    assert.match(res.text, /\[apr_late\] \[迟到可批\]/);
    assert.doesNotMatch(res.text, /\[apr_live\] \[迟到可批\]/);
  } finally {
    dispose();
  }
});

// ---------------------------------------------------------------------------
// capOutputWithSpill：节流清理
// ---------------------------------------------------------------------------

test('capOutputWithSpill: 60 个旧 .md 调用一次后只保留最新 50 个', () => {
  const dir = makeSpillDir();
  try {
    const base = Date.now() - HOUR;
    for (let i = 0; i < 60; i += 1) {
      seedFile(dir, `old-${String(i).padStart(2, '0')}.md`, base - i * 1000);
    }
    writeFileSync(join(dir, 'keep.txt'), 'x');

    resetSpillCleanupThrottle();
    capOutputWithSpill('y'.repeat(5000), {
      maxChars: 100,
      conversationId: 't5',
      outputDir: dir,
      now: Date.now(),
    });

    const md = listMarkdown(dir);
    assert.equal(md.length, 50);
    assert.ok(!md.includes('old-59.md'), '最旧的文件应被删除');
    assert.ok(md.includes('old-00.md'), '最新一批应保留');
    assert.ok(readdirSync(dir).includes('keep.txt'), '非 .md 文件不应被清理');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('capOutputWithSpill: 10 分钟内节流，过期后恢复清理', () => {
  const dir = makeSpillDir();
  try {
    const base = Date.now() - HOUR;
    for (let i = 0; i < 60; i += 1) {
      seedFile(dir, `f-${String(i).padStart(2, '0')}.md`, base - i * 1000);
    }
    resetSpillCleanupThrottle();
    const now = Date.now();

    capOutputWithSpill('short', { maxChars: 1000, outputDir: dir, now });
    assert.equal(listMarkdown(dir).length, 50);

    for (let i = 0; i < 5; i += 1) {
      seedFile(dir, `extra-${i}.md`, now + 500 + i);
    }
    capOutputWithSpill('short', { maxChars: 1000, outputDir: dir, now: now + 1000 });
    assert.equal(listMarkdown(dir).length, 55, '节流窗口内不应再次清理');

    capOutputWithSpill('short', { maxChars: 1000, outputDir: dir, now: now + 10 * 60 * 1000 + 1 });
    assert.equal(listMarkdown(dir).length, 50, '超过 10 分钟后应恢复清理');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cleanupSpillOutputs: 超过 7 天的文件即使未超数量也被清理', () => {
  const dir = makeSpillDir();
  try {
    const now = Date.now();
    for (let i = 0; i < 5; i += 1) {
      seedFile(dir, `stale-${i}.md`, now - 8 * DAY);
    }
    seedFile(dir, 'fresh-0.md', now - HOUR);
    seedFile(dir, 'fresh-1.md', now - 2 * HOUR);

    const res = cleanupSpillOutputs(dir, { now });
    assert.equal(res.skipped, false);
    assert.equal(res.removed, 5);
    assert.deepEqual(listMarkdown(dir).sort(), ['fresh-0.md', 'fresh-1.md']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cleanupSpillOutputs: 目录不存在时静默跳过', () => {
  const res = cleanupSpillOutputs(join(tmpdir(), `t5-missing-${Date.now()}`));
  assert.equal(res.skipped, true);
  assert.equal(res.removed, 0);
});

test('normalizeUsage: camelCase/snake_case 统一，缺失字段为 null', () => {
  assert.deepEqual(
    normalizeUsage({ totalTokens: 46, inputTokens: 12, outputTokens: 34, cachedReadTokens: 3 }),
    { totalTokens: 46, inputTokens: 12, outputTokens: 34, cachedReadTokens: 3 },
  );
  assert.deepEqual(
    normalizeUsage({ total_tokens: 46, input_tokens: 12, output_tokens: 34 }),
    { totalTokens: 46, inputTokens: 12, outputTokens: 34, cachedReadTokens: null },
  );
  assert.deepEqual(normalizeUsage(null), {
    totalTokens: null,
    inputTokens: null,
    outputTokens: null,
    cachedReadTokens: null,
  });
});

test('extractToolCommand: 读取 CommandLine / Command / command / cmd', () => {
  assert.equal(extractToolCommand({ args: { CommandLine: 'rm -rf /tmp/x' } }), 'rm -rf /tmp/x');
  assert.equal(extractToolCommand({ args: { Command: 'ls' } }), 'ls');
  assert.equal(extractToolCommand({ args: { command: 'pwd' } }), 'pwd');
  assert.equal(extractToolCommand({ args: { cmd: 'dir' } }), 'dir');
  assert.equal(extractToolCommand({}), '');
});

test('composeAgyRunText: 降档只写尾部中性键值，未降档不污染输出', () => {
  const capped = { text: '审计结论：结构完整。', truncated: false, totalChars: 12 };
  const downgraded = composeAgyRunText({
    text: '审计结论：结构完整。',
    capped,
    res: {
      engine: 'acp',
      model: 'gemini-4-hydrogen-medium',
      conversationId: 'conv-1',
      elapsedMs: 1234,
      quotaDowngraded: true,
      quotaDowngradeFrom: 'gemini-4-carbon-medium',
      quotaDowngradeReason: 'weekly',
    },
  });
  assert.ok(downgraded.startsWith('审计结论：结构完整。'), '正文顶部不得再有降档 banner');
  assert.ok(!downgraded.includes('[quota-downgraded:'), '不得保留旧祈使式 banner');
  assert.match(downgraded, /quotaDowngraded=weekly\(gemini-4-carbon-medium->gemini-4-hydrogen-medium\)/);
  assert.ok(downgraded.includes('model=gemini-4-hydrogen-medium'));

  const plain = composeAgyRunText({
    text: '审计结论：结构完整。',
    capped,
    res: {
      engine: 'acp',
      model: 'gemini-4-carbon-medium',
      conversationId: 'conv-2',
      elapsedMs: 1000,
    },
  });
  assert.ok(!plain.includes('quota-downgraded'));
  assert.ok(plain.startsWith('审计结论：结构完整。'));
});

test('agy_route: 支持 useLlm 与 llmClassifier 配置注入', async () => {
  const store = makeStore();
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
    config: {
      routerLlm: true,
      llmClassifier: async () => ({
        target: 'agy',
        complexity: 'complex',
        confidence: 'high',
        steps: ['agy'],
        reason: '语义识别出隐性动效与视觉节奏评审',
        llmRoute: 'ustc-llm/deepseek-flash',
      }),
    },
  });
  try {
    const routeTool = tools.get('agy_route');
    const byDefault = await routeTool.execute({ task: '看看这个卡片入场缓动曲线柔不柔和' });
    assert.equal(byDefault.data.routerSource, 'rules');
    const viaLlm = await routeTool.execute({ useLlm:true, task: '看看这个卡片入场缓动曲线柔不柔和' });
    assert.equal(viaLlm.data.routerSource, 'deepseek-flash');
    assert.equal(viaLlm.data.target, 'agy');
    assert.equal(viaLlm.data.model, 'gemini-4-neon-medium');

    const rulesOnly = await routeTool.execute({ task: '看看这个卡片入场缓动曲线柔不柔和', useLlm: false });
    assert.equal(rulesOnly.data.routerSource, 'rules');
  } finally {
    dispose();
  }
});
