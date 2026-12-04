/**
 * T17 代码新鲜度探测器回归（P-03）。
 *
 * 关键断言：入口 `index.js` 的改动必须被扫到 —— 本仓库入口不是 `index.mjs`，
 * 只扫 `lib/*.mjs` 会漏判，这正是原方案（照抄设计）最容易踩的坑。
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  MODULE_LOADED_AT_MS,
  checkPluginCodeFreshness,
} from '../dsh-plugin/lib/code-freshness.mjs';

const BASE_TIME = Date.parse('2026-12-04T00:00:00.000Z');

function makePluginFixture({ entry = 'index.js', libFiles = ['a.mjs'] } = {}) {
  const root = mkdtempSync(join(tmpdir(), 't20-fresh-'));
  if (entry) writeFileSync(join(root, entry), '// entry\n', 'utf8');
  mkdirSync(join(root, 'lib'), { recursive: true });
  for (const name of libFiles) writeFileSync(join(root, 'lib', name), '// lib\n', 'utf8');
  return root;
}

function setMtime(absPath, ms) {
  const seconds = ms / 1000;
  utimesSync(absPath, seconds, seconds);
}

test('t20-1 模块加载时刻是数值且接近现在（不是 HTTP 监听时刻）', () => {
  assert.equal(typeof MODULE_LOADED_AT_MS, 'number');
  assert.ok(Number.isFinite(MODULE_LOADED_AT_MS));
  assert.ok(MODULE_LOADED_AT_MS > Date.parse('2026-01-01T00:00:00Z'));
});

test('t20-2 文件都旧于加载时刻 → codeStale=false，无 hint', () => {
  const root = makePluginFixture();
  try {
    setMtime(join(root, 'index.js'), BASE_TIME);
    setMtime(join(root, 'lib', 'a.mjs'), BASE_TIME);
    const res = checkPluginCodeFreshness({ pluginRoot: root, loadedAtMs: BASE_TIME + 10_000 });
    assert.equal(res.codeStale, false);
    assert.equal(res.hint, '');
    assert.equal(res.scannedFiles, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('t20-3 lib 文件比加载时刻新 → codeStale=true，给出文件名与提示', () => {
  const root = makePluginFixture();
  try {
    setMtime(join(root, 'index.js'), BASE_TIME);
    setMtime(join(root, 'lib', 'a.mjs'), BASE_TIME + 30_000);
    const res = checkPluginCodeFreshness({ pluginRoot: root, loadedAtMs: BASE_TIME });
    assert.equal(res.codeStale, true);
    assert.equal(res.newestFile, 'lib/a.mjs');
    assert.equal(res.deltaMs, 30_000);
    assert.match(res.hint, /请重启 DSH Desktop/);
    assert.match(res.hint, /lib\/a\.mjs/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('t20-4 入口 index.js 的改动必须被扫到（本仓库入口不是 index.mjs）', () => {
  const root = makePluginFixture({ entry: 'index.js', libFiles: ['a.mjs'] });
  try {
    setMtime(join(root, 'lib', 'a.mjs'), BASE_TIME);
    setMtime(join(root, 'index.js'), BASE_TIME + 60_000);
    const res = checkPluginCodeFreshness({ pluginRoot: root, loadedAtMs: BASE_TIME });
    assert.equal(res.codeStale, true);
    assert.equal(res.newestFile, 'index.js', '只扫 lib/*.mjs 会漏掉入口文件改动');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('t20-5 容差内的时间戳抖动不误报（默认 500ms）', () => {
  const root = makePluginFixture();
  try {
    setMtime(join(root, 'index.js'), BASE_TIME);
    setMtime(join(root, 'lib', 'a.mjs'), BASE_TIME + 400);
    assert.equal(checkPluginCodeFreshness({ pluginRoot: root, loadedAtMs: BASE_TIME }).codeStale, false);

    setMtime(join(root, 'lib', 'a.mjs'), BASE_TIME + 900);
    assert.equal(checkPluginCodeFreshness({ pluginRoot: root, loadedAtMs: BASE_TIME }).codeStale, true);

    // 容差可注入
    assert.equal(
      checkPluginCodeFreshness({ pluginRoot: root, loadedAtMs: BASE_TIME, toleranceMs: 5000 }).codeStale,
      false,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('t20-6 缺参 / 空目录不抛错，返回可读 hint', () => {
  assert.match(checkPluginCodeFreshness({}).hint, /pluginRoot/);
  assert.match(checkPluginCodeFreshness({ pluginRoot: '/x', loadedAtMs: NaN }).hint, /loadedAtMs/);

  const empty = mkdtempSync(join(tmpdir(), 't20-empty-'));
  try {
    assert.match(checkPluginCodeFreshness({ pluginRoot: empty, loadedAtMs: BASE_TIME }).hint, /未在/);
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
});

test('t20-7 真实仓库扫描：能扫到 index.js 与 lib/*.mjs', () => {
  const repoPluginRoot = join(fileURLToPath(new URL('..', import.meta.url)), 'dsh-plugin');
  const res = checkPluginCodeFreshness({ pluginRoot: repoPluginRoot, loadedAtMs: BASE_TIME });
  assert.ok(res.scannedFiles > 10, `应扫到多个文件，实际 ${res.scannedFiles}`);
  assert.equal(res.codeStale, true, 'BASE_TIME 远早于文件 mtime，必然为脏');
  assert.match(res.newestFile, /^(index\.js|lib\/.+\.mjs)$/, `newestFile=${res.newestFile}`);
});
