#!/usr/bin/env node
/**
 * 标准化发布打包器（零依赖：只用 node: 内置模块与系统自带 tar）。
 *
 * 流水线：
 *   1) 双端版本一致性强校验（dsh-plugin/package.json · agy-plugin/plugin.json · 根 package.json）
 *   2) UI 产物新鲜度锁（开发机检测到 esbuild 时自动重建）并校验体积 / 未转义闭合标签
 *   3) 全量单测 + 隐私门禁（node --test，含 t24 指纹扫描）
 *   4) 按白名单归档，产出四类文件到 build/release/v<version>/：
 *        dsh-agy-bridge-v<version>.tar.gz          完整免构建发行包（解压即可 node scripts/install.mjs）
 *        dsh-plugin-dsh-agy-bridge-v<version>.tar.gz  独立 DSH 组合包
 *        agy-plugin-dsh-agy-bridge-v<version>.zip  纯 agy-plugin 运行时包（解压到 AGY 插件目录）
 *        SHA256SUMS.txt                            三个归档的 SHA-256
 *
 * 白名单说明：除计划列出的路径外，额外收入 scripts/lib/*.mjs（安装器/体检器的共享依赖）、
 * pack-release.mjs 自身与 tests/**，保证解压后的发行包内 `npm test`、`npm run release:pack`
 * 不会指向不存在的文件；其余构建产物与内部文档（docs/archive/）一律不入包。
 *
 * 用法：
 *   node scripts/pack-release.mjs [--dry-run] [--skip-tests] [--json]
 *                                  [--repo=<仓库根>] [--out-dir=<输出目录>]
 *
 * 退出码：0 = 成功；1 = 打包 / 测试执行失败；2 = 前置校验失败（版本不一致、白名单缺文件等）。
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

import {
  REPO_ROOT,
  UI_ARTIFACT_FILES,
  collectFiles,
  formatBytes,
  readJsonSafe,
  removeDirSafe,
  toPosix,
  validateUiArtifact,
} from './lib/bridge-install.mjs';

const HELP = `用法: node scripts/pack-release.mjs [选项]

选项:
  --dry-run              只校验 + 列出白名单与将产出的文件，不写入、不打包
  --skip-tests           跳过全量单测（--dry-run 排障时常用；正式发版不要跳）
  --json                 以 JSON 输出结果（进度仍走 stderr）
  --repo=<路径>          指定仓库根目录（默认脚本所在仓库；供单测用临时仓库）
  --out-dir=<路径>       指定输出根目录（默认 <repo>/build/release）
  --help, -h             显示本帮助

退出码: 0 成功 · 1 打包/测试失败 · 2 前置校验失败
`;

const SCRIPT_FILES = [
  'install.mjs',
  'upgrade-to-tri.mjs',
  'doctor.mjs',
  'pack-release.mjs',
  'sync-dialogue-library.mjs',
  'probe-acp.mjs',
  'apply-global-permissions.mjs',
  'sync-installed-agy-plugin.mjs',
  'gate-and-sync.mjs',
  'report-economics.mjs',
  'scan-agy-risk-control.mjs',
  'build-mcp-app.mjs',
];

let jsonMode = false;

function info(message) {
  if (jsonMode) process.stderr.write(`${message}\n`);
  else console.log(message);
}

function warn(message) {
  process.stderr.write(`⚠ ${message}\n`);
}

function fail(message) {
  process.stderr.write(`✗ ${message}\n`);
}

function tail(text, maxLines = 40) {
  const lines = String(text || '').trimEnd().split(/\r?\n/);
  return lines.slice(Math.max(0, lines.length - maxLines)).join('\n');
}

function parseArgs(argv) {
  const opts = { dryRun: false, skipTests: false, json: false, help: false, repo: '', outDir: '' };
  const errors = [];
  for (const arg of argv) {
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--skip-tests') opts.skipTests = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg.startsWith('--repo=')) opts.repo = arg.slice('--repo='.length).trim();
    else if (arg.startsWith('--out-dir=')) opts.outDir = arg.slice('--out-dir='.length).trim();
    else errors.push(`未知参数：${arg}`);
  }
  return { opts, errors };
}

/** 读取并交叉校验三处版本号；不一致立即返回问题清单。 */
function readVersions(repoRoot) {
  const sources = [
    { rel: 'dsh-plugin/package.json', label: 'dsh-plugin/package.json', optional: false },
    { rel: 'agy-plugin/plugin.json', label: 'agy-plugin/plugin.json', optional: false },
    { rel: 'package.json', label: 'package.json', optional: false },
  ];
  const versions = [];
  const problems = [];
  for (const source of sources) {
    const abs = join(repoRoot, source.rel);
    if (!existsSync(abs)) {
      if (!source.optional) problems.push(`缺少 ${source.label}`);
      continue;
    }
    const read = readJsonSafe(abs);
    if (!read.ok) {
      problems.push(`${source.label} 不是合法 JSON：${read.error.message}`);
      continue;
    }
    const raw = read.value && read.value.version;
    if (raw === undefined || raw === null || String(raw).trim() === '') {
      if (!source.optional) problems.push(`${source.label} 缺少 version`);
      continue;
    }
    versions.push({ label: source.label, version: String(raw).trim() });
  }
  if (problems.length) return { ok: false, problems };
  if (versions.length < 2) return { ok: false, problems: ['至少需要 dsh-plugin 与 agy-plugin 两处 version 才能交叉校验'] };

  const distinct = [...new Set(versions.map((item) => item.version))];
  if (distinct.length > 1) {
    return {
      ok: false,
      problems: [
        `版本不一致：${versions.map((item) => `${item.label}=${item.version}`).join(' · ')}`,
        '请先同步版本号（dsh-plugin/package.json、agy-plugin/plugin.json、根 package.json）再打包。',
      ],
    };
  }
  const version = distinct[0];
  if (!/^[0-9A-Za-z][0-9A-Za-z.+-]*$/.test(version)) {
    return { ok: false, problems: [`版本号含不安全字符（无法用于文件名）：${version}`] };
  }
  return { ok: true, version, versions };
}

