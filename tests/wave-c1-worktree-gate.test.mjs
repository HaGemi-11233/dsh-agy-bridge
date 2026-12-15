import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  BridgeCommitGate,
  WorktreeManager,
  getHeadCommit,
  isGitRepository,
  isPathInOwnedScope,
  normalizeRepoRelPath,
  shouldUseWorktree,
} from '../dsh-plugin/lib/worktree-gate.mjs';

// Wave C1 Chunk 2：并发 Writer 自动 worktree + Bridge Commit Gate 集成测试。
// 在临时目录创建真实 git 仓库（node:child_process + git），每个用例后清理。

function makeTempDir(t, prefix = 'dsh-c1-worktree-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      /* best effort */
    }
  });
  return dir;
}

function git(repoRoot, args) {
  const res = spawnSync('git', args, {
    cwd: repoRoot,
    windowsHide: true,
    timeout: 15000,
    encoding: 'utf8',
  });
  assert.equal(
    res.status,
    0,
    `git ${args.join(' ')} failed: ${res.stderr || res.error?.message || 'unknown error'}`,
  );
  return String(res.stdout || '').trim();
}

function writeRepoFile(repoRoot, rel, content) {
  const abs = path.join(repoRoot, ...rel.split('/'));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
  return abs;
}

function initRepo(t, files = {}) {
  const repoRoot = makeTempDir(t, 'dsh-c1-repo-');
  git(repoRoot, ['init', '-q']);
  git(repoRoot, ['config', 'user.email', 'c1-test@example.com']);
  git(repoRoot, ['config', 'user.name', 'C1 Test']);
  git(repoRoot, ['config', 'commit.gpgsign', 'false']);
  git(repoRoot, ['config', 'core.autocrlf', 'false']);
  for (const [rel, content] of Object.entries(files)) {
    writeRepoFile(repoRoot, rel, content);
  }
  git(repoRoot, ['add', '-A']);
  git(repoRoot, ['commit', '-q', '-m', 'init', '--no-gpg-sign']);
  return { repoRoot, baseCommit: getHeadCommit(repoRoot) };
}

function writeWorktreeFile(wt, rel, content) {
  return writeRepoFile(wt.worktreePath, rel, content);
}

test('C1/1 shouldUseWorktree 判定与路径范围工具', () => {
  assert.equal(shouldUseWorktree([]), false);
  assert.equal(
    shouldUseWorktree([{ chunkId: 'c1', mode: 'write', ownedFiles: ['a.txt'] }]),
    false,
    'single writer should stay serial',
  );
  assert.equal(
    shouldUseWorktree([
      { chunkId: 'c1', mode: 'write', ownedFiles: ['a.txt'] },
      { chunkId: 'c2', mode: 'write', ownedFiles: ['b.txt'] },
    ]),
    true,
    'two writers should use worktrees',
  );
  assert.equal(
    shouldUseWorktree([{ chunkId: 'c1', mode: 'write', ownedFiles: ['a.txt'], highRisk: true }]),
    true,
    'highRisk writer should use worktree',
  );
  assert.equal(
    shouldUseWorktree([
      { chunkId: 'c1', mode: 'write' },
      { chunkId: 'c2', ownedFiles: ['b.txt'] },
    ]),
    true,
    'mode=write without ownedFiles still counts as writer',
  );
  assert.equal(
    shouldUseWorktree([
      { chunkId: 'r1', mode: 'read', ownedFiles: [] },
      { chunkId: 'r2', mode: 'read', ownedFiles: ['x.txt'] },
    ]),
    false,
  );

  assert.equal(normalizeRepoRelPath('.\\src\\lib\\a.mjs'), 'src/lib/a.mjs');
  assert.equal(isPathInOwnedScope('src/a.txt', ['src/a.txt']), true);
  assert.equal(isPathInOwnedScope('src/lib/a.mjs', ['src/lib']), true);
  assert.equal(isPathInOwnedScope('src/lib/a.mjs', ['src/lib/']), true);
  assert.equal(isPathInOwnedScope('src/library/a.mjs', ['src/lib']), false);
  assert.equal(isPathInOwnedScope('.dsh-context/x.json', ['.dsh-context']), false);
  assert.equal(isPathInOwnedScope('.dsh-ops/plan.md', ['.dsh-ops']), false);
  assert.equal(isPathInOwnedScope('.bridge-worktrees/x/a.txt', ['.bridge-worktrees']), false);
});

