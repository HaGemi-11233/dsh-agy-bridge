/**
 * 桥接审计日志经济性统计（纯函数，零副作用）。
 *
 * 数据源：`~/.dsh/dsh-agy-bridge-audit.jsonl`（及其轮转副本 `.1`）。
 * 轮转口径见 `bridge-store.mjs`：超过 `maxAuditBytes` 时把当前文件 rename 成 `.1`，
 * 因此统计必须**同时**读 `.1` 与主文件，否则跨轮转的窗口会凭空丢掉前半段。
 *
 * 铁律：
 * - 只输出**聚合数字**，永不回吐原文（subject / error / textPreview 一律不落统计结果）；
 * - 坏 JSON 行容错跳过，不因一行脏数据整体失败；
 * - 只读文件尾部 `maxBytesPerFile`，防止大文件把统计脚本拖死。
 */
import { closeSync, openSync, readSync, statSync } from 'node:fs';

export const DEFAULT_AUDIT_WINDOW_MS = 24 * 3600_000;
export const DEFAULT_MAX_BYTES_PER_FILE = 5 * 1024 * 1024;
export const TOP_ERROR_CODES_LIMIT = 5;

/** 常用窗口别名 → 毫秒。`all` 表示不设下限。 */
export const WINDOW_PRESETS = Object.freeze({
  '1h': 3600_000,
  '24h': 24 * 3600_000,
  '7d': 7 * 24 * 3600_000,
  all: 0,
});

/**
 * 把 `--window 24h` 之类的别名解析成毫秒。
 * @param {string|number} value
 * @returns {number} 毫秒；`all`/非法值返回 0
 */
export function parseWindowMs(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  const key = String(value ?? '').trim().toLowerCase();
  if (key === '') return DEFAULT_AUDIT_WINDOW_MS;
  if (Object.prototype.hasOwnProperty.call(WINDOW_PRESETS, key)) return WINDOW_PRESETS[key];
  const match = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)$/.exec(key);
  if (match) {
    const unit = { ms: 1, s: 1000, m: 60_000, h: 3600_000, d: 86_400_000 }[match[2]];
    return Math.round(Number(match[1]) * unit);
  }
  return DEFAULT_AUDIT_WINDOW_MS;
}

/**
 * 从文件尾部读取至多 `maxBytes` 字节并按行切分。
 * 起点不在文件开头时，丢弃第一条（可能被截断的）残缺行。
 * @returns {string[]}
 */
function readTailLines(filePath, maxBytes) {
  let stat;
  try {
    stat = statSync(filePath);
  } catch {
    return [];
  }
  if (!stat.isFile() || stat.size <= 0) return [];
  const size = Math.min(stat.size, Math.max(1, Math.floor(maxBytes)));
  const start = stat.size - size;
  let fd;
  try {
    fd = openSync(filePath, 'r');
  } catch {
    return [];
  }
  try {
    const buf = Buffer.allocUnsafe(size);
    const read = readSync(fd, buf, 0, size, start);
    let text = buf.subarray(0, read).toString('utf8');
    if (start > 0) {
      const nl = text.indexOf('\n');
      text = nl >= 0 ? text.slice(nl + 1) : '';
    }
    return text.split('\n').filter((line) => line.trim() !== '');
  } catch {
    return [];
  } finally {
    try {
      closeSync(fd);
    } catch {
      /* ignore */
    }
  }
}

function round4(value) {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 10_000) / 10_000;
}

function ratio(numerator, denominator) {
  const base = Number(denominator) || 0;
  if (base <= 0) return 0;
  return round4(Number(numerator) / base);
}

function toNumber(value) {
  const num = Number(value);
  return Number.isFinite(num) ? num : 0;
}

/**
 * 汇总一个窗口内的桥接经济性指标。
 *
 * @param {object} [options]
 * @param {string} options.auditFile 审计文件绝对路径
 * @param {number} [options.windowMs] 统计窗口（毫秒）；0 表示不过滤时间
 * @param {number} [options.now] 窗口右端（毫秒时间戳）
 * @param {number} [options.maxBytesPerFile] 单文件最多读取的尾部长
 * @returns {object}
 */
