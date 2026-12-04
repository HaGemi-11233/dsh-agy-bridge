/**
 * T5 回归：agy_run 白名单轻量重试 + 超时/失败路径 usage 兜底。
 *
 * 覆盖：
 *  - runAgyWithRetry 单元（白名单、60s 边界、sleep 注入、TIMEOUT/PERMISSION_DENIED 不重试）
 *  - agy_run 集成（deps.runAgy 接缝、data/audit 的 retried/firstErrorCode、失败路径 token 落审计）
 *  - ACP / CLI 驱动层：超时返回体必须保留流式中间 usage（内联假 agent，不依赖 fixtures）
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  DEFAULT_RETRY_BACKOFF_MS,
  registerDshBridgeTools,
  runAgyWithRetry,
} from '../dsh-plugin/lib/dsh-tools.mjs';
import { AcpClient, extractPartialUsage } from '../dsh-plugin/lib/acp-driver.mjs';
import { runViaCli } from '../dsh-plugin/lib/cli-driver.mjs';

const sleep0 = () => Promise.resolve();

function makeExec() {
  return { agent: { session: { id: 'sess-t16', cwd: process.cwd() } } };
}

function makeAuditStore() {
  const audits = [];
  return {
    audits,
    auditsOf(type) {
      return audits.filter((entry) => entry.type === type);
    },
    noteSessionActivity() {},
    bindConversation() {},
    getLastAgyRun() {
      return null;
    },
    noteAgySuccess() {},
    noteAgyRun() {
      return 1;
    },
    recordAudit(entry) {
      audits.push(entry);
    },
  };
}

function registerTools(store, { runAgy, config } = {}) {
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
    // routerLlm:false → 纯规则路由，0 网络；retryBackoffMs:0 → 测试不等待退避。
    config: { routerLlm: false, retryBackoffMs: 0, ...(config || {}) },
    ...(runAgy ? { deps: { runAgy } } : {}),
  });
  return { tools, dispose };
}

function agyResult(extra) {
  return {
    ok: true,
    code: 'OK',
    engine: 'acp',
    visible: false,
    text: 'AGY output',
    conversationId: 'conv-t16',
    model: 'gemini-4-hydrogen-low',
    elapsedMs: 900,
    ...extra,
  };
}

function agyFailure(code, elapsedMs, extra = {}) {
  return {
    ok: false,
    code,
    engine: 'acp',
    visible: false,
    text: '',
    error: `mock ${code}`,
    elapsedMs,
    ...extra,
  };
}

function makeScriptedRunner(results) {
  let calls = 0;
  return {
    get calls() {
      return calls;
    },
    async run() {
      const hit = results[Math.min(calls, results.length - 1)];
      calls += 1;
      return typeof hit === 'function' ? hit(calls) : hit;
    },
  };
}

function withDeadline(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} did not settle within ${ms}ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

// ---------------------------------------------------------------------------
// 1. runAgyWithRetry 单元
// ---------------------------------------------------------------------------

test('t16-1 runAgyWithRetry: EMPTY_RESULT 退避后重试 1 次并成功', async () => {
  const runner = makeScriptedRunner([agyFailure('EMPTY_RESULT', 5000), agyResult({ text: 'second ok' })]);
  const sleeps = [];
  const res = await runAgyWithRetry(() => runner.run(), {
    retryBackoffMs: 1234,
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
  });

  assert.equal(runner.calls, 2, 'runFn 必须被调用 2 次');
  assert.equal(res.ok, true);
  assert.equal(res.text, 'second ok');
  assert.equal(res.retried, true);
  assert.equal(res.firstErrorCode, 'EMPTY_RESULT');
  assert.deepEqual(sleeps, [1234], '必须按 retryBackoffMs 退避一次');
});

test('t16-2 runAgyWithRetry: TIMEOUT 不重试（runFn 只 1 次）', async () => {
  const runner = makeScriptedRunner([agyFailure('TIMEOUT', 120_000)]);
  const sleeps = [];
  const res = await runAgyWithRetry(() => runner.run(), {
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
  });

  assert.equal(runner.calls, 1);
  assert.equal(res.ok, false);
  assert.equal(res.code, 'TIMEOUT');
  assert.equal(res.retried, false);
  assert.equal(res.firstErrorCode, '');
  assert.deepEqual(sleeps, [], '不重试时不得退避等待');
});

test('t16-3 runAgyWithRetry: UPSTREAM_ERROR 60s 边界（59_999 重试 / 60_000 不重试）', async () => {
  const below = makeScriptedRunner([agyFailure('UPSTREAM_ERROR', 59_999), agyResult()]);
  const belowRes = await runAgyWithRetry(() => below.run(), { sleep: sleep0 });
  assert.equal(below.calls, 2);
  assert.equal(belowRes.retried, true);
  assert.equal(belowRes.firstErrorCode, 'UPSTREAM_ERROR');

  const atCeiling = makeScriptedRunner([agyFailure('UPSTREAM_ERROR', 60_000)]);
  const ceilingRes = await runAgyWithRetry(() => atCeiling.run(), { sleep: sleep0 });
  assert.equal(atCeiling.calls, 1);
  assert.equal(ceilingRes.retried, false);
  assert.equal(ceilingRes.code, 'UPSTREAM_ERROR');
});

test('t16-4 runAgyWithRetry: PERMISSION_DENIED / 成功结果都不重试，默认退避 1500ms', async () => {
  const denied = makeScriptedRunner([agyFailure('PERMISSION_DENIED', 10)]);
  const deniedRes = await runAgyWithRetry(() => denied.run(), { sleep: sleep0 });
  assert.equal(denied.calls, 1);
  assert.equal(deniedRes.retried, false);

  const ok = makeScriptedRunner([agyResult()]);
  const okRes = await runAgyWithRetry(() => ok.run(), { sleep: sleep0 });
  assert.equal(ok.calls, 1);
  assert.equal(okRes.ok, true);
  assert.equal(okRes.retried, false);
  assert.equal(DEFAULT_RETRY_BACKOFF_MS, 1500);
});

test('t16-6b agy_run: 重试后仍失败时，失败返回路径保留 retried/firstErrorCode', async () => {
  const store = makeAuditStore();
  const runner = makeScriptedRunner([
    agyFailure('EMPTY_RESULT', 5000),
    agyFailure('TIMEOUT', 120_000),
  ]);
  const { tools, dispose } = registerTools(store, { runAgy: () => runner.run() });
  try {
    const res = await tools.get('agy_run').execute({ task: 'do the thing' }, makeExec());
    assert.equal(runner.calls, 2);
    assert.equal(res.data.ok, false);
    assert.equal(res.data.code, 'TIMEOUT', 'data.code 应是最终一次失败的 code');
    assert.equal(res.data.retried, true);
    assert.equal(res.data.firstErrorCode, 'EMPTY_RESULT');

    const audit = store.auditsOf('agy_run')[0];
    assert.equal(audit.code, 'TIMEOUT');
    assert.equal(audit.retried, true);
    assert.equal(audit.firstErrorCode, 'EMPTY_RESULT');
  } finally {
    dispose();
  }
});

// ---------------------------------------------------------------------------
// 2. agy_run 集成（deps.runAgy 接缝）
// ---------------------------------------------------------------------------

test('t16-5 agy_run: EMPTY_RESULT 自动重试后成功，data 与审计都带 retried/firstErrorCode', async () => {
  const store = makeAuditStore();
  const runner = makeScriptedRunner([agyFailure('EMPTY_RESULT', 5000), agyResult()]);
  const { tools, dispose } = registerTools(store, { runAgy: () => runner.run() });
  try {
    const res = await tools.get('agy_run').execute({ task: 'do the thing' }, makeExec());
    assert.equal(runner.calls, 2, 'agy_run 必须只重试 1 次（共 2 次调用）');
    assert.equal(res.data.ok, true);
    assert.equal(res.data.retried, true);
    assert.equal(res.data.firstErrorCode, 'EMPTY_RESULT');

    const audits = store.auditsOf('agy_run');
    assert.equal(audits.length, 1, '重试只在收口时记一条审计');
    assert.equal(audits[0].ok, true);
    assert.equal(audits[0].retried, true);
    assert.equal(audits[0].firstErrorCode, 'EMPTY_RESULT');
  } finally {
    dispose();
  }
});

test('t16-6 agy_run: TIMEOUT 不重试，data 与审计 retried === false', async () => {
  const store = makeAuditStore();
  const runner = makeScriptedRunner([agyFailure('TIMEOUT', 120_000)]);
  const { tools, dispose } = registerTools(store, { runAgy: () => runner.run() });
  try {
    const res = await tools.get('agy_run').execute({ task: 'do the thing' }, makeExec());
    assert.equal(runner.calls, 1);
    assert.equal(res.data.ok, false);
    assert.equal(res.data.code, 'TIMEOUT');
    assert.equal(res.data.retried, false);
    assert.equal(res.data.firstErrorCode, '');

    const audits = store.auditsOf('agy_run');
    assert.equal(audits.length, 1);
    assert.equal(audits[0].code, 'TIMEOUT');
    assert.equal(audits[0].retried, false);
    assert.equal(audits[0].firstErrorCode, '');
  } finally {
    dispose();
  }
});

test('t16-7 agy_run: 失败路径的部分 usage 仍写入审计（11/7，total 按 normalizeUsage 为 null）', async () => {
  const store = makeAuditStore();
  const runner = makeScriptedRunner([
    agyFailure('TIMEOUT', 120_000, { usage: { input_tokens: 11, output_tokens: 7 } }),
  ]);
  const { tools, dispose } = registerTools(store, { runAgy: () => runner.run() });
  try {
    const res = await tools.get('agy_run').execute({ task: 'do the thing' }, makeExec());
    assert.equal(res.data.ok, false);

    const audit = store.auditsOf('agy_run')[0];
    assert.equal(audit.inputTokens, 11);
    assert.equal(audit.outputTokens, 7);
    assert.equal(audit.cachedReadTokens, null);
    // normalizeUsage 不求和：缺 total_tokens 时 totalTokens 为 null，不伪造 0。
    assert.equal(audit.totalTokens, null);
  } finally {
    dispose();
  }
});

test('t16-8 agy_run: 失败路径的 camelCase usage 与 totalTokens 原样落审计', async () => {
  const store = makeAuditStore();
  const runner = makeScriptedRunner([
    agyFailure('UPSTREAM_ERROR', 60_000, {
      usage: { inputTokens: 4, outputTokens: 6, totalTokens: 10, cachedReadTokens: 2 },
    }),
  ]);
  const { tools, dispose } = registerTools(store, { runAgy: () => runner.run() });
  try {
    await tools.get('agy_run').execute({ task: 'do the thing' }, makeExec());
    assert.equal(runner.calls, 1, 'elapsedMs 60_000 已达上限，不重试');

    const audit = store.auditsOf('agy_run')[0];
    assert.equal(audit.inputTokens, 4);
    assert.equal(audit.outputTokens, 6);
    assert.equal(audit.totalTokens, 10);
    assert.equal(audit.cachedReadTokens, 2);
  } finally {
    dispose();
  }
});

test('t16-9 agy_run: 成功路径 usage 归一化，retried === false；缺少 deps 时向后兼容', async () => {
  const store = makeAuditStore();
  const runner = makeScriptedRunner([
    agyResult({ usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 } }),
  ]);
  const { tools, dispose } = registerTools(store, { runAgy: () => runner.run() });
  try {
    const res = await tools.get('agy_run').execute({ task: 'do the thing' }, makeExec());
    assert.equal(res.data.ok, true);
    assert.equal(res.data.retried, false);
    assert.equal(res.data.firstErrorCode, '');

    const audit = store.auditsOf('agy_run')[0];
    assert.equal(audit.inputTokens, 5);
    assert.equal(audit.outputTokens, 3);
    assert.equal(audit.totalTokens, 8);
  } finally {
    dispose();
  }

  // 不传 deps（旧调用方）不得报错，agy_run 仍注册可用。
  const store2 = makeAuditStore();
  const plain = registerTools(store2);
  try {
    assert.ok(plain.tools.get('agy_run'), 'agy_run 必须存在');
  } finally {
    plain.dispose();
  }
});

// ---------------------------------------------------------------------------
// 3. 驱动层：超时/失败路径保留流式中间 usage
// ---------------------------------------------------------------------------

test('t16-10 extractPartialUsage: 顶层与 update.usage 两种形状都能取到 token 字段', () => {
  assert.deepEqual(extractPartialUsage({ input_tokens: 11, output_tokens: 7 }), {
    inputTokens: 11,
    outputTokens: 7,
  });
  assert.deepEqual(extractPartialUsage({ usage: { inputTokens: 3, outputTokens: 2 } }), {
    inputTokens: 3,
    outputTokens: 2,
  });
  assert.equal(extractPartialUsage({ used: 46, size: 1048576 }), null);
  assert.equal(extractPartialUsage(null), null);
});

const ACP_MOCK_SCRIPT = String.raw`
let buf = '';
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
const handle = (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === 'initialize') { send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }); return; }
  if (msg.method === 'session/new') { send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-mock-t16' } }); return; }
  if (msg.method === 'session/prompt') {
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'usage_update', used: 120, size: 1048576, input_tokens: 13, output_tokens: 9, total_tokens: 22 } } });
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial' } } } });
    return;
  }
  if (msg.method === 'session/cancel') return;
};
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (line.trim()) handle(line);
  }
});
`;

test('t16-11 ACP 超时返回体保留中间 usage（不被流程失败丢成 null）', async () => {
  const client = new AcpClient({
    agyBin: process.execPath,
    extraArgs: ['--input-type=module', '-e', ACP_MOCK_SCRIPT],
    idleTimeoutMs: 30_000,
    requestTimeoutMs: 5_000,
    connectTimeoutMs: 5_000,
  });
  try {
    const res = await withDeadline(
      client.runTurn({ prompt: 'hello', cwd: process.cwd(), timeoutMs: 300 }),
      10_000,
      'acp turn',
    );
    assert.equal(res.ok, false);
    assert.equal(res.code, 'TIMEOUT');
    assert.equal(res.text, 'partial');
    assert.ok(res.usage, '超时结果必须带 usage');
    assert.equal(res.usage.inputTokens, 13);
    assert.equal(res.usage.outputTokens, 9);
    assert.equal(res.usage.totalTokens, 22);
    assert.deepEqual(res.contextUsage, { used: 120, size: 1048576 });
  } finally {
    await client.dispose();
  }
});

const CLI_MOCK_SCRIPT = String.raw`
process.stdout.write(JSON.stringify({ event: 'init', conversation_id: 'cli-mock-t16', init: { model: 'mock-model' } }) + '\n');
process.stdout.write(JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'cli-mock-t16', text_delta: 'partial', usage: { input_tokens: 21, output_tokens: 4, total_tokens: 25 } } }) + '\n');
setInterval(() => {}, 1000);
`;

test('t16-12 CLI 超时返回体保留已累积的 state.usage', async () => {
  const res = await withDeadline(
    runViaCli({
      task: 'hello',
      cwd: process.cwd(),
      agyBin: process.execPath,
      // '--' 终止 node 的选项解析：驱动随后追加的 --settings/--mode 等 agy 专有 flag 必须落到 script argv，
      // 否则 node 会报 "bad option: --settings"。
      extraArgs: ['--input-type=module', '-e', CLI_MOCK_SCRIPT, '--'],
      timeoutSec: 1,
    }),
    20_000,
    'cli run',
  );
  assert.equal(res.ok, false);
  assert.equal(res.code, 'TIMEOUT');
  assert.equal(res.text, 'partial');
  assert.ok(res.usage, '超时结果必须带 usage');
  assert.equal(res.usage.input_tokens, 21);
  assert.equal(res.usage.output_tokens, 4);
  assert.equal(res.usage.total_tokens, 25);
});

// ---------------------------------------------------------------------------
// 4. T10 防跨层重试放大
// ---------------------------------------------------------------------------
test('t16-13 防重试放大：fallbackFrom==="acp" 不再重试，模型降级仍可重试', async () => {
  // ACP 已失败并回退过一次 CLI，外层再重试会把单次 agy_run 放大成 4 次进程拉起。
  const afterFallback = makeScriptedRunner([
    agyFailure('UPSTREAM_ERROR', 1000, { fallbackFrom: 'acp' }),
    agyResult({ text: 'must-not-run' }),
  ]);
  const blocked = await runAgyWithRetry(() => afterFallback.run(), { sleep: sleep0 });
  assert.equal(afterFallback.calls, 1, 'ACP→CLI 回退后不得再叠加外层重试');
  assert.equal(blocked.retried, false);
  assert.equal(blocked.code, 'UPSTREAM_ERROR');

  // 模型自动降级也写 fallbackFrom，但值是模型 id —— 那条路径仍应允许重试。
  const modelFallback = makeScriptedRunner([
    agyFailure('UPSTREAM_ERROR', 1000, { fallbackFrom: 'claude-opus-9-9-high' }),
    agyResult({ text: 'recovered' }),
  ]);
  const recovered = await runAgyWithRetry(() => modelFallback.run(), { sleep: sleep0 });
  assert.equal(modelFallback.calls, 2, '模型降级路径必须保留重试机会');
  assert.equal(recovered.retried, true);
  assert.equal(recovered.text, 'recovered');

  // 已重试过的结果不再重试（防止未来再被包裹一层）。
  const alreadyRetried = makeScriptedRunner([
    agyFailure('UPSTREAM_ERROR', 1000, { retried: true }),
    agyResult({ text: 'must-not-run' }),
  ]);
  const guarded = await runAgyWithRetry(() => alreadyRetried.run(), { sleep: sleep0 });
  assert.equal(alreadyRetried.calls, 1);
  assert.equal(guarded.retried, false);
});

// ---------------------------------------------------------------------------
// 5. T19：换仓当轮自动挂交接快照（P-01）
// ---------------------------------------------------------------------------
test('t16-14 换仓当轮把上一轮原文快照挂进 files，并回传 rotated 元数据', async () => {
  const outDir = mkdtempSync(join(tmpdir(), 't16-handoff-'));
  const cwd = process.cwd();
  const store = {
    ...makeAuditStore(),
    getLastAgyRun() {
      // 已跑满 4 轮 → 下一次自动续接必然命中 turn-cap
      return {
        conversationId: 'conv-prev-abc123',
        lastCompletedAt: Date.now() - 10_000,
        cwd,
        model: 'gemini-4-hydrogen-low',
        turnCount: 4,
        outputFile: '',
        lastTextExcerpt: '上一轮把 lab.py 修好了，运行输出 5.0',
        touchedFiles: [`${cwd}/lab.py`],
      };
    },
  };
  const seen = [];
  const { tools, dispose } = registerTools(store, {
    config: { outputDir: outDir },
    runAgy: async (args) => {
      seen.push(args);
      return agyResult({ conversationId: 'conv-new-xyz', text: 'ok' });
    },
  });
  try {
    const res = await tools
      .get('agy_run')
      .execute({ task: '继续追问', cwd, model: 'gemini-4-hydrogen-low', llmMode: 'off' }, makeExec());

    assert.equal(seen.length, 1, '不应触发重试');
    const args = seen[0];
    assert.equal(args.conversationId, undefined, '换仓后不得再带旧会话 id');
    assert.equal(args.files.length, 1, '必须把交接快照挂进本轮 files');
    assert.match(args.files[0], /handoff-.*\.md$/);
    assert.match(args.task, /\[Context ref: rotated from conv-pre \(turn-cap\)/, '任务尾部要有中性引用行');

    assert.equal(res.data.rotateReason, 'turn-cap');
    assert.equal(res.data.rotatedFromConversationId, 'conv-prev-abc123');
    assert.equal(res.data.handoffFile, args.files[0]);
    assert.match(res.text, /rotated=turn-cap\(from=conv-pre\)/, '尾部元数据要带 rotated 键');

    // 快照必须是纯原文搬运，不得有模型改写痕迹
    const snapshot = readFileSync(args.files[0], 'utf8');
    assert.match(snapshot, /上一轮把 lab\.py 修好了，运行输出 5\.0/);
    assert.match(snapshot, /lab\.py/);
    assert.match(snapshot, /未经任何模型改写/);
  } finally {
    dispose();
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('t16-15 autoBridgeOnRotate=false 时关闭自动桥接，但仍回传 rotateReason', async () => {
  const outDir = mkdtempSync(join(tmpdir(), 't16-nohandoff-'));
  const cwd = process.cwd();
  const store = {
    ...makeAuditStore(),
    getLastAgyRun() {
      return {
        conversationId: 'conv-prev-abc123',
        lastCompletedAt: Date.now() - 10_000,
        cwd,
        model: 'gemini-4-hydrogen-low',
        turnCount: 4,
        lastTextExcerpt: 'x',
        touchedFiles: [],
      };
    },
  };
  const seen = [];
  const { tools, dispose } = registerTools(store, {
    config: { outputDir: outDir, autoBridgeOnRotate: false },
    runAgy: async (args) => {
      seen.push(args);
      return agyResult({ conversationId: 'conv-new-xyz', text: 'ok' });
    },
  });
  try {
    const res = await tools
      .get('agy_run')
      .execute({ task: '继续追问', cwd, model: 'gemini-4-hydrogen-low', llmMode: 'off' }, makeExec());
    assert.equal(seen[0].files.length, 0, '关闭后不得挂快照文件');
    assert.doesNotMatch(seen[0].task, /Context ref/);
    assert.equal(res.data.rotateReason, 'turn-cap', '关闭桥接不影响换仓原因遥测');
    assert.equal(res.data.handoffFile, undefined);
  } finally {
    dispose();
    rmSync(outDir, { recursive: true, force: true });
  }
});
