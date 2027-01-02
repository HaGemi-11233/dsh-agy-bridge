/**
 * T25：安装器 / 体检器 / 发布打包器的沙箱回归。
 *
 * 铁律：所有用例只在 `fs.mkdtempSync` 出来的临时根目录里读写 ——
 * 通过 DSH_BRIDGE_DSH_HOME / DSH_BRIDGE_AGY_HOME 覆盖根目录，
 * 绝不触碰宿主机真实的 ~/.dsh 与 ~/.gemini。
 *
 * 覆盖：
 *   - install.mjs 首次安装（bundles_append 合并、Windows junction / POSIX symlink）
 *   - 重复执行 100% 幂等（不重复追加、不重复备份）
 *   - bundles 数组形态 + mount 模式（plugins.json entries）
 *   - --dry-run 零落盘
 *   - --uninstall 对称摘除且保留 *.bak-* 与安全 deny 规则
 *   - scan-agy-risk-control.mjs 缺日志目录退出码 0（--strict 为 2）
 *   - pack-release.mjs 白名单枚举、版本锁不一致拦截
 *   - 多 profile 时 install 拒绝盲改
 *   - 三个入口 --help 均退出 0
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';

// 纯函数导出：install.mjs 有 entry guard，被 import 时不会执行安装流程。
import { isDirLink, removeDirLink, ensureDirLink } from '../scripts/lib/bridge-install.mjs';
import { checkInstalledAgyDrift } from '../scripts/install.mjs';
import { buildExactAgyPermissionAllowList } from '../dsh-plugin/lib/tool-catalog.mjs';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const DEP = '@local/dsh-agy-bridge';
const SANDBOXES = [];

function stripDirLinksBeforeRm(dir) {
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    const full = join(dir, name);
    let st;
    try {
      st = lstatSync(full);
    } catch {
      continue;
    }
    if (isDirLink(full, st)) {
      try {
        removeDirLink(full);
      } catch {
        /* best effort */
      }
      continue;
    }
    if (st.isDirectory()) stripDirLinksBeforeRm(full);
  }
}

after(() => {
  for (const dir of SANDBOXES) {
    try {
      stripDirLinksBeforeRm(dir);
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* Windows 偶发占用：测试收尾失败不应污染结论 */
    }
  }
});

function toPosix(value) {
  let text = String(value).replace(/\\/g, '/');
  while (text.length > 1 && text.endsWith('/')) text = text.slice(0, -1);
  return text;
}

function pathKey(value) {
  const posix = toPosix(value);
  return process.platform === 'win32' ? posix.toLowerCase() : posix;
}

function makeSandbox() {
  const root = mkdtempSync(join(tmpdir(), 't25-bridge-'));
  SANDBOXES.push(root);
  const dshHome = join(root, 'dsh');
  const agyHome = join(root, 'gemini');
  mkdirSync(join(dshHome, 'profiles'), { recursive: true });
  mkdirSync(join(agyHome, 'config'), { recursive: true });
  return { root, dshHome, agyHome };
}

function resolveTarBin() {
  if (process.platform === 'win32') {
    const sysTar = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
    if (existsSync(sysTar)) return sysTar;
  }
  return 'tar';
}