export function summarizeBridgeAudit({
  auditFile = '',
  windowMs = DEFAULT_AUDIT_WINDOW_MS,
  now = Date.now(),
  maxBytesPerFile = DEFAULT_MAX_BYTES_PER_FILE,
} = {}) {
  const window = Math.max(0, Number(windowMs) || 0);
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const windowStart = window > 0 ? nowMs - window : 0;

  const files = auditFile ? [`${auditFile}.1`, auditFile] : [];
  const filesRead = [];
  let linesRead = 0;
  let badLines = 0;
  let skippedNoTimestamp = 0;
  let skippedOutOfWindow = 0;

  const events = [];
  for (const file of files) {
    const lines = readTailLines(file, maxBytesPerFile);
    if (lines.length === 0) continue;
    filesRead.push(file);
    for (const line of lines) {
      linesRead += 1;
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        badLines += 1;
        continue;
      }
      if (!record || typeof record !== 'object') {
        badLines += 1;
        continue;
      }
      const ts = Date.parse(String(record.at || ''));
      if (!Number.isFinite(ts)) {
        skippedNoTimestamp += 1;
        continue;
      }
      if (window > 0 && (ts < windowStart || ts > nowMs)) {
        skippedOutOfWindow += 1;
        continue;
      }
      if (!Number.isFinite(ts)) {
        skippedNoTimestamp += 1;
        continue;
      }
      events.push(record);
    }
  }

  // ---- agy_run ----
  const agyRuns = events.filter((event) => event.type === 'agy_run');
  const okCount = agyRuns.filter((event) => event.ok === true).length;
  const failCount = agyRuns.length - okCount;
  const resumeCount = agyRuns.filter((event) => event.resume === true).length;
  const autoResumeCount = agyRuns.filter((event) => event.autoResumed === true).length;
  const retriedCount = agyRuns.filter((event) => event.retried === true).length;
  const retryRecoveredCount = agyRuns.filter(
    (event) => event.retried === true && event.ok === true,
  ).length;

  const autoResumeReasons = {};
  for (const event of agyRuns) {
    if (event.autoResumed !== true) continue;
    const reason = String(event.autoResumeReason || 'unknown');
    autoResumeReasons[reason] = (autoResumeReasons[reason] || 0) + 1;
  }

  const errorCodeCounts = new Map();
  for (const event of agyRuns) {
    if (event.ok === true) continue;
    const code = String(event.code || 'UNKNOWN');
    errorCodeCounts.set(code, (errorCodeCounts.get(code) || 0) + 1);
  }
  const topErrorCodes = [...errorCodeCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, TOP_ERROR_CODES_LIMIT)
    .map(([code, count]) => ({ code, count }));

  // ---- tokens ----
  const hasUsage = (event) =>
    event.inputTokens != null ||
    event.outputTokens != null ||
    event.cachedReadTokens != null ||
    event.totalTokens != null;
  const usageRows = agyRuns.filter(hasUsage);
  const inputTokens = usageRows.reduce((sum, event) => sum + toNumber(event.inputTokens), 0);
  const cachedReadTokens = usageRows.reduce((sum, event) => sum + toNumber(event.cachedReadTokens), 0);
  const outputTokens = usageRows.reduce((sum, event) => sum + toNumber(event.outputTokens), 0);
  const partialUsageSavedRows = usageRows.filter((event) => event.ok === false).length;

  // ---- delegation (dsh_exec) ----
  const execRuns = events.filter((event) => event.type === 'dsh_exec');
  const execOkCount = execRuns.filter((event) => event.ok === true).length;
  const execDeniedCount = execRuns.filter((event) => String(event.code || '') === 'EXEC_DENIED').length;
  const execTimeoutCount = execRuns.filter(
    (event) => String(event.code || '') === 'EXEC_TIMEOUT',
  ).length;

  // ---- forward delegation (AGY → DSH：create_dsh_session / dsh_wait) ----
  // 与 agy_run 同口径：只做聚合数字。dsh_wait 事件本身不含消息原文，这里也只按数字求和。
  const createSessions = events.filter((event) => event.type === 'create_dsh_session');
  const dshWaits = events.filter((event) => event.type === 'dsh_wait');
  const completedCount = dshWaits.filter(
    (event) => String(event.status || '') === 'completed',
  ).length;
  const stillRunningCount = dshWaits.filter(
    (event) => String(event.status || '') === 'still_running',
  ).length;
  const stalledCount = dshWaits.filter((event) => String(event.status || '') === 'stalled').length;
  const totalElapsedSec = round4(
    dshWaits.reduce((sum, event) => sum + toNumber(event.elapsedSec), 0),
  );
  const omittedIntermediateCount = dshWaits.reduce(
    (sum, event) => sum + toNumber(event.omittedIntermediateCount),
    0,
  );
  const totalReturnedChars = dshWaits.reduce((sum, event) => sum + toNumber(event.returnedChars), 0);

  return {
    windowMs: window,
    windowStart,
    now: nowMs,
    filesRead,
    linesRead,
    badLines,
    skippedNoTimestamp,
    skippedOutOfWindow,
    agyRun: {
      total: agyRuns.length,
      okCount,
      failCount,
      failureRate: ratio(failCount, agyRuns.length),
      resumeCount,
      resumeRate: ratio(resumeCount, agyRuns.length),
      autoResumeCount,
      autoResumeRate: ratio(autoResumeCount, agyRuns.length),
      autoResumeReasons,
      retriedCount,
      retryRecoveredCount,
      acpFallbackCount: agyRuns.filter((event) => String(event.fallbackFrom || '') === 'acp').length,
      // Issue #1：通道回退与模型级回退分开计数，双回退会同时计入两者。
      modelFallbackCount: agyRuns.filter((event) => {
        if (String(event.modelFallbackFrom || '').trim()) return true;
        const from = String(event.fallbackFrom || '').trim();
        return Boolean(from) && from !== 'acp';
      }).length,
      modelSwitchFailedCount: agyRuns.filter((event) => event.modelSwitchFailed === true).length,
      quotaDowngradedCount: agyRuns.filter((event) => event.quotaDowngraded === true).length,
      budgetHintFiredCount: events.filter(
        (event) => event.type === 'agy_run_budget_hint' || event.budgetHintFired === true,
      ).length,
      topErrorCodes,
    },
    tokens: {
      rowsWithUsage: usageRows.length,
      inputTokens,
      cachedReadTokens,
      outputTokens,
      partialUsageSavedRows,
      cacheHitRate: ratio(cachedReadTokens, inputTokens + cachedReadTokens),
    },
    delegation: {
      dshExecCount: execRuns.length,
      dshExecOkCount: execOkCount,
      dshExecDeniedCount: execDeniedCount,
      dshExecTimeoutCount: execTimeoutCount,
      execToAgyRatio: ratio(execRuns.length, agyRuns.length),
    },
    forwardDelegation: {
      dshSessionCount: createSessions.length,
      dshWaitCount: dshWaits.length,
      completedCount,
      stillRunningCount,
      stalledCount,
      totalElapsedSec,
      avgElapsedSec: ratio(totalElapsedSec, dshWaits.length),
      omittedIntermediateCount,
      totalReturnedChars,
    },
  };
}

