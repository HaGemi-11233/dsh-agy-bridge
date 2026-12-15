import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  computeEvidenceRef,
  normalizeRelPath,
  createVerifiableHandoff,
  formatHandoffEnvelope,
  parseHandoffEnvelope,
  matchInvalidators,
  validateHandoffAgainstHead,
} from '../dsh-plugin/lib/verifiable-handoff.mjs';

let repoDir;
let nonGitDir;

function git(args, cwd = repoDir) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10000,
  }).trim();
}

before(() => {
  repoDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-verifiable-handoff-repo-'));
  nonGitDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-verifiable-handoff-nogit-'));

  git(['init'], repoDir);
  git(['config', 'user.email', 'test@example.com'], repoDir);
  git(['config', 'user.name', 'DSH Test'], repoDir);
  git(['config', 'commit.gpgsign', 'false'], repoDir);
  git(['config', 'core.autocrlf', 'false'], repoDir);

  mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  mkdirSync(path.join(repoDir, 'docs'), { recursive: true });
  mkdirSync(path.join(repoDir, 'dsh-plugin', 'lib'), { recursive: true });

  writeFileSync(path.join(repoDir, 'src', 'app.js'), 'export const app = 1;\n');
  writeFileSync(path.join(repoDir, 'src', 'util.js'), 'export const util = 1;\n');
  writeFileSync(path.join(repoDir, 'docs', 'readme.md'), '# readme\n');
  writeFileSync(path.join(repoDir, 'dsh-plugin', 'lib', 'run-store.mjs'), 'export const version = 1;\n');

  git(['add', '.'], repoDir);
  git(['commit', '-m', 'chore: initial commit'], repoDir);
});

after(() => {
  for (const dir of [repoDir, nonGitDir]) {
    if (!dir) continue;
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // Best-effort cleanup of temp directories.
    }
  }
});

test('scenario 1: clean HEAD matching baseCommit is valid and keeps all verified items', () => {
  const head = git(['rev-parse', 'HEAD'], repoDir);
  const handoff = createVerifiableHandoff({
    repoRoot: repoDir,
    runId: 'run-1',
    changedFiles: ['src/app.js'],
    verified: ['src/app.js', 'src/util.js'],
    pending: ['docs/readme.md'],
    invalidatedBy: ['dsh-plugin/lib'],
    summaryText: 'clean baseline handoff',
  });

  assert.equal(handoff.schemaVersion, 1);
  assert.equal(handoff.baseCommit, head);
  assert.match(handoff.evidenceRef, /^sha256:[0-9a-f]{64}$/);
  assert.ok(!Number.isNaN(Date.parse(handoff.createdAt)));

  const result = validateHandoffAgainstHead({ repoRoot: repoDir, handoff });
  assert.equal(result.ok, true);
  assert.equal(result.status, 'valid');
  assert.equal(result.reason, 'head_matches_base');
  assert.deepEqual(result.stillValid, ['src/app.js', 'src/util.js']);
  assert.deepEqual(result.invalidated, []);
  assert.deepEqual(result.matchedInvalidators, []);
  assert.deepEqual(result.driftedFiles, []);
  assert.deepEqual(result.dirtyFiles, []);
  assert.equal(result.currentHead, head);
});

test('scenario 2: unrelated new commit yields valid_with_drift and verified stays valid', () => {
  const baseHead = git(['rev-parse', 'HEAD'], repoDir);
  const handoff = createVerifiableHandoff({
    repoRoot: repoDir,
    runId: 'run-2',
    verified: ['src/app.js', 'src/util.js'],
    invalidatedBy: ['dsh-plugin/lib'],
  });

  writeFileSync(path.join(repoDir, 'docs', 'changelog.md'), '# changelog\n');
  git(['add', 'docs/changelog.md'], repoDir);
  git(['commit', '-m', 'docs: unrelated change'], repoDir);
  const newHead = git(['rev-parse', 'HEAD'], repoDir);

  const result = validateHandoffAgainstHead({ repoRoot: repoDir, handoff });
  assert.equal(result.ok, true);
  assert.equal(result.status, 'valid_with_drift');
  assert.equal(result.reason, 'unrelated_changes_only');
  assert.deepEqual(result.stillValid, ['src/app.js', 'src/util.js']);
  assert.deepEqual(result.invalidated, []);
  assert.deepEqual(result.matchedInvalidators, []);
  assert.deepEqual(result.driftedFiles, ['docs/changelog.md']);
  assert.deepEqual(result.dirtyFiles, []);
  assert.equal(result.currentHead, newHead);
  assert.notEqual(newHead, baseHead);
});

