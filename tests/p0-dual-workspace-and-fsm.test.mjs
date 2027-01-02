/**
 * Wave P0-B2：双端仓权限策略、会话级可恢复权限状态机与客户端安全降级测试。
 *
 * 所有文件系统写入都发生在 mkdtemp() 临时目录内，不触碰默认 $HOME。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  POLICY_CODES,
  WorkspacePolicy,
  matchWorkspaceRoot,
  resolveCanonicalPath,
} from '../dsh-plugin/lib/workspace-policy.mjs';
import {
  CapabilityHealthRegistry,
  buildBridgeHealth,
} from '../dsh-plugin/lib/capability-health.mjs';
import {
  SESSION_PERMISSION_STATES,
  SessionPermissionStateMachine,
  createRecoverableModuleLoader,
  startBridgeServer,
} from '../dsh-plugin/lib/bridge-server.mjs';
import {
  clearCircuitBreakerHealthCache,
  observeCircuitBreaker,
} from '../agy-plugin/bin/lib/circuit-breaker.mjs';
import {
  buildIntentGrantBody,
  extractSessionIdsFromUserText,
  submitIntentGrant,
} from '../agy-plugin/bin/hook-pre-invocation.mjs';
import { BridgeStore } from '../dsh-plugin/lib/bridge-store.mjs';

function withTempDir(t, prefix = 'dsh-p0-b2-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** 严格隔离环境变量（HOME/USERPROFILE/DSH 状态路径），测试结束自动恢复。 */
function withSandboxEnv(t, overrides) {
  const saved = new Map();
  for (const [key, value] of Object.entries(overrides)) {
    saved.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

/* ------------------------------------------------------------------ *
 * 1. 会话权限状态机：可恢复 + 会话隔离
 * ------------------------------------------------------------------ */

test('SessionPermissionStateMachine：可恢复状态迁移且按 sessionId 严格隔离', async () => {
  assert.deepEqual(
    [...SESSION_PERMISSION_STATES],
    ['pending', 'confirmed', 'retryable', 'degraded-readonly', 'denied', 'revoked'],
  );
  let hostHealthy = false;
  const fsm = new SessionPermissionStateMachine({
    verify: async () => (hostHealthy ? { verified: true } : { verified: false, error: 'host down' }),
  });

  fsm.set('sess-a', 'pending', { permissionMode: 'workspace-write' });
  fsm.set('sess-b', 'degraded-readonly', { permissionMode: 'read-only' });
  assert.equal(fsm.isConfirmed('sess-a'), false);
  assert.equal(fsm.isBlocked('sess-a'), true);
  assert.equal(fsm.stateOf('sess-b'), 'degraded-readonly');
  assert.equal(fsm.stateOf('unrelated-session'), 'confirmed', '未登记会话默认不阻塞');

  const stillDown = await fsm.revalidate('sess-a');
  assert.equal(stillDown.state, 'retryable');
  assert.equal(fsm.stateOf('sess-b'), 'degraded-readonly', '重验 sess-a 不得影响 sess-b');

  hostHealthy = true;
  const recovered = await fsm.revalidate('sess-a');
  assert.equal(recovered.state, 'confirmed');
  assert.equal(fsm.isConfirmed('sess-a'), true);
  assert.equal(fsm.isBlocked('sess-a'), false);
  assert.equal(fsm.stateOf('sess-b'), 'degraded-readonly');

  fsm.markRevoked('sess-b');
  assert.equal(fsm.stateOf('sess-b'), 'revoked');
  assert.equal(fsm.isBlocked('sess-b'), true);
  // revoked 同样可在宿主恢复后重验回 confirmed（sessionIsolated 仍按 id 区分）。
  const recoveredB = await fsm.revalidate('sess-b');
  assert.equal(recoveredB.state, 'confirmed');
  fsm.markDenied('sess-c');
  assert.equal(fsm.stateOf('sess-c'), 'denied');
  assert.deepEqual(
    Object.keys(fsm.snapshot()).sort(),
    ['sess-a', 'sess-b', 'sess-c'],
  );
});

/* ------------------------------------------------------------------ *
 * 2. 最长合法祖先匹配与安全拦截
 * ------------------------------------------------------------------ */

test('WorkspacePolicy：精确优先 → 最长合法祖先匹配，拒绝 UNC/凭据/越界/嵌套拒绝', (t) => {
  const base = withTempDir(t, 'dsh-p0-policy-');
  const home = path.join(base, 'home');
  const workspace = path.join(base, 'workspace');
  const nested = path.join(workspace, 'sub');
  const deep = path.join(nested, 'deep');
  const siblingTrap = path.join(base, 'workspace-sibling');
  const dialogueRoot = path.join(base, 'dialogue-root');
  const readonlyRoot = path.join(base, 'readonly-root');
  const deniedRoot = path.join(nested, 'denied');
  for (const dir of [home, workspace, nested, deep, siblingTrap, dialogueRoot, readonlyRoot, deniedRoot]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const policy = new WorkspacePolicy({
    bootId: 'boot-policy',
    home,
    execRoots: [workspace, nested],
    readonlyRoots: [readonlyRoot],
    dialogueRoots: [dialogueRoot],
    deniedRoots: [deniedRoot],
  });

  // 最长祖先优先于父根
  const nestedFile = path.join(nested, 'a.txt');
  const nestedVerdict = policy.authorizePath({ permission: 'exec', targetPath: nestedFile });
  assert.equal(nestedVerdict.ok, true);
  assert.equal(nestedVerdict.matchedRoot, fs.realpathSync.native(nested));
  assert.equal(nestedVerdict.permission, 'exec');

  const rootFile = path.join(workspace, 'root.txt');
  const rootVerdict = policy.authorizePath({ permission: 'exec', targetPath: rootFile });
  assert.equal(rootVerdict.ok, true);
  assert.equal(rootVerdict.matchedRoot, fs.realpathSync.native(workspace));

  // 前缀相似兄弟目录不得越界
  const siblingVerdict = policy.authorizePath({
    permission: 'exec',
    targetPath: path.join(siblingTrap, 'x.txt'),
  });
  assert.equal(siblingVerdict.ok, false);
  assert.equal(siblingVerdict.httpStatus, 403);
  assert.equal(siblingVerdict.code, POLICY_CODES.PATH_OUTSIDE_WORKSPACE);

  // UNC 与凭据形状文件拦截（不可恢复）
  const unc = policy.authorizePath({ permission: 'exec', targetPath: '\\\\server\\share\\x' });
  assert.equal(unc.ok, false);
  assert.equal(unc.httpStatus, 403);
  assert.equal(unc.code, POLICY_CODES.UNC_PATH_DENIED);
  assert.equal(unc.recoverable, false);

  const credential = policy.authorizePath({
    permission: 'exec',
    targetPath: path.join(workspace, '.env'),
  });
  assert.equal(credential.ok, false);
  assert.equal(credential.httpStatus, 403);
  assert.equal(credential.code, POLICY_CODES.CREDENTIAL_PATH_DENIED);

  // 嵌套拒绝优先
  const denied = policy.authorizePath({
    permission: 'read',
    targetPath: path.join(deniedRoot, 'secret.txt'),
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.httpStatus, 403);
  assert.equal(denied.code, POLICY_CODES.NESTED_WORKSPACE_DENIED);

  // 分域隔离：dialogueRoots 不授予 exec/read；execRoots 可派生 read
  const dialogueAsExec = policy.authorizePath({
    permission: 'exec',
    targetPath: path.join(dialogueRoot, 'a.md'),
  });
  assert.equal(dialogueAsExec.ok, false);
  assert.equal(dialogueAsExec.httpStatus, 403);
  const dialogueAsRead = policy.authorizePath({
    permission: 'read',
    targetPath: path.join(dialogueRoot, 'a.md'),
  });
  assert.equal(dialogueAsRead.ok, false);
  const execDerivedRead = policy.authorizePath({
    permission: 'read',
    targetPath: rootFile,
  });
  assert.equal(execDerivedRead.ok, true);
  assert.equal(policy.authorizePath({ permission: 'dialogue', targetPath: path.join(dialogueRoot, 'a.md') }).ok, true);

  // 不存在的子路径通过最近真实父目录规范化后再匹配
  const nonexistent = policy.authorizePath({
    permission: 'exec',
    targetPath: path.join(deep, 'new-dir', 'out.txt'),
  });
  assert.equal(nonexistent.ok, true);
  assert.equal(nonexistent.matchedRoot, fs.realpathSync.native(nested));

  // 直接调用 matchWorkspaceRoot 也遵守最长祖先与拒绝根
  const direct = matchWorkspaceRoot(nestedFile, [workspace, nested], { home, deniedRoots: [deniedRoot] });
  assert.equal(direct.ok, true);
  assert.equal(direct.matchedRoot, fs.realpathSync.native(nested));

  // symlink/junction 逃逸拦截（无权限创建链接时跳过该断言）
  const outside = path.join(base, 'outside');
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret');
  const link = path.join(workspace, 'escape-link');
  let linked = false;
  try {
    fs.symlinkSync(outside, link, 'junction');
    linked = true;
    const escaped = policy.authorizePath({
      permission: 'exec',
      targetPath: path.join(workspace, 'escape-link', 'secret.txt'),
    });
    assert.equal(escaped.ok, false);
    assert.equal(escaped.httpStatus, 403);
    assert.equal(escaped.code, POLICY_CODES.SYMLINK_ESCAPE_DENIED);
  } catch (error) {
    if (linked || !['EPERM', 'EACCES', 'EEXIST', 'ENOSYS'].includes(error?.code)) throw error;
  } finally {
    // A Windows Global junction may look like an ordinary directory to Node.
    if (linked) {
      if (fs.lstatSync(link).isSymbolicLink()) fs.unlinkSync(link);
      else fs.rmdirSync(link);
      assert.equal(fs.readFileSync(path.join(outside, 'secret.txt'), 'utf8'), 'secret');
    }
  }

  assert.equal(resolveCanonicalPath('', { home }).httpStatus, 403);
});

/* ------------------------------------------------------------------ *
 * 3. D1 UserIntentSessionGrant：单会话直通、不污染 execRoots
 * ------------------------------------------------------------------ */

test('WorkspacePolicy D1：intent grant 仅授权单会话 dialogue/evidence，不改变 execRoots', (t) => {
  const base = withTempDir(t, 'dsh-p0-d1-');
  const home = path.join(base, 'home');
  const workspace = path.join(base, 'workspace');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  const policy = new WorkspacePolicy({ bootId: 'boot-d1', home, execRoots: [workspace] });
  const execBefore = policy.listExecRoots().slice();
  const targetSessionId = '11111111-1111-4111-8111-111111111111';

  const issued = policy.issueUserIntentSessionGrant({
    bootId: 'boot-d1',
    clientId: 'agy-plugin',
    callerSessionId: 'caller-1',
    requestedTarget: targetSessionId,
  });
  assert.equal(issued.ok, true);
  assert.equal(issued.grant.scope, 'dialogue-session-only');
  assert.equal(issued.grant.lifecycle, 'session');

  const allowed = policy.authorizeUserIntentSession({
    bootId: 'boot-d1',
    clientId: 'agy-plugin',
    callerSessionId: 'caller-1',
    targetSessionId,
    view: 'evidence',
  });
  assert.equal(allowed.ok, true);
  assert.equal(allowed.permission, 'dialogue');
  assert.equal(allowed.view, 'evidence');
  assert.equal(allowed.readonlyView, true);
  assert.equal(allowed.canReadFiles, false);
  assert.equal(allowed.canExec, false);

  // 不污染 execRoots / 不授予文件或执行权限
  assert.deepEqual(policy.listExecRoots(), execBefore);
  assert.equal(policy.listReadonlyRoots().length, 0);
  assert.equal(policy.listDialogueRoots().length, 0);
  const outsideExec = policy.authorizePath({
    permission: 'exec',
    targetPath: path.join(base, 'other', 'x.txt'),
  });
  assert.equal(outsideExec.ok, false);
  assert.equal(outsideExec.httpStatus, 403);

  // 其他调用方与超范围 view 一律 403
  const otherCaller = policy.authorizeUserIntentSession({
    bootId: 'boot-d1',
    clientId: 'agy-plugin',
    callerSessionId: 'caller-2',
    targetSessionId,
  });
  assert.equal(otherCaller.ok, false);
  assert.equal(otherCaller.httpStatus, 403);
  assert.equal(otherCaller.code, POLICY_CODES.USER_INTENT_GRANT_REQUIRED);
  const badView = policy.authorizeUserIntentSession({
    bootId: 'boot-d1',
    clientId: 'agy-plugin',
    callerSessionId: 'caller-1',
    targetSessionId,
    view: 'exec',
  });
  assert.equal(badView.ok, false);
  assert.equal(badView.httpStatus, 403);
  assert.equal(badView.code, POLICY_CODES.GRANT_SCOPE_DENIED);
});

test('HTTP：/v1/dialogue/intent-grant + /v1/health 与 quote 单会话直通', async (t) => {
  const dir = withTempDir(t, 'dsh-p0-http-');
  const workspace = path.join(dir, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const store = new BridgeStore();
  const server = await startBridgeServer({}, store, {
    host: '127.0.0.1',
    port: 0,
    discoveryFile: path.join(dir, 'bridge.json'),
    bridgeStateDir: path.join(dir, 'state'),
    runsDir: path.join(dir, 'runs'),
    jobsRoot: path.join(dir, 'jobs'),
    lifecycleFilePath: path.join(dir, 'lifecycle.json'),
    leaseStorePath: path.join(dir, 'leases.json'),
    allowedWorkspaces: [workspace],
    dialogueArchiveRoot: path.join(dir, 'archive'),
    dialogueLibrary: {},
    dialogueSyncScheduler: {},
    reconcileJobs: false,
  });
  t.after(async () => {
    server.server.closeAllConnections?.();
    await server.close();
  });
  const base = `http://127.0.0.1:${server.port}`;
  const targetSessionId = '22222222-2222-4222-8222-222222222222';

  // 无凭据健康快照：含能力分层，不含密钥
  const healthRes = await fetch(`${base}/v1/health`);
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json();
  assert.equal(health.reachable, true);
  assert.equal(health.service, 'dsh-agy-bridge');
  assert.ok(health.capabilities?.L0?.WorkspacePolicy);
  assert.equal(health.authenticated, false);
  const healthText = JSON.stringify(health);
  assert.equal(healthText.includes(server.secret), false);
  assert.equal(healthText.includes(server.readSecret || '\u0000'), false);
  assert.equal(healthText.includes(server.execSecret || '\u0000'), false);

  const authHeaders = {
    'content-type': 'application/json',
    'x-bridge-secret': server.readSecret || server.secret,
  };

  // 未登记 grant 时，带 callerSessionId 的 quote 必须 403 USER_INTENT_GRANT_REQUIRED
  const deniedQuote = await fetch(`${base}/bridge/quote`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ sessionId: targetSessionId, callerSessionId: 'conv-1', view: 'dialogue' }),
  });
  assert.equal(deniedQuote.status, 403);
  const deniedBody = await deniedQuote.json();
  assert.equal(deniedBody.code, 'USER_INTENT_GRANT_REQUIRED');

  // D1 可信 Hook 通道：普通请求仅凭 read 密钥不得自签 intent-grant。
  const forgedGrant = await fetch(`${base}/v1/dialogue/intent-grant`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      callerSessionId: 'conv-1',
      targetSessionIds: [targetSessionId],
      source: 'forged-http',
    }),
  });
  assert.equal(forgedGrant.status, 403);
  const forgedGrantBody = await forgedGrant.json();
  assert.equal(forgedGrantBody.code, 'CHALLENGE_UNTRUSTED_CHANNEL');

  const destination = '33333333-2222-4222-8222-222222222222';
  const register = ids => fetch(base + '/v1/dialogue/intent-grant', {
    method:'POST', headers:{ ...authHeaders, 'x-dsh-hook-secret':server.hookSecret },
    body:JSON.stringify({source:'agy-handoff', callerSessionId:destination, targetSessionIds:ids}),
  });
  assert.equal((await register([targetSessionId, destination])).status,403);
  assert.equal((await register([targetSessionId.slice(0,8)])).status,403);
  assert.equal((await register([targetSessionId])).status,200);
  const read = (provider, view, callerSessionId = destination) => fetch(base + '/bridge/quote', {
    method:'POST', headers:authHeaders,
    body:JSON.stringify({sessionId:targetSessionId, provider, view, callerSessionId, lastTurns:1}),
  });
  assert.ok([200,404].includes((await read('agy','dialogue')).status));
  assert.equal((await read('agy','evidence')).status,403);
  assert.equal((await read('dsh','dialogue')).status,403);
  assert.equal((await read('agy','dialogue','unrelated')).status,403);

  // D1 登记（单会话只读免审）：真实 hook 额外携带可信 Hook 通道凭据。
  const grantRes = await fetch(`${base}/v1/dialogue/intent-grant`, {
    method: 'POST',
    headers: { ...authHeaders, 'x-dsh-hook-secret': server.hookSecret },
    body: JSON.stringify({
      callerSessionId: 'conv-1',
      targetSessionIds: [targetSessionId],
      source: 'agy-pre-invocation',
    }),
  });
  assert.equal(grantRes.status, 200);
  const grantBody = await grantRes.json();
  assert.equal(grantBody.ok, true);
  assert.equal(grantBody.scope, 'dialogue-session-only');
  assert.equal(grantBody.grants.length, 1);
  assert.equal(grantBody.grants[0].targetSessionId, targetSessionId);

  // 已登记后 quote 通过 D1 授权门（目标会话不存在时为 404 而非 403）
  const grantedQuote = await fetch(`${base}/bridge/quote`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ sessionId: targetSessionId, callerSessionId: 'conv-1', view: 'dialogue' }),
  });
  assert.notEqual(grantedQuote.status, 403);
  assert.ok([200, 404].includes(grantedQuote.status));

  // 执行根未被对话授权污染
  const execRes = await fetch(`${base}/bridge/exec`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-bridge-secret': server.execSecret || server.secret },
    body: JSON.stringify({ command: 'echo hi', cwd: path.join(dir, 'outside') }),
  });
  assert.equal(execRes.status, 403);
  const execBody = await execRes.json();
  assert.equal(execBody.httpStatus, 403);
  assert.ok(['PATH_OUTSIDE_WORKSPACE', 'WORKSPACE_UNREGISTERED'].includes(execBody.code));
});