function addProfile(sandbox, name, pkg) {
  const dir = join(sandbox.dshHome, 'profiles', name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
  return dir;
}

function readProfile(sandbox, name) {
  return JSON.parse(readFileSync(join(sandbox.dshHome, 'profiles', name, 'package.json'), 'utf8'));
}

function runScript(sandbox, script, args, extraEnv = {}) {
  const res = spawnSync(process.execPath, [join(REPO, 'scripts', script), ...args], {
    cwd: REPO,
    encoding: 'utf8',
    timeout: 180000,
    env: {
      ...process.env,
      DSH_BRIDGE_DSH_HOME: sandbox.dshHome,
      DSH_BRIDGE_AGY_HOME: sandbox.agyHome,
      DSH_AGY_BRIDGE_FILE: join(sandbox.dshHome, 'dsh-agy-bridge.json'),
      ...extraEnv,
    },
  });
  return {
    status: res.status,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    out: `${res.stdout || ''}${res.stderr || ''}`,
  };
}

function linkPathFor(sandbox, profileName) {
  return join(sandbox.dshHome, 'profiles', profileName, 'node_modules', ...DEP.split('/'));
}

function backupFiles(sandbox, profileName) {
  return readdirSync(join(sandbox.dshHome, 'profiles', profileName)).filter((name) => name.startsWith('package.json.bak-'));
}

function fakeRepo(root, { dshVersion = '1.2.3', agyVersion = '1.2.3', rootVersion = '1.2.3' } = {}) {
  const write = (rel, content) => {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  };
  write('package.json', JSON.stringify({ name: 'fake-bridge', private: true, type: 'module', version: rootVersion }, null, 2));
  write('LICENSE', 'MIT\n');
  write('README.md', '# fake\n');
  write('README.en.md', '# fake\n');
  write('dsh-plugin/package.json', JSON.stringify({ name: DEP, version: dshVersion }, null, 2));
  write('dsh-plugin/index.js', 'export default {};\n');
  write('dsh-plugin/cordis.patch.yml', '- insert: []\n');
  for (const module of ['host-progress.mjs','wait-contract.mjs','progress-rules/index.mjs']) {
    write('dsh-plugin/lib/' + module, 'export {};');
  }
  write('dsh-plugin/lib/a.mjs', 'export const a = 1;\n');
  write('agy-plugin/plugin.json', JSON.stringify({ name: 'dsh-agy-bridge', version: agyVersion }, null, 2));
  write('agy-plugin/mcp_config.json', '{}\n');
  write('agy-plugin/hooks.json', '{}\n');
  write('agy-plugin/bin/b.mjs', 'export const b = 1;\n');
  write('agy-plugin/bin/lib/c.mjs', 'export const c = 1;\n');
  write('agy-plugin/rules/AGENTS.md', '# rules\n');
  write('agy-plugin/ui/cli-sessions.html', `<html><body><script type="module">${'x'.repeat(6000)}</script></body></html>`);
  write('agy-plugin/ui/settings.html', `<html><body><script type="module">${'y'.repeat(6000)}</script></body></html>`);
  write('agy-plugin/ui/src/main.mjs', 'export const ui = 1;\n');
  write('dsh-mcp-compat/m.mjs', 'export const m = 1;\n');
  for (const script of [
    'install.mjs',
    'doctor.mjs',
    'pack-release.mjs',
    'sync-dialogue-library.mjs',
    'probe-acp.mjs',
    'upgrade-to-tri.mjs',
    'apply-global-permissions.mjs',
    'sync-installed-agy-plugin.mjs',
    'gate-and-sync.mjs',
    'report-economics.mjs',
    'scan-agy-risk-control.mjs',
    'build-mcp-app.mjs',
  ]) {
    write(`scripts/${script}`, '// fake script\n');
  }
  write('scripts/lib/bridge-install.mjs', '// fake lib\n');
  write('snippets/a.json', '{}\n');
  write('docs/keep.md', '# keep\n');
  write('docs/archive/skip.md', '# internal only\n');
  write('tests/t1-fake.test.mjs', "import test from 'node:test';\ntest('fake', () => {});\n");
}

test('t25-1 首次安装：deps + bundles_append + 目录链接 + AGY copy', () => {
  const sandbox = makeSandbox();
  const profileDir = addProfile(sandbox, 'desktop', { name: 'p', private: true, dependencies: {} });

  const res = runScript(sandbox, 'install.mjs', ['--profile=desktop', '--skip-perms', '--agy-mode=copy']);
  assert.equal(res.status, 0, res.out);

  const pkg = readProfile(sandbox, 'desktop');
  assert.equal(pkg.dependencies[DEP], `link:${toPosix(join(REPO, 'dsh-plugin'))}`, '依赖必须写成 link:<repo>/dsh-plugin');
  assert.deepEqual(pkg.dsh.profile.bundles_append, [DEP], '没有 bundles 数组时应写 bundles_append');

  const linkPath = linkPathFor(sandbox, 'desktop');
  assert.ok(isDirLink(linkPath, lstatSync(linkPath)), 'node_modules 下应是符号链接 / junction');
  assert.equal(pathKey(realpathSync.native(linkPath)), pathKey(realpathSync.native(join(REPO, 'dsh-plugin'))));

  assert.equal(backupFiles(sandbox, 'desktop').length, 1, '改写 package.json 前必须留一份 .bak-*');

  const agyDir = join(sandbox.agyHome, 'config', 'plugins', 'dsh-agy-bridge');
  for (const rel of ['plugin.json', 'hooks.json', 'mcp_config.json', 'bin/dsh-bridge-mcp.mjs', 'ui/cli-sessions.html', 'ui/settings.html']) {
    assert.ok(existsSync(join(agyDir, rel)), `AGY copy 模式应同步 ${rel}`);
  }
  assert.ok(existsSync(profileDir), 'profile 目录应保持存在');
});

test('t25-2 重复执行幂等：不重复追加、不重复备份', () => {
  const sandbox = makeSandbox();
  addProfile(sandbox, 'desktop', { name: 'p', private: true, dependencies: {} });

  assert.equal(runScript(sandbox, 'install.mjs', ['--profile=desktop', '--skip-perms']).status, 0);
  const second = runScript(sandbox, 'install.mjs', ['--profile=desktop', '--skip-perms']);
  assert.equal(second.status, 0, second.out);

  const pkg = readProfile(sandbox, 'desktop');
  assert.deepEqual(pkg.dependencies[DEP] !== undefined, true);
  assert.deepEqual(pkg.dsh.profile.bundles_append, [DEP], '第二次运行不得重复追加 bundle');
  assert.equal(backupFiles(sandbox, 'desktop').length, 1, '幂等空操作不应再产生备份');
});

test('t25-3 已有 bundles 数组时追加到 bundles；mount 模式写 plugins.json', () => {
  const sandbox = makeSandbox();
  addProfile(sandbox, 'web', { name: 'w', dependencies: {}, dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } } });

  const res = runScript(sandbox, 'install.mjs', ['--profile=web', '--skip-perms', '--agy-mode=mount']);
  assert.equal(res.status, 0, res.out);

  const pkg = readProfile(sandbox, 'web');
  assert.deepEqual(pkg.dsh.profile.bundles, ['@deepseek-ai/dsh-base', DEP], 'bundles 数组形态必须原地追加');
  assert.equal(pkg.dsh.profile.bundles_append, undefined, '有 bundles 时不应另造 bundles_append');

  const pluginsFile = join(sandbox.agyHome, 'config', 'plugins.json');
  const data = JSON.parse(readFileSync(pluginsFile, 'utf8'));
  assert.equal(data.entries.length, 1);
  assert.equal(pathKey(data.entries[0].path), pathKey(toPosix(REPO)));
  assert.deepEqual(data.entries[0].include_only, ['agy-plugin']);
  assert.ok(!existsSync(join(sandbox.agyHome, 'config', 'plugins', 'dsh-agy-bridge')), 'mount 模式不应拷贝插件');

  assert.equal(runScript(sandbox, 'install.mjs', ['--profile=web', '--skip-perms', '--agy-mode=mount']).status, 0);
  assert.equal(JSON.parse(readFileSync(pluginsFile, 'utf8')).entries.length, 1, '重复 mount 必须幂等');
});

