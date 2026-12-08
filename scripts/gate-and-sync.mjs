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
 * 输出策略：全绿只打 ≤10 行摘要；某一步失败就打印该步的结构化结论
 * （分类 / 首个失败 / 代码锚点 / 尾部日志 / 全量日志路径），一步失败立即停下。
 *
 * 执行与摘要统一交给 `scripts/lib/gate-summary.mjs`：stdout / stderr 各自按**字节**
 * 预算截断，全量落 `.gate-logs/*.log`，并绑定 `candidateSnapshot`
 * （gitHead + dirtyFiles + dirtyHash），让同一份候选代码上的结果可互相印证。
 *
 * 用法：
 *   node scripts/gate-and-sync.mjs              # 默认紧凑
 *   node scripts/gate-and-sync.mjs --verbose    # 逐步实时打印
 *   node scripts/gate-and-sync.mjs --skip-tests
 *   node scripts/gate-and-sync.mjs --skip-sync
 *   node scripts/gate-and-sync.mjs --dry-run    # 传给同步步骤，只列不写
 *   node scripts/gate-and-sync.mjs --with-doctor        # 追加 doctor 自检阶段
 *   node scripts/gate-and-sync.mjs --json               # 只输出结构化门禁摘要
 *   node scripts/gate-and-sync.mjs --snapshot-id <id>   # 钉住候选快照标识
 *   node scripts/gate-and-sync.mjs --timeout-ms 600000  # 单阶段超时
 *   node scripts/gate-and-sync.mjs --log-dir <dir>      # 全量日志目录
 */
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_STAGE_TIMEOUT_MS,
  EXIT_CATEGORY,
  readCandidateSnapshot,
  runGateStages,
} from './lib/gate-summary.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const DEFAULT_LOG_DIR = join(REPO_ROOT, '.gate-logs');
const argv = process.argv.slice(2);

// ------------------------------------------------------------------ 参数解析

function hasFlag(name) {
  return argv.includes(name);
}

/** 支持 `--flag value` 与 `--flag=value` 两种写法。 */
function flagValue(name) {
  const eq = argv.find((arg) => arg.startsWith(`${name}=`));
  if (eq) return eq.slice(name.length + 1);
  const at = argv.indexOf(name);
  if (at >= 0 && at + 1 < argv.length && !argv[at + 1].startsWith('--')) return argv[at + 1];
  return null;
}

const verbose = hasFlag('--verbose');
const jsonOut = hasFlag('--json');
const skipTests = hasFlag('--skip-tests');
const skipSync = hasFlag('--skip-sync');
const dryRun = hasFlag('--dry-run');
const withDoctor = hasFlag('--with-doctor');
const snapshotId = flagValue('--snapshot-id');
const logDir = flagValue('--log-dir') || DEFAULT_LOG_DIR;

function positiveInt(raw, fallback) {
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? Math.round(value) : fallback;
}

const stageTimeoutMs = positiveInt(flagValue('--timeout-ms'), DEFAULT_STAGE_TIMEOUT_MS);

// ---------------------------------------------------------------- 阶段清单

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
  const text = String(stdout || '');
  const pick = (label) => {
    const prefix = `ℹ ${label} `;
    const line = text
      .split('\n')
      .map((entry) => entry.trim())
      .find((entry) => entry.startsWith(prefix));
    if (!line) return null;
    const digits = line.match(/[0-9]+/g);
    return digits && digits.length ? Number(digits[0]) : null;
  };
  return { pass: pick('pass'), fail: pick('fail') };
}

/** 在 `marker` 之后紧邻的数字（用于 `同步完成：N 个文件（新增 M`）。 */
function digitsAfter(text, marker) {
  const source = String(text || '');
  const at = source.indexOf(marker);
  if (at < 0) return null;
  const digits = source.slice(at + marker.length).match(/^[0-9]+/);
  return digits ? Number(digits[0]) : null;
}

/** 从同步脚本输出里取文件计数。 */
function parseSyncCounts(stdout) {
  const text = String(stdout || '');
  const total = digitsAfter(text, '同步完成：') ?? digitsAfter(text, '计划同步 ');
  if (total == null) return null;
  const added = digitsAfter(text, '（新增 ') ?? digitsAfter(text, '（新增');
  return { total, added: added == null ? null : added };
}

/** 从 `doctor.mjs --json` 里取汇总；退回文本行解析。 */
function parseDoctorSummary(stdout) {
  const text = String(stdout || '');
  try {
    const report = JSON.parse(text);
    if (report && report.summary) return report.summary;
  } catch {
    /* 非 JSON，退回文本解析 */
  }
  const line = text.split('\n').find((entry) => entry.indexOf('汇总') >= 0);
  if (!line) return null;
  const digits = line.match(/[0-9]+/g) || [];
  if (digits.length < 3) return null;
  return { ok: Number(digits[0]), warn: Number(digits[1]), fail: Number(digits[2]) };
}

