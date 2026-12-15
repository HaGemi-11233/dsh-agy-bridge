import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  HOST_METADATA_DIRS,
  WorkspaceLeaseManager,
  auditWorkspaceDiff,
  captureBaselineSnapshot,
  isHostMetadataPath,
  normalizeWorkspacePath,
} from '../dsh-plugin/lib/workspace-lease.mjs';

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-workspace-lease-'));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function writeFile(root, rel, content) {
  const abs = path.join(root, ...rel.split('/'));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
  return abs;
}

test('normalizeWorkspacePath: Windows 风格路径规范化与 .. 逃逸防御', (t) => {
  const root = makeTempDir(t);

  assert.equal(normalizeWorkspacePath('src\\utils\\a.mjs', root), 'src/utils/a.mjs');
  assert.equal(normalizeWorkspacePath('src/utils/', root), 'src/utils');
  assert.equal(normalizeWorkspacePath('src/sub/../utils/./b.txt', root), 'src/utils/b.txt');

  const absolute = path.join(root, 'src', 'abs.txt').replace(/\\/g, '/');
  assert.equal(normalizeWorkspacePath(absolute, root), 'src/abs.txt');

  assert.equal(
    normalizeWorkspacePath('SRC\\MixedCase.TXT', root, { caseInsensitive: true }),
    'src/mixedcase.txt',
  );
  assert.equal(
    normalizeWorkspacePath('SRC/MixedCase.TXT', root, { caseInsensitive: false }),
    'SRC/MixedCase.TXT',
  );

  assert.throws(
    () => normalizeWorkspacePath('../escape.txt', root),
    (error) => error.code === 'PATH_OUTSIDE_WORKSPACE',
  );
  assert.throws(
    () => normalizeWorkspacePath('..\\escape.txt', root),
    (error) => error.code === 'PATH_OUTSIDE_WORKSPACE',
  );
  assert.throws(
    () => normalizeWorkspacePath('src/../../escape.txt', root),
    (error) => error.code === 'PATH_OUTSIDE_WORKSPACE',
  );
  assert.throws(
    () => normalizeWorkspacePath(path.join(root, '..', 'escape.txt'), root),
    (error) => error.code === 'PATH_OUTSIDE_WORKSPACE',
  );
});

test('isHostMetadataPath: 识别 .dsh-context / .dsh-ops 及其子路径', () => {
  assert.deepEqual([...HOST_METADATA_DIRS], ['.dsh-context', '.dsh-ops']);
  assert.equal(isHostMetadataPath('.dsh-context'), true);
  assert.equal(isHostMetadataPath('.dsh-context/state/a.json'), true);
  assert.equal(isHostMetadataPath('.dsh-ops/plan.md'), true);
  assert.equal(isHostMetadataPath('./.dsh-ops/x'), true);
  assert.equal(isHostMetadataPath('src/.dsh-context/x'), false);
  assert.equal(isHostMetadataPath('.dsh-contextual/x'), false);
  assert.equal(isHostMetadataPath('.dsh-context2'), false);
  assert.equal(isHostMetadataPath('src/app.mjs'), false);
});