/** 把统计结果压成一行中文摘要（供 `agy_bridge_status` / `/bridge/stats` 复用）。 */
export function formatBridgeStatsLine(stats) {
  if (!stats || !stats.agyRun) return '';
  const { agyRun, tokens, delegation } = stats;
  const pct = (value) => `${Math.round((Number(value) || 0) * 100)}%`;
  const fd = stats.forwardDelegation;
  const parts = [
    `近窗 agy_run ${agyRun.total} 次（失败 ${pct(agyRun.failureRate)}）`,
    `续接 ${pct(agyRun.resumeRate)}`,
    `缓存命中 ${pct(tokens.cacheHitRate)}`,
    `重试挽回 ${agyRun.retryRecoveredCount}`,
    `dsh_exec/agy_run ${delegation.execToAgyRatio}`,
  ];
  // 零值不出现：保持旧摘要文本对既有断言/人读都稳定。
  if (Number(agyRun.acpFallbackCount) > 0) parts.push(`ACP 回退 ${agyRun.acpFallbackCount}`);
  if (Number(agyRun.modelFallbackCount) > 0) parts.push(`模型回退 ${agyRun.modelFallbackCount}`);
  if (Number(agyRun.modelSwitchFailedCount) > 0) {
    parts.push(`模型切换失败 ${agyRun.modelSwitchFailedCount}`);
  }
  if (fd && (fd.dshSessionCount > 0 || fd.dshWaitCount > 0)) {
    parts.push(
      `正向委派 ${fd.dshSessionCount} 会话/${fd.dshWaitCount} 等待（完工 ${fd.completedCount}）`,
    );
  }
  return parts.join(' · ');
}