test('R2：只读路由仅并入与调用方/会话/bootId/policyVersion/有效期匹配的租约根', async (t) => {
  const dir = withTempDir(t, 'dsh-p0-r2-');
  const home = path.join(dir, 'home');
  const sessionsBase = path.join(dir, 'sessions');
  const slugA = path.join(sessionsBase, 'slug-a');
  const slugB = path.join(sessionsBase, 'slug-b');
  const slugExpired = path.join(sessionsBase, 'slug-expired');
  const slugBoot = path.join(sessionsBase, 'slug-boot');
  const slugPolicy = path.join(sessionsBase, 'slug-policy');
  fs.mkdirSync(home, { recursive: true });
  for (const slug of [slugA, slugB, slugExpired, slugBoot, slugPolicy]) {
    fs.mkdirSync(slug, { recursive: true });
    fs.writeFileSync(path.join(slug, 'note.txt'), 'lease-readable\n', 'utf8');
  }
  withSandboxEnv(t, {
    HOME: home,
    USERPROFILE: home,
    DSH_BRIDGE_DSH_HOME: path.join(dir, 'dsh-home'),
    DSH_BRIDGE_READONLY_WORKSPACES_FILE: path.join(dir, 'readonly-workspaces.json'),
    DSH_AGY_BRIDGE_FILE: path.join(dir, 'bridge.json'),
  });
  const policy = new WorkspacePolicy({ bootId: 'boot-r2', home });
  const hostContext = { channel: policy.trustedHostChannel, verified: true };
  const issue = (slug, callerSessionId) => {
    const out = policy.issueSessionReadLease({
      hostContext,
      clientId: 'agy-plugin',
      callerSessionId,
      workspaceRoot: slug,
      sessionsBase,
      slug: path.basename(slug),
      expiresAt: Date.now() + 60_000,
    });
    assert.equal(out.ok, true, `lease issue failed: ${JSON.stringify(out)}`);
    return out.lease;
  };
  issue(slugA, 'sess-a');
  issue(slugB, 'sess-b');
  const expiredLease = issue(slugExpired, 'sess-a');
  policy.leases.get(expiredLease.leaseId).expiresAt = Date.now() - 1_000;
  const staleBootLease = issue(slugBoot, 'sess-a');
  policy.leases.get(staleBootLease.leaseId).bootId = 'boot-old';
  const stalePolicyLease = issue(slugPolicy, 'sess-a');
  policy.leases.get(stalePolicyLease.leaseId).policyVersion = 'p0a-0';

  const store = new BridgeStore();
  const server = await startBridgeServer({}, store, {
    host: '127.0.0.1',
    port: 0,
    home,
    workspacePolicy: policy,
    discoveryFile: path.join(dir, 'bridge.json'),
    bridgeStateDir: path.join(dir, 'state'),
    runsDir: path.join(dir, 'runs'),
    jobsRoot: path.join(dir, 'jobs'),
    lifecycleFilePath: path.join(dir, 'lifecycle.json'),
    leaseStorePath: path.join(dir, 'leases.json'),
    dialogueLibrary: {},
    dialogueSyncScheduler: {},
    reconcileJobs: false,
  });
  t.after(async () => {
    server.server.closeAllConnections?.();
    await server.close();
  });
  const base = `http://127.0.0.1:${server.port}`;
  const read = async (slug, clientId, callerSessionId) => {
    const headers = {
      'content-type': 'application/json',
      'x-bridge-secret': server.readSecret || server.secret,
      ...(clientId === '' ? {} : { 'x-dsh-client-id': clientId }),
      ...(callerSessionId === '' ? {} : { 'x-dsh-caller-session-id': callerSessionId }),
    };
    const res = await fetch(`${base}/bridge/readonly/read-batch`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ cwd: slug, items: [{ path: 'note.txt' }] }),
    });
    return { status: res.status, json: await res.json() };
  };

  const ownA = await read(slugA, 'agy-plugin', 'sess-a');
  assert.equal(ownA.status, 200, JSON.stringify(ownA.json));
  assert.equal(ownA.json.ok, true);
  assert.match(ownA.json.items[0].content, /lease-readable/);
  const ownB = await read(slugB, 'agy-plugin', 'sess-b');
  assert.equal(ownB.status, 200, JSON.stringify(ownB.json));

  const crossSession = await read(slugA, 'agy-plugin', 'sess-b');
  assert.equal(crossSession.status, 403, '跨会话租约不得泄漏');
  const otherSessionRoot = await read(slugB, 'agy-plugin', 'sess-a');
  assert.equal(otherSessionRoot.status, 403, '其他会话的租约根不得被本会话使用');
  const otherClient = await read(slugA, 'other-client', 'sess-a');
  assert.equal(otherClient.status, 403, '跨调用方租约不得泄漏');
  const anonymous = await read(slugA, '', '');
  assert.equal(anonymous.status, 403, '无调用方身份不得并入任何租约根');
  const expired = await read(slugExpired, 'agy-plugin', 'sess-a');
  assert.equal(expired.status, 403, '过期租约不得并入');
  const staleBoot = await read(slugBoot, 'agy-plugin', 'sess-a');
  assert.equal(staleBoot.status, 403, '旧 bootId 租约不得并入');
  const stalePolicy = await read(slugPolicy, 'agy-plugin', 'sess-a');
  assert.equal(stalePolicy.status, 403, '旧 policyVersion 租约不得并入');
});

