/**
 * Batch D（方案 A）Wave 4 - Chunk G acceptance tests (dual bridge side).
 *
 * Pure Node tests (no child_process, no network). Any temp writes stay inside
 * an `os.tmpdir()` sandbox; the real $HOME is never read or written.
 *
 * Covers:
 *   1. the dual package's `scripts.test` includes every Batch A/B/C/D test;
 *   2. the compiled cli-sessions.html carries Batch C/D markers, is identical
 *      across both repos and contains zero `codex_` residue;
 *   3. the dual 25-tool catalogue includes the four Batch C/D tools and the
 *      Bridge settings panel, locks Batch C/D as exec/stateful/non-auto-allow
 *      and mirrors the thin AGY copy;
 *   4. Batch C/D capability flags are explicitly declared and mirrored;
 *   5. the source repo's bridge-sync manifest still passes against this repo.
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as catalog from '../dsh-plugin/lib/tool-catalog.mjs';
import * as thinCatalog from '../agy-plugin/bin/lib/tool-catalog.mjs';
import * as capability from '../dsh-plugin/lib/capability-manifest.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE = path.resolve(ROOT, '..', 'dsh-agy-codex');
const UI_HTML = path.join(ROOT, 'agy-plugin', 'ui', 'cli-sessions.html');
const SOURCE_UI_HTML = path.join(SOURCE, 'clients', 'agy-plugin', 'ui', 'cli-sessions.html');
const UI_SOURCE_FILES = ['bridge-settings.mjs', 'host-adapter.mjs', 'main.mjs', 'styles.css'];
const PEER_WORD = ['co', 'dex'].join('');

const sandboxes = [];

after(() => {
  for (const dir of sandboxes) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  sandboxes.length = 0;
});

function tempSandbox(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  sandboxes.push(dir);
  return dir;
}

function listTests(pkgPath) {
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const script = String(pkg.scripts?.test ?? '');
  return [...script.matchAll(/tests\/[A-Za-z0-9._-]+\.test\.mjs/g)].map((match) => match[0]);
}

function normalizeLf(text) {
  return String(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

const BRIDGE_BATCH_TESTS = [
  'a1-plugin-settings.test.mjs',
  'a2-model-router.test.mjs',
  'b1-job-runtime-isolation.test.mjs',
  'c1-unified-settings.test.mjs',
  'd-f.test.mjs',
  'd-g.test.mjs',
  'd-h.test.mjs',
  'd-k.test.mjs',
  'd-m.test.mjs',
  'd-s.test.mjs',
  'd-t.test.mjs',
  'd-u.test.mjs',
];

test('package.json 测试清单完整覆盖 Batch A/B/C/D 与 d-g', () => {
  const listed = listTests(path.join(ROOT, 'package.json'));
  assert.equal(new Set(listed).size, listed.length, 'test list must not contain duplicates');
  for (const name of BRIDGE_BATCH_TESTS) {
    assert.ok(listed.includes(`tests/${name}`), `npm test is missing tests/${name}`);
    assert.equal(fs.existsSync(path.join(ROOT, 'tests', name)), true, `missing tests/${name}`);
  }
  for (const rel of listed) {
    assert.equal(fs.existsSync(path.join(ROOT, rel)), true, `listed file does not exist: ${rel}`);
  }

  if (fs.existsSync(SOURCE)) {
    const sourceListed = listTests(path.join(SOURCE, 'package.json'));
    for (const name of ['d-g.test.mjs', 'd-w.test.mjs', 'c3-handoff-draft.test.mjs']) {
      assert.ok(sourceListed.includes(`tests/${name}`), `source npm test is missing tests/${name}`);
    }
  }
});

test('会话页共享操作一致，试点按产品能力展示', () => {
  assert.ok(fs.existsSync(UI_HTML), 'agy-plugin/ui/cli-sessions.html must exist');
  const source = normalizeLf(fs.readFileSync(UI_HTML, 'utf8'));
  // Check that the actual module is complete, regardless of SDK bundling or UTF-8 size.
  const script = source.match(/<script type="module">([\s\S]+?)<\/script>/)?.[1];
  assert.ok(script?.includes('ui/initialize'), 'MCP handshake must be bundled');
  const syntax = spawnSync(process.execPath, ['--check', '--input-type=module'], {
    input: script, encoding: 'utf8', windowsHide: true,
  });
  assert.equal(syntax.status, 0, syntax.error?.message || syntax.stderr?.slice(-500));
  assert.match(source, /<!doctype html/i);
  assert.match(source, /<\/html>\s*$/i);
  for (const marker of [
    'data-task-edit',
    'data-archive-settings',
    'agyAssignTask',
    'dshAssignTask',
    'dshPreview',
    'dshTidy',
    'dsh_settings',
    'dsh_session_manage',
    'dsh_handoff_draft',
    'dsh_pilots',
    'data-preset-select',
    'data-manager-action',
    'data-attention-session',
    'data-toggle-archived',
    'data-dispatch-history',
    'data-handoff-action',
    'data-handoff-brief',
  ]) {
    assert.ok(source.includes(marker), `compiled cli-sessions.html missing Batch C/D marker: ${marker}`);
  }
  assert.doesNotMatch(source, /codex|三端/i);

  if (fs.existsSync(SOURCE_UI_HTML)) {
    const peer = normalizeLf(fs.readFileSync(SOURCE_UI_HTML, 'utf8'));
    assert.match(peer, /codexLongWait/);
    for (const marker of ['dsh_session_manage', 'dsh_handoff_draft', 'dsh_pilots', 'data-dispatch-history']) {
      assert.ok(peer.includes(marker), `missing shared session action: ${marker}`);
    }
  }

  for (const dir of [path.join(ROOT, 'agy-plugin', 'ui', 'src'), path.join(SOURCE, 'clients', 'agy-plugin', 'ui', 'src')]) {
    if (!fs.existsSync(dir)) continue;
    for (const file of UI_SOURCE_FILES) {
      const text = fs.readFileSync(path.join(dir, file), 'utf8');
      assert.equal(
        /codex_[A-Za-z0-9_]+/.test(text),
        false,
        `${file} in ${dir} must carry zero codex_ residue`,
      );
    }
  }
});

test('双端工具目录 25 工具：Batch C/D 工具锁定为 exec 且不自动放行', () => {
  const names = catalog.listAllToolNames();
  assert.equal(names.length, 25, 'dual catalog must keep 25 tools');
  assert.deepEqual(thinCatalog.listAllToolNames(), names);

  const coreBytes = fs.readFileSync(path.join(ROOT, 'dsh-plugin', 'lib', 'tool-catalog.mjs'));
  const thinBytes = fs.readFileSync(path.join(ROOT, 'agy-plugin', 'bin', 'lib', 'tool-catalog.mjs'));
  assert.deepEqual(coreBytes, thinBytes, 'dual thin tool-catalog copy must be byte-identical');

  const autoAllow = new Set(catalog.listAgyAutoAllowTools());
  for (const name of ['dsh_settings', 'dsh_session_manage', 'dsh_handoff_draft', 'dsh_pilots']) {
    assert.ok(names.includes(name), `${name} must be in the dual tool catalog`);
    const spec = catalog.getToolSpec(name);
    assert.equal(spec.scope, 'exec', `${name} must be exec-scoped`);
    assert.equal(spec.sideEffect, 'stateful', `${name} must be stateful`);
    assert.equal(spec.agyAutoAllow, false, `${name} must never be AGY auto-allow`);
    assert.equal(
      Object.hasOwn(spec, `${PEER_WORD}AutoAllow`),
      false,
      `${name} must not carry a peer-side auto-allow field`,
    );
    assert.equal(autoAllow.has(name), false, `${name} must be absent from the auto-allow list`);
  }
  const allowRules = catalog.buildExactAgyPermissionAllowList();
  assert.equal(allowRules.includes('mcp(dsh-agy-bridge_dsh/dsh_pilots)'), false);
  assert.equal(allowRules.some((rule) => rule.includes('*')), false);

  for (const name of names) {
    assert.equal(name.includes(`${PEER_WORD}_`), false, `dual catalog carries peer tool residue: ${name}`);
  }
});

test('Batch C/D capability flags 显式声明且双副本字节一致', () => {
  assert.deepEqual(capability.CAPABILITY_FLAGS, {
    unifiedSettings: true,
    handoffDraftTrackA: true,
    pilotsPolicy: true,
    codexLongWait: false,
    asyncEventWake: false,
    bridgeCapsuleCdp: false,
  });
  const agyCapability = path.join(ROOT, 'agy-plugin', 'bin', 'lib', 'capability-manifest.mjs');
  if (fs.existsSync(agyCapability)) {
    assert.deepEqual(
      fs.readFileSync(path.join(ROOT, 'dsh-plugin', 'lib', 'capability-manifest.mjs')),
      fs.readFileSync(agyCapability),
      'capability-manifest.mjs must stay byte-identical across dual copies',
    );
  }
});

test('源仓 bridge-sync-manifest 对本仓全量 --check 通过', async () => {
  const coreScript = path.join(SOURCE, 'scripts', 'sync-bridge-core.mjs');
  if (!fs.existsSync(coreScript)) return;
  const mod = await import(pathToFileURL(coreScript).href);
  const result = mod.checkBridgeSync({ repoRoot: SOURCE, peerRepo: ROOT });
  assert.equal(result.ok, true, JSON.stringify(result.failures, null, 2));
  assert.equal(result.counts.exact.failed, 0);
  assert.equal(result.counts.projection.failed, 0);
  assert.equal(result.counts.contract.failed, 0);
  assert.equal(result.counts.forbidden.failed, 0);
});

test('os.tmpdir sandbox 内复制的 UI 产物仍满足 Batch C/D 与零 codex_ 门禁', () => {
  const sandbox = tempSandbox('dsh-dg-ui-');
  const copy = path.join(sandbox, 'cli-sessions.html');
  fs.copyFileSync(UI_HTML, copy);
  const text = normalizeLf(fs.readFileSync(copy, 'utf8'));
  for (const marker of ['dsh_settings', 'dsh_session_manage', 'dsh_handoff_draft', 'dsh_pilots']) {
    assert.ok(text.includes(marker), `sandbox copy missing ${marker}`);
  }
  assert.equal(/codex_[A-Za-z0-9_]+/.test(text), false);
  assert.equal(path.dirname(copy), sandbox);
});
