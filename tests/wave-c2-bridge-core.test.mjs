import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  AGY_MIRROR_FILES,
  CORE_MODULES,
  CORE_VERSION,
  capabilityManifest,
  protocol,
  sparseResponse,
  workspaceLease,
  verifyFsm,
  worktreeGate,
  verifiableHandoff,
} from '../packages/bridge-core/index.mjs';
import { checkCoreMirror, syncCoreMirror } from '../scripts/sync-core-to-agy.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');
const CAP_SRC = 'dsh-plugin/lib/capability-manifest.mjs';
const CAP_DEST = 'agy-plugin/bin/lib/capability-manifest.mjs';

test('bridge-core: skeleton constants and seven namespaces are exported', () => {
  assert.equal(CORE_VERSION, '0.1.0');
  assert.deepEqual(CORE_MODULES, [
    'capability-manifest',
    'protocol',
    'sparse-response',
    'workspace-lease',
    'verify-fsm',
    'worktree-gate',
    'verifiable-handoff',
  ]);
  assert.ok(Object.isFrozen(CORE_MODULES));
  assert.ok(Object.isFrozen(AGY_MIRROR_FILES));
  assert.deepEqual(AGY_MIRROR_FILES, [{ src: CAP_SRC, dest: CAP_DEST }]);
  for (const namespace of [
    capabilityManifest,
    protocol,
    sparseResponse,
    workspaceLease,
    verifyFsm,
    worktreeGate,
    verifiableHandoff,
  ]) {
    assert.equal(typeof namespace, 'object');
    assert.notEqual(namespace, null);
  }
});

test('bridge-core: key functions of all seven core modules are callable', () => {
  // capability-manifest
  assert.equal(capabilityManifest.resolveToolDomain('bridge_wait'), 'read');
  assert.ok(capabilityManifest.getResidentTools('dual').length >= 5);
  assert.match(capabilityManifest.computeTier0PrefixHash(), /^[0-9a-f]{16}$/);
  assert.match(
    capabilityManifest.buildPromptCacheKey({
      profile: 'dual',
      tier0Hash: 'abcdef0123456789',
      workspaceId: 'workspace-1',
      hotShards: 4,
    }),
    /^bridge:dual:abcdef0123456789:\d$/,
  );

  // protocol
  assert.equal(protocol.DEFAULT_HOST, '127.0.0.1');
  assert.equal(protocol.isLoopbackAddress('127.0.0.1'), true);
  const secret = protocol.generateSecret();
  assert.equal(typeof secret, 'string');
  assert.equal(secret.length, 64);
  assert.equal(protocol.verifySecret(secret, secret), true);
  assert.equal(protocol.verifySecret(secret, `${secret}tail`), false);

  // sparse-response
  const compacted = sparseResponse.compactResponse(
    { ok: true, stalled: false, warnings: [], keep: 1 },
    { env: {} },
  );
  assert.deepEqual(compacted, { ok: true, keep: 1 });
  const payload = { ok: true, warnings: [] };
  assert.equal(sparseResponse.compactResponse(payload, { verbose: true }), payload);

  // workspace-lease
  assert.equal(workspaceLease.isHostMetadataPath('.dsh-context/notes.md'), true);
  const wsRoot = path.resolve(os.tmpdir(), 'dsh-bridge-ws-root');
  assert.equal(
    workspaceLease.normalizeWorkspacePath(path.join(wsRoot, 'src', 'a.mjs'), wsRoot),
    'src/a.mjs',
  );

  // verify-fsm
  assert.ok(verifyFsm.VERIFY_STATES.includes('idle'));
  assert.match(verifyFsm.normalizeFailureFingerprint('Error at C:\\tmp\\x.js:10\n', 1), /^e1:[0-9a-f]{12}$/);

  // worktree-gate
  assert.equal(
    worktreeGate.shouldUseWorktree([{ ownedFiles: ['a.js'] }, { ownedFiles: ['b.js'] }]),
    true,
  );
  assert.equal(worktreeGate.shouldUseWorktree([{ ownedFiles: ['a.js'] }]), false);
  assert.equal(worktreeGate.normalizeRepoRelPath('./src\\\\lib//a.mjs'), 'src/lib/a.mjs');
  assert.equal(worktreeGate.isPathInOwnedScope('src/lib/a.mjs', ['src/lib/']), true);

  // verifiable-handoff
  assert.match(verifiableHandoff.computeEvidenceRef({ a: 1 }), /^sha256:[0-9a-f]{64}$/);
  assert.equal(verifiableHandoff.normalizeRelPath('./src/a.mjs'), 'src/a.mjs');
  const handoff = verifiableHandoff.createVerifiableHandoff({
    repoRoot: REPO_ROOT,
    runId: 'run-1',
    changedFiles: ['src/a.mjs'],
    baseCommit: null,
  });
  assert.equal(handoff.runId, 'run-1');
  assert.match(handoff.evidenceRef, /^sha256:[0-9a-f]{64}$/);
});

