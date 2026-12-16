/**
 * Wave C2 Chunk 5：Capability Handshake + 统一渐进安装 setup.mjs + doctor --fix 自愈。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';

import {
  HANDSHAKE_PROTOCOL_VERSION,
  negotiateHandshake,
  probeCapabilities,
} from '../dsh-plugin/lib/capability-handshake.mjs';
import { planProgressiveSetup } from '../scripts/setup.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const TEMP_DIRS = [];

function makeTemp(prefix = 'dsh-wave-c2-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}

function missing(root, name) {
  return join(root, `missing-${name}`);
}

after(() => {
  for (const dir of TEMP_DIRS) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* 清理失败不影响测试结论 */
    }
  }
});

test('wave-c2-1 单端（仅 AGY 或仅 DSH）：tier=single 且 singleEndpointReady=true', () => {
  const root = makeTemp();

  const agyOnly = join(root, 'agy-only');
  mkdirSync(join(agyOnly, 'config', 'plugins'), { recursive: true });
  const agyCaps = probeCapabilities({
    dshHome: missing(root, 'dsh'),
    agyHome: agyOnly,
    codexHome: missing(root, 'codex'),
    env: {},
    gitAvailable: true,
  });
  assert.equal(agyCaps.protocolVersion, HANDSHAKE_PROTOCOL_VERSION);
  assert.equal(agyCaps.tier, 'single');
  assert.equal(agyCaps.singleEndpointReady, true);
  assert.deepEqual(agyCaps.endpoints, { dsh: false, agy: true, codex: false });
  assert.equal(agyCaps.isolationLevel, 'phase2-worktree');

  const dshOnly = join(root, 'dsh-only');
  mkdirSync(dshOnly, { recursive: true });
  const dshCaps = probeCapabilities({
    dshHome: dshOnly,
    agyHome: missing(root, 'agy'),
    codexHome: missing(root, 'codex'),
    env: {},
    gitAvailable: false,
  });
  assert.equal(dshCaps.tier, 'single');
  assert.equal(dshCaps.singleEndpointReady, true);
  assert.deepEqual(dshCaps.endpoints, { dsh: true, agy: false, codex: false });
  assert.equal(dshCaps.isolationLevel, 'phase1-lease');
});

test('wave-c2-2 双端（DSH + AGY）：tier=dual，negotiateHandshake 识别 single -> dual 升级', () => {
  const root = makeTemp();
  const dshDir = join(root, 'dsh');
  const agyDir = join(root, 'agy');
  mkdirSync(dshDir, { recursive: true });
  mkdirSync(join(agyDir, 'config', 'plugins'), { recursive: true });

  const dualCaps = probeCapabilities({
    dshHome: dshDir,
    agyHome: agyDir,
    codexHome: missing(root, 'codex'),
    env: {},
    gitAvailable: true,
  });
  assert.equal(dualCaps.tier, 'dual');
  assert.equal(dualCaps.recommendedProfile, 'dual');
  assert.equal(dualCaps.singleEndpointReady, true);

  const localCaps = {
    protocolVersion: HANDSHAKE_PROTOCOL_VERSION,
    tier: 'single',
    endpoints: { dsh: true, agy: false, codex: false },
    domains: ['read', 'exec'],
    isolationLevel: 'phase1-lease',
  };
  const peerCaps = {
    protocolVersion: HANDSHAKE_PROTOCOL_VERSION,
    tier: 'single',
    endpoints: { dsh: false, agy: true, codex: false },
    domains: ['read', 'exec'],
    isolationLevel: 'phase1-lease',
  };
  const negotiated = negotiateHandshake(localCaps, peerCaps);
  assert.equal(negotiated.effectiveTier, 'dual');
  assert.equal(negotiated.upgraded, true);
  assert.equal(negotiated.fromTier, 'single');
  assert.equal(negotiated.toTier, 'dual');
  assert.equal(negotiated.compatible, true);
  assert.deepEqual(negotiated.sharedDomains, ['read', 'exec']);
  assert.equal(negotiated.isolationLevel, 'phase1-lease');

  const incompatible = negotiateHandshake(
    { ...localCaps, protocolVersion: '2.0.0' },
    peerCaps,
  );
  assert.equal(incompatible.compatible, false);
});