test('WorkspaceLeaseManager: 多读并发、单写冲突、过期让渡与 fencingToken 单调递增', (t) => {
  const root = makeTempDir(t);
  const manager = new WorkspaceLeaseManager();
  const tokens = [];
  const track = (result) => {
    assert.equal(result.ok, true);
    tokens.push(result.lease.fencingToken);
    return result;
  };

  const readerA = track(manager.acquireLease({
    workspaceRoot: root, runId: 'run-1', chunkId: 'reader-a', mode: 'read', now: 1_000,
  }));
  const readerB = track(manager.acquireLease({
    workspaceRoot: root, runId: 'run-1', chunkId: 'reader-b', mode: 'read', now: 1_000,
  }));
  assert.notEqual(readerA.lease.leaseId, readerB.lease.leaseId);
  assert.equal(manager.listActiveLeases(1_000).length, 2);

  const writer = track(manager.acquireLease({
    workspaceRoot: root,
    runId: 'run-1',
    chunkId: 'writer-a',
    mode: 'write',
    ownedFiles: ['src\\a.txt'],
    ttlMs: 5_000,
    now: 1_000,
  }));
  assert.deepEqual(writer.lease.ownedFiles, ['src/a.txt']);

  const conflict = manager.acquireLease({
    workspaceRoot: root, runId: 'run-1', chunkId: 'writer-b', mode: 'write', now: 2_000,
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, 'WRITE_LEASE_CONFLICT');
  assert.equal(conflict.status, 409);
  assert.equal(conflict.conflict.leaseId, writer.lease.leaseId);
  assert.equal(conflict.conflict.chunkId, 'writer-a');

  const renewed = track(manager.acquireLease({
    workspaceRoot: root, runId: 'run-1', chunkId: 'writer-a', mode: 'write', now: 3_000, ttlMs: 5_000,
  }));
  assert.equal(renewed.renewed, true);
  assert.equal(renewed.lease.leaseId, writer.lease.leaseId);
  assert.ok(renewed.lease.fencingToken > writer.lease.fencingToken);
  assert.equal(renewed.lease.expiresAt, 8_000);

  const staleRelease = manager.releaseLease({
    leaseId: writer.lease.leaseId, fencingToken: writer.lease.fencingToken, now: 3_100,
  });
  assert.equal(staleRelease.ok, false);
  assert.equal(staleRelease.code, 'FENCING_TOKEN_MISMATCH');
  assert.equal(staleRelease.status, 409);

  const blocked = manager.acquireLease({
    workspaceRoot: root, runId: 'run-2', chunkId: 'writer-c', mode: 'write', now: 7_999,
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.status, 409);

  const afterExpiry = track(manager.acquireLease({
    workspaceRoot: root, runId: 'run-2', chunkId: 'writer-c', mode: 'write', now: 8_000,
  }));
  assert.equal(afterExpiry.renewed, false);
  assert.ok(afterExpiry.lease.fencingToken > renewed.lease.fencingToken);
  const activeWrites = manager.listActiveLeases(8_000).filter((lease) => lease.mode === 'write');
  assert.equal(activeWrites.length, 1);
  assert.equal(activeWrites[0].chunkId, 'writer-c');

  const heartbeat = manager.heartbeatLease({
    leaseId: afterExpiry.lease.leaseId, ttlMs: 10_000, now: 9_000,
  });
  assert.equal(heartbeat.ok, true);
  assert.equal(heartbeat.lease.expiresAt, 19_000);
  const badHeartbeat = manager.heartbeatLease({
    leaseId: afterExpiry.lease.leaseId, ttlMs: 10_000, now: 9_000, fencingToken: 1,
  });
  assert.equal(badHeartbeat.ok, false);
  assert.equal(badHeartbeat.code, 'FENCING_TOKEN_MISMATCH');

  const released = manager.releaseLease({
    leaseId: afterExpiry.lease.leaseId,
    fencingToken: afterExpiry.lease.fencingToken,
    now: 9_500,
  });
  assert.equal(released.ok, true);
  const pruned = manager.pruneExpired(100_000);
  assert.ok(Array.isArray(pruned));

  for (let i = 1; i < tokens.length; i += 1) {
    assert.ok(tokens[i] > tokens[i - 1]);
  }
});

test('WorkspaceLeaseManager: JSON 持久化重载后保持单写冲突与 token 单调', (t) => {
  const root = makeTempDir(t);
  const stateFile = path.join(makeTempDir(t), 'state', 'leases.json');

  const managerA = new WorkspaceLeaseManager({ stateFile });
  const first = managerA.acquireLease({
    workspaceRoot: root, runId: 'r1', chunkId: 'w1', mode: 'write', now: 100,
  });
  assert.equal(first.ok, true);

  const managerB = new WorkspaceLeaseManager({ stateFile });
  const conflict = managerB.acquireLease({
    workspaceRoot: root, runId: 'r1', chunkId: 'w2', mode: 'write', now: 200,
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, 'WRITE_LEASE_CONFLICT');

  const released = managerB.releaseLease({
    leaseId: first.lease.leaseId, fencingToken: first.lease.fencingToken, now: 300,
  });
  assert.equal(released.ok, true);
  const next = managerB.acquireLease({
    workspaceRoot: root, runId: 'r1', chunkId: 'w2', mode: 'write', now: 400,
  });
  assert.equal(next.ok, true);
  assert.ok(next.lease.fencingToken > first.lease.fencingToken);
});

test('captureBaselineSnapshot + auditWorkspaceDiff: 合规写入通过核账', (t) => {
  const root = makeTempDir(t);
  writeFile(root, 'src/a.txt', 'alpha');
  writeFile(root, 'src/old.txt', 'remove-me');
  writeFile(root, 'docs/readme.md', 'doc');
  writeFile(root, 'node_modules/pkg/index.js', 'ignored');
  writeFile(root, 'ignored-dir/secret.txt', 'ignored');

  const baseline = captureBaselineSnapshot(root, { ignore: ['ignored-dir'] });
  assert.equal(baseline.hostMetadataPresent['.dsh-context'], false);
  assert.equal(baseline.hostMetadataPresent['.dsh-ops'], false);
  assert.equal(baseline.files['src/a.txt'].size, 5);
  assert.equal(
    baseline.files['src/a.txt'].sha256,
    createHash('sha256').update('alpha').digest('hex'),
  );
  assert.equal(baseline.files['node_modules/pkg/index.js'], undefined);
  assert.equal(baseline.files['ignored-dir/secret.txt'], undefined);

  writeFile(root, 'src/a.txt', 'alpha-changed');
  writeFile(root, 'src/new.txt', 'new-file');
  fs.rmSync(path.join(root, 'src', 'old.txt'));

  const result = auditWorkspaceDiff({
    workspaceRoot: root,
    baseline,
    ownedFiles: ['src\\a.txt', 'src/new.txt', 'src/old.txt'],
    mode: 'write',
  });
  assert.equal(result.ok, true);
  assert.equal(result.scopeViolation, false);
  assert.equal(result.freezeRequired, false);
  assert.equal(result.outOfScopeFiles.length, 0);
  const inScope = Object.fromEntries(result.inScopeFiles.map((item) => [item.path, item.changeType]));
  assert.deepEqual(inScope, {
    'src/a.txt': 'modified',
    'src/new.txt': 'added',
    'src/old.txt': 'deleted',
  });
  assert.deepEqual(result.hostMetadataSideEffects, []);
  assert.deepEqual(result.cleanedHostMetadata, []);
});

test('auditWorkspaceDiff: 越界写入返回 scopeViolation/freezeRequired 且不回滚文件', (t) => {
  const root = makeTempDir(t);
  writeFile(root, 'src/allowed.txt', 'allowed-v1');
  writeFile(root, 'src/forbidden.txt', 'forbidden-v1');
  writeFile(root, 'src/doomed.txt', 'doomed-v1');
  const baseline = captureBaselineSnapshot(root);

  writeFile(root, 'src/allowed.txt', 'allowed-v2');
  writeFile(root, 'src/forbidden.txt', 'forbidden-v2');
  writeFile(root, 'src/extra.txt', 'extra');
  fs.rmSync(path.join(root, 'src', 'doomed.txt'));

  const result = auditWorkspaceDiff({
    workspaceRoot: root,
    baseline,
    ownedFiles: ['src/allowed.txt'],
    mode: 'write',
  });
  assert.equal(result.ok, false);
  assert.equal(result.scopeViolation, true);
  assert.equal(result.freezeRequired, true);

  const outside = Object.fromEntries(result.outOfScopeFiles.map((item) => [item.path, item.changeType]));
  assert.deepEqual(outside, {
    'src/forbidden.txt': 'modified',
    'src/extra.txt': 'added',
    'src/doomed.txt': 'deleted',
  });
  assert.deepEqual(result.inScopeFiles.map((item) => item.path), ['src/allowed.txt']);

  // 严禁自动回滚：越界现场必须保留
  assert.equal(fs.readFileSync(path.join(root, 'src', 'forbidden.txt'), 'utf8'), 'forbidden-v2');
  assert.equal(fs.readFileSync(path.join(root, 'src', 'allowed.txt'), 'utf8'), 'allowed-v2');
  assert.equal(fs.readFileSync(path.join(root, 'src', 'extra.txt'), 'utf8'), 'extra');
  assert.equal(fs.existsSync(path.join(root, 'src', 'doomed.txt')), false);
});

test('只读模式 + 宿主元数据副作用：识别并仅清理基线不存在的新增元数据目录', (t) => {
  const root = makeTempDir(t);
  writeFile(root, 'src/app.mjs', 'export const v = 1;');
  const baseline = captureBaselineSnapshot(root);

  writeFile(root, '.dsh-context/state.json', '{"turn":1}');
  writeFile(root, '.dsh-context/sub/extra.json', '{}');
  writeFile(root, '.dsh-ops/plan.md', '# plan');

  const readonlyResult = auditWorkspaceDiff({
    workspaceRoot: root, baseline, mode: 'read', cleanupHostMetadata: false,
  });
  assert.equal(readonlyResult.ok, true);
  assert.equal(readonlyResult.scopeViolation, false);
  assert.equal(readonlyResult.freezeRequired, false);
  assert.equal(readonlyResult.outOfScopeFiles.length, 0);
  assert.equal(readonlyResult.hostMetadataSideEffects.length, 3);
  assert.ok(readonlyResult.hostMetadataSideEffects.every(
    (item) => item.existedAtBaseline === false && item.cleaned === false,
  ));
  assert.deepEqual(readonlyResult.cleanedHostMetadata, []);
  assert.ok(fs.existsSync(path.join(root, '.dsh-context', 'state.json')));
  assert.ok(fs.existsSync(path.join(root, '.dsh-ops', 'plan.md')));

  const cleanupResult = auditWorkspaceDiff({
    workspaceRoot: root, baseline, mode: 'read', cleanupHostMetadata: true,
  });
  assert.equal(cleanupResult.ok, true);
  assert.equal(cleanupResult.scopeViolation, false);
  assert.deepEqual([...cleanupResult.cleanedHostMetadata].sort(), ['.dsh-context', '.dsh-ops']);
  assert.ok(cleanupResult.hostMetadataSideEffects.every((item) => item.cleaned === true));
  assert.equal(fs.existsSync(path.join(root, '.dsh-context')), false);
  assert.equal(fs.existsSync(path.join(root, '.dsh-ops')), false);

  const afterCleanup = auditWorkspaceDiff({
    workspaceRoot: root, baseline, mode: 'read', cleanupHostMetadata: true,
  });
  assert.equal(afterCleanup.ok, true);
  assert.equal(afterCleanup.changedCount, 0);
  assert.equal(afterCleanup.hostMetadataSideEffects.length, 0);
  assert.deepEqual(afterCleanup.cleanedHostMetadata, []);
});

test('只读模式：基线已存在的宿主元数据目录不被误删', (t) => {
  const root = makeTempDir(t);
  writeFile(root, 'src/app.mjs', 'code');
  writeFile(root, '.dsh-context/keep.json', '{"keep":true}');
  const baseline = captureBaselineSnapshot(root);
  assert.equal(baseline.hostMetadataPresent['.dsh-context'], true);
  assert.equal(baseline.hostMetadataPresent['.dsh-ops'], false);

  writeFile(root, '.dsh-context/keep.json', '{"keep":false}');
  writeFile(root, '.dsh-context/new.json', '{"new":true}');
  writeFile(root, '.dsh-ops/fresh.md', 'fresh');

  const result = auditWorkspaceDiff({
    workspaceRoot: root, baseline, mode: 'read', cleanupHostMetadata: true,
  });
  assert.equal(result.ok, true);
  assert.equal(result.scopeViolation, false);
  assert.deepEqual(result.cleanedHostMetadata, ['.dsh-ops']);
  assert.equal(fs.existsSync(path.join(root, '.dsh-context', 'keep.json')), true);
  assert.equal(fs.existsSync(path.join(root, '.dsh-context', 'new.json')), true);
  assert.equal(fs.existsSync(path.join(root, '.dsh-ops')), false);

  const contextEffects = result.hostMetadataSideEffects.filter((item) => item.hostDir === '.dsh-context');
  assert.equal(contextEffects.length, 2);
  assert.ok(contextEffects.every((item) => item.existedAtBaseline === true && item.cleaned === false));
  const opsEffects = result.hostMetadataSideEffects.filter((item) => item.hostDir === '.dsh-ops');
  assert.equal(opsEffects.length, 1);
  assert.equal(opsEffects[0].existedAtBaseline, false);
  assert.equal(opsEffects[0].cleaned, true);
});

test('只读模式：业务文件变更判越界冻结，元数据副作用仍独立清理且业务现场保留', (t) => {
  const root = makeTempDir(t);
  writeFile(root, 'src/app.mjs', 'v1');
  const baseline = captureBaselineSnapshot(root);

  writeFile(root, 'src/app.mjs', 'v2');
  writeFile(root, 'src/new.mjs', 'new');
  writeFile(root, '.dsh-context/turn.json', '{"turn":2}');

  const result = auditWorkspaceDiff({
    workspaceRoot: root,
    baseline,
    ownedFiles: ['src/app.mjs', 'src/new.mjs'],
    mode: 'read',
    cleanupHostMetadata: true,
  });
  assert.equal(result.ok, false);
  assert.equal(result.scopeViolation, true);
  assert.equal(result.freezeRequired, true);
  assert.equal(result.outOfScopeFiles.length, 2);
  assert.deepEqual(result.inScopeFiles, []);
  assert.equal(result.hostMetadataSideEffects.length, 1);
  assert.deepEqual(result.cleanedHostMetadata, ['.dsh-context']);

  assert.equal(fs.existsSync(path.join(root, '.dsh-context')), false);
  assert.equal(fs.readFileSync(path.join(root, 'src/app.mjs'), 'utf8'), 'v2');
  assert.equal(fs.readFileSync(path.join(root, 'src/new.mjs'), 'utf8'), 'new');
});
