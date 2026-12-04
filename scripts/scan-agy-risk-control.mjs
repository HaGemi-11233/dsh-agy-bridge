#!/usr/bin/env node
/**
 * 扫描 AGY CLI/ACP 日志，统计 Stage 1/2/3 风控触发率。
 *
 * 用法：
 *   node scripts/scan-agy-risk-control.mjs
 *   node scripts/scan-agy-risk-control.mjs --dir=C:/Users/me/.gemini/antigravity-cli/log
 *   node scripts/scan-agy-risk-control.mjs --write=C:/Users/me/.dsh/agy-risk-control-stats.json
 *   node scripts/scan-agy-risk-control.mjs --strict   # 日志目录缺失时按失败处理（退出码 2）
 *
 * 不加 --write 时只输出到 stdout，不落盘。
 *
 * 首次安装的机器通常还没有日志目录：默认宽松模式输出
 *   { "files": 0, "skipped": true, "reason": "log_dir_not_found" }
 * 并以退出码 0 结束，避免 gate-and-sync.mjs 在第 2 步误报；只有显式 --strict 才返回 2。
 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import {
  createRiskControlStats,
  finalizeRiskControlStats,
  mergeRiskControlStats,
  parseRiskControlLog,
} from '../dsh-plugin/lib/risk-control-stats.mjs';

const USAGE = `用法: node scripts/scan-agy-risk-control.mjs [--dir=<路径>] [--write=<文件>] [--strict]

  --dir=<路径>    日志目录（默认 $AGY_CLI_LOG_DIR 或 ~/.gemini/antigravity-cli/log）
  --write=<文件>  额外把 JSON 结果写入文件
  --strict        日志目录不存在时视为失败（退出码 2）
  --help, -h      显示本帮助
`;

const args = process.argv.slice(2);

if (args.includes('--help') || args.includes('-h')) {
  process.stdout.write(USAGE);
  process.exitCode = 0;
} else {
  process.exitCode = main();
}

function main() {
  const dirArg = args.find((a) => a.startsWith('--dir='))?.slice('--dir='.length) || '';
  const writeArg = args.find((a) => a.startsWith('--write='))?.slice('--write='.length) || '';
  const strict = args.includes('--strict');
  const agyHome = process.env.DSH_BRIDGE_AGY_HOME ? resolve(process.env.DSH_BRIDGE_AGY_HOME) : join(homedir(), '.gemini');
  const dir = dirArg || process.env.AGY_CLI_LOG_DIR || join(agyHome, 'antigravity-cli', 'log');

  let files = [];
  try {
    files = readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.log'));
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      // 首次安装尚无日志目录：默认不算失败，--strict 才报 2。
      const payload = {
        generatedAt: new Date().toISOString(),
        dir,
        files: 0,
        skipped: true,
        reason: 'log_dir_not_found',
      };
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
      if (writeArg) writePayload(writeArg, payload);
      if (strict) {
        console.error(`日志目录不存在（--strict 视为失败）：${dir}`);
        return 2;
      }
      return 0;
    }
    console.error(`无法读取日志目录：${dir} (${err?.message || err})`);
    return 2;
  }

  const stats = createRiskControlStats();
  for (const file of files) {
    const fileStats = createRiskControlStats();
    parseRiskControlLog(readFileSync(join(dir, file), 'utf8'), fileStats);
    fileStats.files = 1;
    mergeRiskControlStats(stats, fileStats);
  }
  stats.files = files.length;
  finalizeRiskControlStats(stats);

  const payload = { generatedAt: new Date().toISOString(), dir, ...stats };
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  if (writeArg) writePayload(writeArg, payload);
  return 0;
}

function writePayload(writeArg, payload) {
  mkdirSync(dirname(writeArg), { recursive: true });
  writeFileSync(writeArg, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
}