test('scenario 3: new commit hitting invalidatedBy directory prefix invalidates handoff', () => {
  assert.equal(git(['status', '--porcelain'], repoDir), '');
  const handoff = createVerifiableHandoff({
    repoRoot: repoDir,
    runId: 'run-3',
    verified: ['src/app.js', 'src/util.js'],
    invalidatedBy: ['dsh-plugin/lib'],
  });

  const touched = 'dsh-plugin/lib/run-store.mjs';
  writeFileSync(path.join(repoDir, touched), 'export const version = 2;\n');
  git(['add', touched], repoDir);
  git(['commit', '-m', 'feat: change run-store'], repoDir);

  const result = validateHandoffAgainstHead({ repoRoot: repoDir, handoff });
  assert.equal(result.ok, false);
  assert.equal(result.status, 'invalidated');
  assert.equal(result.reason, 'invalidated_by_changes');
  assert.deepEqual(result.stillValid, []);
  assert.deepEqual(result.invalidated, ['src/app.js', 'src/util.js']);
  assert.deepEqual(result.matchedInvalidators, [{ file: touched, rule: 'dsh-plugin/lib' }]);
  assert.deepEqual(result.driftedFiles, [touched]);
  assert.deepEqual(result.dirtyFiles, []);
  assert.equal(result.currentHead, git(['rev-parse', 'HEAD'], repoDir));
});

test('scenario 4: dirty working-tree file hitting invalidatedBy invalidates handoff', () => {
  assert.equal(git(['status', '--porcelain'], repoDir), '');
  const handoff = createVerifiableHandoff({
    repoRoot: repoDir,
    runId: 'run-4',
    verified: ['src/app.js'],
    invalidatedBy: ['dsh-plugin/lib'],
  });
  const dirtyFile = 'dsh-plugin/lib/dirty.mjs';
  writeFileSync(path.join(repoDir, dirtyFile), 'export const dirty = true;\n');

  try {
    const result = validateHandoffAgainstHead({ repoRoot: repoDir, handoff });
    assert.equal(result.ok, false);
    assert.equal(result.status, 'invalidated');
    assert.equal(result.reason, 'invalidated_by_changes');
    assert.deepEqual(result.stillValid, []);
    assert.deepEqual(result.invalidated, ['src/app.js']);
    assert.deepEqual(result.matchedInvalidators, [{ file: dirtyFile, rule: 'dsh-plugin/lib' }]);
    assert.deepEqual(result.driftedFiles, []);
    assert.deepEqual(result.dirtyFiles, [dirtyFile]);
  } finally {
    rmSync(path.join(repoDir, dirtyFile), { force: true });
  }
});

test('scenario 5: tampered evidenceData yields tampered status', () => {
  assert.equal(git(['status', '--porcelain'], repoDir), '');
  const evidenceData = {
    runId: 'run-5',
    passed: ['unit', 'lint'],
    checkedFiles: ['src/app.js'],
  };
  const handoff = createVerifiableHandoff({
    repoRoot: repoDir,
    runId: 'run-5',
    verified: ['src/app.js'],
    evidenceData,
  });
  assert.equal(handoff.evidenceRef, computeEvidenceRef(evidenceData));

  const tampered = validateHandoffAgainstHead({
    repoRoot: repoDir,
    handoff,
    evidenceData: { ...evidenceData, passed: ['unit'] },
  });
  assert.equal(tampered.ok, false);
  assert.equal(tampered.status, 'tampered');
  assert.equal(tampered.reason, 'evidence_hash_mismatch');
  assert.deepEqual(tampered.stillValid, []);
  assert.deepEqual(tampered.invalidated, ['src/app.js']);
  assert.deepEqual(tampered.matchedInvalidators, []);
  assert.equal(tampered.currentHead, git(['rev-parse', 'HEAD'], repoDir));

  const intact = validateHandoffAgainstHead({ repoRoot: repoDir, handoff, evidenceData });
  assert.equal(intact.ok, true);
  assert.equal(intact.status, 'valid');
  assert.deepEqual(intact.stillValid, ['src/app.js']);
});