test('checkCoreMirror: current repository mirrors are in sync', () => {
  const result = checkCoreMirror({ repoRoot: REPO_ROOT });
  assert.equal(result.ok, true, JSON.stringify(result.drifted));
  assert.deepEqual(result.drifted, []);
  assert.equal(result.checked, AGY_MIRROR_FILES.length);
});

test('checkCoreMirror detects drift and syncCoreMirror repairs it', (t) => {
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'dsh-core-mirror-'));
  t.after(() => rmSync(tmpRoot, { recursive: true, force: true }));

  const srcPath = path.join(tmpRoot, CAP_SRC);
  const destPath = path.join(tmpRoot, CAP_DEST);
  mkdirSync(path.dirname(srcPath), { recursive: true });
  writeFileSync(srcPath, 'export const VERSION = 1;\n', 'utf8');

  // Missing destination is detected as drift.
  let check = checkCoreMirror({ repoRoot: tmpRoot });
  assert.equal(check.ok, false);
  assert.equal(check.checked, 1);
  assert.deepEqual(check.drifted, [{ src: CAP_SRC, dest: CAP_DEST, reason: 'dest-missing' }]);

  // dryRun reports the pending copy but writes nothing.
  const dry = syncCoreMirror({ repoRoot: tmpRoot, dryRun: true });
  assert.equal(dry.ok, true);
  assert.deepEqual(dry.copied, [CAP_DEST]);
  assert.deepEqual(dry.unchanged, []);
  assert.equal(existsSync(destPath), false);

  // Real sync copies the source bytes and satisfies the check.
  const synced = syncCoreMirror({ repoRoot: tmpRoot });
  assert.equal(synced.ok, true);
  assert.deepEqual(synced.copied, [CAP_DEST]);
  assert.deepEqual(synced.unchanged, []);
  assert.equal(readFileSync(destPath, 'utf8'), 'export const VERSION = 1;\n');
  check = checkCoreMirror({ repoRoot: tmpRoot });
  assert.equal(check.ok, true);
  assert.deepEqual(check.drifted, []);

  // Second sync is a no-op.
  const noop = syncCoreMirror({ repoRoot: tmpRoot });
  assert.equal(noop.ok, true);
  assert.deepEqual(noop.copied, []);
  assert.deepEqual(noop.unchanged, [CAP_DEST]);

  // Content drift is detected, then repaired.
  writeFileSync(destPath, 'export const VERSION = 2;\n', 'utf8');
  check = checkCoreMirror({ repoRoot: tmpRoot });
  assert.equal(check.ok, false);
  assert.deepEqual(check.drifted, [{ src: CAP_SRC, dest: CAP_DEST, reason: 'content-drift' }]);
  const repaired = syncCoreMirror({ repoRoot: tmpRoot });
  assert.equal(repaired.ok, true);
  assert.deepEqual(repaired.copied, [CAP_DEST]);
  assert.equal(checkCoreMirror({ repoRoot: tmpRoot }).ok, true);
  assert.equal(readFileSync(destPath, 'utf8'), 'export const VERSION = 1;\n');
});