test('C1/2 双 writer 独立 worktree + commitWave 原子合并 + worktree 清理', async (t) => {
  const { repoRoot, baseCommit } = initRepo(t, { 'README.md': 'base\n' });
  const chunks = [
    { chunkId: 'c1', mode: 'write', ownedFiles: ['src/a.txt'] },
    { chunkId: 'c2', mode: 'write', ownedFiles: ['src/b.txt'] },
  ];
  const wm = new WorktreeManager();
  const prepared = wm.prepareWaveWorktrees({ repoRoot, runId: 'run_wave_ok', chunks });
  assert.equal(prepared.ok, true);
  assert.equal(prepared.mode, 'worktree');
  assert.equal(prepared.fallbackToPhase1, false);
  assert.equal(prepared.baseCommit, baseCommit);
  assert.equal(prepared.worktrees.length, 2);

  const [wtA, wtB] = prepared.worktrees;
  assert.equal(wtA.chunkId, 'c1');
  assert.equal(wtB.chunkId, 'c2');
  assert.notEqual(wtA.worktreePath, wtB.worktreePath);
  const runRoot = path.join(repoRoot, '.bridge-worktrees', 'run_wave_ok');
  for (const wt of prepared.worktrees) {
    assert.equal(fs.existsSync(wt.worktreePath), true, `worktree missing: ${wt.worktreePath}`);
    assert.equal(wt.baseCommit, baseCommit);
    assert.ok(wt.worktreePath.startsWith(runRoot));
  }

  writeWorktreeFile(wtA, 'src/a.txt', 'from chunk 1');
  writeWorktreeFile(wtB, 'src/b.txt', 'from chunk 2');

  const gate = new BridgeCommitGate();
  let verifySaw = null;
  const merged = await gate.commitWave({
    repoRoot,
    baseCommit,
    candidates: prepared.worktrees,
    worktreeManager: wm,
    runId: 'run_wave_ok',
    verifyFn: async ({ repoRoot: mergedRoot, changedFiles }) => {
      verifySaw = {
        files: changedFiles.map((f) => f.path).sort(),
        a: fs.readFileSync(path.join(mergedRoot, 'src', 'a.txt'), 'utf8'),
        b: fs.readFileSync(path.join(mergedRoot, 'src', 'b.txt'), 'utf8'),
      };
      return { ok: true };
    },
  });
  assert.equal(merged.ok, true, JSON.stringify(merged));
  assert.deepEqual([...merged.appliedChunks].sort(), ['c1', 'c2']);
  assert.deepEqual(
    merged.changedFiles.map((f) => f.path).sort(),
    ['src/a.txt', 'src/b.txt'],
  );
  assert.deepEqual(verifySaw.files, ['src/a.txt', 'src/b.txt']);
  assert.equal(verifySaw.a, 'from chunk 1');
  assert.equal(verifySaw.b, 'from chunk 2');
  assert.equal(fs.readFileSync(path.join(repoRoot, 'src', 'a.txt'), 'utf8'), 'from chunk 1');
  assert.equal(fs.readFileSync(path.join(repoRoot, 'src', 'b.txt'), 'utf8'), 'from chunk 2');

  for (const wt of prepared.worktrees) {
    assert.equal(fs.existsSync(wt.worktreePath), false, `worktree not cleaned: ${wt.worktreePath}`);
  }
  assert.equal(fs.existsSync(runRoot), false, 'run worktree dir must be removed');
});