test('scenario 6: envelope round-trip is lossless and non-git dir degrades gracefully', () => {
  const handoff = createVerifiableHandoff({
    repoRoot: repoDir,
    runId: 'run-6',
    changedFiles: ['src/app.js', './src\\util.js'],
    verified: ['src/app.js'],
    pending: ['tests'],
    invalidatedBy: ['dsh-plugin/lib/', 'docs/readme.md'],
    summaryText: 'handoff summary',
  });
  assert.deepEqual(handoff.changedFiles, ['src/app.js', 'src/util.js']);
  assert.deepEqual(handoff.invalidatedBy, ['dsh-plugin/lib', 'docs/readme.md']);

  const summary = 'Summary line 1\n- item a\n- item b';
  const envelope = formatHandoffEnvelope(handoff, summary);
  assert.ok(envelope.startsWith('<!-- bridge-handoff-meta:'));
  const parsed = parseHandoffEnvelope(envelope);
  assert.ok(parsed);
  assert.deepEqual(parsed.handoff, handoff);
  assert.equal(parsed.summaryText, summary);
  const overhead = envelope.length - summary.length;
  assert.ok(overhead < 1024, `envelope metadata overhead too large: ${overhead}`);

  const noSummaryEnvelope = formatHandoffEnvelope(handoff);
  const noSummaryParsed = parseHandoffEnvelope(noSummaryEnvelope);
  assert.deepEqual(noSummaryParsed.handoff, handoff);
  assert.equal(noSummaryParsed.summaryText, '');

  const nonGitHandoff = createVerifiableHandoff({
    repoRoot: nonGitDir,
    runId: 'run-nogit',
    changedFiles: ['src/app.js'],
    verified: ['src/app.js'],
  });
  assert.equal(nonGitHandoff.baseCommit, null);

  const result = validateHandoffAgainstHead({ repoRoot: nonGitDir, handoff: nonGitHandoff });
  assert.equal(result.ok, true);
  assert.equal(result.status, 'unverified_no_git');
  assert.equal(result.reason, 'no_git_baseline');
  assert.deepEqual(result.stillValid, ['src/app.js']);
  assert.deepEqual(result.invalidated, []);
  assert.deepEqual(result.matchedInvalidators, []);
  assert.equal(result.currentHead, null);
});

test('extra: canonical hashing, matcher, injected state and unreachable base commit', () => {
  assert.equal(normalizeRelPath('.\\a\\b\\'), 'a/b');
  assert.equal(normalizeRelPath('a/b/'), 'a/b');
  assert.equal(normalizeRelPath('/'), '/');

  assert.equal(
    computeEvidenceRef({ b: 2, a: { d: 4, c: 3 } }),
    computeEvidenceRef({ a: { c: 3, d: 4 }, b: 2 }),
  );
  assert.notEqual(computeEvidenceRef('plain'), computeEvidenceRef('other'));

  const matches = matchInvalidators(
    ['dsh-plugin/lib/run-store.mjs', 'dsh-plugin/library/other.mjs', 'src/app.js'],
    ['src/app.js', 'dsh-plugin/lib'],
  );
  assert.deepEqual(matches, [
    { file: 'dsh-plugin/lib/run-store.mjs', rule: 'dsh-plugin/lib' },
    { file: 'src/app.js', rule: 'src/app.js' },
  ]);
  assert.deepEqual(matches.matchedFiles, ['dsh-plugin/lib/run-store.mjs', 'src/app.js']);

  const injectedHandoff = createVerifiableHandoff({
    repoRoot: nonGitDir,
    runId: 'run-injected',
    baseCommit: 'base-sha',
    verified: ['src/app.js'],
    invalidatedBy: ['dsh-plugin/lib'],
  });
  assert.equal(injectedHandoff.baseCommit, 'base-sha');

  const injectedValid = validateHandoffAgainstHead({
    repoRoot: nonGitDir,
    handoff: injectedHandoff,
    currentHead: 'base-sha',
    driftedFiles: [],
    dirtyFiles: [],
  });
  assert.equal(injectedValid.ok, true);
  assert.equal(injectedValid.status, 'valid');

  const injectedDrift = validateHandoffAgainstHead({
    repoRoot: nonGitDir,
    handoff: injectedHandoff,
    currentHead: 'next-sha',
    driftedFiles: ['src/other.js'],
    dirtyFiles: [],
  });
  assert.equal(injectedDrift.ok, true);
  assert.equal(injectedDrift.status, 'valid_with_drift');
  assert.deepEqual(injectedDrift.stillValid, ['src/app.js']);
  assert.deepEqual(injectedDrift.driftedFiles, ['src/other.js']);

  const injectedDirtyDrift = validateHandoffAgainstHead({
    repoRoot: nonGitDir,
    handoff: injectedHandoff,
    currentHead: 'base-sha',
    driftedFiles: [],
    dirtyFiles: ['notes/unrelated.md'],
  });
  assert.equal(injectedDirtyDrift.status, 'valid_with_drift');
  assert.deepEqual(injectedDirtyDrift.dirtyFiles, ['notes/unrelated.md']);

  const unreachableHandoff = createVerifiableHandoff({
    repoRoot: repoDir,
    runId: 'run-unreachable',
    baseCommit: '0000000000000000000000000000000000000000',
    verified: ['src/app.js'],
  });
  const unreachable = validateHandoffAgainstHead({ repoRoot: repoDir, handoff: unreachableHandoff });
  assert.equal(unreachable.ok, false);
  assert.equal(unreachable.status, 'invalidated');
  assert.equal(unreachable.reason, 'base_commit_unreachable');
  assert.deepEqual(unreachable.stillValid, []);
  assert.deepEqual(unreachable.invalidated, ['src/app.js']);
  assert.deepEqual(unreachable.matchedInvalidators, []);
  assert.equal(unreachable.currentHead, git(['rev-parse', 'HEAD'], repoDir));
});