/** UI 产物：开发机（有 esbuild）先重建，再校验体积与闭合标签转义。 */
function prepareUi(repoRoot, opts) {
  const artifacts = UI_ARTIFACT_FILES.map((rel) => join(repoRoot, 'agy-plugin', ...rel.split('/')));
  const buildScript = join(repoRoot, 'scripts', 'build-mcp-app.mjs');
  const hasEsbuild = existsSync(join(repoRoot, 'node_modules', 'esbuild', 'package.json'));
  let rebuilt = false;

  if (opts.dryRun) {
    info(
      `  · UI 重建：${hasEsbuild ? '开发机可重建（dry-run 跳过实际执行）' : '未安装 esbuild，将使用已提交产物'}（${UI_ARTIFACT_FILES.length} 个产物）`,
    );
  } else if (existsSync(buildScript)) {
    const res = spawnSync(process.execPath, [buildScript], {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: 120000,
      windowsHide: true,
    });
    const combined = `${res.stdout || ''}${res.stderr || ''}`;
    if (res.status === 0) {
      rebuilt = true;
    } else if (/Cannot find package|ERR_MODULE_NOT_FOUND/i.test(combined)) {
      info('  · 未检测到 esbuild，跳过 UI 重建（使用已提交产物；仅贡献者需要 npm install）');
    } else {
      return { ok: false, problems: [`UI 重建失败：\n${tail(combined, 20)}`] };
    }
  } else {
    info('  · 未找到 scripts/build-mcp-app.mjs，跳过 UI 重建');
  }

  const missing = artifacts.filter((file) => !existsSync(file));
  if (missing.length) {
    return {
      ok: false,
      problems: missing.map(
        (file) => `缺少 UI 产物：${toPosix(file)}\n  → 在仓库根目录运行 npm run build:ui`,
      ),
    };
  }
  const problems = [];
  let size = 0;
  let closers = 0;
  for (const file of artifacts) {
    const checked = validateUiArtifact(file);
    if (!checked.ok) {
      problems.push(`${toPosix(file)}：${checked.reason}`);
      continue;
    }
    size += checked.size;
    closers += checked.closers || 0;
  }
  if (problems.length) return { ok: false, problems };
  return { ok: true, size, closers, rebuilt, hasEsbuild };
}