test('install preflights link, copy and mount conflicts without modifying either product', () => {
  for (const kind of ['link', 'copy', 'mount']) {
    const box = makeSandbox();
    const profile = join(addProfile(box, 'desktop', { dependencies: {} }), 'package.json');
    const before = readFileSync(profile);
    const link = linkPathFor(box, 'desktop');
    const config = join(box.agyHome, 'config', 'config.json');
    writeFileSync(config, '{}');
    const target = join(box.agyHome, 'config', 'plugins', 'dsh-agy-bridge');
    if (kind === 'link') mkdirSync(link, { recursive: true });
    if (kind === 'copy') mkdirSync(join(target, 'bin', 'dsh-bridge-mcp.mjs'), { recursive: true });
    if (kind === 'mount') writeFileSync(join(box.agyHome, 'config', 'plugins.json'), 'invalid');
    for (const flags of [['--dry-run'], []]) {
      const out = runScript(box, 'install.mjs', [kind === 'mount' ? '--agy-mode=mount' : '--agy-mode=copy', ...flags]);
      assert.equal(out.status, 1, out.out);
      assert.doesNotMatch(out.out, /生效动作|重启 DeepSeek/);
      assert.deepEqual(readFileSync(profile), before);
      assert.equal(backupFiles(box, 'desktop').length, 0);
      assert.equal(readFileSync(config, 'utf8'), '{}');
      assert.equal(existsSync(join(target, 'hooks.json')), false);
      assert.equal(existsSync(link), kind === 'link');
    }
  }
});

test('a late AGY copy error restores profile, link, permissions and prior client files', () => {
  const box = makeSandbox();
  const profile = join(addProfile(box, 'desktop', { dependencies: {} }), 'package.json');
  const original = readFileSync(profile);
  const link = linkPathFor(box, 'desktop');
  const old = join(box.root, 'prior-plugin');
  mkdirSync(old);
  writeFileSync(join(old, 'prior.txt'), 'unchanged');
  assert.equal(ensureDirLink({ linkPath: link, targetPath: old }).status, 'created');
  const config = join(box.agyHome, 'config', 'config.json');
  writeFileSync(config, '{}');
  const target = join(box.agyHome, 'config', 'plugins', 'dsh-agy-bridge');
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, 'hooks.json'), 'prior hooks');
  writeFileSync(join(target, 'keep'), 'unrelated');
  const fault = join(box.root, 'fail-copy.cjs');
  writeFileSync(fault, `
    const fs = require('node:fs');
    const copy = fs.copyFileSync;
    fs.copyFileSync = function(source, dest, ...args) {
      if (require('node:path').basename(dest) === 'plugin.json') throw new Error('simulated copy failure');
      return copy(source, dest, ...args);
    };
    require('node:module').syncBuiltinESMExports();
  `);
  const out = runScript(box, 'install.mjs', ['--agy-mode=copy'], { NODE_OPTIONS: '--require="' + toPosix(fault) + '"' });
  assert.equal(out.status, 1, out.out);
  assert.match(out.out, /simulated copy failure/);
  assert.doesNotMatch(out.out, /回滚失败|生效动作|重启 DeepSeek/);
  assert.deepEqual(readFileSync(profile), original);
  assert.equal(realpathSync.native(link), realpathSync.native(old));
  assert.equal(readFileSync(join(old, 'prior.txt'), 'utf8'), 'unchanged');
  assert.equal(readFileSync(config, 'utf8'), '{}');
  assert.equal(existsSync(join(box.agyHome, 'dsh-agy-bridge', 'permissions-ledger.json')), false);
  assert.deepEqual(readdirSync(target).sort(), ['hooks.json', 'keep']);
  assert.equal(readFileSync(join(target, 'hooks.json'), 'utf8'), 'prior hooks');
});

