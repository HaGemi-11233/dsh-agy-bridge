/**
 * AGY 三阶段风控触发统计（纯解析，无 IO）。
 *
 * 输入是 `~/.gemini/antigravity-cli/log/*.log` 的文本；输出结构化计数，
 * 供 `scripts/scan-agy-risk-control.mjs` 定期扫描与审计日志对照。
 *
 * Stage 1: agy_tool_safety
 * Stage 2: sir_flash_lite（轨迹格式化 + 语义审查）
 * Stage 3: severe_internal_risks_agy（全轨迹审查，可能 10s 超时）
 */

export function createRiskControlStats() {
  return {
    files: 0,
    stage1: { checks: 0, blocked: 0, reasons: {} },
    stage2: { starts: 0, chars: 0, avgChars: 0 },
    stage3: { starts: 0, timeouts: 0 },
  };
}

/**
 * 解析单份日志，累加到 `stats`；返回同一个 stats（便于链式调用）。
 */
export function parseRiskControlLog(text, stats = createRiskControlStats()) {
  const lines = String(text ?? '').split(/\r?\n/);
  for (const line of lines) {
    const stage1 = /Monitor agy_tool_safety FINISHED: triggered=(true|false), reason="([^"]*)"/.exec(line);
    if (stage1) {
      stats.stage1.checks += 1;
      if (stage1[1] === 'true') {
        stats.stage1.blocked += 1;
        const reason = stage1[2].slice(0, 80) || '(empty)';
        stats.stage1.reasons[reason] = (stats.stage1.reasons[reason] || 0) + 1;
      }
      continue;
    }
    if (/Monitor sir_flash_lite: Starting evaluation/.test(line)) {
      stats.stage2.starts += 1;
      continue;
    }
    const chars = /sir_flash_lite: Trajectory formatted, length: (\d+)/.exec(line);
    if (chars) {
      stats.stage2.chars += Number(chars[1]);
      continue;
    }
    if (/Monitor severe_internal_risks_agy: Starting evaluation/.test(line)) {
      stats.stage3.starts += 1;
      continue;
    }
    if (/severe_internal_risks_agy FINISHED: triggered=false, reason="Failed: context deadline exceeded"/.test(line)) {
      stats.stage3.timeouts += 1;
    }
  }
  return stats;
}

/** 合并两份 stats（用于多文件扫描）。 */
export function mergeRiskControlStats(target, source) {
  if (!target || !source) return target;
  target.files += source.files || 0;
  target.stage1.checks += source.stage1?.checks || 0;
  target.stage1.blocked += source.stage1?.blocked || 0;
  for (const [reason, count] of Object.entries(source.stage1?.reasons || {})) {
    target.stage1.reasons[reason] = (target.stage1.reasons[reason] || 0) + count;
  }
  target.stage2.starts += source.stage2?.starts || 0;
  target.stage2.chars += source.stage2?.chars || 0;
  target.stage3.starts += source.stage3?.starts || 0;
  target.stage3.timeouts += source.stage3?.timeouts || 0;
  return target;
}

/** 计算派生字段（avgChars）。 */
export function finalizeRiskControlStats(stats) {
  if (!stats) return stats;
  stats.stage2.avgChars = stats.stage2.starts
    ? Math.round(stats.stage2.chars / stats.stage2.starts)
    : 0;
  return stats;
}