test('C1/3 越界修改拒绝 OUT_OF_OWNED_SCOPE，主仓零污染', async (t) => {
  const { repoRoot, baseCommit } = initRepo(t, { 'owned.txt': 'base owned' });
  const chunks = [
    { chunkId: 'c1', mode: 'write', ownedFiles: ['owned.txt'], highRisk: true },
  ];
  const wm = new WorktreeManager();
  const prepared = wm.prepareWaveWorktrees({ repoRoot, runId: 'run_scope_bad', chunks });
  assert.equal(prepared.mode, 'worktree');
  const wt = prepared.worktrees[0];
  writeWorktreeFile(wt, 'owned.txt', 'changed owned');
  writeWorktreeFile(wt, 'outside.txt', 'out of scope');

  const gate = new BridgeCommitGate();
  const direct = gate.evaluateCandidate({
    repoRoot,
    worktreePath: wt.worktreePath,
    baseCommit,
    chunkId: 'c1',
    ownedFiles: ['owned.txt'],
  });
  assert.equal(direct.ok, false);
  assert.equal(direct.code, 'OUT_OF_OWNED_SCOPE');
  assert.ok(
    direct.violations.some((v) => v.path === 'outside.txt'),
    'outside.txt must be reported as scope violation',
  );

  const merged = await gate.commitWave({
    repoRoot,
    baseCommit,
    candidates: [{ chunkId: 'c1', worktreePath: wt.worktreePath, ownedFiles: ['owned.txt'] }],
    worktreeManager: wm,
    runId: 'run_scope_bad',
  });
  assert.equal(merged.ok, false);
  assert.equal(merged.code, 'OUT_OF_OWNED_SCOPE');
  assert.equal(fs.readFileSync(path.join(repoRoot, 'owned.txt'), 'utf8'), 'base owned');
  assert.equal(fs.existsSync(path.join(repoRoot, 'outside.txt')), false);
  assert.equal(fs.existsSync(wt.worktreePath), false, 'rejected worktree should be cleaned');
});

test('C1/4 双 writer 修改同文件拒绝 CROSS_CHUNK_CONFLICT，主仓零污染', async (t) => {
  const { repoRoot, baseCommit } = initRepo(t, { 'shared.txt': 'base shared' });
  const chunks = [
    { chunkId: 'c1', mode: 'write', ownedFiles: ['shared.txt'] },
    { chunkId: 'c2', mode: 'write', ownedFiles: ['shared.txt'] },
  ];
  const wm = new WorktreeManager();
  const prepared = wm.prepareWaveWorktrees({ repoRoot, runId: 'run_cross', chunks });
  assert.equal(prepared.mode, 'worktree');
  writeWorktreeFile(prepared.worktrees[0], 'shared.txt', 'c1 version');
  writeWorktreeFile(prepared.worktrees[1], 'shared.txt', 'c2 version');

  const gate = new BridgeCommitGate();
  const merged = await gate.commitWave({
    repoRoot,
    baseCommit,
    candidates: prepared.worktrees,
  });
  assert.equal(merged.ok, false);
  assert.equal(merged.code, 'CROSS_CHUNK_CONFLICT');
  assert.ok(
    merged.conflicts.some(
      (c) => c.path === 'shared.txt' && c.chunkIds.includes('c1') && c.chunkIds.includes('c2'),
    ),
    'cross-chunk conflict must report shared path owners',
  );
  assert.equal(fs.readFileSync(path.join(repoRoot, 'shared.txt'), 'utf8'), 'base shared');
  wm.cleanupRunWorktrees({ repoRoot, runId: 'run_cross' });
});