test('t25-4 --dry-run 零落盘', () => {
  const sandbox = makeSandbox();
  const profileDir = addProfile(sandbox, 'desktop', { name: 'p', private: true, dependencies: {} });
  const before = readFileSync(join(profileDir, 'package.json'), 'utf8');

  const res = runScript(sandbox, 'install.mjs', ['--dry-run', '--profile=desktop', '--skip-perms', '--agy-mode=copy']);
  assert.equal(res.status, 0, res.out);

  assert.equal(readFileSync(join(profileDir, 'package.json'), 'utf8'), before, 'dry-run 不得改写 package.json');
  assert.ok(!existsSync(linkPathFor(sandbox, 'desktop')), 'dry-run 不得创建链接');
  assert.ok(!existsSync(join(sandbox.agyHome, 'config', 'plugins', 'dsh-agy-bridge')), 'dry-run 不得拷贝 AGY 插件');
  assert.ok(!existsSync(join(sandbox.agyHome, 'config', 'plugins.json')), 'dry-run 不得写 plugins.json');
  assert.equal(backupFiles(sandbox, 'desktop').length, 0, 'dry-run 不得产生备份');
});

test('t25-5 --uninstall 对称摘除，保留备份与安全 deny 规则', () => {
  const sandbox = makeSandbox();
  addProfile(sandbox, 'desktop', { name: 'p', private: true, dependencies: {} });
  assert.equal(runScript(sandbox, 'install.mjs', ['--profile=desktop', '--skip-perms']).status, 0);

  const configFile = join(sandbox.agyHome, 'config', 'config.json');
  const safeConfig = {
    userSettings: { globalPermissionGrants: { allow: ['read_file(*)'], deny: ['read_file(/Users/me/.ssh)'] } },
  };
  writeFileSync(configFile, `${JSON.stringify(safeConfig, null, 2)}\n`, 'utf8');

  const res = runScript(sandbox, 'install.mjs', ['--uninstall', '--profile=desktop', '--skip-perms']);
  assert.equal(res.status, 0, res.out);

  const pkg = readProfile(sandbox, 'desktop');
  assert.equal(Object.prototype.hasOwnProperty.call(pkg.dependencies, DEP), false, '依赖必须摘除');
  assert.deepEqual(pkg.dsh.profile.bundles_append, [], 'bundle 项必须摘除');
  assert.ok(!existsSync(linkPathFor(sandbox, 'desktop')), '链接必须移除');
  assert.ok(!existsSync(join(sandbox.agyHome, 'config', 'plugins', 'dsh-agy-bridge')), '插件副本必须移除');
  assert.ok(backupFiles(sandbox, 'desktop').length >= 1, '备份必须保留');
  assert.deepEqual(JSON.parse(readFileSync(configFile, 'utf8')), safeConfig, 'deny 安全规则不得被卸载流程剥除');
});

test('t25-6 scan-agy-risk-control：缺日志目录退出 0，--strict 退出 2', () => {
  const sandbox = makeSandbox();
  const missingDir = join(sandbox.root, 'no-such-log-dir');

  const lax = runScript(sandbox, 'scan-agy-risk-control.mjs', [`--dir=${missingDir}`]);
  assert.equal(lax.status, 0, lax.out);
  const payload = JSON.parse(lax.stdout);
  assert.deepEqual(payload, {
    generatedAt: payload.generatedAt,
    dir: payload.dir,
    files: 0,
    skipped: true,
    reason: 'log_dir_not_found',
  });
  assert.match(payload.dir, /no-such-log-dir/);

  const strict = runScript(sandbox, 'scan-agy-risk-control.mjs', [`--dir=${missingDir}`, '--strict']);
  assert.equal(strict.status, 2, strict.out);
});

