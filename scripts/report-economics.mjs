#!/usr/bin/env node
/**
 * 桥接经济性体检（只读）。
 *
 * 一次调用输出审计日志窗口内的聚合指标：续接率、缓存命中率、失败率、重试挽回、
 * `dsh_exec : agy_run` 比值。**只出数字，不出原文**——审计里的 subject / error /
 * textPreview 一概不打印。
 *
 * 为什么默认路径写死在脚本里、不接受 `--file`：
 * `dsh_exec` 的安全预检（`exec-delegate.mjs` 的 `CREDENTIAL_DIR_RE`）会拒绝任何
 * 参数含 `.dsh` 的调用。把默认值放进脚本内部，AGY 就能用
 * `dsh_exec({file:'scripts/report-economics.mjs', args:['--window','24h']})` 一次拿到
 * 体检数据，而不必放宽凭据目录拒绝规则。
 *
 * 用法：
 *   node scripts/report-economics.mjs                 # 默认 24h
 *   node scripts/report-economics.mjs --window 7d
 *   node scripts/report-economics.mjs --window all --json
 *
 * 环境变量（仅供测试/本地排障，正常调用不要设置）：
 *   DSH_BRIDGE_AUDIT_FILE=<path>  覆盖审计文件路径
 */
import { homedir } from 'node:os';
import { basename, join } from 'node:path';

import {
  DEFAULT_AUDIT_WINDOW_MS,
  formatBridgeStatsLine,
  parseWindowMs,
  summarizeBridgeAudit,
} from '../dsh-plugin/lib/audit-stats.mjs';

const DEFAULT_AUDIT_FILE = join(homedir(), '.dsh', 'dsh-agy-bridge-audit.jsonl');

function parseArgs(argv) {
  const opts = { window: DEFAULT_AUDIT_WINDOW_MS, windowLabel: '24h', json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i] || '');
    if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--window') {
      const value = String(argv[i + 1] || '');
      i += 1;
      opts.window = parseWindowMs(value);
      opts.windowLabel = value || '24h';
    } else if (arg.startsWith('--window=')) {
      const value = arg.slice('--window='.length);
      opts.window = parseWindowMs(value);
      opts.windowLabel = value || '24h';
    } else {
      // 位置参数一律拒绝：避免有人顺手把绝对路径（含 .dsh）塞进来。
      throw new Error(`不认识的参数：${arg}（本脚本不接受路径参数，审计文件位置固定在脚本内）`);
    }
  }
  return opts;
}

function printHuman(stats, windowLabel) {
  const { agyRun, tokens, delegation } = stats;
  const fd = stats.forwardDelegation || {};
  const pct = (value) => `${Math.round((Number(value) || 0) * 100)}%`;
  // 只有正向委派、没有 agy_run 时也算「有数据」，否则会把纯 DSH 委派窗口误报成空。
  const hasData =
    agyRun.total + delegation.dshExecCount + (fd.dshSessionCount || 0) + (fd.dshWaitCount || 0) > 0;
  const lines = [
    `[桥接经济性] 窗口 ${windowLabel}（${hasData ? '有数据' : '无数据'}，读 ${stats.filesRead.length} 个文件 / ${stats.linesRead} 行）`,
    `  agy_run     ${agyRun.total} 次 · 失败 ${agyRun.failCount}（${pct(agyRun.failureRate)}）· 续接 ${agyRun.resumeCount}（${pct(agyRun.resumeRate)}）· 自动续接 ${agyRun.autoResumeCount}`,
    `  重试        ${agyRun.retriedCount} 次 · 挽回 ${agyRun.retryRecoveredCount} 次 · ACP→CLI 回退 ${agyRun.acpFallbackCount} 次`,
    `  配额降档    ${agyRun.quotaDowngradedCount} 次 · 预算提示触发 ${agyRun.budgetHintFiredCount} 次`,
    `  token       输入 ${tokens.inputTokens} · 缓存读 ${tokens.cachedReadTokens} · 输出 ${tokens.outputTokens} · 缓存命中 ${pct(tokens.cacheHitRate)}`,
    `  失败行 usage ${tokens.partialUsageSavedRows} 行保住`,
    `  dsh_exec    ${delegation.dshExecCount} 次（成功 ${delegation.dshExecOkCount} / 拒绝 ${delegation.dshExecDeniedCount} / 超时 ${delegation.dshExecTimeoutCount}）· dsh_exec:agy_run = ${delegation.execToAgyRatio}`,
    `  正向委派    DSH 会话 ${fd.dshSessionCount ?? 0} 次 · 等待 ${fd.dshWaitCount ?? 0} 次（完工 ${fd.completedCount ?? 0} / 续等 ${fd.stillRunningCount ?? 0} / 卡死 ${fd.stalledCount ?? 0}）· 均耗 ${Number(fd.avgElapsedSec || 0).toFixed(1)}s · 省略中间消息 ${fd.omittedIntermediateCount ?? 0} 条 · 回传 ${fd.totalReturnedChars ?? 0} chars`,
  ];
  if (agyRun.topErrorCodes.length > 0) {
    lines.push(`  主要错误    ${agyRun.topErrorCodes.map((item) => `${item.code}×${item.count}`).join(' · ')}`);
  }
  if (stats.badLines > 0) lines.push(`  坏行        ${stats.badLines} 行已跳过`);
  lines.push(`  一行摘要    ${formatBridgeStatsLine(stats)}`);
  return lines.join('\n');
}

function main(argv) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    console.error(`[report-economics] ${err?.message || err}`);
    return 2;
  }
  if (opts.help) {
    console.log(
      [
        '用法: node scripts/report-economics.mjs [--window 1h|24h|7d|all] [--json]',
        '只读；输出聚合统计，不含任何审计原文。',
      ].join('\n'),
    );
    return 0;
  }

  const auditFile = String(process.env.DSH_BRIDGE_AUDIT_FILE || '') || DEFAULT_AUDIT_FILE;
  const stats = summarizeBridgeAudit({ auditFile, windowMs: opts.window, now: Date.now() });

  if (opts.json) {
    // 只出文件名：完整路径含用户名与 .dsh，没有必要递给调用方。
    const safe = { ...stats, filesRead: stats.filesRead.map((file) => basename(file)) };
    console.log(JSON.stringify({ windowLabel: opts.windowLabel, ...safe }, null, 2));
  } else {
    console.log(printHuman(stats, opts.windowLabel));
  }
  return 0;
}

process.exitCode = main(process.argv.slice(2));
