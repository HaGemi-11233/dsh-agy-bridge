import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createDshSession, resolveColabTarget } from '../dsh-plugin/lib/bridge-server.mjs';

// 与 bridge-server 内部一致的路径归一（Windows 忽略大小写、统一 '/'、去尾斜杠）。
function normPath(p) {
  let key = String(p || '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (process.platform === 'win32') key = key.toLowerCase();
  return key;
}

function createMockWorkspaceRegistry(initial = []) {
  const workspaces = [...initial];
  const calls = { create: [], createArgs: [], resolveByPath: [] };
  return {
    workspaces,
    calls,
    list: () => workspaces,
    get: (id) => workspaces.find((w) => w.id === id),
    resolveByPath(target) {
      calls.resolveByPath.push(target);
      const key = normPath(target);
      return workspaces.find((w) => normPath(w.path) === key) || null;
    },
    async create(targetPath, title) {
      calls.create.push(targetPath);
      calls.createArgs.push([targetPath, title]);
      const ws = { id: `ws-auto-${workspaces.length + 1}`, path: targetPath, title: title || 'CoLab' };
      workspaces.push(ws);
      return ws;
    },
  };
}

function createMockSessionController() {
  const calls = { create: [], rename: [], prompt: [], selectModel: 0 };
  return {
    calls,
    async create(request) {
      calls.create.push(request);
      return { sessionId: `sess-${calls.create.length}`, agentPreset: 'cordis' };
    },
    async rename({ sessionId, title }) {
      calls.rename.push({ sessionId, title });
      return { title, seq: 1 };
    },
    async prompt(request) {
      calls.prompt.push(request);
      return { accepted: true };
    },
    async selectModel() {
      calls.selectModel += 1;
      throw new Error('selectModel must never be called by createDshSession');
    },
  };
}

function createMockStore() {
  const bindings = new Map();
  const audits = [];
  const activity = [];
  return {
    bindings,
    audits,
    activity,
    sessionState: new Map(),
    lastActiveSessionId: '',
    noteSessionActivity(sessionId, running) {
      activity.push([sessionId, running]);
    },
    bindConversation(conversationId, sessionId) {
      bindings.set(conversationId, sessionId);
    },
    getBoundSession(conversationId) {
      return bindings.get(conversationId);
    },
    recordAudit(event) {
      audits.push(event);
    },
  };
}

function buildCtx(services) {
  return { get: (name) => services[name] };
}

// T8：permissionPresets / agents / approval 三个服务的 mock。
// currentPreset 默认返回 'custom'（workspace-write + approval:'ask' 组合不在预设表内的预期表现）。
function createMockPermissionServices({
  presets = ['workspace-write', 'danger-full-access'],
  currentPreset = null,
} = {}) {
  const calls = { set: [], setPolicy: [] };
  const session = { sessionId: 'sess-1', kind: 'mock-session' };
  const services = {
    agents: {
      get(sessionId) {
        return { sessionId, session };
      },
    },
    permissionPresets: {
      names: [...presets],
      catalog: () => ({
        options: presets.map((value) => ({ value, name: value })),
        defaultOptions: [],
        defaultPreset: presets[0],
      }),
      set(targetSession, name) {
        calls.set.push([targetSession, name]);
        return true;
      },
      current() {
        return currentPreset ?? calls.set.at(-1)?.[1];
      },
    },
    approval: {
      setPolicy(agent, policy) {
        calls.setPolicy.push([agent, policy]);
        return true;
      },
    },
  };
  return { services, calls, session };
}

function withTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('resolveColabTarget: 默认 ~/.dsh/colab + title BridgeLab，可被 config 覆盖', () => {
  const def = resolveColabTarget({});
  assert.equal(def.path, join(homedir(), '.dsh', 'colab'));
  assert.equal(def.title, 'BridgeLab');

  const custom = resolveColabTarget({ colabWorkspacePath: join(tmpdir(), 'x-colab'), colabWorkspaceTitle: 'MyColab' });
  assert.equal(custom.path, resolve(join(tmpdir(), 'x-colab')));
  assert.equal(custom.title, 'MyColab');
});

test('不传 workspaceId/cwd：显式注册的 CoLab 工作区命中 workspaceId，未注册不自动落库', async () => {
  const { dir, cleanup } = withTempDir('dsh-t4-colab-');
  const colabPath = join(dir, 'colab');
  const registry = createMockWorkspaceRegistry([{ id: 'ws-colab', title: 'CoLab', path: colabPath }]);
  const sc = createMockSessionController();
  const store = createMockStore();
  try {
    const out = await createDshSession(
      buildCtx({ sessionController: sc, workspaceRegistry: registry }),
      store,
      {},
      { colabWorkspacePath: colabPath, colabWorkspaceTitle: 'CoLab' },
    );

    assert.equal(out.ok, true);
    assert.equal(sc.calls.create.length, 1);
    assert.deepEqual(sc.calls.create[0], { workspaceId: 'ws-colab' });
    assert.equal('cwd' in sc.calls.create[0], false);
    assert.equal(registry.calls.create.length, 0, '禁止自动登记工作区');
    assert.equal(existsSync(colabPath), true, 'CoLab 目录应在创建会话时建立');
    assert.equal(out.workspaceId, 'ws-colab');
    assert.equal(out.workspaceResolution, 'exact');
    assert.equal(out.workspaceAutoRegistered, false);
    assert.equal(out.cwd, null);
    assert.equal(sc.calls.selectModel, 0);

    // 未注册的 CoLab 目录只降级为 cwd，不得调用 workspaceRegistry.create。
    const bareRegistry = createMockWorkspaceRegistry();
    const bareSc = createMockSessionController();
    const barePath = join(dir, 'colab-unregistered');
    const bareOut = await createDshSession(
      buildCtx({ sessionController: bareSc, workspaceRegistry: bareRegistry }),
      store,
      {},
      { colabWorkspacePath: barePath, colabWorkspaceTitle: 'CoLab' },
    );
    assert.equal(bareOut.ok, true);
    assert.equal(bareRegistry.calls.create.length, 0);
    assert.equal(bareOut.workspaceId, null);
    assert.equal(bareOut.workspaceResolution, 'cwd');
    assert.equal(bareOut.workspaceAutoRegistered, false);
    assert.deepEqual(bareSc.calls.create[0], { cwd: resolve(barePath) });
  } finally {
    cleanup();
  }
});

test('传 cwd 命中已注册 ws-1：转成 { workspaceId:\'ws-1\' } 且不含 cwd', async () => {
  const { dir, cleanup } = withTempDir('dsh-t4-ws-');
  const registry = createMockWorkspaceRegistry([{ id: 'ws-1', title: 'Demo', path: dir }]);
  const sc = createMockSessionController();
  const store = createMockStore();
  try {
    const out = await createDshSession(
      buildCtx({ sessionController: sc, workspaceRegistry: registry }),
      store,
      { cwd: dir },
    );

    assert.equal(out.ok, true);
    assert.deepEqual(sc.calls.create[0], { workspaceId: 'ws-1' });
    assert.equal('cwd' in sc.calls.create[0], false);
    assert.equal(out.workspaceId, 'ws-1');
    assert.equal(out.cwd, null);
  } finally {
    cleanup();
  }
});

test('0.4 resolves an exact or nested cwd using the default environment and ignores the legacy path', async t => {
  const { dir, cleanup } = withTempDir('dsh-main-dir-');
  t.after(cleanup);
  const ws = { id: 'new', defaultEnvironmentId: 'env', path: join(dir, 'stale') };
  const registry = createMockWorkspaceRegistry([ws]);
  registry.environments = { mainDirectory: id => id === 'env' ? dir : '' };
  registry.findByMainDirectory = async cwd => cwd === dir ? [ws] : [];
  const sc = createMockSessionController();
  const ctx = buildCtx({ sessionController: sc, workspaceRegistry: registry });
  for (const cwd of [dir, join(dir, 'sub')]) {
    const result = await createDshSession(ctx, createMockStore(), { cwd });
    assert.equal(result.ok, true);
    assert.deepEqual(sc.calls.create.at(-1), { workspaceId: 'new' });
  }
  assert.equal(registry.calls.resolveByPath.length, 0);
  const mismatch = await createDshSession(ctx, createMockStore(), { workspaceId: 'new', cwd: ws.path });
  assert.equal(mismatch.status, 400);
  assert.equal(sc.calls.create.length, 2);
});

test('0.4 refuses ambiguous roots and broken environment lookups before session creation', async t => {
  const { dir, cleanup } = withTempDir('dsh-main-ambiguous-');
  t.after(cleanup);
  const records = ['a', 'b'].map(id => ({ id, defaultEnvironmentId: id, path: dir }));
  const registry = createMockWorkspaceRegistry(records);
  registry.environments = { mainDirectory: () => dir };
  registry.findByMainDirectory = async cwd => cwd === dir ? records : [];
  const sc = createMockSessionController();
  const ctx = buildCtx({ sessionController: sc, workspaceRegistry: registry });
  const create = args => createDshSession(ctx, createMockStore(), args);
  for (const cwd of [dir, join(dir, 'sub')]) {
    assert.equal((await create({ cwd })).code, 'WORKSPACE_AMBIGUOUS');
  }
  registry.findByMainDirectory = async () => { throw new Error('offline'); };
  assert.equal((await create({ cwd: dir })).code, 'WORKSPACE_LOOKUP_FAILED');
  registry.environments.mainDirectory = () => { throw new Error('missing'); };
  registry.findByMainDirectory = async () => [records[0]];
  assert.equal((await create({ cwd: dir })).code, 'WORKSPACE_LOOKUP_FAILED');
  assert.equal((await create({ workspaceId: 'a' })).code, 'WORKSPACE_LOOKUP_FAILED');
  assert.equal(sc.calls.create.length, 0);
});

test('autoRegisterWorkspace:false 的未注册 cwd：不调用 create，降级 { cwd } 且 workspaceResolution=cwd', async () => {
  const { dir, cleanup } = withTempDir('dsh-t4-cwd-');
  const registry = createMockWorkspaceRegistry([{ id: 'ws-1', title: 'other', path: join(dir, 'other') }]);
  const sc = createMockSessionController();
  const store = createMockStore();
  try {
    const out = await createDshSession(
      buildCtx({ sessionController: sc, workspaceRegistry: registry }),
      store,
      { cwd: dir, autoRegisterWorkspace: false },
    );

    assert.equal(out.ok, true);
    assert.deepEqual(sc.calls.create[0], { cwd: resolve(dir) });
    assert.equal('workspaceId' in sc.calls.create[0], false);
    assert.equal(out.cwd, resolve(dir));
    assert.equal(out.workspaceId, null);
    assert.equal(registry.calls.create.length, 0, '禁止自动登记时不得调用 workspaceRegistry.create');
    assert.equal(out.workspaceResolution, 'cwd');
    assert.equal(out.workspaceAutoRegistered, false);
  } finally {
    cleanup();
  }
});

test('workspaceId 与 cwd 指向不同位置：返回 400，不调用 create', async () => {
  const { dir, cleanup } = withTempDir('dsh-t4-mismatch-');
  const registered = join(dir, 'registered');
  const registry = createMockWorkspaceRegistry([{ id: 'ws-1', title: 'reg', path: registered }]);
  const sc = createMockSessionController();
  const store = createMockStore();
  try {
    const out = await createDshSession(
      buildCtx({ sessionController: sc, workspaceRegistry: registry }),
      store,
      { workspaceId: 'ws-1', cwd: join(dir, 'elsewhere') },
    );

    assert.equal(out.ok, false);
    assert.equal(out.status, 400);
    assert.match(out.error, /different locations/i);
    assert.equal(sc.calls.create.length, 0);
  } finally {
    cleanup();
  }
});

test('title 触发 rename；bind:true 后 store.getBoundSession 指向新会话并写审计', async () => {
  const { dir, cleanup } = withTempDir('dsh-t4-title-');
  const registry = createMockWorkspaceRegistry([{ id: 'ws-1', title: 'reg', path: dir }]);
  const sc = createMockSessionController();
  const store = createMockStore();
  try {
    const out = await createDshSession(
      buildCtx({ sessionController: sc, workspaceRegistry: registry }),
      store,
      { cwd: dir, title: '  T4 Session  ', permissionMode: 'inherit', approvalPolicy: 'inherit', conversationId: 'conv-1' },
    );

    assert.equal(out.ok, true);
    assert.deepEqual(sc.calls.rename, [{ sessionId: 'sess-1', title: 'T4 Session' }]);
    assert.equal(out.title, 'T4 Session');
    assert.equal(out.bound, true);
    assert.equal(store.getBoundSession('conv-1'), 'sess-1');
    assert.equal(store.activity[0][0], 'sess-1');
    assert.equal(store.activity[0][1], false);

    const audit = store.audits.find((e) => e.type === 'create_dsh_session');
    assert.ok(audit, '应写入 create_dsh_session 审计');
    assert.equal(audit.sessionId, 'sess-1');
    assert.equal(audit.workspaceId, 'ws-1');
    assert.equal(audit.conversationId, 'conv-1');
  } finally {
    cleanup();
  }
});

test('bind:false 不绑定；prompt + wait 透传 turn 结果', async () => {
  const { dir, cleanup } = withTempDir('dsh-t4-prompt-');
  const registry = createMockWorkspaceRegistry([{ id: 'ws-1', title: 'reg', path: dir }]);
  const sc = createMockSessionController();
  const store = createMockStore();
  const prompts = [];
  const waits = [];
  try {
    const out = await createDshSession(
      buildCtx({ sessionController: sc, workspaceRegistry: registry }),
      store,
      { cwd: dir, permissionMode: 'inherit', approvalPolicy: 'inherit', prompt: 'hello', wait: true, timeoutSec: 5, bind: false, conversationId: 'conv-2' },
      {
        sendPromptToDsh: async (payload) => {
          prompts.push(payload);
          return { ok: true, accepted: true };
        },
        waitForTurn: async (payload) => {
          waits.push(payload);
          return { ok: true, status: 'completed', lastSeq: 3, messages: [{ role: 'assistant', text: 'ok' }] };
        },
      },
    );

    assert.equal(out.ok, true);
    assert.equal(out.prompted, true);
    assert.equal(out.bound, false);
    assert.equal(store.getBoundSession('conv-2'), undefined);
    assert.equal(prompts[0].sessionId, 'sess-1');
    assert.equal(prompts[0].text, 'hello');
    assert.equal('sinceSeq' in waits[0] ? waits[0].sinceSeq : undefined, 0);
    assert.equal(waits[0].sessionId, 'sess-1');
    assert.equal(out.turn.status, 'completed');
    assert.equal(out.turn.messages.length, 1);
    assert.equal(out.turn.messages[0].text, 'ok');
  } finally {
    cleanup();
  }
});

test('sessionController.create 缺失时返回 503', async () => {
  const store = createMockStore();
  const out = await createDshSession(buildCtx({}), store, {});
  assert.equal(out.ok, false);
  assert.equal(out.status, 503);
});

// —— T7：显式注册解析（祖先命中 / 未注册降级 cwd，禁止自动登记） ——

test('T7-1 未注册 cwd 不自动登记：不调用 registry.create，降级 cwd 且 workspaceResolution=cwd', async () => {
  const { dir, cleanup } = withTempDir('dsh-t7-auto-');
  const target = join(dir, 'my-project');
  const registry = createMockWorkspaceRegistry();
  const sc = createMockSessionController();
  const store = createMockStore();
  try {
    const out = await createDshSession(
      buildCtx({ sessionController: sc, workspaceRegistry: registry }),
      store,
      { cwd: target },
    );

    assert.equal(out.ok, true);
    assert.equal(registry.calls.create.length, 0, '禁止自动登记工作区');
    assert.equal(registry.workspaces.length, 0, '未注册 cwd 不得写入 workspaceRegistry');
    assert.equal(out.workspaceId, null);
    assert.equal(out.workspaceResolution, 'cwd');
    assert.equal(out.workspaceAutoRegistered, false);
    assert.deepEqual(sc.calls.create[0], { cwd: resolve(target) });
    assert.equal(out.cwd, resolve(target));
  } finally {
    cleanup();
  }
});

test('T7-3 cwd 位于已注册工作区子目录：命中祖先 workspaceId，不自动登记', async () => {
  const { dir, cleanup } = withTempDir('dsh-t7-anc-');
  const registry = createMockWorkspaceRegistry([{ id: 'ws-root', title: 'root', path: dir }]);
  const sc = createMockSessionController();
  const store = createMockStore();
  try {
    const out = await createDshSession(
      buildCtx({ sessionController: sc, workspaceRegistry: registry }),
      store,
      { cwd: join(dir, 'packages', 'app') },
    );

    assert.equal(out.ok, true);
    assert.equal(out.workspaceId, 'ws-root');
    assert.equal(out.workspaceResolution, 'ancestor');
    assert.equal(out.workspaceAutoRegistered, false);
    assert.equal(registry.calls.create.length, 0, '祖先命中不得新建工作区');
    assert.deepEqual(sc.calls.create[0], { workspaceId: 'ws-root' });
    assert.equal('cwd' in sc.calls.create[0], false);
  } finally {
    cleanup();
  }
});

test('T7 祖先匹配遵守分隔符边界：foo 不匹配 foobar 子目录（未注册不自动登记）', async () => {
  const { dir, cleanup } = withTempDir('dsh-t7-bnd-');
  const registry = createMockWorkspaceRegistry([{ id: 'ws-foo', title: 'foo', path: join(dir, 'foo') }]);
  const sc = createMockSessionController();
  const store = createMockStore();
  try {
    const out = await createDshSession(
      buildCtx({ sessionController: sc, workspaceRegistry: registry }),
      store,
      { cwd: join(dir, 'foobar', 'sub') },
    );

    assert.equal(out.ok, true);
    assert.notEqual(out.workspaceId, 'ws-foo', 'E:\\foo 不得误匹配 E:\\foobar');
    assert.equal(out.workspaceId, null, 'foo 不得误匹配 foobar 子目录');
    assert.equal(out.workspaceResolution, 'cwd');
    assert.equal(out.workspaceAutoRegistered, false);
    assert.equal(registry.calls.create.length, 0, '未注册 cwd 不得自动登记');
    assert.deepEqual(sc.calls.create[0], { cwd: resolve(join(dir, 'foobar', 'sub')) });
  } finally {
    cleanup();
  }
});

// —— T7-b：显式注册夹具下的并发与实例隔离（禁止自动登记） ——

test('T7-4 并发 create-session 命中已显式注册 cwd：全部返回同一 workspaceId 且不写 registry', async () => {
  const { dir, cleanup } = withTempDir('dsh-t7-race-');
  const target = join(dir, 'race-project');
  const registry = createMockWorkspaceRegistry([{ id: 'ws-race', title: 'race', path: target }]);
  const sc = createMockSessionController();
  const store = createMockStore();
  try {
    const ctx = buildCtx({ sessionController: sc, workspaceRegistry: registry });
    const results = await Promise.all([
      createDshSession(ctx, store, { cwd: target }),
      createDshSession(ctx, store, { cwd: target }),
      createDshSession(ctx, store, { cwd: target }),
    ]);

    assert.equal(registry.calls.create.length, 0, '显式注册路径不得调用 registry.create');
    assert.equal(registry.workspaces.length, 1, '不得新增工作区记录');
    for (const r of results) {
      assert.equal(r.ok, true);
      assert.equal(r.workspaceId, 'ws-race');
      assert.equal(r.workspaceResolution, 'exact');
      assert.equal(r.workspaceAutoRegistered, false);
    }
    assert.equal(sc.calls.create.length, 3);
    for (const req of sc.calls.create) {
      assert.equal(req.workspaceId, 'ws-race');
      assert.equal('cwd' in req, false);
    }
  } finally {
    cleanup();
  }
});

test('T7-5 显式注册按 registry 实例隔离：同一路径在两个注册表中各自命中自己的 workspaceId', async () => {
  const { dir, cleanup } = withTempDir('dsh-t7-iso-');
  const target = join(dir, 'shared-project');
  const regA = createMockWorkspaceRegistry([{ id: 'wsA-1', title: 'A', path: target }]);
  const regB = createMockWorkspaceRegistry([{ id: 'wsB-1', title: 'B', path: target }]);
  const store = createMockStore();
  try {
    const ctxA = buildCtx({ sessionController: createMockSessionController(), workspaceRegistry: regA });
    const ctxB = buildCtx({ sessionController: createMockSessionController(), workspaceRegistry: regB });
    const [a1, a2, b1, b2] = await Promise.all([
      createDshSession(ctxA, store, { cwd: target }),
      createDshSession(ctxA, store, { cwd: target }),
      createDshSession(ctxB, store, { cwd: target }),
      createDshSession(ctxB, store, { cwd: target }),
    ]);

    assert.equal(regA.calls.create.length, 0);
    assert.equal(regB.calls.create.length, 0);
    assert.equal(a1.workspaceId, 'wsA-1');
    assert.equal(a2.workspaceId, 'wsA-1');
    assert.equal(b1.workspaceId, 'wsB-1');
    assert.equal(b2.workspaceId, 'wsB-1');
    assert.notEqual(a1.workspaceId, b1.workspaceId, '不同注册表不得共享 workspaceId');
  } finally {
    cleanup();
  }
});

// —— T8：默认权限询问 + 显式覆盖 + 旧宿主降级 ——

test('T8-4 默认权限：workspace-write + ask，set/setPolicy 各调用一次', async () => {
  const { dir, cleanup } = withTempDir('dsh-t8-default-');
  const registry = createMockWorkspaceRegistry([{ id: 'ws-1', title: 'reg', path: dir }]);
  const sc = createMockSessionController();
  const store = createMockStore();
  const perm = createMockPermissionServices();
  try {
    const out = await createDshSession(
      buildCtx({ sessionController: sc, workspaceRegistry: registry, ...perm.services }),
      store,
      { cwd: dir },
    );

    assert.equal(out.ok, true);
    assert.equal(out.permissionMode, 'workspace-write');
    assert.equal(out.approvalPolicy, 'ask');
    assert.equal(out.permissionModeApplied, true);
    assert.equal(out.permissionPreset, 'workspace-write');
    assert.equal(perm.calls.set.length, 1);
    assert.equal(perm.calls.set[0][1], 'workspace-write');
    assert.equal(perm.calls.set[0][0], perm.session, 'set 必须收到 Session 对象');
    assert.equal(perm.calls.setPolicy.length, 1);
    assert.equal(perm.calls.setPolicy[0][1], 'ask');
    assert.equal(perm.calls.setPolicy[0][0].session, perm.session, 'setPolicy 必须收到 agent');
    assert.equal('permissionModeNote' in out, false, '正常路径不应带降级说明');
  } finally {
    cleanup();
  }
});

test('T8-5 显式覆盖：permissionMode/approvalPolicy 透传并覆盖配置默认值', async () => {
  const { dir, cleanup } = withTempDir('dsh-t8-override-');
  const registry = createMockWorkspaceRegistry([{ id: 'ws-1', title: 'reg', path: dir }]);
  const sc = createMockSessionController();
  const store = createMockStore();
  const perm = createMockPermissionServices();
  try {
    const out = await createDshSession(
      buildCtx({ sessionController: sc, workspaceRegistry: registry, ...perm.services }),
      store,
      { cwd: dir, permissionMode: 'danger-full-access', approvalPolicy: 'ask' },
    );

    assert.equal(out.ok, true);
    assert.equal(out.permissionMode, 'danger-full-access');
    assert.equal(out.approvalPolicy, 'ask');
    assert.equal(out.permissionModeApplied, true);
    assert.equal(perm.calls.set.length, 1);
    assert.equal(perm.calls.set[0][1], 'danger-full-access');
    assert.equal(perm.calls.setPolicy.length, 1);
    assert.equal(perm.calls.setPolicy[0][1], 'ask');
  } finally {
    cleanup();
  }
});

test('T8-6 旧宿主降级：无 permissionPresets 时会话仍创建成功并标注降级原因', async () => {
  const { dir, cleanup } = withTempDir('dsh-t8-legacy-');
  const registry = createMockWorkspaceRegistry([{ id: 'ws-1', title: 'reg', path: dir }]);
  const sc = createMockSessionController();
  const store = createMockStore();
  try {
    const out = await createDshSession(
      buildCtx({ sessionController: sc, workspaceRegistry: registry }),
      store,
      { cwd: dir },
    );

    assert.equal(out.ok, true);
    assert.equal(sc.calls.create.length, 1);
    assert.ok(out.sessionId);
    assert.equal(out.permissionModeApplied, false);
    assert.ok(out.permissionModeNote, '降级时必须给出 permissionModeNote');
    assert.match(out.permissionModeNote, /permissionPresets unavailable/);
  } finally {
    cleanup();
  }
});

test('T8 未知预设：不调用 set、不施加审批策略并记录降级原因', async () => {
  const { dir, cleanup } = withTempDir('dsh-t8-unknown-');
  const registry = createMockWorkspaceRegistry([{ id: 'ws-1', title: 'reg', path: dir }]);
  const sc = createMockSessionController();
  const store = createMockStore();
  const perm = createMockPermissionServices();
  try {
    const out = await createDshSession(
      buildCtx({ sessionController: sc, workspaceRegistry: registry, ...perm.services }),
      store,
      { cwd: dir, permissionMode: 'no-such-preset' },
    );

    assert.equal(out.ok, true);
    assert.equal(out.permissionModeApplied, false);
    assert.equal(perm.calls.set.length, 0, '未知预设不得调用 permissionPresets.set');
    assert.match(out.permissionModeNote, /not available/);
    assert.equal(perm.calls.setPolicy.length, 0);
    assert.equal(out.approvalPolicy, null);
  } finally {
    cleanup();
  }
});

test('T8-7 审计记录含 workspaceResolution/permissionMode/permissionPreset/approvalPolicy', async () => {
  const { dir, cleanup } = withTempDir('dsh-t8-audit-');
  const target = join(dir, 'audit-proj');
  const registry = createMockWorkspaceRegistry([{ id: 'ws-1', title: 'audit', path: target }]);
  const sc = createMockSessionController();
  const store = createMockStore();
  const perm = createMockPermissionServices();
  try {
    const out = await createDshSession(
      buildCtx({ sessionController: sc, workspaceRegistry: registry, ...perm.services }),
      store,
      { cwd: target },
    );

    assert.equal(out.ok, true);
    const audit = store.audits.find((e) => e.type === 'create_dsh_session');
    assert.ok(audit, '应写入 create_dsh_session 审计');
    assert.equal(audit.workspaceResolution, 'exact');
    assert.equal(audit.permissionMode, 'workspace-write');
    assert.equal(audit.permissionPreset, 'workspace-write');
    assert.equal(audit.approvalPolicy, 'ask');
    assert.equal(audit.permissionModeApplied, true);
    assert.equal(audit.workspaceAutoRegistered, false);
  } finally {
    cleanup();
  }
});

test('T8-8 预设回读必须在审批策略施加之后：组合不再匹配时如实报 custom', async () => {
  const { dir, cleanup } = withTempDir('dsh-t8-order-');
  const registry = createMockWorkspaceRegistry([{ id: 'ws-1', title: 'reg', path: dir }]);
  const sc = createMockSessionController();
  const store = createMockStore();
  const order = [];
  let currentApproval = 'ask';
  const permissionPresets = {
    names: ['workspace-write', 'danger-full-access'],
    catalog: () => ({
      options: [{ value: 'workspace-write' }, { value: 'danger-full-access' }],
      defaultOptions: [],
      defaultPreset: 'workspace-write',
    }),
    set(_session, name) {
      order.push(`set:${name}`);
      return true;
    },
    current() {
      order.push('current');
      // 真实语义：workspace-write 预设自带 approval:'ask'；只有被 never 覆盖后才落到 custom。
      return currentApproval === 'never' ? 'custom' : 'workspace-write';
    },
  };
  const approval = {
    setPolicy(_agent, policy) {
      order.push(`setPolicy:${policy}`);
      currentApproval = policy;
      return true;
    },
  };
  try {
    const out = await createDshSession(
      buildCtx({
        sessionController: sc,
        workspaceRegistry: registry,
        agents: { get: (sessionId) => ({ sessionId, session: { id: sessionId } }) },
        permissionPresets,
        approval,
      }),
      store,
      { cwd: dir, approvalPolicy: 'never' },
    );

    assert.equal(out.ok, true);
    assert.equal(out.approvalPolicy, 'never');
    assert.equal(out.permissionPreset, 'custom', '两个旋钮都施加后组合不再匹配预设，必须报 custom');
    const setPolicyAt = order.indexOf('setPolicy:never');
    const lastCurrentAt = order.lastIndexOf('current');
    assert.ok(setPolicyAt >= 0, '应调用 approval.setPolicy(never)');
    assert.ok(lastCurrentAt > setPolicyAt, `current() 必须在 setPolicy 之后被调用，实际顺序: ${order.join(' > ')}`);
  } finally {
    cleanup();
  }
});

test('unconfirmed preset or approval leaves an empty unbound session', async () => {
  const { dir, cleanup } = withTempDir('policy-check-');
  try {
    for (const fault of ['unknown', 'mismatch', 'rejected', 'throw', 'policy-readback']) {
      const sc = createMockSessionController();
      const store = createMockStore();
      const { services } = createMockPermissionServices({
        presets: ['read-only'], currentPreset: fault === 'mismatch' ? 'workspace-write' : 'read-only',
      });
      if (fault === 'rejected') services.permissionPresets.set = () => false;
      if (fault === 'throw') services.approval.setPolicy = () => { throw Error('rejected'); };
      if (fault === 'policy-readback') services.approval.getPolicy = () => 'never';
      const ctx = buildCtx({ ...services, sessionController: sc,
        workspaceRegistry: createMockWorkspaceRegistry([{id:'ws',path:dir}]) });
      let sends = 0;
      const result = await createDshSession(ctx, store, { cwd: dir, conversationId:'bound',
        prompt:'review', permissionMode: fault === 'unknown' ? 'missing' : 'read-only' },
        { sendPromptToDsh: () => { sends++; return {ok:true}; } });
      assert.equal(result.code, 'PERMISSION_NOT_CONFIRMED', fault);
      assert.equal(result.prompted, false);
      assert.equal(result.bound, false);
      assert.equal(sends, 0);
    }
  } finally { cleanup(); }
});