test('t25-7 pack-release --dry-run 枚举白名单且不落盘', () => {
  const sandbox = makeSandbox();
  const repo = join(sandbox.root, 'fake-repo');
  const outDir = join(sandbox.root, 'fake-out');
  fakeRepo(repo);

  const res = runScript(sandbox, 'pack-release.mjs', [
    `--repo=${repo}`,
    `--out-dir=${outDir}`,
    '--dry-run',
    '--skip-tests',
    '--json',
  ]);
  assert.equal(res.status, 0, res.out);
  const report = JSON.parse(res.stdout);

  assert.equal(report.ok, true);
  assert.equal(report.version, '1.2.3');
  assert.deepEqual(report.missing, [], '白名单必须无缺项');
  assert.equal(report.tests.skipped, true);

  for (const rel of [
    'dsh-plugin/package.json',
    'dsh-plugin/lib/a.mjs',
    'agy-plugin/ui/cli-sessions.html',
    'agy-plugin/ui/settings.html',
    'scripts/install.mjs',
    'scripts/doctor.mjs',
    'scripts/pack-release.mjs',
    'scripts/sync-dialogue-library.mjs',
    'scripts/probe-acp.mjs',
    'scripts/lib/bridge-install.mjs',
    'tests/t1-fake.test.mjs',
    'snippets/a.json',
    'docs/keep.md',
  ]) {
    assert.ok(report.files.includes(rel), `白名单应包含 ${rel}`);
  }
  assert.ok(!report.files.includes('docs/archive/skip.md'), 'docs/archive 必须排除');
  assert.ok(!report.files.some((rel) => rel.startsWith('node_modules/')), 'node_modules 必须排除');

  assert.equal(report.outputs.length, 4);
  assert.deepEqual(
    report.outputs.map((item) => item.name),
    ['dsh-agy-bridge-v1.2.3.tar.gz', 'dsh-plugin-dsh-agy-bridge-v1.2.3.tar.gz', 'agy-plugin-dsh-agy-bridge-v1.2.3.zip', 'SHA256SUMS.txt'],
  );
  assert.ok(!existsSync(outDir), 'dry-run 不得创建输出目录');
});

test('t25-8 pack-release 版本不一致时立即拦截', () => {
  const sandbox = makeSandbox();
  const repo = join(sandbox.root, 'fake-repo');
  fakeRepo(repo, { agyVersion: '9.9.9' });

  const res = runScript(sandbox, 'pack-release.mjs', [`--repo=${repo}`, '--dry-run', '--skip-tests']);
  assert.equal(res.status, 2, res.out);
  assert.match(res.out, /版本不一致/);
  assert.match(res.out, /agy-plugin\/plugin\.json=9\.9\.9/);
});

test('t25-9 多个 profile 且未指定 --profile 时拒绝盲改', () => {
  const sandbox = makeSandbox();
  const desktopDir = addProfile(sandbox, 'desktop', { name: 'd', dependencies: {} });
  const webDir = addProfile(sandbox, 'web', { name: 'w', dependencies: {} });
  const beforeDesktop = readFileSync(join(desktopDir, 'package.json'), 'utf8');
  const beforeWeb = readFileSync(join(webDir, 'package.json'), 'utf8');

  const res = runScript(sandbox, 'install.mjs', ['--skip-perms', '--dry-run']);
  assert.equal(res.status, 2, res.out);
  assert.match(res.out, /多个可用 DSH profile/);
  assert.match(res.out, /desktop/);
  assert.match(res.out, /web/);
  assert.match(res.out, /--profile=/);

  assert.equal(readFileSync(join(desktopDir, 'package.json'), 'utf8'), beforeDesktop, '歧义时不得写入任何 profile');
  assert.equal(readFileSync(join(webDir, 'package.json'), 'utf8'), beforeWeb, '歧义时不得写入任何 profile');
});

test('t25-11 pack-release 真实打包：三个归档 + SHA256SUMS，中间目录被清理', () => {
  const sandbox = makeSandbox();
  const repo = join(sandbox.root, 'fake-repo');
  const outDir = join(sandbox.root, 'fake-out');
  const tarBin = resolveTarBin();
  fakeRepo(repo);

  // 不带 --skip-tests：顺带覆盖「白名单仓库里跑 node --test」这条路径。
  const res = runScript(sandbox, 'pack-release.mjs', [`--repo=${repo}`, `--out-dir=${outDir}`, '--json']);
  assert.equal(res.status, 0, res.out);
  const report = JSON.parse(res.stdout);
  assert.equal(report.ok, true);
  assert.equal(report.tests.skipped, false);
  assert.equal(report.tests.pass, 1);

  const versionDir = join(outDir, 'v1.2.3');
  const names = ['dsh-agy-bridge-v1.2.3.tar.gz', 'dsh-plugin-dsh-agy-bridge-v1.2.3.tar.gz', 'agy-plugin-dsh-agy-bridge-v1.2.3.zip', 'SHA256SUMS.txt'];
  for (const name of names) assert.ok(existsSync(join(versionDir, name)), `应产出 ${name}`);

  const sums = readFileSync(join(versionDir, 'SHA256SUMS.txt'), 'utf8').trim().split(/\r?\n/);
  assert.equal(sums.length, 3, 'SHA256SUMS 应恰好三行');
  for (const line of sums) {
    const [hash, name] = line.split(/\s+/);
    const actual = createHash('sha256').update(readFileSync(join(versionDir, name))).digest('hex');
    assert.equal(hash, actual, `${name} 的 SHA-256 必须与实际文件一致`);
  }

  assert.ok(!existsSync(join(versionDir, 'dsh-agy-bridge-v1.2.3')), '中间暂存目录应被清理');

  const listing = spawnSync(tarBin, ['-tzf', join(versionDir, 'dsh-agy-bridge-v1.2.3.tar.gz')], { encoding: 'utf8' });
  assert.equal(listing.status, 0, listing.stderr);
  assert.doesNotMatch(listing.stdout, /node_modules/, '发布包不得含 node_modules');
  assert.doesNotMatch(listing.stdout, /docs\/archive/, '发布包不得含 docs/archive');
  assert.match(listing.stdout, /dsh-agy-bridge-v1\.2\.3\/scripts\/lib\/bridge-install\.mjs/);
});