test('R3：无执行根时 createSession 不跳过检查（403），越界 cwd 同样 403', async (t) => {
  const dir = withTempDir(t, 'dsh-p0-r3-');
  const home = path.join(dir, 'home');
  const workspace = path.join(dir, 'workspace');
  const outside = path.join(dir, 'outside');
  for (const folder of [home, workspace, outside]) fs.mkdirSync(folder, { recursive: true });
  withSandboxEnv(t, {
    HOME: home,
    USERPROFILE: home,
    DSH_BRIDGE_DSH_HOME: path.join(dir, 'dsh-home'),
    DSH_BRIDGE_READONLY_WORKSPACES_FILE: path.join(dir, 'readonly-workspaces.json'),
    DSH_AGY_BRIDGE_FILE: path.join(dir, 'bridge.json'),
  });
  const created = [];
  const ctx = {
    sessionController: {
      async list() {
        return { items: [] };
      },
      async create(request) {
        created.push(request);
        return { sessionId: `sess-${created.length}` };
      },
      async rename() {
        return { title: '' };
      },
      async prompt() {
        return { ok: true };
      },
    },
    sessionQuery: {
      async readSession() {
        return { events: [] };
      },
    },
  };
  const store = new BridgeStore();
  const baseConfig = {
    host: '127.0.0.1',
    port: 0,
    home,
    discoveryFile: path.join(dir, 'bridge.json'),
    bridgeStateDir: path.join(dir, 'state'),
    runsDir: path.join(dir, 'runs'),
    jobsRoot: path.join(dir, 'jobs'),
    lifecycleFilePath: path.join(dir, 'lifecycle.json'),
    leaseStorePath: path.join(dir, 'leases.json'),
    dialogueLibrary: {},
    dialogueSyncScheduler: {},
    reconcileJobs: false,
  };
  const postCreate = async (port, secret, body) => {
    const res = await fetch(`http://127.0.0.1:${port}/bridge/create-session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-bridge-secret': secret },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() };
  };
  const emptySrv = await startBridgeServer(ctx, store, baseConfig);
  t.after(async () => {
    emptySrv.server.closeAllConnections?.();
    await emptySrv.close();
  });
  const denied = await postCreate(emptySrv.port, emptySrv.execSecret || emptySrv.secret, {
    cwd: workspace,
    prompt: 'hi',
  });
  assert.equal(denied.status, 403);
  assert.equal(denied.json.httpStatus, 403);
  assert.equal(denied.json.code, 'WORKSPACE_UNREGISTERED');
  assert.equal(created.length, 0, '无执行根不得跳过检查或创建会话');
  await emptySrv.close();

  const scopedSrv = await startBridgeServer(ctx, store, {
    ...baseConfig,
    discoveryFile: path.join(dir, 'bridge-scoped.json'),
    lifecycleFilePath: path.join(dir, 'lifecycle-scoped.json'),
    allowedWorkspaces: [workspace],
  });
  t.after(async () => {
    scopedSrv.server.closeAllConnections?.();
    await scopedSrv.close();
  });
  const outDenied = await postCreate(scopedSrv.port, scopedSrv.execSecret || scopedSrv.secret, {
    cwd: outside,
    prompt: 'hi',
  });
  assert.equal(outDenied.status, 403);
  assert.equal(outDenied.json.httpStatus, 403);
  assert.equal(outDenied.json.code, 'PATH_OUTSIDE_WORKSPACE');
  assert.equal(created.length, 0, '越界 cwd 不得创建会话');
});

/* ------------------------------------------------------------------ *
 * 4. 能力健康快照无凭据
 * ------------------------------------------------------------------ */

test('CapabilityHealthRegistry + buildBridgeHealth：L0/L1/L2 分层且不泄露 lastError', () => {
  const registry = new CapabilityHealthRegistry({ now: () => 1000 });
  for (const name of ['Transport', 'Auth', 'WorkspacePolicy', 'Health', 'ReadonlyIO', 'Session', 'Exec', 'Drivers']) {
    registry.markReady(name);
  }
  registry.recordFailure('DialogueLibrary', new Error('secret token path C:/private'));
  assert.equal(registry.coreHealthy(), true, 'L2 故障不得拖垮 L0/L1');
  const snapshot = buildBridgeHealth({
    registry,
    reachable: true,
    bootId: 'boot-health',
    readonlyAvailable: true,
    execAvailable: true,
    workspaceAuthorized: true,
    supportedTools: ['dsh_context'],
    policyVersion: 'p0a-1',
    now: 1000,
  });
  assert.equal(snapshot.reachable, true);
  assert.equal(snapshot.bootId, 'boot-health');
  assert.equal(snapshot.expiresAt, 1000 + 15_000);
  assert.equal('lastError' in snapshot.capabilities.L2.DialogueLibrary, false);
  assert.equal(JSON.stringify(snapshot).includes('secret token'), false);
  assert.equal(registry.healthSummary().L2.DialogueLibrary.status, 'degraded');
});

/* ------------------------------------------------------------------ *
 * 5. CircuitBreaker：状态文件损坏降级 observe + BridgeHealth fail-open
 * ------------------------------------------------------------------ */

test('CircuitBreaker：状态文件损坏降级 observe，不因 enforce 阻断；BridgeHealth 离线解除经济性熔断但保留安全拒绝', (t) => {
  const dir = withTempDir(t, 'dsh-p0-circuit-');
  const statePath = path.join(dir, 'circuit-state.json');
  fs.writeFileSync(statePath, '{broken json', 'utf8');
  const env = {
    DSH_BRIDGE_CIRCUIT_BREAKER_MODE: 'enforce',
    DSH_BRIDGE_CIRCUIT_BREAKER_STATE_PATH: statePath,
    HOME: dir,
    USERPROFILE: dir,
    DSH_BRIDGE_DSH_HOME: path.join(dir, 'dsh'),
  };
  clearCircuitBreakerHealthCache();
  const corrupted = observeCircuitBreaker(
    {
      conversationId: 'c-corrupt',
      readGuardBytes: 400_000,
      toolCall: { name: 'shell', args: {} },
    },
    env,
    { now: () => 50_000 },
  );
  assert.equal(corrupted.degraded, true);
  assert.equal(corrupted.mode, 'observe');
  assert.notEqual(corrupted.action, 'deny', '损坏状态必须降级 observe，不可阻断');
  assert.equal(fs.readFileSync(statePath, 'utf8'), '{broken json', '损坏文件保留不覆盖');

  clearCircuitBreakerHealthCache();
  const offline = observeCircuitBreaker(
    {
      conversationId: 'c-offline',
      toolCall: { name: 'shell', args: {} },
      readGuardBytes: 400_000,
    },
    env,
    { now: () => 60_000, bridgeHealth: { reachable: false } },
  );
  assert.equal(offline.suspended, true);
  assert.equal(offline.action, 'allow');
  assert.equal(offline.suspendedReason, 'offline');

  clearCircuitBreakerHealthCache();
  const securityDenied = observeCircuitBreaker(
    {
      conversationId: 'c-security',
      securityDenied: true,
      securityReason: 'credential path denied',
    },
    env,
    { now: () => 60_000, bridgeHealth: { reachable: false } },
  );
  assert.equal(securityDenied.action, 'deny');
  assert.equal(securityDenied.securityDenied, true);
  assert.match(securityDenied.reason, /credential path denied/);
});

/* ------------------------------------------------------------------ *
 * 6. 可选模块可恢复加载 + D1 hook 提取
 * ------------------------------------------------------------------ */

test('createRecoverableModuleLoader：失败不永久缓存，退避后重试成功', async () => {
  let now = 10_000;
  let calls = 0;
  const loader = createRecoverableModuleLoader(
    async () => {
      calls += 1;
      if (calls < 3) throw new Error('module not landed yet');
      return { createDialogueLibrary: () => ({ ok: true }) };
    },
    { retryMs: 100, maxRetryMs: 400, now: () => now },
  );
  const first = await loader.load();
  assert.equal(first.__degraded, true);
  assert.equal(calls, 1);
  assert.equal(loader.status().degraded, true);
  assert.equal(loader.status().lastError, 'module not landed yet');

  // 退避窗口内直接返回 degraded，不重复触发 import
  const cachedFailure = await loader.load();
  assert.equal(cachedFailure.__degraded, true);
  assert.equal(calls, 1);

  now += 100;
  const second = await loader.load();
  assert.equal(second.__degraded, true);
  assert.equal(calls, 2);

  now += 200;
  const third = await loader.load();
  assert.equal(typeof third.createDialogueLibrary, 'function');
  assert.equal(loader.status().loaded, true);
  assert.equal(loader.status().degraded, false);
  // 成功后固定缓存
  await loader.load();
  assert.equal(calls, 3);
});

test('PreInvocation hook D1：只从真实用户原文提取 Session ID 并构建 intent-grant body', () => {
  const uuid = '33333333-3333-4333-8333-333333333333';
  assert.deepEqual(
    extractSessionIdsFromUserText(`请引用会话 ${uuid} 的对话`),
    [uuid],
  );
  assert.deepEqual(
    extractSessionIdsFromUserText('随机哈希 1234567890abcdef 没有相关关键词'),
    [],
  );
  const body = buildIntentGrantBody(
    {
      prompt: `请帮我引用会话 ${uuid}`,
      conversationId: 'conv-hook-1',
    },
    {},
    {},
  );
  assert.ok(body);
  assert.equal(body.callerSessionId, 'conv-hook-1');
  assert.deepEqual(body.targetSessionIds, [uuid]);
  assert.equal(body.source, 'agy-pre-invocation');
});

test('PreInvocation hook D1：intent-grant 请求经可信 Hook 通道凭据发出', async () => {
  const uuid = '44444444-4444-4444-8444-444444444444';
  const calls = [];
  const ok = await submitIntentGrant(
    { callerSessionId: 'conv-hook-2', targetSessionIds: [uuid], source: 'agy-pre-invocation' },
    {},
    {
      callBridge: async (path, options) => {
        calls.push({ path, options });
        return { ok: true };
      },
    },
  );
  assert.equal(ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, '/v1/dialogue/intent-grant');
  assert.equal(calls[0].options.hook, true, 'hook 必须携带可信通道标记');
  assert.equal(calls[0].options.scope, 'read');
});
