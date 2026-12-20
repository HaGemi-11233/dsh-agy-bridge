/**
 * Backlog-1 route 1 acceptance tests: native AGY session per-step / per-turn
 * token usage visualization (PostInvocation hook).
 *
 * Pure in-process tests (no subprocesses) so they can run in the sandbox.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildPostInvocationMarkdown,
  computeTokenMetrics,
  extractInvocationUsage,
  formatCompactTokens,
  formatUsageMarkdown,
  normalizeTokenMode,
  renderHitIndicator,
  renderMiniBar,
} from '../agy-plugin/bin/lib/token-usage-format.mjs';
import { processPostInvocation } from '../agy-plugin/bin/hook-post-invocation.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');

function planner(overrides = {}) {
  return {
    type: 'PLANNER_RESPONSE',
    step_index: 1,
    cache_read_tokens: 0,
    input_tokens: 0,
    output_tokens: 0,
    tool_calls: [],
    ...overrides,
  };
}

function userInput(content = 'hi') {
  return { type: 'USER_INPUT', content };
}

function transcriptText(events) {
  return events.map((event) => (
    typeof event === 'string' ? event : JSON.stringify(event)
  )).join('\n');
}

function approx(actual, expected, epsilon = 1e-9) {
  assert.ok(
    Math.abs(actual - expected) < epsilon,
    `expected ${actual} to be within ${epsilon} of ${expected}`,
  );
}

const P1 = planner({
  step_index: 1,
  cache_read_tokens: 1000,
  input_tokens: 100,
  output_tokens: 20,
  content: 'Reading the file.',
  tool_calls: [{ name: 'read_file' }],
});
const P2 = planner({
  step_index: 2,
  cache_read_tokens: 3000,
  input_tokens: 200,
  output_tokens: 80,
  content: 'All done.',
  tool_calls: [],
});
const P1_NO_TEXT = planner({
  step_index: 1,
  cache_read_tokens: 1000,
  input_tokens: 100,
  output_tokens: 20,
  tool_calls: [{ name: 'read_file' }],
});
const P2_NO_TEXT = planner({
  step_index: 2,
  cache_read_tokens: 3000,
  input_tokens: 200,
  output_tokens: 80,
  tool_calls: [],
});

const MULTI_STEP_FINAL_TEXT = transcriptText([
  userInput(),
  P1,
  { type: 'TOOL_RESULT', result: 'ok' },
  'not-json-line{{{',
  P2,
]);
const NON_FINAL_TEXT = transcriptText([userInput(), P1]);
const SINGLE_FINAL_TEXT = transcriptText([userInput(), P2]);
const NO_TEXT_NON_FINAL_TEXT = transcriptText([userInput(), P1_NO_TEXT]);
const NO_TEXT_SINGLE_FINAL_TEXT = transcriptText([userInput(), P2_NO_TEXT]);
const NO_TEXT_MULTI_FINAL_TEXT = transcriptText([
  userInput(),
  P1_NO_TEXT,
  P2_NO_TEXT,
]);

const P1_STEP_LINE = '🟢 模型调用 · 缓存 `1.0k` · 新输入 `100` · 输出 `20` · 命中 `90.9%`';
const P2_STEP_LINE = '🟢 模型调用 · 缓存 `3.0k` · 新输入 `200` · 输出 `80` · 命中 `93.8%`';
const SINGLE_TURN_LINE = '🟢 本轮模型调用 · 缓存 `3.0k` · 新输入 `200` · 输出 `80` · 命中 `93.8%`';
const MULTI_TURN_LINE = '🟢 本轮汇总（2步） · 缓存 `4.0k` · 新输入 `300` · 输出 `100` · 命中 `93.0%`';

test('normalizeTokenMode accepts modes, off aliases, and falls back to both', () => {
  assert.equal(normalizeTokenMode(undefined), 'both');
  assert.equal(normalizeTokenMode(null), 'both');
  assert.equal(normalizeTokenMode(''), 'both');
  assert.equal(normalizeTokenMode('both'), 'both');
  assert.equal(normalizeTokenMode(' BOTH '), 'both');
  assert.equal(normalizeTokenMode('step'), 'step');
  assert.equal(normalizeTokenMode('Turn'), 'turn');
  assert.equal(normalizeTokenMode('off'), 'off');
  for (const alias of ['0', 'false', 'no', 'disabled', 'FALSE']) {
    assert.equal(normalizeTokenMode(alias), 'off');
  }
  assert.equal(normalizeTokenMode('unknown-mode'), 'both');
});

test('formatCompactTokens formats integers, k range and M range', () => {
  assert.equal(formatCompactTokens(0), '0');
  assert.equal(formatCompactTokens(856), '856');
  assert.equal(formatCompactTokens(999), '999');
  assert.equal(formatCompactTokens(1000), '1.0k');
  assert.equal(formatCompactTokens(1200), '1.2k');
  assert.equal(formatCompactTokens(42100), '42.1k');
  assert.equal(formatCompactTokens(152400), '152.4k');
  assert.equal(formatCompactTokens(1_000_000), '1.00M');
  assert.equal(formatCompactTokens(1_250_000), '1.25M');
  assert.equal(formatCompactTokens(1_234_567), '1.23M');
  assert.equal(formatCompactTokens(-42), '0');
  assert.equal(formatCompactTokens(Number.NaN), '0');
  assert.equal(formatCompactTokens(Number.POSITIVE_INFINITY), '0');
});

test('computeTokenMetrics uses totalInput = cacheRead + newInput and cache-hit ratio', () => {
  const metrics = computeTokenMetrics({
    inputTokens: 1200,
    cacheReadTokens: 42100,
    outputTokens: 856,
  });
  assert.equal(metrics.cacheReadTokens, 42100);
  assert.equal(metrics.newInputTokens, 1200);
  assert.equal(metrics.outputTokens, 856);
  assert.equal(metrics.totalInputTokens, 43300);
  approx(metrics.hitRatePct, (42100 / 43300) * 100);

  const coldStart = computeTokenMetrics({
    inputTokens: 5000,
    cacheReadTokens: 0,
    outputTokens: 100,
  });
  assert.equal(coldStart.totalInputTokens, 5000);
  assert.equal(coldStart.hitRatePct, 0);

  const empty = computeTokenMetrics({});
  assert.deepEqual(empty, {
    cacheReadTokens: 0,
    newInputTokens: 0,
    outputTokens: 0,
    totalInputTokens: 0,
    hitRatePct: 0,
  });

  const junk = computeTokenMetrics({
    inputTokens: -10,
    cacheReadTokens: Number.NaN,
    outputTokens: Number.POSITIVE_INFINITY,
  });
  assert.deepEqual(junk, {
    cacheReadTokens: 0,
    newInputTokens: 0,
    outputTokens: 0,
    totalInputTokens: 0,
    hitRatePct: 0,
  });
});

test('renderHitIndicator and renderMiniBar grade cache-hit levels', () => {
  assert.equal(renderHitIndicator(97.2, 43300), '🟢');
  assert.equal(renderHitIndicator(80, 100), '🟢');
  assert.equal(renderHitIndicator(79.9, 100), '🟡');
  assert.equal(renderHitIndicator(50, 100), '🟡');
  assert.equal(renderHitIndicator(49.9, 100), '🔴');
  assert.equal(renderHitIndicator(0, 100), '🔴');
  assert.equal(renderHitIndicator(100, 0), '⚪');
  assert.equal(renderHitIndicator(0, 0), '⚪');

  assert.equal(renderMiniBar(100), '██████████');
  assert.equal(renderMiniBar(97.2), '██████████');
  assert.equal(renderMiniBar(89.3), '█████████░');
  assert.equal(renderMiniBar(50), '█████░░░░░');
  assert.equal(renderMiniBar(0), '░░░░░░░░░░');
  assert.equal(renderMiniBar(50, 4), '██░░');
  assert.equal(renderMiniBar(30, 12), '████░░░░░░░░');
  assert.equal(renderMiniBar(150), '██████████');
  assert.equal(renderMiniBar(-10), '░░░░░░░░░░');
  assert.equal(renderMiniBar(Number.NaN), '░░░░░░░░░░');
});

test('formatUsageMarkdown renders the single-step line in the agreed style', () => {
  const metrics = computeTokenMetrics({
    inputTokens: 1200,
    cacheReadTokens: 42100,
    outputTokens: 856,
  });
  const line = formatUsageMarkdown({ label: '模型调用', metrics });
  assert.equal(
    line,
    '🟢 模型调用 · 缓存 `42.1k` · 新输入 `1.2k` · 输出 `856` · 命中 `97.2%`',
  );
  assert.equal(line.includes('⚠'), false);
});

test('formatUsageMarkdown renders the turn summary with step count', () => {
  const metrics = computeTokenMetrics({
    inputTokens: 18200,
    cacheReadTokens: 152400,
    outputTokens: 4500,
  });
  const line = formatUsageMarkdown({ label: '本轮汇总', metrics, stepCount: 4 });
  assert.equal(
    line,
    '🟢 本轮汇总（4步） · 缓存 `152.4k` · 新输入 `18.2k` · 输出 `4.5k` · 命中 `89.3%`',
  );
});

test('formatUsageMarkdown appends the low-cache-hit warning only when needed', () => {
  const low = computeTokenMetrics({
    inputTokens: 9000,
    cacheReadTokens: 1000,
    outputTokens: 200,
  });
  assert.equal(
    formatUsageMarkdown({ label: '模型调用', metrics: low }),
    '🔴 模型调用 · 缓存 `1.0k` · 新输入 `9.0k` · 输出 `200` · 命中 `10.0%` · ⚠ 缓存低命中',
  );

  const cold = computeTokenMetrics({
    inputTokens: 5000,
    cacheReadTokens: 0,
    outputTokens: 100,
  });
  assert.equal(
    formatUsageMarkdown({ label: '模型调用', metrics: cold }),
    '🔴 模型调用 · 缓存 `0` · 新输入 `5.0k` · 输出 `100` · 命中 `0.0%` · ⚠ 缓存低命中',
  );

  const mid = computeTokenMetrics({
    inputTokens: 400,
    cacheReadTokens: 600,
    outputTokens: 10,
  });
  assert.equal(
    formatUsageMarkdown({ label: '模型调用', metrics: mid }),
    '🟡 模型调用 · 缓存 `600` · 新输入 `400` · 输出 `10` · 命中 `60.0%`',
  );

  const zero = computeTokenMetrics({});
  const zeroLine = formatUsageMarkdown({ label: '模型调用', metrics: zero });
  assert.equal(
    zeroLine,
    '⚪ 模型调用 · 缓存 `0` · 新输入 `0` · 输出 `0` · 命中 `0.0%`',
  );
  assert.equal(zeroLine.includes('⚠'), false);
});

test('extractInvocationUsage selects the new step by step_index and tolerates bad lines', () => {
  const usage = extractInvocationUsage(MULTI_STEP_FINAL_TEXT, 2);
  assert.equal(usage.hasNewStep, true);
  assert.equal(usage.isFinalStep, true);
  assert.equal(usage.turnStepCount, 2);
  assert.equal(usage.stepMetrics.cacheReadTokens, 3000);
  assert.equal(usage.stepMetrics.newInputTokens, 200);
  assert.equal(usage.stepMetrics.outputTokens, 80);
  assert.equal(usage.stepMetrics.totalInputTokens, 3200);
  approx(usage.stepMetrics.hitRatePct, 93.75);
  assert.equal(usage.turnMetrics.cacheReadTokens, 4000);
  assert.equal(usage.turnMetrics.newInputTokens, 300);
  assert.equal(usage.turnMetrics.outputTokens, 100);
  assert.equal(usage.turnMetrics.totalInputTokens, 4300);
  approx(usage.turnMetrics.hitRatePct, (4000 / 4300) * 100);
});

test('extractInvocationUsage marks non-final steps from tool_calls', () => {
  const usage = extractInvocationUsage(NON_FINAL_TEXT, 1);
  assert.equal(usage.hasNewStep, true);
  assert.equal(usage.stepMetrics.cacheReadTokens, 1000);
  assert.equal(usage.isFinalStep, false);
  assert.equal(usage.turnStepCount, 1);

  const noToolField = {
    type: 'PLANNER_RESPONSE',
    step_index: 5,
    cache_read_tokens: 10,
    input_tokens: 5,
    output_tokens: 1,
  };
  assert.equal(
    extractInvocationUsage(transcriptText([noToolField]), 5).isFinalStep,
    true,
  );

  const emptyTools = planner({
    step_index: 6,
    cache_read_tokens: 10,
    input_tokens: 5,
    output_tokens: 1,
    tool_calls: [],
  });
  assert.equal(
    extractInvocationUsage(transcriptText([emptyTools]), 6).isFinalStep,
    true,
  );

  const withTools = planner({
    step_index: 7,
    cache_read_tokens: 10,
    input_tokens: 5,
    output_tokens: 1,
    tool_calls: [{ name: 'run_command' }],
  });
  assert.equal(
    extractInvocationUsage(transcriptText([withTools]), 7).isFinalStep,
    false,
  );
});

test('extractInvocationUsage refuses to re-report when finite initialNumSteps has no new planner', () => {
  const usage = extractInvocationUsage(MULTI_STEP_FINAL_TEXT, 3);
  assert.equal(usage.hasNewStep, false);
  assert.equal(usage.stepPlanner, null);
  assert.equal(usage.stepMetrics, null);
  assert.equal(usage.isFinalStep, false);
  assert.equal(usage.turnStepCount, 2);
  assert.equal(usage.turnMetrics.totalInputTokens, 4300);
});

test('extractInvocationUsage falls back to the last planner when initialNumSteps is absent', () => {
  const missing = extractInvocationUsage(MULTI_STEP_FINAL_TEXT);
  assert.equal(missing.hasNewStep, true);
  assert.equal(missing.stepMetrics.cacheReadTokens, 3000);
  assert.equal(missing.isFinalStep, true);

  const nonFinite = extractInvocationUsage(MULTI_STEP_FINAL_TEXT, Number.NaN);
  assert.equal(nonFinite.hasNewStep, true);
  assert.equal(nonFinite.stepMetrics.cacheReadTokens, 3000);
});

test('extractInvocationUsage accumulates only planners after the last USER_INPUT', () => {
  const oldPlanner = planner({
    step_index: 0,
    cache_read_tokens: 5000,
    input_tokens: 500,
    output_tokens: 50,
    tool_calls: [],
  });
  const usage = extractInvocationUsage(
    transcriptText([oldPlanner, userInput(), P1, P2]),
    2,
  );
  assert.equal(usage.turnStepCount, 2);
  assert.equal(usage.turnMetrics.cacheReadTokens, 4000);
  assert.equal(usage.turnMetrics.newInputTokens, 300);
  assert.equal(usage.turnMetrics.outputTokens, 100);

  const noUserInput = extractInvocationUsage(transcriptText([P1, P2]), 2);
  assert.equal(noUserInput.turnStepCount, 2);
  assert.equal(noUserInput.turnMetrics.cacheReadTokens, 4000);
});

test('extractInvocationUsage handles empty and garbage transcripts', () => {
  const empty = extractInvocationUsage('', 0);
  assert.equal(empty.hasNewStep, false);
  assert.equal(empty.stepMetrics, null);
  assert.equal(empty.turnStepCount, 0);
  assert.equal(empty.isFinalStep, false);
  assert.deepEqual(empty.turnMetrics, {
    cacheReadTokens: 0,
    newInputTokens: 0,
    outputTokens: 0,
    totalInputTokens: 0,
    hitRatePct: 0,
  });

  const garbage = extractInvocationUsage(
    'not json\n{"type":\n[]\n',
    Number.NaN,
  );
  assert.equal(garbage.hasNewStep, false);
  assert.equal(garbage.turnStepCount, 0);
});

test('buildPostInvocationMarkdown mode both: mid-turn step only, single-step final merged, multi-step final two lines', () => {
  assert.equal(
    buildPostInvocationMarkdown({
      transcriptText: NON_FINAL_TEXT,
      initialNumSteps: 1,
      mode: 'both',
    }),
    `---\n${P1_STEP_LINE}`,
  );

  const single = buildPostInvocationMarkdown({
    transcriptText: SINGLE_FINAL_TEXT,
    initialNumSteps: 2,
    mode: 'both',
  });
  assert.equal(single, `---\n${SINGLE_TURN_LINE}`);

  const multi = buildPostInvocationMarkdown({
    transcriptText: MULTI_STEP_FINAL_TEXT,
    initialNumSteps: 2,
    mode: 'both',
  });
  assert.equal(multi, `---\n${P2_STEP_LINE}\n${MULTI_TURN_LINE}`);

  // Omitted mode defaults to 'both' (same as explicit both above).
  assert.equal(
    buildPostInvocationMarkdown({
      transcriptText: MULTI_STEP_FINAL_TEXT,
      initialNumSteps: 2,
    }),
    `---\n${P2_STEP_LINE}\n${MULTI_TURN_LINE}`,
  );
  assert.equal(
    buildPostInvocationMarkdown({
      transcriptText: NON_FINAL_TEXT,
      initialNumSteps: 1,
    }),
    `---\n${P1_STEP_LINE}`,
  );

  assert.equal(
    buildPostInvocationMarkdown({
      transcriptText: MULTI_STEP_FINAL_TEXT,
      initialNumSteps: 3,
      mode: 'both',
    }),
    '',
  );
});

test('buildPostInvocationMarkdown mode step returns the single-step line for every new step', () => {
  assert.equal(
    buildPostInvocationMarkdown({
      transcriptText: NON_FINAL_TEXT,
      initialNumSteps: 1,
      mode: 'step',
    }),
    `---\n${P1_STEP_LINE}`,
  );
  assert.equal(
    buildPostInvocationMarkdown({
      transcriptText: SINGLE_FINAL_TEXT,
      initialNumSteps: 2,
      mode: 'step',
    }),
    `---\n${P2_STEP_LINE}`,
  );
  assert.equal(
    buildPostInvocationMarkdown({
      transcriptText: MULTI_STEP_FINAL_TEXT,
      initialNumSteps: 2,
      mode: 'step',
    }),
    `---\n${P2_STEP_LINE}`,
  );
});

test('buildPostInvocationMarkdown mode turn emits only on final steps', () => {
  assert.equal(
    buildPostInvocationMarkdown({
      transcriptText: NON_FINAL_TEXT,
      initialNumSteps: 1,
      mode: 'turn',
    }),
    '',
  );
  assert.equal(
    buildPostInvocationMarkdown({
      transcriptText: SINGLE_FINAL_TEXT,
      initialNumSteps: 2,
      mode: 'turn',
    }),
    `---\n${SINGLE_TURN_LINE}`,
  );
  assert.equal(
    buildPostInvocationMarkdown({
      transcriptText: MULTI_STEP_FINAL_TEXT,
      initialNumSteps: 2,
      mode: 'turn',
    }),
    `---\n${MULTI_TURN_LINE}`,
  );
  assert.equal(
    buildPostInvocationMarkdown({
      transcriptText: MULTI_STEP_FINAL_TEXT,
      initialNumSteps: 3,
      mode: 'turn',
    }),
    '',
  );
});

test('buildPostInvocationMarkdown mode off and aliases always return empty', () => {
  for (const mode of ['off', '0', 'false', 'no', 'disabled']) {
    assert.equal(
      buildPostInvocationMarkdown({
        transcriptText: MULTI_STEP_FINAL_TEXT,
        initialNumSteps: 2,
        mode,
      }),
      '',
    );
  }
});

test('buildPostInvocationMarkdown mode both: 护心流 mid-turn needs content; separator follows hasTextOutput', () => {
  // Non-final step without visible model output -> ''.
  assert.equal(
    buildPostInvocationMarkdown({
      transcriptText: NO_TEXT_NON_FINAL_TEXT,
      initialNumSteps: 1,
      mode: 'both',
    }),
    '',
  );

  // Non-final step with visible content -> '---\n' + step line.
  assert.equal(
    buildPostInvocationMarkdown({
      transcriptText: NON_FINAL_TEXT,
      initialNumSteps: 1,
      mode: 'both',
    }),
    `---\n${P1_STEP_LINE}`,
  );

  // Final step with visible content -> separator + line(s).
  assert.equal(
    buildPostInvocationMarkdown({
      transcriptText: SINGLE_FINAL_TEXT,
      initialNumSteps: 2,
      mode: 'both',
    }),
    `---\n${SINGLE_TURN_LINE}`,
  );
  assert.equal(
    buildPostInvocationMarkdown({
      transcriptText: MULTI_STEP_FINAL_TEXT,
      initialNumSteps: 2,
      mode: 'both',
    }),
    `---\n${P2_STEP_LINE}\n${MULTI_TURN_LINE}`,
  );

  // Final step without visible content -> no separator, body still emitted.
  assert.equal(
    buildPostInvocationMarkdown({
      transcriptText: NO_TEXT_SINGLE_FINAL_TEXT,
      initialNumSteps: 2,
      mode: 'both',
    }),
    SINGLE_TURN_LINE,
  );
  assert.equal(
    buildPostInvocationMarkdown({
      transcriptText: NO_TEXT_MULTI_FINAL_TEXT,
      initialNumSteps: 2,
      mode: 'both',
    }),
    `${P2_STEP_LINE}\n${MULTI_TURN_LINE}`,
  );
});

test('buildPostInvocationMarkdown mode step: separator only when the step has visible content', () => {
  assert.equal(
    buildPostInvocationMarkdown({
      transcriptText: NO_TEXT_NON_FINAL_TEXT,
      initialNumSteps: 1,
      mode: 'step',
    }),
    P1_STEP_LINE,
  );
  assert.equal(
    buildPostInvocationMarkdown({
      transcriptText: NON_FINAL_TEXT,
      initialNumSteps: 1,
      mode: 'step',
    }),
    `---\n${P1_STEP_LINE}`,
  );
  assert.equal(
    buildPostInvocationMarkdown({
      transcriptText: NO_TEXT_SINGLE_FINAL_TEXT,
      initialNumSteps: 2,
      mode: 'step',
    }),
    P2_STEP_LINE,
  );
  assert.equal(
    buildPostInvocationMarkdown({
      transcriptText: SINGLE_FINAL_TEXT,
      initialNumSteps: 2,
      mode: 'step',
    }),
    `---\n${P2_STEP_LINE}`,
  );
});

test('buildPostInvocationMarkdown mode turn: separator only when the final step has visible content', () => {
  assert.equal(
    buildPostInvocationMarkdown({
      transcriptText: NO_TEXT_SINGLE_FINAL_TEXT,
      initialNumSteps: 2,
      mode: 'turn',
    }),
    SINGLE_TURN_LINE,
  );
  assert.equal(
    buildPostInvocationMarkdown({
      transcriptText: NO_TEXT_MULTI_FINAL_TEXT,
      initialNumSteps: 2,
      mode: 'turn',
    }),
    MULTI_TURN_LINE,
  );
  assert.equal(
    buildPostInvocationMarkdown({
      transcriptText: SINGLE_FINAL_TEXT,
      initialNumSteps: 2,
      mode: 'turn',
    }),
    `---\n${SINGLE_TURN_LINE}`,
  );
  assert.equal(
    buildPostInvocationMarkdown({
      transcriptText: MULTI_STEP_FINAL_TEXT,
      initialNumSteps: 2,
      mode: 'turn',
    }),
    `---\n${MULTI_TURN_LINE}`,
  );
});

test('extractInvocationUsage exposes hasTextOutput from visible model output', () => {
  assert.equal(extractInvocationUsage(NON_FINAL_TEXT, 1).hasTextOutput, true);
  assert.equal(extractInvocationUsage(NO_TEXT_NON_FINAL_TEXT, 1).hasTextOutput, false);
  assert.equal(extractInvocationUsage(SINGLE_FINAL_TEXT, 2).hasTextOutput, true);
  assert.equal(extractInvocationUsage(NO_TEXT_SINGLE_FINAL_TEXT, 2).hasTextOutput, false);

  const blankContent = extractInvocationUsage(
    transcriptText([
      userInput(),
      planner({
        step_index: 1,
        content: '   ',
        tool_calls: [{ name: 'run_command' }],
      }),
    ]),
    1,
  );
  assert.equal(blankContent.hasTextOutput, false);

  const textField = extractInvocationUsage(
    transcriptText([
      userInput(),
      planner({
        step_index: 1,
        text: 'visible answer',
        tool_calls: [{ name: 'run_command' }],
      }),
    ]),
    1,
  );
  assert.equal(textField.hasTextOutput, true);

  const messageField = extractInvocationUsage(
    transcriptText([
      userInput(),
      planner({
        step_index: 1,
        message: 'visible message',
        tool_calls: [{ name: 'run_command' }],
      }),
    ]),
    1,
  );
  assert.equal(messageField.hasTextOutput, true);

  const arrayWithText = extractInvocationUsage(
    transcriptText([
      userInput(),
      planner({
        step_index: 1,
        content: [{ type: 'thinking', text: '' }, { type: 'text', text: 'hi' }],
        tool_calls: [{ name: 'run_command' }],
      }),
    ]),
    1,
  );
  assert.equal(arrayWithText.hasTextOutput, true);

  const arrayWithoutText = extractInvocationUsage(
    transcriptText([
      userInput(),
      planner({
        step_index: 1,
        content: [{ type: 'thinking', text: '   ' }, { type: 'tool', content: '' }],
        tool_calls: [{ name: 'run_command' }],
      }),
    ]),
    1,
  );
  assert.equal(arrayWithoutText.hasTextOutput, false);
});

test('processPostInvocation builds the strict AGY PostInvocation payload from a transcript file', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-agy-token-usage-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const transcriptPath = path.join(dir, 'transcript.jsonl');
  fs.writeFileSync(transcriptPath, MULTI_STEP_FINAL_TEXT, 'utf8');

  const bothResult = processPostInvocation(
    { transcriptPath, initialNumSteps: 2 },
    { DSH_BRIDGE_TOKEN_USAGE_MODE: 'both' },
  );

  assert.deepEqual(bothResult, {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: '',
          metadata: {
            user_markdown: `---\n${P2_STEP_LINE}\n${MULTI_TURN_LINE}`,
          },
        },
      },
    ],
    terminationBehavior: '',
  });
  assert.equal(bothResult.injectSteps.length, 1);
  assert.equal(bothResult.injectSteps[0].systemMessage.systemMessage, '');
  assert.equal(
    typeof bothResult.injectSteps[0].systemMessage.metadata.user_markdown,
    'string',
  );

  // Default / unknown env modes behave like 'both'.
  assert.deepEqual(
    processPostInvocation({ transcriptPath, initialNumSteps: 2 }, {}),
    bothResult,
  );
  assert.deepEqual(
    processPostInvocation(
      { transcriptPath, initialNumSteps: 2 },
      { DSH_BRIDGE_TOKEN_USAGE_MODE: 'weird' },
    ),
    bothResult,
  );

  // env 'step' mode is honoured.
  const stepResult = processPostInvocation(
    { transcriptPath, initialNumSteps: 2 },
    { DSH_BRIDGE_TOKEN_USAGE_MODE: 'step' },
  );
  assert.equal(
    stepResult.injectSteps[0].systemMessage.metadata.user_markdown,
    `---\n${P2_STEP_LINE}`,
  );

  // Default ('both') mode emits single-step telemetry on a non-final step;
  // explicit 'turn' mode yields no injection there.
  const midPath = path.join(dir, 'mid.jsonl');
  fs.writeFileSync(midPath, NON_FINAL_TEXT, 'utf8');
  const midStepResult = processPostInvocation(
    { transcriptPath: midPath, initialNumSteps: 1 },
    {},
  );
  assert.deepEqual(midStepResult, {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: '',
          metadata: {
            user_markdown: `---\n${P1_STEP_LINE}`,
          },
        },
      },
    ],
    terminationBehavior: '',
  });
  assert.deepEqual(
    processPostInvocation(
      { transcriptPath: midPath, initialNumSteps: 1 },
      { DSH_BRIDGE_TOKEN_USAGE_MODE: 'turn' },
    ),
    {},
  );

  // No new step yields no injection.
  assert.deepEqual(
    processPostInvocation({ transcriptPath, initialNumSteps: 3 }, {}),
    {},
  );

  // env 'off' and its aliases short-circuit.
  assert.deepEqual(
    processPostInvocation(
      { transcriptPath, initialNumSteps: 2 },
      { DSH_BRIDGE_TOKEN_USAGE_MODE: 'off' },
    ),
    {},
  );
  assert.deepEqual(
    processPostInvocation(
      { transcriptPath, initialNumSteps: 2 },
      { DSH_BRIDGE_TOKEN_USAGE_MODE: 'false' },
    ),
    {},
  );
});

test('processPostInvocation fails open on missing files and malformed input', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-agy-token-usage-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const missingPath = path.join(dir, 'missing.jsonl');
  assert.deepEqual(
    processPostInvocation({ transcriptPath: missingPath, initialNumSteps: 2 }, {}),
    {},
  );
  assert.deepEqual(processPostInvocation({ initialNumSteps: 2 }, {}), {});
  assert.deepEqual(processPostInvocation({ transcriptPath: null }, {}), {});
  assert.deepEqual(processPostInvocation({ transcriptPath: 123 }, {}), {});
  assert.deepEqual(processPostInvocation({ transcriptPath: '   ' }, {}), {});
  assert.deepEqual(processPostInvocation(null, {}), {});
  assert.deepEqual(processPostInvocation(undefined, {}), {});

  const emptyPath = path.join(dir, 'empty.jsonl');
  fs.writeFileSync(emptyPath, '', 'utf8');
  assert.deepEqual(
    processPostInvocation({ transcriptPath: emptyPath, initialNumSteps: 0 }, {}),
    {},
  );
});

test('agy-plugin/hooks.json is valid JSON and registers the token usage PostInvocation hook', () => {
  const hooksPath = path.join(REPO_ROOT, 'agy-plugin', 'hooks.json');
  const hooks = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));

  for (const key of [
    'dsh-agy-bridge-permissions',
    'dsh-agy-bridge-steer',
    'dsh-agy-bridge-wait-continue',
    'dsh-agy-bridge-read-guard',
  ]) {
    assert.ok(
      hooks[key] && typeof hooks[key] === 'object',
      `existing hook ${key} must remain`,
    );
  }

  const entry = hooks['dsh-agy-bridge-token-usage'];
  assert.ok(entry && typeof entry === 'object');
  assert.ok(Array.isArray(entry.PostInvocation));
  assert.deepEqual(entry.PostInvocation, [
    {
      type: 'command',
      command: 'node ./bin/hook-post-invocation.mjs',
      timeout: 3,
    },
  ]);
});