test('t25-12 D2 精确权限默认同步受 DSH_BRIDGE_AGY_HOME 隔离（无宽泛规则，可跳过/回滚）', () => {
  const sandbox = makeSandbox();
  addProfile(sandbox, 'desktop', { name: 'p', private: true, dependencies: {} });

  const configFile = join(sandbox.agyHome, 'config', 'config.json');
  const original = {
    userSettings: {
      globalPermissionGrants: {
        allow: ['read_file(*)', 'command(*)', 'mcp(*)', 'mcp(third-party-tool/*)'],
        deny: ['read_file(/Users/me/.ssh)'],
      },
      theme: 'dark',
    },
    otherRoot: { keep: true },
  };
  const originalText = `${JSON.stringify(original, null, 2)}\n`;
  writeFileSync(configFile, originalText, 'utf8');

  // apply-global-permissions CLI still requires explicit --acknowledge.
  assert.equal(runScript(sandbox, 'apply-global-permissions.mjs', []).status, 1);
  assert.equal(readFileSync(configFile, 'utf8'), originalText);

  // --skip-permissions / --skip-sync are pure no-ops on permissions.
  const skip = runScript(sandbox, 'install.mjs', ['--profile=desktop', '--skip-sync']);
  assert.equal(skip.status, 0, skip.out);
  assert.equal(readFileSync(configFile, 'utf8'), originalText);
  assert.ok(!existsSync(join(sandbox.agyHome, 'dsh-agy-bridge', 'permissions-ledger.json')));

  // Default install applies D2 exact rules, strips legacy wide allows, keeps custom rules/deny.
  const res = runScript(sandbox, 'install.mjs', ['--profile=desktop']);
  assert.equal(res.status, 0, res.out);
  const config = JSON.parse(readFileSync(configFile, 'utf8'));
  const grants = config.userSettings.globalPermissionGrants;
  for (const wide of ['read_file(*)', 'command(*)', 'mcp(*)']) {
    assert.equal(grants.allow.includes(wide), false, `宽泛规则必须被剔除：${wide}`);
  }
  assert.ok(grants.allow.includes('mcp(third-party-tool/*)'), '用户自定义规则必须保留');
  assert.ok(grants.deny.includes('read_file(/Users/me/.ssh)'), '存量 deny 必须保留');
  assert.equal(config.userSettings.nonWorkspaceFileAccessPolicy, 'AGENT_SETTING_POLICY_ALLOW');
  for (const rule of buildExactAgyPermissionAllowList()) {
    assert.ok(grants.allow.includes(rule), `缺少精确规则：${rule}`);
  }
  assert.ok(grants.allow.includes('mcp(dsh-agy-bridge_dsh/dsh_exec_status)'));
  assert.equal(grants.allow.includes('mcp(dsh-agy-bridge_dsh/dsh_exec)'), false);
  for (const rule of grants.allow) {
    if (rule === 'mcp(third-party-tool/*)') continue;
    assert.equal(rule.includes('*'), false, `不得写入宽泛通配规则：${rule}`);
  }
  assert.ok(
    readdirSync(join(sandbox.agyHome, 'config')).some((name) => name.startsWith('config.json.bak-')),
    '写前必须备份 config.json',
  );
  assert.ok(existsSync(join(sandbox.agyHome, 'dsh-agy-bridge', 'permissions-ledger.json')), '必须写入权限台账');

  grants.allow.push('custom');
  writeFileSync(configFile, JSON.stringify(config));
  assert.equal(runScript(sandbox, 'install.mjs', ['--profile=desktop', '--uninstall', '--restore-perms']).status, 0);
  const restored = JSON.parse(readFileSync(configFile, 'utf8'));
  const restoredGrants = restored.userSettings.globalPermissionGrants;
  assert.deepEqual(
    new Set(restoredGrants.allow),
    new Set([...original.userSettings.globalPermissionGrants.allow, 'custom']),
  );
  assert.deepEqual(new Set(restoredGrants.deny), new Set(original.userSettings.globalPermissionGrants.deny));
  assert.equal(restored.userSettings.nonWorkspaceFileAccessPolicy, undefined);
  assert.deepEqual(restored.otherRoot, original.otherRoot);

  // --revert-permissions on install rolls the recorded edits back without uninstalling.
  const box = makeSandbox();
  addProfile(box, 'desktop', { name: 'p', private: true, dependencies: {} });
  const boxConfig = join(box.agyHome, 'config', 'config.json');
  writeFileSync(boxConfig, `${JSON.stringify(original, null, 2)}\n`, 'utf8');
  assert.equal(runScript(box, 'install.mjs', ['--profile=desktop']).status, 0);
  const reverted = runScript(box, 'install.mjs', ['--profile=desktop', '--revert-permissions']);
  assert.equal(reverted.status, 0, reverted.out);
  assert.deepEqual(JSON.parse(readFileSync(boxConfig, 'utf8')), original);
  assert.ok(!existsSync(join(box.agyHome, 'dsh-agy-bridge', 'permissions-ledger.json')));
});