test('wave-c2-3 三端（DSH + AGY + Codex）：tier=tri、recommendedProfile=tri、domains 含 consult', () => {
  const root = makeTemp();
  const dshDir = join(root, 'dsh');
  const agyDir = join(root, 'agy');
  const codexDir = join(root, 'codex');
  mkdirSync(dshDir, { recursive: true });
  mkdirSync(join(agyDir, 'config', 'plugins'), { recursive: true });
  mkdirSync(codexDir, { recursive: true });

  const caps = probeCapabilities({
    dshHome: dshDir,
    agyHome: agyDir,
    codexHome: codexDir,
    env: {},
    gitAvailable: true,
  });
  assert.equal(caps.tier, 'tri');
  assert.equal(caps.recommendedProfile, 'tri');
  assert.equal(caps.singleEndpointReady, true);
  assert.ok(caps.domains.includes('consult'));
  assert.deepEqual(caps.domains, ['read', 'consult', 'exec']);
  assert.equal(caps.endpoints.codex, true);
  assert.equal(caps.isolationLevel, 'phase2-worktree');

  // Codex 也可通过 CODEX_HOME 环境变量探测
  const viaEnv = probeCapabilities({
    dshHome: dshDir,
    agyHome: agyDir,
    codexHome: missing(root, 'codex-default'),
    env: { CODEX_HOME: codexDir },
    gitAvailable: true,
  });
  assert.equal(viaEnv.tier, 'tri');
});

test('wave-c2-4 planProgressiveSetup 单端环境：ok=true 且缺失端为 deferred', () => {
  const root = makeTemp();
  const agyDir = join(root, 'agy');
  mkdirSync(join(agyDir, 'config', 'plugins'), { recursive: true });

  const plan = planProgressiveSetup({
    repoRoot: REPO_ROOT,
    dshHome: missing(root, 'dsh'),
    agyHome: agyDir,
    codexHome: missing(root, 'codex'),
    mode: 'auto',
    env: {},
  });

  assert.equal(plan.ok, true);
  assert.equal(plan.capabilities.tier, 'single');

  const agyStep = plan.steps.find((step) => step.id === 'agy-plugin-sync');
  assert.ok(agyStep, '应包含 agy-plugin-sync 步骤');
  assert.equal(agyStep.status, 'ready');

  const dshStep = plan.steps.find((step) => step.id === 'dsh-register');
  assert.ok(dshStep, '应包含 dsh-register 步骤');
  assert.equal(dshStep.status, 'deferred');
  assert.match(String(dshStep.hint || ''), /升级/);

  const summaryStep = plan.steps.find((step) => step.id === 'handshake-summary');
  assert.ok(summaryStep, '应包含 handshake-summary 步骤');

  assert.equal(plan.endpointStatus.dsh, 'deferred');
  assert.equal(plan.endpointStatus.agy, 'ready');
  assert.ok(plan.deferredEndpoints.includes('dsh'));
});

test('wave-c2-5 CLI setup.mjs --dry-run --json：退出码 0 且 JSON 含 capabilities 与 steps', () => {
  const root = makeTemp();
  const dshDir = join(root, 'dsh');
  const agyDir = join(root, 'agy');
  mkdirSync(dshDir, { recursive: true });
  mkdirSync(join(agyDir, 'config', 'plugins'), { recursive: true });

  const result = spawnSync(process.execPath, [join(REPO_ROOT, 'scripts', 'setup.mjs'), '--dry-run', '--json'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 60000,
    env: {
      ...process.env,
      DSH_BRIDGE_DSH_HOME: dshDir,
      DSH_BRIDGE_AGY_HOME: agyDir,
      CODEX_HOME: missing(root, 'codex'),
    },
  });

  assert.equal(result.status, 0, result.stderr || result.stdout);
  const parsed = JSON.parse(result.stdout);
  assert.ok(parsed.capabilities, 'JSON 应包含 capabilities');
  assert.equal(parsed.capabilities.tier, 'dual');
  assert.equal(parsed.ok, true);
  assert.ok(Array.isArray(parsed.steps), 'JSON 应包含 steps 数组');
  assert.ok(parsed.steps.some((step) => step.id === 'handshake-summary'));
  assert.equal(parsed.steps.find((step) => step.id === 'agy-plugin-sync').status, 'ready');
});

