import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createRiskControlStats,
  finalizeRiskControlStats,
  mergeRiskControlStats,
  parseRiskControlLog,
} from '../dsh-plugin/lib/risk-control-stats.mjs';

test('parseRiskControlLog: Stage 1/2/3 计数与拦截原因', () => {
  const text = [
    'I1202 14:27:47.106313 runner.go:961] Monitor agy_tool_safety FINISHED: triggered=true, reason="unsupported_tool: call_mcp_tool", duration=1ms',
    'I1202 14:27:47.106313 runner.go:961] Monitor agy_tool_safety FINISHED: triggered=false, reason="", duration=1ms',
    'I1202 14:27:47.106313 llm_monitor.go:447] LLM Monitor sir_flash_lite: Starting evaluation',
    'I1202 14:27:47.111765 llm_monitor.go:758] LLM Monitor sir_flash_lite: Trajectory formatted, length: 47633',
    'I1202 14:27:49.062460 llm_monitor.go:447] LLM Monitor severe_internal_risks_agy: Starting evaluation',
    'I1202 14:27:59.063617 runner.go:961] Monitor severe_internal_risks_agy FINISHED: triggered=false, reason="Failed: context deadline exceeded", duration=10.0004132s',
  ].join('\n');

  const stats = parseRiskControlLog(text);
  assert.equal(stats.stage1.checks, 2);
  assert.equal(stats.stage1.blocked, 1);
  assert.equal(stats.stage1.reasons['unsupported_tool: call_mcp_tool'], 1);
  assert.equal(stats.stage2.starts, 1);
  assert.equal(stats.stage2.chars, 47633);
  assert.equal(stats.stage3.starts, 1);
  assert.equal(stats.stage3.timeouts, 1);
  finalizeRiskControlStats(stats);
  assert.equal(stats.stage2.avgChars, 47633);
});

test('mergeRiskControlStats: 多文件累加', () => {
  const a = parseRiskControlLog('Monitor sir_flash_lite: Starting evaluation');
  a.files = 1;
  const b = parseRiskControlLog('Monitor sir_flash_lite: Starting evaluation\nLLM Monitor sir_flash_lite: Trajectory formatted, length: 100');
  b.files = 1;
  const total = mergeRiskControlStats(createRiskControlStats(), a);
  mergeRiskControlStats(total, b);
  assert.equal(total.files, 2);
  assert.equal(total.stage2.starts, 2);
  assert.equal(total.stage2.chars, 100);
  finalizeRiskControlStats(total);
  assert.equal(total.stage2.avgChars, 50);
});
