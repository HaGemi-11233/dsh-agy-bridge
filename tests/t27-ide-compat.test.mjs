/**
 * t27：IDE 扩展微开口兼容性单测。
 *
 * 覆盖三块「100% 向后兼容」的承诺：
 *   1. BridgeStore 复合键多工作区隔离 + 无 cwd 旧行为回退；
 *   2. listCliSessions({ roots }) 多根扫描 / sourceApp 标注 / 去重排序，且不传 roots 时行为不变；
 *   3. createHostAdapter 在模拟 window.acquireVsCodeApi 下的 requestId RPC 与 radar_update 分发。
 *
 * 约束：只用内存对象与临时目录，绝不 spawn 任何子进程（Wave 1 沙箱红线）。
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { BridgeStore } from '../dsh-plugin/lib/bridge-store.mjs';
import { createHostAdapter, McpAppHostAdapter, VsCodeHostAdapter } from '../agy-plugin/ui/src/host-adapter.mjs';
import { inferSourceApp, listCliSessions } from '../agy-plugin/bin/lib/cli-sessions.mjs';

const noWarm = async () => ({ bridgeOnline: false, warmIds: new Set(), warmPool: null, channels: {} });

// ---------------------------------------------------------------------------
// 1. BridgeStore 复合键
// ---------------------------------------------------------------------------

test('BridgeStore: 同一 conversationId 在多个工作区之间互不串绑', () => {
  const store = new BridgeStore();
  store.bindConversation('conv-shared', 'sess-alpha', 'E:\\Work\\Alpha');
  store.bindConversation('conv-shared', 'sess-beta', 'E:/Work/Beta');

  // 复合键：查询时尾斜杠会被归一化掉，仍命中同一绑定。
  assert.equal(store.getBoundSession('conv-shared', 'E:/Work/Alpha/'), 'sess-alpha');
  assert.equal(store.getBoundSession('conv-shared', 'E:/Work/Beta'), 'sess-beta');

  // 单 cid 键始终写入（最后一次绑定获胜），旧调用方零改动可用。
  assert.equal(store.getBoundSession('conv-shared'), 'sess-beta');
  assert.equal(store.getBoundSession('conv-shared', ''), 'sess-beta');

  // 未绑定过的工作区回退到单 cid 键，而不是返回空。
  assert.equal(store.getBoundSession('conv-shared', 'E:/Work/Gamma'), 'sess-beta');

  // 复合键确实进了 bindings（1 个单键 + 2 个复合键）。
  const compositeKeys = [...store.bindings.keys()].filter((key) => key.includes('::conv-shared'));
  assert.equal(compositeKeys.length, 2, `期望 2 个复合键，实际 ${JSON.stringify(compositeKeys)}`);
  assert.ok(store.bindings.has('conv-shared'));
});

test('BridgeStore: 不带 cwd 的旧绑定在传入 cwd 时仍可回退读取', () => {
  const store = new BridgeStore();
  store.bindConversation('conv-legacy', 'sess-legacy');
  assert.equal(store.getBoundSession('conv-legacy', 'E:/Anywhere'), 'sess-legacy');
  assert.equal(store.getBoundSession('conv-legacy'), 'sess-legacy');
  // 传 cwd 后新绑定会额外产生复合键，且不破坏旧单键读取。
  store.bindConversation('conv-legacy', 'sess-scoped', 'E:/Anywhere');
  assert.equal(store.getBoundSession('conv-legacy', 'E:/Anywhere'), 'sess-scoped');
  assert.equal(store.getBoundSession('conv-legacy'), 'sess-scoped');
});

test('BridgeStore: 空/非法入参不写入绑定（保持原有防御语义）', () => {
  const store = new BridgeStore();
  store.bindConversation('conv-x', 'sess-x', '   ');
  assert.equal(store.bindings.has('conv-x'), true);
  assert.equal(store.bindings.has('::conv-x'), false);
  store.bindConversation('', 'sess-y', 'E:/W');
  store.bindConversation('conv-y', '', 'E:/W');
  assert.equal(store.getBoundSession('conv-y'), '');
});

test('BridgeStore: Windows 下绑定键大小写不敏感', () => {
  if (process.platform !== 'win32') return;
  const store = new BridgeStore();
  store.bindConversation('conv-case', 'sess-case', 'E:\\Work\\MixedCase');
  assert.equal(store.getBoundSession('conv-case', 'e:/work/mixedcase'), 'sess-case');
});

// ---------------------------------------------------------------------------
// 2. listCliSessions 多根
// ---------------------------------------------------------------------------

function writeTranscript(root, cid, { firstUser, at }) {
  const logsDir = join(root, 'brain', cid, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  const txPath = join(logsDir, 'transcript.jsonl');
  const body = [
    JSON.stringify({
      step_index: 0,
      type: 'USER_INPUT',
      created_at: new Date(at).toISOString(),
      content: `<USER_REQUEST>\n${firstUser}\n</USER_REQUEST>`,
    }),
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(at + 1000).toISOString(),
      model: 'gemini-4-hydrogen-low',
      content: 'ok',
    }),
  ].join('\n');
  writeFileSync(txPath, `${body}\n`, 'utf8');
  const stamp = new Date(at);
  utimesSync(txPath, stamp, stamp);
  return txPath;
}

test('listCliSessions: roots 多根扫描、sourceApp 标注、去重保留最新', async () => {
  const base = mkdtempSync(join(tmpdir(), 't27-roots-'));
  const ideRoot = join(base, 'antigravity-ide');
  const cliRoot = join(base, 'antigravity-cli');
  const desktopRoot = join(base, 'antigravity');
  const now = Math.floor(Date.now() / 1000) * 1000;

  try {
    // 同一个 conversationId 同时出现在 IDE 与 CLI 根：CLI 的 mtime 更新 -> 保留 CLI 版本。
    writeTranscript(ideRoot, 'conv-shared-0001', { firstUser: 'IDE 旧副本', at: now - 60_000 });
    writeTranscript(cliRoot, 'conv-shared-0001', {
      firstUser: 'CLI 新副本',
      at: now - 10_000,
    });
    writeTranscript(cliRoot, 'conv-cli-only-0002', { firstUser: '只有 CLI 有', at: now - 20_000 });
    writeTranscript(desktopRoot, 'conv-desktop-0003', { firstUser: '桌面副本', at: now - 30_000 });

    const res = await listCliSessions({
      roots: [{ path: ideRoot, sourceApp: 'ide' }, cliRoot, { path: desktopRoot }],
      warmProvider: noWarm,
      limit: 40,
    });

    assert.equal(res.ok, true);
    assert.equal(res.bridgeOnline, false);
    assert.equal(res.totalCount, 3, '同一 conversationId 在多根之间必须去重');
    assert.equal(res.cliHome, ideRoot, 'cliHome 仍报告第一个根，保持旧字段语义');

    const byId = new Map(res.sessions.map((s) => [s.conversationId, s]));
    assert.equal(byId.get('conv-shared-0001').preview, 'CLI 新副本', '去重必须保留 updatedAtMs 最新的那条');
    assert.equal(byId.get('conv-shared-0001').sourceApp, 'cli');
    assert.equal(byId.get('conv-shared-0001').updatedAtMs, new Date(now - 10_000).getTime());
    assert.equal(byId.get('conv-cli-only-0002').sourceApp, 'cli');
    assert.equal(byId.get('conv-desktop-0003').sourceApp, 'desktop');
    assert.ok(res.sessions.every((s) => typeof s.sourceApp === 'string'));

    // 按 updatedAtMs 倒序：共享(now-10s) > cli-only(now-20s) > desktop(now-30s)。
    assert.deepEqual(
      res.sessions.map((s) => s.conversationId),
      ['conv-shared-0001', 'conv-cli-only-0002', 'conv-desktop-0003'],
    );
    assert.equal(res.sessions[0].updatedAtMs, new Date(now - 10_000).getTime());
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('listCliSessions: 不传 roots 时保持单根 cliHome 旧行为', async () => {
  const base = mkdtempSync(join(tmpdir(), 't27-single-'));
  const ideRoot = join(base, 'antigravity-ide');
  try {
    writeTranscript(ideRoot, 'conv-ide-only-0001', { firstUser: '单根会话', at: Date.now() - 5_000 });

    const res = await listCliSessions({ cliHome: ideRoot, warmProvider: noWarm, limit: 10 });
    assert.equal(res.ok, true);
    assert.equal(res.cliHome, ideRoot);
    assert.equal(res.totalCount, 1);
    assert.equal(res.sessions[0].conversationId, 'conv-ide-only-0001');
    assert.equal(res.sessions[0].sourceApp, 'ide', '单根路径同样要标注 sourceApp');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('listCliSessions: 空 roots 数组回退单根，且 query 过滤仍生效', async () => {
  const base = mkdtempSync(join(tmpdir(), 't27-empty-roots-'));
  const cliRoot = join(base, 'antigravity-cli');
  try {
    writeTranscript(cliRoot, 'conv-alpha-0001', { firstUser: '排查构建失败', at: Date.now() - 2_000 });
    writeTranscript(cliRoot, 'conv-beta-0002', { firstUser: '无关内容', at: Date.now() - 1_000 });

    const all = await listCliSessions({ roots: [], cliHome: cliRoot, warmProvider: noWarm });
    assert.equal(all.totalCount, 2);
    assert.ok(all.sessions.every((s) => s.sourceApp === 'cli'));

    const filtered = await listCliSessions({ cliHome: cliRoot, query: '构建失败', warmProvider: noWarm });
    assert.equal(filtered.totalCount, 1);
    assert.equal(filtered.sessions[0].conversationId, 'conv-alpha-0001');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('inferSourceApp: 路径后缀推断', () => {
  assert.equal(inferSourceApp('/home/u/.gemini/antigravity-ide'), 'ide');
  assert.equal(inferSourceApp('C:\\Users\\u\\.gemini\\antigravity-ide\\'), 'ide');
  assert.equal(inferSourceApp('/home/u/.gemini/antigravity-cli'), 'cli');
  assert.equal(inferSourceApp('/home/u/.gemini/antigravity'), 'desktop');
  assert.equal(inferSourceApp('/tmp/some-other-root'), 'cli');
  assert.equal(inferSourceApp(''), 'cli');
});

// ---------------------------------------------------------------------------
// 3. createHostAdapter
// ---------------------------------------------------------------------------

function installFakeVsCodeWindow() {
  const posted = [];
  const listeners = [];
  const previous = globalThis.window;
  globalThis.window = {
    acquireVsCodeApi: () => ({
      postMessage: (message) => posted.push(message),
      getState: () => ({}),
      setState: () => {},
    }),
    addEventListener: (type, fn) => {
      if (type === 'message') listeners.push(fn);
    },
    removeEventListener: (type, fn) => {
      const index = listeners.indexOf(fn);
      if (type === 'message' && index >= 0) listeners.splice(index, 1);
    },
  };
  return {
    posted,
    listeners,
    push: (data) => listeners.forEach((fn) => fn({ data })),
    restore: () => {
      if (previous === undefined) delete globalThis.window;
      else globalThis.window = previous;
    },
  };
}

test('createHostAdapter: 模拟 VS Code 宿主下的 RPC 请求/响应与 radar_update 分发', async () => {
  const fake = installFakeVsCodeWindow();
  try {
    const app = createHostAdapter({ name: 't27', version: '0.0.1' });
    assert.ok(app instanceof VsCodeHostAdapter);
    assert.equal(app.isVsCode, true);

    // connect() 会同步发出两个握手请求。
    const connecting = app.connect();
    assert.equal(fake.listeners.length, 1, '必须挂上 window message 监听');
    const capsReq = fake.posted.find((m) => m.method === 'getHostCapabilities');
    const ctxReq = fake.posted.find((m) => m.method === 'getHostContext');
    assert.ok(capsReq && ctxReq, 'connect 必须请求宿主能力与上下文');
    assert.equal(capsReq.type, 'dsh-bridge/rpc');
    assert.ok(capsReq.requestId && ctxReq.requestId);

    const reply = (req, result) =>
      fake.push({ type: 'dsh-bridge/rpc-result', requestId: req.requestId, ok: true, result });
    reply(capsReq, { message: {}, updateModelContext: {} });
    reply(ctxReq, { theme: 'dark', styles: { variables: {} } });
    await connecting;

    assert.deepEqual(app.getHostCapabilities(), { message: {}, updateModelContext: {} });
    assert.equal(app.getHostContext().theme, 'dark');

    // callServerTool：params 原样透传，result 原样返回。
    const toolPromise = app.callServerTool({ name: 'cli_app_stats', arguments: { window: '24h' } });
    const toolReq = fake.posted.at(-1);
    assert.equal(toolReq.method, 'callServerTool');
    assert.deepEqual(toolReq.params, { name: 'cli_app_stats', arguments: { window: '24h' } });
    reply(toolReq, { ok: true, structuredContent: { agyRun: 1 } });
    assert.deepEqual(await toolPromise, { ok: true, structuredContent: { agyRun: 1 } });

    // sendMessage / updateModelContext 也走同一 requestId 通道。
    const msgPromise = app.sendMessage({ role: 'user', content: [] });
    const msgReq = fake.posted.at(-1);
    assert.equal(msgReq.method, 'sendMessage');
    reply(msgReq, {});
    assert.deepEqual(await msgPromise, {});

    const ctxPromise = app.updateModelContext({ content: [] });
    const ctxUpdateReq = fake.posted.at(-1);
    assert.equal(ctxUpdateReq.method, 'updateModelContext');
    reply(ctxUpdateReq, {});
    assert.deepEqual(await ctxPromise, {});

    // 错误响应：以 code + message reject。
    const failing = app.callServerTool({ name: 'boom', arguments: {} });
    const failingReq = fake.posted.at(-1);
    fake.push({
      type: 'dsh-bridge/rpc-error',
      requestId: failingReq.requestId,
      ok: false,
      error: { code: 'E_BOOM', message: '宿主拒绝' },
    });
    await assert.rejects(failing, /宿主拒绝/);

    // radar_update 分发：只给订阅者，不产生任何额外 UI 副作用。
    const seen = [];
    const unsubscribe = app.onRadarUpdate((snapshot) => seen.push(snapshot));
    fake.push({
      type: 'dsh-bridge/event',
      event: 'radar_update',
      payload: { severity: 'warn', title: '配额偏低', message: '5h 剩 20%' },
    });
    assert.deepEqual(seen, [{ severity: 'warn', title: '配额偏低', message: '5h 剩 20%' }]);
    unsubscribe();
    fake.push({ type: 'dsh-bridge/event', event: 'radar_update', payload: { severity: 'crit' } });
    assert.equal(seen.length, 1, '取消订阅后不再分发');

    // postAction：单向通知，投递即返回，不等 ack。
    const action = await app.postAction('ide_open_diff', { conversationId: 'conv-1' });
    assert.equal(action.ok, true);
    const actionReq = fake.posted.at(-1);
    assert.equal(actionReq.method, 'postAction');
    assert.deepEqual(actionReq.params, {
      action: 'ide_open_diff',
      payload: { conversationId: 'conv-1' },
    });

    app.dispose();
    assert.equal(fake.listeners.length, 0, 'dispose 必须摘掉 window 监听');
  } finally {
    fake.restore();
  }
});

test('createHostAdapter: 无 VS Code API 时保持原生 MCP App 行为', async () => {
  const app = createHostAdapter({ name: 't27-native', version: '0.0.1' });
  assert.ok(app instanceof McpAppHostAdapter);
  assert.equal(app.isVsCode, false);
  assert.equal(typeof app.callServerTool, 'function');
  assert.equal(typeof app.sendMessage, 'function');
  assert.equal(typeof app.updateModelContext, 'function');
  // 原生宿主没有 IDE 动作通道：明确返回不支持，而不是抛错。
  assert.deepEqual(await app.postAction('ide_open_diff', {}), {
    ok: false,
    action: 'ide_open_diff',
    reason: 'host-unsupported',
  });
  // 原生适配器也保留 radar 分发入口（宿主将来推送时可用）。
  const seen = [];
  const off = app.onRadarUpdate((snapshot) => seen.push(snapshot));
  app.dispatchRadarUpdate({ severity: 'ok' });
  off();
  app.dispatchRadarUpdate({ severity: 'crit' });
  assert.deepEqual(seen, [{ severity: 'ok' }]);
});