function stepList() {
  const steps = [];
  if (!skipTests) {
    const files = listTestFiles();
    steps.push({
      key: 'tests',
      label: '单测',
      name: 'unit-tests',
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
    name: 'risk-scan',
    cmd: process.execPath,
    args: [join('scripts', 'scan-agy-risk-control.mjs')],
    detail: () => '',
  });
  if (withDoctor) {
    steps.push({
      key: 'doctor',
      label: '自检 doctor',
      name: 'doctor',
      cmd: process.execPath,
      args: [join('scripts', 'doctor.mjs'), '--json'],
      detail: (stdout) => {
        const summary = parseDoctorSummary(stdout);
        return summary ? `${summary.ok} 通过 / ${summary.warn} 警告 / ${summary.fail} 失败` : '';
      },
    });
  }
  if (!skipSync) {
    steps.push({
      key: 'sync',
      label: '同步 AGY 插件',
      name: 'sync-plugin',
      cmd: process.execPath,
      args: [join('scripts', 'sync-installed-agy-plugin.mjs'), ...(dryRun ? ['--dry-run'] : [])],
      detail: (stdout) => {
        const counts = parseSyncCounts(stdout);
        if (!counts) return '';
        return `${counts.total} 文件${counts.added == null ? '' : ` / 新增 ${counts.added}`}`;
      },
    });
  }
  return steps;
}

// ------------------------------------------------------------------ 输出

function classifyLabel(category) {
  switch (category) {
    case EXIT_CATEGORY.NOT_STARTED:
      return 'not_started（进程未启动）';
    case EXIT_CATEGORY.TIMEOUT:
      return 'timeout（超时被终止）';
    case EXIT_CATEGORY.ASSERTION_FAILED:
      return 'assertion_failed（断言失败）';
    case EXIT_CATEGORY.RUNTIME_ERROR:
      return 'runtime_error（运行时错误）';
    default:
      return category;
  }
}

function printFailure(prefix, record, step, detail, elapsed) {
  console.error(`${prefix} … 失败（${elapsed}s${detail ? `，${detail}` : ''}）`);
  console.error(`  分类：${classifyLabel(record.exitCategory)}`);
  const code = record.exitCode === null ? 'null' : record.exitCode;
  console.error(`  退出码：${code}${record.signal ? `（被 ${record.signal} 终止）` : ''}`);
  if (record.firstFailure && record.firstFailure.assertion) {
    console.error(`  首个失败：${record.firstFailure.assertion}`);
  }
  if (record.firstFailure && record.firstFailure.sourceAnchor) {
    console.error(`  代码锚点：${record.firstFailure.sourceAnchor}`);
  }
  if (record.stderrTail && record.stderrTail.trim()) {
    console.error('--- stderr(尾部) ---');
    console.error(record.stderrTail);
  }
  if (record.stdoutTail && record.stdoutTail.trim()) {
    console.error('--- stdout(尾部) ---');
    console.error(record.stdoutTail);
  }
  console.error(`  完整日志：${record.fullLogPath ?? '(未落盘)'}`);
  console.error(`[gate] 已停在 ${step.label}；后续步骤未执行。`);
}

// ------------------------------------------------------------------- 主流程

async function main() {
  const steps = stepList();
  const snapshot = readCandidateSnapshot({ cwd: REPO_ROOT, snapshotId });
  const total = steps.length;

  if (total === 0) {
    if (jsonOut) {
      console.log(JSON.stringify({ candidateSnapshot: snapshot, overallPassed: true, stages: [] }, null, 2));
    } else {
      console.log('[gate] 无事可做（--skip-tests 与 --skip-sync 同时给出）');
    }
    return 0;
  }

  const startedAt = Date.now();
  let failure = null;

  if (verbose && !jsonOut) {
    const head = snapshot.gitHead ?? '未知';
    console.log(
      `[gate] 快照 ${snapshot.snapshotId}（git ${head}／dirty ${snapshot.dirtyFiles}／hash ${snapshot.dirtyHash}）`,
    );
  }

  const result = await runGateStages({
    stages: steps.map((step) => ({
      name: step.name,
      cmd: step.cmd,
      args: step.args,
      timeoutMs: stageTimeoutMs,
    })),
    cwd: REPO_ROOT,
    logDir,
    snapshot,
    stopOnFailure: true,
    onStageStart: ({ index }) => {
      if (verbose && !jsonOut) console.log(`[gate] ${index + 1}/${total} ${steps[index].label} … 运行中`);
    },
    onStage: (record, context) => {
      const step = steps[context.index];
      const detail = typeof step.detail === 'function' ? step.detail(context.stdout, context.stderr) : '';
      const elapsed = (record.elapsedMs / 1000).toFixed(1);
      const prefix = `[gate] ${context.index + 1}/${total} ${step.label}`;
      if (record.exitCategory === EXIT_CATEGORY.PASSED) {
        if (jsonOut) return;
        console.log(`${prefix} … OK（${elapsed}s${detail ? `，${detail}` : ''}）`);
        return;
      }
      failure = record;
      if (jsonOut) return;
      printFailure(prefix, record, step, detail, elapsed);
    },
  });

  const totalElapsed = ((Date.now() - startedAt) / 1000).toFixed(1);

  if (jsonOut) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.overallPassed) {
    console.log(`[gate] 全绿 · ${total} 步 / ${totalElapsed}s${dryRun ? '（dry-run，未写入）' : ''}`);
  }

  if (result.overallPassed) return 0;
  // 保持原语义：失败时用该步退出码，取不到（超时 / 未启动）就退 1。
  return (failure && failure.exitCode) || 1;
}

process.exitCode = await main();