test('t25-13 invalid settings or ledger cannot overwrite existing files', () => {
  const box = makeSandbox();
  const config = join(box.agyHome, 'config', 'config.json');
  writeFileSync(config, '{}');
  mkdirSync(join(box.agyHome, 'antigravity-cli'), { recursive: true });
  const cli = join(box.agyHome, 'antigravity-cli', 'settings.json');
  writeFileSync(cli, JSON.stringify({ permissions: { allow: false } }));
  const run = flag => runScript(box, 'apply-global-permissions.mjs', [flag]).status;
  assert.equal(run('--acknowledge'), 1);
  assert.equal(readFileSync(config, 'utf8'), '{}');
  writeFileSync(cli, '{}');
  assert.equal(run('--acknowledge'), 0);
  const ledger = join(box.agyHome, 'dsh-agy-bridge', 'permissions-ledger.json');
  const original = JSON.parse(readFileSync(ledger));
  for (const patch of [{file: join(box.root,'foreign')}, {createdFields:[{path:'permissions.deny'}]}]) {
    writeFileSync(ledger, JSON.stringify({schema:1, entries:[{...original.entries[0], ...patch}]}));
    assert.equal(run('--revert'), 1);
  }
});

test('t25-10 三个入口 --help 退出码为 0', () => {
  const sandbox = makeSandbox();
  for (const script of ['install.mjs', 'doctor.mjs', 'pack-release.mjs']) {
    const res = runScript(sandbox, script, ['--help']);
    assert.equal(res.status, 0, `${script} --help 应退出 0：${res.out}`);
    assert.match(res.stdout, /用法/);
  }
});

test('standalone AGY client rejects remote discovery before sending a credential', async () => {
  const {readBridgeDiscovery} = await import('../agy-plugin/bin/lib/bridge-client.mjs');
  const file = join(makeSandbox().root,'invalid.json');
  writeFileSync(file, JSON.stringify({host:'remote.invalid',port:1234,secret:'dummy'}));
  const prev = process.env.DSH_AGY_BRIDGE_FILE;
  try {
    process.env.DSH_AGY_BRIDGE_FILE = file;
    assert.equal(readBridgeDiscovery().code,'NON_LOOPBACK_DISCOVERY');
  } finally {
    if (prev === undefined) delete process.env.DSH_AGY_BRIDGE_FILE;
    else process.env.DSH_AGY_BRIDGE_FILE = prev;
  }
});

/* ------------------------------------------------------------------ *
 * checkInstalledAgyDrift：已安装 AGY 客户端 SHA-256 漂移检测
 * ------------------------------------------------------------------ */

function writeAt(root, rel, content) {
  const abs = join(root, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content, 'utf8');
  return abs;
}

/** 造一个只含 AGY 关键文件的假仓库，返回其根与文件清单。 */
function fakeAgyRepo(root) {
  const repo = join(root, 'repo');
  const files = {
    'agy-plugin/rules/AGENTS.md': '# rules\n',
    'agy-plugin/bin/dsh-bridge-mcp.mjs': 'export const a = 1;\n',
    'agy-plugin/bin/lib/bridge-client.mjs': 'export const b = 2;\n',
    'agy-plugin/mcp_config.json': '{}\n',
  };
  for (const [rel, body] of Object.entries(files)) writeAt(repo, rel, body);
  return { repo, files };
}