function runTests(repoRoot) {
  const rels = collectFiles(join(repoRoot, 'tests'), { predicate: (rel, name) => name.endsWith('.test.mjs') }).map((rel) =>
    join('tests', rel),
  );
  if (!rels.length) return { ok: false, detail: 'tests/ 下没有 *.test.mjs', stdout: '', stderr: '' };
  // 剥掉 NODE_TEST_CONTEXT：本脚本自身可能被 node --test 拉起（例如 t25 的回归用例），
  // 若把该变量透传给子测试进程，Node 会改走 v8 序列化协议、不再打印 "ℹ pass" 摘要。
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const res = spawnSync(process.execPath, ['--test', ...rels], {
    cwd: repoRoot,
    encoding: 'utf8',
    env,
    maxBuffer: 256 * 1024 * 1024,
    timeout: 900000,
    windowsHide: true,
  });
  const stdout = res.stdout || '';
  const stderr = res.stderr || '';
  if (res.error) return { ok: false, detail: `spawn 错误：${res.error.message}`, stdout, stderr };
  if (res.status !== 0) return { ok: false, detail: `node --test 退出码 ${res.status}`, stdout, stderr };
  const match = /(?:ℹ|#)\s+pass\s+(\d+)/.exec(stdout);
  return { ok: true, pass: match ? Number(match[1]) : null, files: rels.length, stdout, stderr };
}

/** 严格白名单：返回 {files, missing}，任何缺失都视为校验失败。 */
function buildWhitelist(repoRoot) {
  const files = [];
  const missing = [];

  const add = (rel) => {
    const abs = join(repoRoot, rel);
    let ok = false;
    try {
      ok = statSync(abs).isFile();
    } catch {
      ok = false;
    }
    if (ok) files.push(rel);
    else missing.push(rel);
  };
  const addTree = (dirRel, options = {}) => {
    const abs = join(repoRoot, dirRel);
    if (!existsSync(abs)) {
      missing.push(`${dirRel}/`);
      return;
    }
    for (const rel of collectFiles(abs, options)) files.push(`${dirRel}/${rel}`);
  };

  for (const rel of [
    'dsh-plugin/package.json',
    'dsh-plugin/index.js',
    'dsh-plugin/cordis.patch.yml',
    'agy-plugin/plugin.json',
    'agy-plugin/mcp_config.json',
    'agy-plugin/hooks.json',
    'README.md',
    'README.en.md',
    'LICENSE',
    'package.json',
  ]) {
    add(rel);
  }

  for (const rel of UI_ARTIFACT_FILES) add(`agy-plugin/${rel}`);

  for (const module of ['host-progress.mjs','wait-contract.mjs','progress-rules/index.mjs']) {
    const rel = 'dsh-plugin/lib/' + module;
    if (!existsSync(join(repoRoot,rel))) missing.push(rel);
  }
  addTree('dsh-plugin/lib', { predicate: (rel, name) => name.endsWith('.mjs') });
  addTree('agy-plugin/bin');
  addTree('agy-plugin/rules', { predicate: (rel, name) => name.endsWith('.md') });
  addTree('agy-plugin/ui/src');
  addTree('dsh-mcp-compat', { predicate: (rel, name) => name.endsWith('.mjs') });
  if (existsSync(join(repoRoot, 'contracts'))) addTree('contracts');
  addTree('scripts/lib', { predicate: (rel, name) => name.endsWith('.mjs') });
  addTree('snippets');
  addTree('docs', { predicate: (rel, name) => name.endsWith('.md'), skipDirs: ['archive', 'docs/archive'] });
  addTree('tests');
  for (const rel of SCRIPT_FILES) add(`scripts/${rel}`);
  if (existsSync(join(repoRoot, 'scripts/ledger-report.mjs'))) add('scripts/ledger-report.mjs');

  return { files: [...new Set(files)].sort(), missing: [...new Set(missing)].sort() };
}

function archiveNames(version) {
  return {
    tar: `dsh-agy-bridge-v${version}.tar.gz`,
    dsh: 'dsh-plugin-dsh-agy-bridge-v' + version + '.tar.gz',
    zip: `agy-plugin-dsh-agy-bridge-v${version}.zip`,
    sums: 'SHA256SUMS.txt',
  };
}

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function resolveTarBin() {
  if (process.platform === 'win32') {
    const sysTar = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
    if (existsSync(sysTar)) return sysTar;
  }
  return 'tar';
}

function stageAndPack({ repoRoot, outRoot, version, files }) {
  const versionDir = join(outRoot, `v${version}`);
  const archiveName = `dsh-agy-bridge-v${version}`;
  const stageDir = join(versionDir, archiveName);
  const names = archiveNames(version);
  const tarBin = resolveTarBin();
  const problems = [];

  // 安全边界：只清理我们自己命名的 v<version> 目录。
  if (basename(versionDir) !== `v${version}`) return { ok: false, problems: ['内部错误：输出目录名与版本不匹配'] };
  removeDirSafe(versionDir);
  mkdirSync(stageDir, { recursive: true });

  for (const rel of files) {
    const dest = join(stageDir, rel);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(join(repoRoot, rel), dest);
  }

  const tarPath = join(versionDir, names.tar);
  const tarRes = spawnSync(tarBin, ['-czf', tarPath, '-C', versionDir, archiveName], { encoding: 'utf8', windowsHide: true });
  if (tarRes.error || tarRes.status !== 0) {
    problems.push(
      `tar 打包失败：${tarRes.error ? tarRes.error.message : tarRes.stderr || `退出码 ${tarRes.status}`}\n` +
        '  需要系统自带 tar（Windows 10/11、macOS、Linux 均内置）。',
    );
  }

  const dshPath = join(versionDir, names.dsh);
  const dshRes = spawnSync(tarBin, ['-czf', dshPath, '-C', join(stageDir, 'dsh-plugin'), '.'], { encoding: 'utf8', windowsHide: true });
  if (dshRes.status !== 0) problems.push('DSH tar failed: ' + (dshRes.error || dshRes.stderr));

  const zipPath = join(versionDir, names.zip);
  const agyStageDir = join(stageDir, 'agy-plugin');
  let zipRes = spawnSync(tarBin, ['--format=zip', '-cf', zipPath, '-C', agyStageDir, '.'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  if ((zipRes.error || zipRes.status !== 0) && process.platform !== 'win32') {
    // Linux 默认 GNU tar 不支持 --format=zip，回退调用系统 zip。
    zipRes = spawnSync('zip', ['-rq', zipPath, '.'], {
      cwd: agyStageDir,
      encoding: 'utf8',
    });
  }
  if (zipRes.error || zipRes.status !== 0) {
    problems.push(`zip 打包失败：${zipRes.error ? zipRes.error.message : zipRes.stderr || `退出码 ${zipRes.status}`}`);
  }
  if (problems.length) return { ok: false, problems };

  const sumsPath = join(versionDir, names.sums);
  writeFileSync(
    sumsPath,
    `${sha256(tarPath)}  ${names.tar}\n${sha256(zipPath)}  ${names.zip}\n${sha256(dshPath)}  ${names.dsh}\n`,
    'utf8',
  );

  const outputs = [tarPath, dshPath, zipPath, sumsPath].map((abs) => ({
    name: basename(abs),
    path: toPosix(abs),
    size: statSync(abs).size,
    ...(abs === sumsPath ? {} : { sha256: sha256(abs) }),
  }));

  // 中间目录不保留：发行目录里只留两个包 + 校验和。
  removeDirSafe(stageDir);
  return { ok: true, outputs, versionDir: toPosix(versionDir) };
}

function printPlan(files, outRoot, version) {
  console.log(`[dry-run] 白名单 ${files.length} 个文件：`);
  for (const rel of files) console.log(`  + ${rel}`);
  const names = archiveNames(version);
  console.log('\n将产出（本次未写入）：');
  console.log(`  ${toPosix(join(outRoot, `v${version}`, names.tar))}   （完整免构建发行包）`);
  console.log('  ' + names.dsh + ' (DSH)');
  console.log(`  ${toPosix(join(outRoot, `v${version}`, names.zip))}   （纯 agy-plugin 运行时包）`);
  console.log(`  ${toPosix(join(outRoot, `v${version}`, names.sums))}`);
}

function main() {
  const { opts, errors } = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(HELP);
    return 0;
  }
  jsonMode = opts.json;
  if (errors.length) {
    for (const err of errors) fail(err);
    return 2;
  }

  const repoRoot = opts.repo ? resolve(opts.repo) : REPO_ROOT;
  if (!existsSync(join(repoRoot, 'dsh-plugin')) || !existsSync(join(repoRoot, 'agy-plugin'))) {
    fail(`不是有效的仓库根目录：${toPosix(repoRoot)}`);
    return 2;
  }

  const result = { ok: false, mode: opts.dryRun ? 'dry-run' : 'release', repo: toPosix(repoRoot) };
  info(`[pack-release] ${opts.dryRun ? 'dry-run（零写入）' : '正式打包'} · ${result.repo}`);

  // 1) 版本锁
  const versionInfo = readVersions(repoRoot);
  if (!versionInfo.ok) {
    for (const problem of versionInfo.problems) fail(problem);
    return 2;
  }
  result.version = versionInfo.version;
  result.versions = versionInfo.versions;
  info(`[1/4] 版本锁通过：${versionInfo.version}（${versionInfo.versions.length} 处声明一致）`);

  // 2) UI 新鲜度
  const ui = prepareUi(repoRoot, opts);
  if (!ui.ok) {
    for (const problem of ui.problems) fail(problem);
    return 2;
  }
  result.ui = {
    files: UI_ARTIFACT_FILES.map((rel) => `agy-plugin/${rel}`),
    file: `agy-plugin/${UI_ARTIFACT_FILES[0]}`,
    size: ui.size,
    closers: ui.closers,
    rebuilt: ui.rebuilt,
  };
  info(`[2/4] UI 产物校验通过：${formatBytes(ui.size)}${ui.rebuilt ? '（已重建）' : '（使用现有产物）'}`);

  // 3) 单测 + 隐私门禁
  if (opts.skipTests) {
    result.tests = { skipped: true };
    info('[3/4] 单测与隐私门禁：--skip-tests 跳过');
  } else {
    info('[3/4] 运行单测与隐私门禁 …');
    const tests = runTests(repoRoot);
    result.tests = { skipped: false, ok: tests.ok, files: tests.files || 0, pass: tests.pass ?? null };
    if (!tests.ok) {
      fail(`单测 / 隐私门禁失败：${tests.detail}`);
      const combined = `${tests.stdout}\n${tests.stderr}`;
      // TAP failures can be hundreds of lines before the final summary.
      const failures = combined.split(/\r?\n/).filter(line => /^\s*(?:not ok |✖ )/.test(line));
      if (failures.length) process.stderr.write(failures.slice(0, 20).join('\n') + '\n');
      if (combined.trim()) process.stderr.write(`${tail(combined, 60)}\n`);
      return 1;
    }
    info(`[3/4] 单测与隐私门禁通过${tests.pass == null ? '' : `（${tests.pass} pass）`}`);
  }

  // 4) 白名单 + 归档
  const whitelist = buildWhitelist(repoRoot);
  result.files = whitelist.files;
  result.missing = whitelist.missing;
  if (whitelist.missing.length) {
    fail(`白名单缺文件（${whitelist.missing.length}）：${whitelist.missing.join(', ')}`);
    return 2;
  }
  info(`[4/4] 白名单 ${whitelist.files.length} 个文件`);

  const outRoot = opts.outDir ? resolve(opts.outDir) : join(repoRoot, 'build', 'release');

  if (opts.dryRun) {
    const names = archiveNames(versionInfo.version);
    result.outputs = [
      { name: names.tar, path: toPosix(join(outRoot, `v${versionInfo.version}`, names.tar)) },
      { name: names.dsh, path: toPosix(join(outRoot, "v" + versionInfo.version, names.dsh)) },
      { name: names.zip, path: toPosix(join(outRoot, `v${versionInfo.version}`, names.zip)) },
      { name: names.sums, path: toPosix(join(outRoot, `v${versionInfo.version}`, names.sums)) },
    ];
    result.ok = true;
    if (jsonMode) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    else printPlan(whitelist.files, outRoot, versionInfo.version);
    return 0;
  }

  const pack = stageAndPack({ repoRoot, outRoot, version: versionInfo.version, files: whitelist.files });
  if (!pack.ok) {
    for (const problem of pack.problems) fail(problem);
    return 1;
  }
  result.outputs = pack.outputs;
  result.versionDir = pack.versionDir;
  result.ok = true;

  if (jsonMode) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return 0;
  }
  console.log(`\n[pack-release] 完成 → ${pack.versionDir}`);
  for (const output of pack.outputs) {
    console.log(`  ✓ ${output.name}  ${formatBytes(output.size)}${output.sha256 ? `  sha256:${output.sha256.slice(0, 16)}…` : ''}`);
  }
  console.log('  提示：完整包解压后直接 node scripts/install.mjs；AGY 运行时包解压到 AGY 插件目录。');
  return 0;
}

process.exitCode = main();
