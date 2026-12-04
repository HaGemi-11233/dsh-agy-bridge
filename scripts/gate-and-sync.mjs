#!/usr/bin/env node
/**
 * 一条命令跑完「单测 → 风控扫描 → 同步 AGY 插件」。
 *
 * 动机（对应 `docs/routing-rules.md` §10 与 282:10 的历史 `run_command` 惯性）：
 * 收口门槛本来是三条独立命令，模型图省事就退化成连续多次 `run_command`。
 * 提供一个「一次调用、默认静默、失败才放大」的入口，比在规则里反复叮嘱更有效：
 *
 *   dsh_exec({ file: "scripts/gate-and-sync.mjs", cwd: "<repo>" })
 *
 * 输出策略：全绿只打 ≤10 行摘要；某一步失败就打印该步的完整 stderr 与 stdout 尾部，
 * 一步失败立即停下（后面的步骤没有意义）。
 *
 * 用法：
 *   node scripts/gate-and-sync.mjs              # 默认紧凑
 *   node scripts/gate-and-sync.mjs --verbose    # 逐步实时打印
 *   node scripts/gate-and-sync.mjs --skip-tests
 *   node scripts/gate-and-sync.mjs --skip-sync
 *   node scripts/gate-and-sync.mjs --dry-run    # 传给同步步骤，只列不写
 */
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const argv = process.argv.slice(2);
const verbose = argv.includes('--verbose');
const skipTests = argv.includes('--skip-tests');
const skipSync = argv.includes('--skip-sync');
const dryRun = argv.includes('--dry-run');

function listTestFiles() {
  try {
    return readdirSync(join(REPO_ROOT, 'tests'))
      .filter((name) => name.endsWith('.test.mjs'))
      .sort()
      .map((name) => join('tests', name));
  } catch {
    return [];
  }
}

/** 从 `node --test` 的 TAP 摘要里取通过/失败数（取不到就不报）。 */
function parseTestCounts(stdout) {
  const pick = (label) => {
    const match = new RegExp(`^\\u2139 ${label} (\\d+)$`, 'm').exec(stdout);
    return match ? Number(match[1]) : null;
  };
  return { pass: pick('pass'), fail: pick('fail') };
}

/** 从同步脚本输出里取文件计数。 */
function parseSyncCounts(stdout) {
  const match = /同步完成：(\d+) 个文件（新增 (\d+)/.exec(stdout);
  if (match) return { total: Number(match[1]), added: Number(match[2]) };
  const dry = /计划同步 (\d+) 个文件（新增 (\d+)/.exec(stdout);
  if (dry) return { total: Number(dry[1]), added: Number(dry[2]) };
  return null;
}

function stepList() {
  const steps = [];
  if (!skipTests) {
    const files = listTestFiles();
    steps.push({
      key: 'tests',
      label: '单测',
      cmd: process.execPath,
      args: ['--test', ...files],
      detail: (stdout) => {
        const { pass, fail } = parseTestCounts(stdout);
        if (pass == null) return '';
        return `${pass} pass${fail ? ` / ${fail} fail` : ''}`;
      },
    });
  }
  steps.push({
    key: 'risk',
    label: '风控扫描',
    cmd: process.execPath,
    args: [join('scripts', 'scan-agy-risk-control.mjs')],
    detail: () => '',
  });
  if (!skipSync) {
    steps.push({
      key: 'sync',
      label: '同步 AGY 插件',
      cmd: process.execPath,
      args: [join('scripts', 'sync-installed-agy-plugin.mjs'), ...(dryRun ? ['--dry-run'] : [])],
      detail: (stdout) => {
        const counts = parseSyncCounts(stdout);
        return counts ? `${counts.total} 文件 / 新增 ${counts.added}` : '';
      },
    });
  }
  return steps;
}

function tail(text, maxLines = 40) {
  const lines = String(text || '').trimEnd().split('\n');
  return lines.slice(Math.max(0, lines.length - maxLines)).join('\n');
}

function main() {
  const steps = stepList();
  const total = steps.length;
  if (total === 0) {
    console.log('[gate] 无事可做（--skip-tests 与 --skip-sync 同时给出）');
    return 0;
  }

  const startedAt = Date.now();
  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index];
    const prefix = `[gate] ${index + 1}/${total} ${step.label}`;
    if (verbose) console.log(`${prefix} … 运行中`);
    const stepStart = Date.now();
    const res = spawnSync(step.cmd, step.args, {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      env: process.env,
    });
    const elapsed = ((Date.now() - stepStart) / 1000).toFixed(1);
    const stdout = res.stdout || '';
    const stderr = res.stderr || '';
    const ok = res.status === 0 && !res.error;

    if (verbose && stdout.trim()) console.log(stdout.trimEnd());

    if (!ok) {
      const detail = step.detail(stdout);
      console.error(`${prefix} … 失败（${elapsed}s${detail ? `，${detail}` : ''}）`);
      if (res.error) console.error(`  spawn 错误：${res.error.message}`);
      if (stderr.trim()) console.error(`--- stderr ---\n${tail(stderr, 80)}`);
      if (stdout.trim()) console.error(`--- stdout(尾部) ---\n${tail(stdout, 40)}`);
      console.error(`[gate] 已停在 ${step.label}；后续步骤未执行。`);
      return res.status || 1;
    }

    const detail = step.detail(stdout);
    console.log(`${prefix} … OK（${elapsed}s${detail ? `，${detail}` : ''}）`);
  }

  const totalElapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
  console.log(`[gate] 全绿 · ${total} 步 / ${totalElapsed}s${dryRun ? '（dry-run，未写入）' : ''}`);
  return 0;
}

process.exitCode = main();