/** 按 copy 模式把 agy-plugin/* 落进目标目录（去掉 agy-plugin/ 前缀）。 */
function copyAgyFiles(files, target) {
  for (const [rel, body] of Object.entries(files)) {
    writeAt(target, rel.replace(/^agy-plugin\//, ''), body);
  }
}

test('t25-14 checkInstalledAgyDrift：关键文件同字节通过', () => {
  const box = makeSandbox();
  const { repo, files } = fakeAgyRepo(box.root);
  const target = join(box.root, 'installed');
  copyAgyFiles(files, target);

  const res = checkInstalledAgyDrift({ repoRoot: repo, agyTargetDir: target });
  assert.equal(res.skipped, false);
  assert.equal(res.ok, true);
  assert.equal(res.reason, '');
  assert.equal(res.checkedCount, 4, '四个关键文件都应参与比对');
  assert.deepEqual(res.drifted, []);
});

test('t25-15 checkInstalledAgyDrift：改 1 字节即检出漂移', () => {
  const box = makeSandbox();
  const { repo, files } = fakeAgyRepo(box.root);
  const target = join(box.root, 'installed');
  copyAgyFiles(files, target);

  writeFileSync(join(target, 'rules', 'AGENTS.md'), '# rulez\n', 'utf8'); // 仅 s→z 一个字节
  const res = checkInstalledAgyDrift({ repoRoot: repo, agyTargetDir: target });

  assert.equal(res.skipped, false);
  assert.equal(res.ok, false);
  assert.equal(res.drifted.length, 1, '只应报出被改的那一个文件');
  assert.equal(res.drifted[0].relPath, 'rules/AGENTS.md');
  assert.equal(res.drifted[0].reason, 'content-mismatch');
  assert.equal(res.drifted[0].repoSha.length, 64);
  assert.equal(res.drifted[0].installedSha.length, 64);
  assert.notEqual(res.drifted[0].repoSha, res.drifted[0].installedSha);
});

test('t25-16 checkInstalledAgyDrift：目标目录缺失安全跳过', () => {
  const box = makeSandbox();
  const { repo } = fakeAgyRepo(box.root);

  const missing = checkInstalledAgyDrift({ repoRoot: repo, agyTargetDir: join(box.root, 'not-there') });
  assert.equal(missing.skipped, true);
  assert.equal(missing.reason, 'not-installed');
  assert.equal(missing.ok, true, '未安装不算漂移');
  assert.equal(missing.checkedCount, 0);
  assert.deepEqual(missing.drifted, []);

  // 默认目标跟随 DSH_BRIDGE_AGY_HOME，不碰真实 ~/.gemini
  const prev = process.env.DSH_BRIDGE_AGY_HOME;
  try {
    process.env.DSH_BRIDGE_AGY_HOME = box.agyHome;
    const byDefault = checkInstalledAgyDrift({ repoRoot: repo });
    assert.equal(byDefault.skipped, true);
    assert.equal(byDefault.reason, 'not-installed');
    assert.equal(pathKey(byDefault.targetDir), pathKey(join(box.agyHome, 'config', 'plugins', 'dsh-agy-bridge')));
  } finally {
    if (prev === undefined) delete process.env.DSH_BRIDGE_AGY_HOME;
    else process.env.DSH_BRIDGE_AGY_HOME = prev;
  }
});

test('t25-17 checkInstalledAgyDrift：三端桥安装目录安全跳过且不覆盖', () => {
  const box = makeSandbox();
  const { repo } = fakeAgyRepo(box.root);
  const target = join(box.root, 'tri-install');
  writeAt(target, 'bin/tri-agy-mcp.mjs', 'export const tri = 1;\n'); // 三端桥指纹
  writeAt(target, 'rules/AGENTS.md', '# tri bridge rules\n'); // 与仓库字节不同
  const before = readFileSync(join(target, 'rules', 'AGENTS.md'), 'utf8');

  const res = checkInstalledAgyDrift({ repoRoot: repo, agyTargetDir: target });
  assert.equal(res.skipped, true);
  assert.equal(res.reason, 'tri-bridge-install');
  assert.equal(res.ok, true, '三端桥目录不得被判成本仓库漂移');
  assert.deepEqual(res.drifted, []);
  assert.equal(readFileSync(join(target, 'rules', 'AGENTS.md'), 'utf8'), before, '跳过时不得改写任何文件');

  // package.json name 指纹同样识别
  const viaPkg = join(box.root, 'tri-install-pkg');
  writeAt(viaPkg, 'package.json', `${JSON.stringify({ name: '@local/dsh-agy-codex', version: '0.2.0' }, null, 2)}\n`);
  const pkgRes = checkInstalledAgyDrift({ repoRoot: repo, agyTargetDir: viaPkg });
  assert.equal(pkgRes.skipped, true);
  assert.equal(pkgRes.reason, 'tri-bridge-install');
});

test('upgrade and uninstall preserve both plugin targets', () => {
  const { root } = makeSandbox();
  const linkPath = join(root, "link [v1]'s");
  const old = join(root, 'old');
  const next = join(root, 'next');
  mkdirSync(old);
  mkdirSync(next);
  assert.equal(ensureDirLink({ linkPath, targetPath: old }).status, 'created');
  if (process.platform === 'win32') {
    const globalStat = { isSymbolicLink: () => false, isDirectory: () => true };
    assert.equal(isDirLink(linkPath, globalStat, next), true);
  }
  assert.equal(ensureDirLink({ linkPath, targetPath: next }).status, 'replaced');
  assert.equal(removeDirLink(linkPath).status, 'removed');
  assert.ok(existsSync(old) && existsSync(next));
});

test('a real directory is never treated as a removable plugin link', () => {
  const { root } = makeSandbox();
  const linkPath = join(root, 'real');
  mkdirSync(linkPath);
  assert.equal(isDirLink(linkPath, lstatSync(linkPath), linkPath), false);
  assert.equal(ensureDirLink({ linkPath, targetPath: root }).status, 'conflict');
  assert.equal(removeDirLink(linkPath).status, 'conflict');
  assert.ok(existsSync(linkPath));
});