test('C1/5 verifyFn 失败完整回滚主仓（修改/删除/新增）', async (t) => {
  const { repoRoot, baseCommit } = initRepo(t, {
    'modify.txt': 'orig modify',
    'delete.txt': 'orig delete',
    'keep.txt': 'keep',
  });
  const chunks = [
    {
      chunkId: 'c1',
      mode: 'write',
      ownedFiles: ['modify.txt', 'delete.txt', 'newfile.txt'],
      highRisk: true,
    },
  ];
  const wm = new WorktreeManager();
  const prepared = wm.prepareWaveWorktrees({ repoRoot, runId: 'run_verify_fail', chunks });
  assert.equal(prepared.mode, 'worktree');
  const wt = prepared.worktrees[0];
  writeWorktreeFile(wt, 'modify.txt', 'changed modify');
  fs.rmSync(path.join(wt.worktreePath, 'delete.txt'));
  writeWorktreeFile(wt, 'newfile.txt', 'new content');

  const gate = new BridgeCommitGate();
  const merged = await gate.commitWave({
    repoRoot,
    baseCommit,
    candidates: prepared.worktrees,
    verifyFn: async ({ repoRoot: mergedRoot }) => {
      assert.equal(fs.readFileSync(path.join(mergedRoot, 'modify.txt'), 'utf8'), 'changed modify');
      assert.equal(fs.existsSync(path.join(mergedRoot, 'delete.txt')), false);
      assert.equal(fs.readFileSync(path.join(mergedRoot, 'newfile.txt'), 'utf8'), 'new content');
      return { ok: false, error: 'verify failed intentionally' };
    },
  });
  assert.equal(merged.ok, false);
  assert.equal(merged.code, 'POST_MERGE_VERIFY_FAILED');
  assert.equal(merged.error, 'verify failed intentionally');
  assert.equal(fs.readFileSync(path.join(repoRoot, 'modify.txt'), 'utf8'), 'orig modify');
  assert.equal(fs.readFileSync(path.join(repoRoot, 'delete.txt'), 'utf8'), 'orig delete');
  assert.equal(fs.existsSync(path.join(repoRoot, 'newfile.txt')), false);
  assert.equal(fs.readFileSync(path.join(repoRoot, 'keep.txt'), 'utf8'), 'keep');
});

test('C1/6 worktree 创建失败/非 git 目录自动降级 serial_fallback 且不抛异常', (t) => {
  const { repoRoot } = initRepo(t, { 'README.md': 'base' });
  const chunks = [
    { chunkId: 'c1', mode: 'write', ownedFiles: ['a.txt'] },
    { chunkId: 'c2', mode: 'write', ownedFiles: ['b.txt'] },
  ];
  let addCalls = 0;
  const failingRunner = (args) => {
    if (args[0] === 'worktree' && args[1] === 'add') {
      addCalls += 1;
      return { status: 1, stdout: '', stderr: 'fatal: simulated Windows file lock' };
    }
    return { status: 0, stdout: '', stderr: '' };
  };
  const failingManager = new WorktreeManager({ gitRunner: failingRunner });
  let fallbackRes;
  assert.doesNotThrow(() => {
    fallbackRes = failingManager.prepareWaveWorktrees({
      repoRoot,
      runId: 'run_lock_fail',
      chunks,
    });
  });
  assert.equal(fallbackRes.ok, true);
  assert.equal(fallbackRes.mode, 'serial_fallback');
  assert.equal(fallbackRes.fallbackToPhase1, true);
  assert.equal(fallbackRes.reason, 'worktree_create_failed');
  assert.match(fallbackRes.error, /simulated Windows file lock/);
  assert.deepEqual(fallbackRes.worktrees, []);
  assert.ok(addCalls >= 1);
  assert.equal(
    fs.existsSync(path.join(repoRoot, '.bridge-worktrees', 'run_lock_fail')),
    false,
    'failed run dir must be cleaned up',
  );

  const nonGit = makeTempDir(t, 'dsh-c1-notgit-');
  const plainManager = new WorktreeManager();
  let nonGitRes;
  assert.doesNotThrow(() => {
    nonGitRes = plainManager.prepareWaveWorktrees({
      repoRoot: nonGit,
      runId: 'run_not_git',
      chunks,
    });
  });
  assert.equal(isGitRepository(repoRoot), true);
  assert.equal(isGitRepository(nonGit), false);
  assert.equal(nonGitRes.ok, true);
  assert.equal(nonGitRes.mode, 'serial_fallback');
  assert.equal(nonGitRes.fallbackToPhase1, true);
  assert.equal(nonGitRes.reason, 'not_git_repository');
  assert.equal(nonGitRes.baseCommit, null);
  assert.deepEqual(nonGitRes.worktrees, []);
  assert.equal(fs.existsSync(path.join(nonGit, '.bridge-worktrees')), false);
});
