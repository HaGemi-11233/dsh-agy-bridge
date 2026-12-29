/**
 * P2-C: doctor permission-conflict one-click diagnosis + L0/L1/L2 capability
 * health matrix (dual repo).
 *
 * Pure node:test + node:assert/strict, no child_process. Every fixture uses
 * fs.mkdtempSync() and isolates DSH_BRIDGE_AGY_HOME, DSH_BRIDGE_DSH_HOME and
 * DSH_BRIDGE_HEALTH_FILE; the real user home is never used.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  inspectPermissionConflicts,
  buildCapabilityHealthMatrix,
  runDoctor,
} from '../scripts/doctor.mjs';
import { listAgyAutoAllowTools } from '../dsh-plugin/lib/tool-catalog.mjs';
import { startBridgeServer } from '../dsh-plugin/lib/bridge-server.mjs';
import { BridgeStore } from '../dsh-plugin/lib/bridge-store.mjs';

const ENV_KEYS = [
  'DSH_BRIDGE_AGY_HOME',
  'DSH_BRIDGE_DSH_HOME',
  'DSH_BRIDGE_HEALTH_FILE',
  'DSH_AGY_BRIDGE_FILE',
  'DSH_BRIDGE_HOME',
  'HOME',
  'USERPROFILE',
];

function createIsolatedEnv(t, prefix = 'p2c-doctor-dual-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const previous = new Map();
  for (const key of ENV_KEYS) previous.set(key, process.env[key]);
  t.after(() => {
    for (const key of ENV_KEYS) {
      const old = previous.get(key);
      if (old === undefined) delete process.env[key];
      else process.env[key] = old;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  const home = path.join(root, 'home');
  const agyHome = path.join(root, 'agy');
  const dshHome = path.join(root, 'dsh');
  const healthFile = path.join(root, 'health', 'bridge-health.json');
  for (const dir of [home, agyHome, dshHome, path.dirname(healthFile)]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  process.env.DSH_BRIDGE_AGY_HOME = agyHome;
  process.env.DSH_BRIDGE_DSH_HOME = dshHome;
  process.env.DSH_BRIDGE_HEALTH_FILE = healthFile;
  delete process.env.DSH_AGY_BRIDGE_FILE;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  delete process.env.DSH_BRIDGE_HOME;
  return {
    root,
    home,
    agyHome,
    dshHome,
    healthFile,
    paths: {
      desktop: path.join(agyHome, 'config', 'config.json'),
      cli: path.join(agyHome, 'antigravity-cli', 'settings.json'),
    },
  };
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function readyCapabilities() {
  return {
    L0: {
      Transport: { status: 'ready' },
      Auth: { status: 'ready' },
      WorkspacePolicy: { status: 'ready' },
      Health: { status: 'ready' },
    },
    L1: {
      ReadonlyIO: { status: 'ready' },
      Session: { status: 'ready' },
      Exec: { status: 'ready' },
      Drivers: { status: 'ready' },
    },
    L2: {
      DialogueLibrary: { status: 'ready' },
      SQLite: { status: 'ready' },
      Zstd: { status: 'ready' },
      Ledger: { status: 'ready' },
      ProgressUI: { status: 'ready' },
    },
  };
}

test('inspectPermissionConflicts 检出宽泛规则、dsh_exec 误放行与缺失安全工具', (t) => {
  const env = createIsolatedEnv(t);
  const allAuto = listAgyAutoAllowTools();
  assert.ok(allAuto.includes('dsh_exec_status'), 'tool catalog must auto-allow dsh_exec_status');
  const missingOnly = allAuto.filter((name) => name !== 'dsh_exec_status');
  const exactWithoutStatus = missingOnly.map((name) => `mcp(dsh-bridge_dsh/${name})`);
  writeJson(env.paths.desktop, {
    userSettings: {
      globalPermissionGrants: {
        allow: [
          'command(*)',
          'read_file(*)',
          'read_url(*)',
          'mcp(*)',
          'mcp(dsh-bridge_dsh/*)',
          'mcp(dsh-bridge_dsh/dsh_exec)',
          ...exactWithoutStatus,
          'command(git status)',
        ],
        deny: [],
      },
    },
  });
  writeJson(env.paths.cli, {
    permissions: { allow: exactWithoutStatus.slice(), deny: [] },
  });

  const result = inspectPermissionConflicts();
  assert.equal(result.ok, false);
  assert.equal(result.agyHome, env.agyHome);
  assert.equal(result.files.length, 2);
  assert.ok(result.files.every((entry) => entry.exists));
  for (const conflict of result.conflicts) {
    assert.equal(typeof conflict.code, 'string');
    assert.equal(typeof conflict.severity, 'string');
    assert.equal(typeof conflict.file, 'string');
    assert.equal(typeof conflict.detail, 'string');
    assert.equal(typeof conflict.fixHint, 'string');
    assert.ok(conflict.detail.length > 0);
    assert.ok(conflict.fixHint.length > 0);
  }

  const desktopConflicts = result.conflicts.filter((conflict) => conflict.file === env.paths.desktop);
  for (const rule of ['command(*)', 'read_file(*)', 'read_url(*)', 'mcp(*)', 'mcp(dsh-bridge_dsh/*)']) {
    assert.ok(
      desktopConflicts.some((conflict) => conflict.code === 'WIDE_ALLOW_RULE' && conflict.rule === rule),
      `应检出宽泛规则 ${rule}`,
    );
  }
  assert.ok(
    desktopConflicts.some(
      (conflict) => conflict.code === 'DSH_EXEC_AUTO_ALLOW'
        && conflict.severity === 'critical'
        && conflict.tool === 'dsh_exec',
    ),
    '应检出 dsh_exec 误放行（critical）',
  );
  assert.ok(
    desktopConflicts.some(
      (conflict) => conflict.code === 'MISSING_EXACT_AUTO_ALLOW' && conflict.tool === 'dsh_exec_status',
    ),
    '应检出缺失 dsh_exec_status 导致的重复弹窗',
  );
  assert.equal(
    desktopConflicts.some((conflict) => conflict.code === 'WIDE_ALLOW_RULE' && conflict.rule === 'mcp(dsh-bridge_dsh/dsh_exec)'),
    false,
  );

  const cliConflicts = result.conflicts.filter((conflict) => conflict.file === env.paths.cli);
  assert.ok(
    cliConflicts.some(
      (conflict) => conflict.code === 'MISSING_EXACT_AUTO_ALLOW' && conflict.tool === 'dsh_exec_status',
    ),
  );
  assert.equal(cliConflicts.some((conflict) => conflict.code === 'DSH_EXEC_AUTO_ALLOW'), false);
  assert.equal(cliConflicts.some((conflict) => conflict.code === 'WIDE_ALLOW_RULE'), false);
  assert.ok(result.summary.critical >= 1);
  assert.match(result.fixCommand, /apply-global-permissions\.mjs --acknowledge/);
  assert.ok(result.fixCommands.includes('node scripts/apply-global-permissions.mjs --acknowledge'));
});

test('inspectPermissionConflicts 对精确配置零冲突', (t) => {
  const env = createIsolatedEnv(t);
  assert.equal(typeof runDoctor, 'function');
  const exact = listAgyAutoAllowTools().map((name) => `mcp(dsh-bridge_dsh/${name})`);
  writeJson(env.paths.desktop, {
    userSettings: {
      globalPermissionGrants: { allow: [...exact, 'command(git status)'], deny: [] },
    },
  });
  writeJson(env.paths.cli, {
    permissions: {
      allow: exact.map((rule) => rule.replace('dsh-bridge_dsh', 'dsh-agy-bridge_dsh')),
      deny: [],
    },
  });

  const result = inspectPermissionConflicts();
  assert.equal(result.ok, true);
  assert.deepEqual(result.conflicts, []);
  assert.equal(result.summary.total, 0);
  assert.equal(result.fixCommand, '');
  assert.deepEqual(result.fixCommands, []);
  assert.deepEqual(result.expectedTools, listAgyAutoAllowTools());
});

test('buildCapabilityHealthMatrix 覆盖缺失/损坏/过期/新鲜降级/全就绪', (t) => {
  const env = createIsolatedEnv(t);
  const now = Date.parse('2026-12-29T04:00:00.000Z');

  // 1) 缺失快照 -> offline
  let matrix = buildCapabilityHealthMatrix({ now });
  assert.equal(matrix.status, 'offline');
  assert.equal(matrix.exists, false);
  assert.equal(matrix.ok, false);
  assert.equal(matrix.fresh, false);
  assert.equal(matrix.tiers.L0.capabilities.Transport.status, 'offline');
  assert.equal(matrix.tiers.L1.status, 'offline');
  assert.equal(matrix.L2.SQLite.status, 'offline');
  assert.ok(matrix.reason.length > 0);
  assert.ok(matrix.fixHint.length > 0);
  assert.equal(matrix.summary.offline, 13);

  // 2) 损坏快照 -> unknown
  fs.writeFileSync(env.healthFile, '{not-json', 'utf8');
  matrix = buildCapabilityHealthMatrix({ now });
  assert.equal(matrix.status, 'unknown');
  assert.equal(matrix.exists, true);
  assert.equal(matrix.valid, false);
  assert.equal(matrix.tiers.L0.capabilities.Auth.status, 'unknown');
  assert.equal(matrix.tiers.L1.status, 'unknown');
  assert.ok(matrix.reason.includes('损坏'));

  // 3) 过期快照 -> stale
  writeJson(env.healthFile, {
    reachable: true,
    authenticated: true,
    expiresAt: now - 1000,
    capabilities: readyCapabilities(),
  });
  matrix = buildCapabilityHealthMatrix({ now });
  assert.equal(matrix.status, 'stale');
  assert.equal(matrix.fresh, false);
  assert.equal(matrix.tiers.L0.status, 'stale');
  assert.equal(matrix.tiers.L2.capabilities.UI.status, 'stale');
  assert.ok(matrix.reason.includes('过期'));

  // 4) 新鲜但降级 -> L0 ok / L1 degraded / L2 ok（别名映射）
  const degraded = readyCapabilities();
  degraded.L1.Drivers = {
    status: 'degraded',
    consecutiveFailures: 2,
    lastError: 'upstream timeout',
  };
  writeJson(env.healthFile, {
    reachable: true,
    authenticated: true,
    bootId: 'boot-degraded',
    expiresAt: now + 30_000,
    capabilities: degraded,
  });
  matrix = buildCapabilityHealthMatrix({ now });
  assert.equal(matrix.status, 'degraded');
  assert.equal(matrix.fresh, true);
  assert.equal(matrix.valid, true);
  assert.equal(matrix.tiers.L0.status, 'ok');
  assert.equal(matrix.tiers.L1.status, 'degraded');
  assert.equal(matrix.tiers.L2.status, 'ok');
  assert.equal(matrix.tiers.L1.capabilities.Drivers.status, 'degraded');
  assert.equal(matrix.tiers.L1.capabilities.Drivers.recoverable, true);
  assert.match(matrix.tiers.L1.capabilities.Drivers.reason, /upstream timeout/);
  assert.equal(matrix.tiers.L2.capabilities.Dialogue.status, 'ok');
  assert.equal(matrix.tiers.L2.capabilities.UI.status, 'ok');
  assert.equal(matrix.coreHealthy, false);
  assert.equal(matrix.capabilities.Transport.status, 'ok');
  assert.ok(matrix.summary.degraded >= 1);

  // 5) 新鲜且全部就绪 -> ok / coreHealthy
  writeJson(env.healthFile, {
    reachable: true,
    expiresAt: now + 30_000,
    capabilities: readyCapabilities(),
  });
  matrix = buildCapabilityHealthMatrix({ now });
  assert.equal(matrix.status, 'ok');
  assert.equal(matrix.ok, true);
  assert.equal(matrix.coreHealthy, true);
  assert.equal(matrix.summary.ok, 13);
  assert.deepEqual(Object.keys(matrix.tiers), ['L0', 'L1', 'L2']);
});

test('doctor uses authenticated dual-host capabilities without a health file and rejects other instances', async (t) => {
  const env = createIsolatedEnv(t);
  t.mock.method(console, 'log', () => {});
  const discoveryFile = path.join(env.dshHome, 'dsh-agy-bridge.json');
  const server = await startBridgeServer({}, new BridgeStore(), {
    host: '127.0.0.1', port: 0, discoveryFile, reconcileJobs: false,
  });
  try {
    const discovery = JSON.parse(fs.readFileSync(discoveryFile, 'utf8'));
    delete discovery.secret;
    writeJson(discoveryFile, discovery);
    const live = await runDoctor();
    assert.equal(live.checks.find(c => c.id === 'bridge').status, 'ok');
    assert.equal(live.healthMatrix.source, 'live');
    assert.equal(live.healthMatrix.L0.status, 'ok');
    assert.equal(live.healthMatrix.L1.Session.status, 'degraded', 'test host has no session controller');
    assert.equal(live.healthMatrix.reachable, true);
    assert.equal(fs.existsSync(env.healthFile), false, 'doctor must not write a shared snapshot');

    writeJson(env.healthFile, { reachable: true, expiresAt: Date.now() + 60_000, capabilities: readyCapabilities() });
    writeJson(discoveryFile, { ...discovery, instanceId: 'other-host' });
    const mismatch = await runDoctor();
    assert.equal(mismatch.healthMatrix.status, 'unknown');
    assert.equal(mismatch.healthMatrix.file, '');
    assert.equal(mismatch.healthMatrix.coreHealthy, false);
    writeJson(discoveryFile, { ...discovery, host: 'remote.invalid' });
    const remote = await runDoctor();
    assert.equal(remote.checks.find(c => c.id === 'bridge').status, 'fail');
    assert.equal(remote.healthMatrix.status, 'offline');
    writeJson(discoveryFile, discovery);
  } finally {
    await server.close();
  }
  const offline = await runDoctor();
  assert.equal(offline.healthMatrix.status, 'offline', 'a fresh file cannot revive a stopped host');
  assert.equal(offline.healthMatrix.file, '');
  assert.equal(offline.healthMatrix.exists, false);
  assert.equal(offline.healthMatrix.reachable, false);
});

test('doctor rejects expired live health and unreachable file snapshots even when all capabilities look ready', t => {
  const env = createIsolatedEnv(t);
  const now = Date.now();
  const health = { reachable: true, authenticated: true, expiresAt: now - 1, capabilities: readyCapabilities() };
  assert.equal(buildCapabilityHealthMatrix({ now }, { online: true, health }).status, 'stale');
  writeJson(env.healthFile, { ...health, reachable: false, expiresAt: now + 10_000 });
  assert.equal(buildCapabilityHealthMatrix({ now }).status, 'offline');
});