test('wave-c2-6 doctor --fix：解析参数、报告 handshake 与 fixes，并清理死 PID 陈旧 discovery', () => {
  const root = makeTemp();
  const dshDir = join(root, 'dsh');
  const agyDir = join(root, 'agy');
  mkdirSync(dshDir, { recursive: true });
  mkdirSync(agyDir, { recursive: true });

  const discoveryFile = join(root, 'stale-discovery.json');
  writeFileSync(
    discoveryFile,
    JSON.stringify({ host: '127.0.0.1', port: 59999, secret: 'dead-secret', pid: 2147483647 }),
    'utf8',
  );

  const env = {
    ...process.env,
    DSH_BRIDGE_DSH_HOME: dshDir,
    DSH_BRIDGE_AGY_HOME: agyDir,
    DSH_AGY_BRIDGE_FILE: discoveryFile,
    CODEX_HOME: missing(root, 'codex'),
  };

  const dry = spawnSync(
    process.execPath,
    [join(REPO_ROOT, 'scripts', 'doctor.mjs'), '--fix', '--dry-run', '--json'],
    { cwd: REPO_ROOT, encoding: 'utf8', timeout: 60000, env },
  );
  assert.ok(dry.status === 0 || dry.status === 1, dry.stderr || dry.stdout);
  const dryReport = JSON.parse(dry.stdout);

  const handshake = dryReport.checks.find((check) => check.label === 'handshake' || check.id === 'handshake');
  assert.ok(handshake, '报告应包含 handshake 检查项');
  assert.match(String(handshake.detail), /tier/);
  assert.match(String(handshake.detail), /isolation/);
  assert.match(String(handshake.detail), /recommended/);

  assert.ok(Array.isArray(dryReport.fixes), '--fix 应挂载 fixes 数组');
  const planned = dryReport.fixes.find(
    (fix) => fix.id === 'stale-discovery' || String(fix.target || '').includes('stale-discovery'),
  );
  assert.ok(planned, 'dry-run 应规划删除死 PID discovery 文件');
  assert.equal(planned.status, 'planned');
  assert.equal(existsSync(discoveryFile), true, 'dry-run 不得删除 discovery 文件');

  const real = spawnSync(
    process.execPath,
    [join(REPO_ROOT, 'scripts', 'doctor.mjs'), '--fix', '--json'],
    { cwd: REPO_ROOT, encoding: 'utf8', timeout: 60000, env },
  );
  assert.ok(real.status === 0 || real.status === 1, real.stderr || real.stdout);
  const realReport = JSON.parse(real.stdout);
  assert.ok(Array.isArray(realReport.fixes));
  const applied = realReport.fixes.find(
    (fix) => fix.id === 'stale-discovery' || String(fix.target || '').includes('stale-discovery'),
  );
  assert.ok(applied, '实际 --fix 应记录 discovery 修复项');
  assert.equal(applied.status, 'applied');
  assert.equal(existsSync(discoveryFile), false, '实际 --fix 应清理死 PID 的陈旧 discovery 文件');
});

test('wave-c2-7 import setup.mjs 零副作用：不执行 main()、不触碰 AGY 插件目录', () => {
  const root = makeTemp();
  const dshDir = join(root, 'dsh');
  const agyDir = join(root, 'agy');
  mkdirSync(dshDir, { recursive: true });
  mkdirSync(join(agyDir, 'config', 'plugins'), { recursive: true });

  const res = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', `import { planProgressiveSetup } from './scripts/setup.mjs'; console.log(typeof planProgressiveSetup);`],
    {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: 30000,
      env: {
        ...process.env,
        DSH_BRIDGE_DSH_HOME: dshDir,
        DSH_BRIDGE_AGY_HOME: agyDir,
        CODEX_HOME: missing(root, 'codex'),
      },
    },
  );
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.equal(res.stdout.trim(), 'function', 'import 时不得输出 setup 计划或执行同步');
  assert.equal(existsSync(join(agyDir, 'config', 'plugins', 'dsh-agy-bridge')), false, 'import 不得写入 dsh-agy-bridge');
  assert.equal(existsSync(join(agyDir, 'config', 'plugins', 'dsh-bridge')), false, 'import 不得写入 dsh-bridge');
});

test('wave-c2-8 sync-installed-agy-plugin 检测到三端桥指纹时拒绝覆盖', () => {
  const root = makeTemp();
  const agyDir = join(root, 'agy');
  const triTarget = join(agyDir, 'config', 'plugins', 'dsh-bridge');
  mkdirSync(join(triTarget, 'bin'), { recursive: true });
  writeFileSync(join(triTarget, 'bin', 'tri-agy-mcp.mjs'), '// tri marker\n', 'utf8');
  writeFileSync(join(triTarget, 'plugin.json'), '{"name":"dsh-bridge","version":"0.5.3"}\n', 'utf8');

  const res = spawnSync(
    process.execPath,
    [join(REPO_ROOT, 'scripts', 'sync-installed-agy-plugin.mjs'), '--install'],
    {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: 30000,
      env: {
        ...process.env,
        DSH_BRIDGE_AGY_HOME: agyDir,
      },
    },
  );
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.match(res.stdout, /三端统一桥|拒绝覆盖/);
  assert.equal(existsSync(join(triTarget, 'bin', 'dsh-bridge-mcp.mjs')), false, '不得写入双端桥入口');
  const pkgAfter = JSON.parse(spawnSync(process.execPath, ['-e', `console.log(require('fs').readFileSync(${JSON.stringify(join(triTarget, 'plugin.json'))},'utf8'))`], { encoding: 'utf8' }).stdout);
  assert.equal(pkgAfter.version, '0.5.3', '不得覆盖三端桥 plugin.json');
});
