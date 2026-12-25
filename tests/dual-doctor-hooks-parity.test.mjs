/**
 * dual-doctor-hooks-and-readonly parity tests.
 *
 * Pure node:test + node:assert/strict, no child_process, all filesystem use is
 * confined to throwaway mkdtemp directories; the real $HOME is never touched.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { checkPluginCodeFreshness, computePluginBuildId } from '../dsh-plugin/lib/code-freshness.mjs';
import { probeBuiltinFastShell, probeProductionBridgeLive } from '../scripts/doctor.mjs';
import { isBridgeConfigOnline } from '../agy-plugin/bin/read-guard.mjs';
import { BridgeStore } from '../dsh-plugin/lib/bridge-store.mjs';
import { startBridgeServer } from '../dsh-plugin/lib/bridge-server.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BASE_TIME = Date.parse('2026-12-05T00:00:00.000Z');

function fileMtime(absPath, ms) {
  const seconds = ms / 1000;
  utimesSync(absPath, seconds, seconds);
}

async function readJsonResponse(response) {
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: response.status, json, text };
}

/* ------------------------------------------------------------------ *
 * 1. code-freshness buildId / stale
 * ------------------------------------------------------------------ */

test('code-freshness: buildId 确定性、内容敏感，stale/codeStale 随 mtime 计算', () => {
  const root = mkdtempSync(join(tmpdir(), 'dual-parity-fresh-'));
  try {
    writeFileSync(join(root, 'index.js'), '// entry\n', 'utf8');
    mkdirSync(join(root, 'lib', 'nested'), { recursive: true });
    writeFileSync(join(root, 'lib', 'a.mjs'), 'export const a = 1;\n', 'utf8');
    writeFileSync(join(root, 'lib', 'nested', 'b.mjs'), 'export const b = 2;\n', 'utf8');
    fileMtime(join(root, 'index.js'), BASE_TIME);
    fileMtime(join(root, 'lib', 'a.mjs'), BASE_TIME);
    fileMtime(join(root, 'lib', 'nested', 'b.mjs'), BASE_TIME);

    const buildId = computePluginBuildId(root);
    assert.match(buildId, /^[0-9a-f]{16}$/, 'buildId must be 16 hex chars');
    assert.equal(computePluginBuildId(root), buildId, 'buildId must be deterministic');

    const fresh = checkPluginCodeFreshness({ pluginRoot: root, loadedAtMs: BASE_TIME + 10_000 });
    assert.equal(fresh.buildId, buildId);
    assert.equal(fresh.stale, false);
    assert.equal(fresh.codeStale, false);
    assert.equal(fresh.scannedFiles, 3, 'entry + lib/** files must all be scanned');
    assert.equal(fresh.hint, '');

    // Content change changes the buildId even before mtime is bumped.
    writeFileSync(join(root, 'lib', 'nested', 'b.mjs'), 'export const b = 3;\n', 'utf8');
    const changedBuildId = computePluginBuildId(root);
    assert.notEqual(changedBuildId, buildId, 'buildId must change with file content');
    fileMtime(join(root, 'index.js'), BASE_TIME);
    fileMtime(join(root, 'lib', 'a.mjs'), BASE_TIME);
    fileMtime(join(root, 'lib', 'nested', 'b.mjs'), BASE_TIME + 30_000);

    const stale = checkPluginCodeFreshness({ pluginRoot: root, loadedAtMs: BASE_TIME });
    assert.equal(stale.buildId, changedBuildId);
    assert.equal(stale.stale, true);
    assert.equal(stale.codeStale, true);
    assert.equal(stale.newestFile, 'lib/nested/b.mjs');
    assert.match(stale.hint, /请重启 DSH Desktop/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  const missing = checkPluginCodeFreshness({});
  assert.equal(missing.stale, false);
  assert.equal(missing.buildId, '');
  assert.match(missing.hint, /pluginRoot/);
});

/* ------------------------------------------------------------------ *
 * 2. doctor built-in fast shell probe
 * ------------------------------------------------------------------ */

test('doctor: 内置 fast 薄壳探针检测 vendor/agy-fast、fast-mcp-entry 与配置指向', () => {
  const base = mkdtempSync(join(tmpdir(), 'dual-parity-fast-'));
  try {
    const agyRoot = join(base, 'agy-plugin');
    mkdirSync(join(agyRoot, 'bin', 'lib'), { recursive: true });
    mkdirSync(join(agyRoot, 'bin', 'vendor', 'agy-fast'), { recursive: true });
    writeFileSync(join(agyRoot, 'bin', 'fast-mcp-entry.mjs'), '// fast mcp entry\n', 'utf8');
    writeFileSync(join(agyRoot, 'bin', 'fast-session-start.mjs'), '// fast session start\n', 'utf8');
    writeFileSync(join(agyRoot, 'bin', 'lib', 'external-agy-fast.mjs'), 'export const BUILTIN_AGY_FAST_VERSION = "0.3.4";\n', 'utf8');
    writeFileSync(join(agyRoot, 'bin', 'vendor', 'agy-fast', 'mcp-server.mjs'), '// vendor mcp\n', 'utf8');
    writeFileSync(join(agyRoot, 'bin', 'vendor', 'agy-fast', 'session-start.mjs'), '// vendor start\n', 'utf8');
    writeFileSync(join(agyRoot, 'bin', 'vendor', 'agy-fast', 'LICENSE'), 'MIT\n', 'utf8');
    writeFileSync(
      join(agyRoot, 'mcp_config.json'),
      JSON.stringify({
        mcpServers: {
          fast: {
            command: 'node',
            args: ['${PLUGIN_ROOT}/bin/fast-mcp-entry.mjs'],
          },
        },
      }),
      'utf8',
    );
    writeFileSync(
      join(agyRoot, 'hooks.json'),
      JSON.stringify({
        'dsh-agy-bridge-fast-session-start': {
          SessionStart: [
            { type: 'command', command: 'node ./bin/fast-session-start.mjs', timeout: 5 },
          ],
        },
      }),
      'utf8',
    );

    const ok = probeBuiltinFastShell({ agyPluginDir: agyRoot });
    assert.equal(ok.ok, true, `expected healthy fast shell, got: ${ok.detail}`);
    assert.equal(ok.status, 'ok');
    assert.equal(ok.problems.length, 0);

    // Removing a vendor artifact must make the probe fail with the exact path.
    unlinkSync(join(agyRoot, 'bin', 'vendor', 'agy-fast', 'mcp-server.mjs'));
    const broken = probeBuiltinFastShell({ agyPluginDir: agyRoot });
    assert.equal(broken.ok, false);
    assert.equal(broken.status, 'fail');
    assert.ok(
      broken.problems.some((problem) => problem.includes('vendor/agy-fast/mcp-server.mjs')),
      `missing vendor file must be reported: ${broken.problems.join('; ')}`,
    );

    const missingRoot = probeBuiltinFastShell({ agyPluginDir: join(base, 'does-not-exist') });
    assert.equal(missingRoot.ok, false);
    assert.ok(missingRoot.problems.length >= 5, 'missing directory must report every required file');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ *
 * 3. hooks.json narrowed matcher and zero codex_* references
 * ------------------------------------------------------------------ */

test('hooks.json: PostToolUse matcher 窄化为 dsh_wait|dsh_create_session 且零 codex 引用', () => {
  const hooksText = readFileSync(join(REPO_ROOT, 'agy-plugin', 'hooks.json'), 'utf8');
  assert.equal(/codex/i.test(hooksText), false, 'hooks.json must not contain any codex reference');
  const hooks = JSON.parse(hooksText);

  const entries = [];
  for (const group of Object.values(hooks)) {
    if (!group || typeof group !== 'object' || !Array.isArray(group.PostToolUse)) continue;
    for (const entry of group.PostToolUse) entries.push(entry);
  }
  const waitEntry = entries.find((entry) =>
    Array.isArray(entry?.hooks) &&
    entry.hooks.some(
      (hook) => hook && typeof hook.command === 'string' && hook.command.includes('hook-post-tool-use.mjs'),
    ),
  );
  assert.ok(waitEntry, 'PostToolUse entry for hook-post-tool-use.mjs must exist');
  const matcher = new RegExp(waitEntry.matcher);

  for (const hit of [
    'call_mcp_tool',
    'dsh_wait',
    'dsh_create_session',
    'mcp_dsh-agy-bridge_dsh_dsh_wait',
    'mcp_dsh-bridge_dsh_dsh_create_session',
    'mcp__dsh-agy-bridge_dsh__dsh_wait',
    'mcp_dsh_dsh_wait',
  ]) {
    assert.equal(matcher.test(hit), true, `narrowed matcher must match ${hit}`);
  }
  for (const miss of [
    'dsh_send_message',
    'dsh_exec',
    'read_file',
    'mcp_other_dsh_wait',
    'call_mcp_tool_extra',
  ]) {
    assert.equal(matcher.test(miss), false, `narrowed matcher must reject ${miss}`);
  }
});

/* ------------------------------------------------------------------ *
 * 4. read-guard dual discovery files
 * ------------------------------------------------------------------ */

test('read-guard: isBridgeConfigOnline 兼容 dsh-agy-bridge.json 与 dsh-agy-client.json', () => {
  const base = mkdtempSync(join(tmpdir(), 'dual-parity-guard-'));
  try {
    const home = join(base, 'dsh-home');
    mkdirSync(home, { recursive: true });
    const seen = [];
    const deps = {
      readBridgeConfigSync(filePath) {
        seen.push(resolve(filePath));
        const normalized = resolve(filePath);
        const root = resolve(home);
        const inside = process.platform === 'win32'
          ? normalized.toLowerCase().startsWith(root.toLowerCase())
          : normalized.startsWith(root);
        if (!inside) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        return readFileSync(filePath);
      },
    };
    const env = { DSH_BRIDGE_DSH_HOME: home };

    // No discovery file yet.
    assert.equal(isBridgeConfigOnline(env, deps), false);

    // Client-style discovery file alone is enough.
    writeFileSync(join(home, 'dsh-agy-client.json'), JSON.stringify({ port: 47821, secret: 'a'.repeat(64) }), 'utf8');
    assert.equal(isBridgeConfigOnline(env, deps), true);
    assert.ok(seen.includes(resolve(join(home, 'dsh-agy-client.json'))), 'client discovery file must be probed');

    // Legacy bridge-style discovery file alone is also enough.
    unlinkSync(join(home, 'dsh-agy-client.json'));
    writeFileSync(join(home, 'dsh-agy-bridge.json'), JSON.stringify({ port: 47822, secret: { read: 'b' } }), 'utf8');
    assert.equal(isBridgeConfigOnline(env, deps), true);
    assert.ok(seen.includes(resolve(join(home, 'dsh-agy-bridge.json'))), 'bridge discovery file must be probed');

    // Invalid JSON / invalid shape must fail closed.
    writeFileSync(join(home, 'dsh-agy-bridge.json'), '{not-json', 'utf8');
    assert.equal(isBridgeConfigOnline(env, deps), false);
    writeFileSync(join(home, 'dsh-agy-bridge.json'), JSON.stringify({ port: 0, secret: '' }), 'utf8');
    assert.equal(isBridgeConfigOnline(env, deps), false);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ *
 * 5. /bridge/readonly/* single bridgeSecret auth + Worker search
 * ------------------------------------------------------------------ */

test('/bridge/readonly/*: 单 bridgeSecret 鉴权、只读批量读取、Worker 隔离搜索与 live buildId/stale 真检', async () => {
  const base = mkdtempSync(join(tmpdir(), 'dual-parity-bridge-'));
  const workspace = join(base, 'workspace');
  const state = join(base, 'state');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(state, { recursive: true });
  writeFileSync(join(workspace, 'sample.txt'), 'hello dual readonly\nsecond line\n', 'utf8');

  const store = new BridgeStore();
  const discoveryFile = join(base, 'dsh-agy-bridge.json');
  const server = await startBridgeServer({}, store, {
    host: '127.0.0.1',
    port: 0,
    discoveryFile,
    bridgeStateDir: join(state, 'bridge'),
    runsDir: join(state, 'runs'),
    jobsRoot: join(state, 'jobs'),
    leaseStorePath: join(state, 'leases.json'),
    lifecycleFilePath: join(state, 'lifecycle.json'),
    allowedWorkspaces: [workspace],
    reconcileJobs: false,
  });

  try {
    const discovery = JSON.parse(readFileSync(discoveryFile, 'utf8'));
    assert.match(String(discovery.secret), /^[0-9a-f]{64}$/, 'discovery must carry a single 64-hex bridge secret');
    const url = `http://127.0.0.1:${server.port}`;

    const readBody = { cwd: workspace, items: [{ path: 'sample.txt' }] };

    // No secret -> 401.
    const noSecret = await readJsonResponse(
      await fetch(`${url}/bridge/readonly/read-batch`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(readBody),
      }),
    );
    assert.equal(noSecret.status, 401, 'readonly route must reject requests without bridge secret');

    // Wrong secret -> 401.
    const wrongSecret = await readJsonResponse(
      await fetch(`${url}/bridge/readonly/read-batch`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-bridge-secret': 'f'.repeat(64) },
        body: JSON.stringify(readBody),
      }),
    );
    assert.equal(wrongSecret.status, 401, 'readonly route must reject an unknown bridge secret');

    // Single bridgeSecret -> 200 and real file content.
    const readOk = await readJsonResponse(
      await fetch(`${url}/bridge/readonly/read-batch`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-bridge-secret': discovery.secret },
        body: JSON.stringify(readBody),
      }),
    );
    assert.equal(readOk.status, 200, `read-batch must succeed with bridgeSecret, got ${readOk.status}: ${readOk.text}`);
    assert.equal(readOk.json.ok, true);
    assert.equal(readOk.json.items.length, 1);
    assert.match(readOk.json.items[0].content, /hello dual readonly/);

    // The read-domain secret from the same discovery also reaches readonly routes.
    const readDomainSecret = discovery.secrets && discovery.secrets.read;
    const readViaReadSecret = await readJsonResponse(
      await fetch(`${url}/bridge/readonly/read-batch`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-bridge-secret': readDomainSecret },
        body: JSON.stringify(readBody),
      }),
    );
    assert.equal(readViaReadSecret.status, 200, 'read-domain secret must reach readonly route');

    // Worker-isolated search with the single bridgeSecret.
    const searchResp = await readJsonResponse(
      await fetch(`${url}/bridge/readonly/search`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-bridge-secret': discovery.secret },
        body: JSON.stringify({ cwd: workspace, queries: [{ pattern: 'hello' }] }),
      }),
    );
    assert.equal(searchResp.status, 200, `readonly search must succeed, got ${searchResp.status}: ${searchResp.text}`);
    assert.equal(searchResp.json.ok, true);
    assert.equal(searchResp.json.queries.length, 1);
    assert.ok(searchResp.json.queries[0].hits.length >= 1, 'Worker search must find a literal hit in the workspace');

    // /bridge/status now exposes buildId/stale for production-bridge-live.
    const statusResp = await readJsonResponse(
      await fetch(`${url}/bridge/status`, { headers: { 'x-bridge-secret': discovery.secret } }),
    );
    assert.equal(statusResp.status, 200);
    assert.match(String(statusResp.json.buildId), /^[0-9a-f]{16}$/, 'status must expose the startup buildId');
    assert.equal(typeof statusResp.json.stale, 'boolean');

    // doctor live probe: happy path verifies buildId/stale/readonly.
    const live = await probeProductionBridgeLive({ discoveryDir: base, env: {} });
    assert.equal(live.status, 'ok');
    assert.equal(live.skipped, false, `live probe should verify the running bridge: ${live.detail}`);
    assert.match(live.detail, /生产桥在线/);

    // doctor live probe: a source buildId mismatch is a hard failure.
    await assert.rejects(
      () => probeProductionBridgeLive({ discoveryDir: base, sourceBuildId: '0123456789abcdef', env: {} }),
      /buildId .* != current source buildId/,
    );

    // doctor live probe: stale=true from a reachable bridge is a hard failure.
    const staleServer = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url === '/bridge/status') {
        res.end(JSON.stringify({ ok: true, buildId: computePluginBuildId(join(REPO_ROOT, 'dsh-plugin')), stale: true }));
        return;
      }
      res.end(JSON.stringify({ ok: false, code: 'INVALID_REQUEST' }));
    });
    await new Promise((resolveListen) => staleServer.listen(0, '127.0.0.1', resolveListen));
    try {
      const staleDir = join(base, 'stale-discovery');
      mkdirSync(staleDir, { recursive: true });
      writeFileSync(
        join(staleDir, 'dsh-agy-bridge.json'),
        JSON.stringify({ host: '127.0.0.1', port: staleServer.address().port, secret: discovery.secret }),
        'utf8',
      );
      await assert.rejects(
        () => probeProductionBridgeLive({ discoveryDir: staleDir, env: {} }),
        /stale=true/,
      );
    } finally {
      await new Promise((resolveClose) => staleServer.close(() => resolveClose()));
    }
  } finally {
    await server.close();
    rmSync(base, { recursive: true, force: true });
  }
});
