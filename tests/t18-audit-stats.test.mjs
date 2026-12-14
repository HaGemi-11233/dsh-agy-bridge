/**
 * T13 审计日志经济性统计回归。
 *
 * 用受控时间戳构造 JSONL，逐项钉住窗口过滤、token 口径、委派比、坏行容错与轮转并读。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  DEFAULT_AUDIT_WINDOW_MS,
  formatBridgeStatsLine,
  parseWindowMs,
  summarizeBridgeAudit,
} from '../dsh-plugin/lib/audit-stats.mjs';

const NOW = Date.parse('2026-12-04T00:00:00.000Z');
const HOUR = 3600_000;

function at(offsetMs, event) {
  return JSON.stringify({ at: new Date(NOW + offsetMs).toISOString(), ...event });
}

function withAuditFile(lines, fn) {
  const dir = mkdtempSync(join(tmpdir(), 't18-audit-'));
  const auditFile = join(dir, 'dsh-agy-bridge-audit.jsonl');
  writeFileSync(auditFile, `${lines.join('\n')}\n`, 'utf8');
  try {
    return fn({ dir, auditFile });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('t18-1 24h 窗口内的 agy_run / token / 委派指标', () => {
  return withAuditFile(
    [
      // ok + 续接 + 自动续接 + 缓存命中
      at(-1 * HOUR, {
        type: 'agy_run',
        ok: true,
        code: 'OK',
        resume: true,
        autoResumed: true,
        autoResumeReason: 'auto',
        inputTokens: 100,
        cachedReadTokens: 300,
        outputTokens: 50,
        totalTokens: 450,
      }),
      // 失败 + 已重试但没救回来（部分 usage 仍要计入）
      at(-2 * HOUR, {
        type: 'agy_run',
        ok: false,
        code: 'TIMEOUT',
        retried: true,
        inputTokens: 10,
        outputTokens: 0,
        cachedReadTokens: 0,
      }),
      // 重试后成功 → retryRecovered
      at(-3 * HOUR, {
        type: 'agy_run',
        ok: true,
        code: 'OK',
        retried: true,
        resume: true,
        inputTokens: 0,
        cachedReadTokens: 0,
        outputTokens: 0,
      }),
      // 窗口外
      at(-30 * HOUR, { type: 'agy_run', ok: true, code: 'OK' }),
      // 委派
      at(-1 * HOUR, { type: 'dsh_exec', ok: true, code: 'OK' }),
      at(-1 * HOUR, { type: 'dsh_exec', ok: false, code: 'EXEC_TIMEOUT' }),
      at(-1 * HOUR, { type: 'dsh_exec', ok: false, code: 'EXEC_DENIED' }),
      at(-1 * HOUR, { type: 'dsh_exec', ok: false, code: 'EXEC_INTERPRETER_MISSING' }),
      // 无关事件不得污染统计
      at(-1 * HOUR, { type: 'prompt_dsh', mode: 'steer' }),
    ],
    ({ auditFile }) => {
      const stats = summarizeBridgeAudit({ auditFile, windowMs: 24 * HOUR, now: NOW });

      assert.equal(stats.agyRun.total, 3);
      assert.equal(stats.agyRun.okCount, 2);
      assert.equal(stats.agyRun.failCount, 1);
      assert.equal(stats.agyRun.failureRate, 0.3333);
      assert.equal(stats.agyRun.resumeCount, 2);
      assert.equal(stats.agyRun.resumeRate, 0.6667);
      assert.equal(stats.agyRun.autoResumeCount, 1);
      assert.deepEqual(stats.agyRun.autoResumeReasons, { auto: 1 });
      assert.equal(stats.agyRun.retriedCount, 2);
      assert.equal(stats.agyRun.retryRecoveredCount, 1);
      assert.deepEqual(stats.agyRun.topErrorCodes, [{ code: 'TIMEOUT', count: 1 }]);

      assert.equal(stats.tokens.rowsWithUsage, 3);
      assert.equal(stats.tokens.inputTokens, 110);
      assert.equal(stats.tokens.cachedReadTokens, 300);
      assert.equal(stats.tokens.outputTokens, 50);
      assert.equal(stats.tokens.partialUsageSavedRows, 1, '失败行带 usage 也要算保住');
      assert.equal(stats.tokens.cacheHitRate, 0.7317, '300 / (110 + 300)');

      assert.equal(stats.delegation.dshExecCount, 4);
      assert.equal(stats.delegation.dshExecOkCount, 1);
      assert.equal(stats.delegation.dshExecDeniedCount, 1);
      assert.equal(stats.delegation.dshExecTimeoutCount, 1);
      assert.equal(stats.delegation.execToAgyRatio, 1.3333, '4 / 3');

      assert.equal(stats.skippedOutOfWindow, 1);
      assert.equal(stats.badLines, 0);
      assert.equal(stats.filesRead.length, 1);
    },
  );
});

test('t18-2 轮转副本 .1 必须并读，否则跨轮转窗口会丢前半段', () => {
  const dir = mkdtempSync(join(tmpdir(), 't18-rotate-'));
  const auditFile = join(dir, 'dsh-agy-bridge-audit.jsonl');
  try {
    writeFileSync(auditFile, `${at(-1 * HOUR, { type: 'agy_run', ok: true, code: 'OK' })}\n`, 'utf8');
    writeFileSync(
      `${auditFile}.1`,
      `${at(-2 * HOUR, { type: 'agy_run', ok: false, code: 'RATE_LIMITED' })}\n`,
      'utf8',
    );
    const stats = summarizeBridgeAudit({ auditFile, windowMs: 24 * HOUR, now: NOW });
    assert.equal(stats.agyRun.total, 2);
    assert.equal(stats.agyRun.failCount, 1);
    assert.equal(stats.filesRead.length, 2);
    assert.deepEqual(stats.agyRun.topErrorCodes, [{ code: 'RATE_LIMITED', count: 1 }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('t18-3 坏 JSON 行与缺时间戳行容错跳过，不整体失败', () => {
  return withAuditFile(
    [
      at(-1 * HOUR, { type: 'agy_run', ok: true, code: 'OK' }),
      'this-is-not-json',
      '{"broken": ',
      JSON.stringify({ type: 'agy_run', ok: true, code: 'OK' }), // 无 at
      'null',
    ],
    ({ auditFile }) => {
      const stats = summarizeBridgeAudit({ auditFile, windowMs: 24 * HOUR, now: NOW });
      assert.equal(stats.agyRun.total, 1, '只有带合法时间戳的一条进窗口');
      assert.equal(stats.badLines, 3, '非 JSON / 残缺 / null 各计一行坏行');
      assert.equal(stats.skippedNoTimestamp, 1);
      assert.equal(stats.ok, undefined, '统计结果不返回 ok 字段，避免与业务语义混淆');
    },
  );
});

test('t18-4 文件不存在时返回全零而不是抛错', () => {
  const stats = summarizeBridgeAudit({
    auditFile: join(tmpdir(), 'definitely-missing-audit-xyz.jsonl'),
    windowMs: 24 * HOUR,
    now: NOW,
  });
  assert.equal(stats.agyRun.total, 0);
  assert.equal(stats.agyRun.failureRate, 0);
  assert.equal(stats.tokens.cacheHitRate, 0);
  assert.equal(stats.delegation.execToAgyRatio, 0);
  assert.deepEqual(stats.filesRead, []);
});

test('t18-5 parseWindowMs：别名与非法值', () => {
  assert.equal(parseWindowMs('24h'), 24 * HOUR);
  assert.equal(parseWindowMs('7d'), 7 * 24 * HOUR);
  assert.equal(parseWindowMs('1h'), HOUR);
  assert.equal(parseWindowMs('all'), 0);
  assert.equal(parseWindowMs('90m'), 90 * 60_000);
  assert.equal(parseWindowMs(''), DEFAULT_AUDIT_WINDOW_MS);
  assert.equal(parseWindowMs('nonsense'), DEFAULT_AUDIT_WINDOW_MS);
});

test('t18-6 formatBridgeStatsLine 只出聚合数字', () => {
  return withAuditFile([at(-1 * HOUR, { type: 'agy_run', ok: true, code: 'OK', resume: true })], ({ auditFile }) => {
    const line = formatBridgeStatsLine(
      summarizeBridgeAudit({ auditFile, windowMs: 24 * HOUR, now: NOW }),
    );
    assert.match(line, /agy_run 1 次/);
    assert.match(line, /续接 100%/);
    assert.match(line, /缓存命中 0%/);
    assert.doesNotMatch(line, /\.jsonl/, '摘要不得泄露路径');
  });
});

test('t18-7 正向委派 create_dsh_session 与 dsh_wait 聚合统计', () => {
  const SECRET = 'LEAK_这段原文不得出现在聚合结果里';
  return withAuditFile(
    [
      // 两次 DSH 会话创建（正向委派入口）
      at(-1 * HOUR, { type: 'create_dsh_session', sessionId: 'sess-1', title: SECRET }),
      at(-2 * HOUR, { type: 'create_dsh_session', sessionId: 'sess-2', title: '第二会话' }),
      // 三次等待：完工 / 续等 / 卡死
      at(-1 * HOUR, {
        type: 'dsh_wait',
        sessionId: 'sess-1',
        status: 'completed',
        elapsedSec: 1.5,
        messageCount: 1,
        omittedIntermediateCount: 2,
        returnedChars: 40,
        textPreview: SECRET,
      }),
      at(-1 * HOUR, {
        type: 'dsh_wait',
        sessionId: 'sess-1',
        status: 'still_running',
        elapsedSec: 2.25,
        messageCount: 2,
        omittedIntermediateCount: 0,
        returnedChars: 10,
      }),
      at(-1 * HOUR, {
        type: 'dsh_wait',
        sessionId: 'sess-2',
        status: 'stalled',
        elapsedSec: 0.5,
        messageCount: 1,
        omittedIntermediateCount: 1,
        returnedChars: 30,
      }),
      // 窗口外：不得计入
      at(-30 * HOUR, { type: 'dsh_wait', status: 'completed', elapsedSec: 100, returnedChars: 999 }),
      at(-30 * HOUR, { type: 'create_dsh_session', sessionId: 'sess-old' }),
      // 无关事件不得污染统计
      at(-1 * HOUR, { type: 'prompt_dsh', mode: 'steer' }),
    ],
    ({ auditFile }) => {
      const stats = summarizeBridgeAudit({ auditFile, windowMs: 24 * HOUR, now: NOW });
      const fd = stats.forwardDelegation;

      assert.equal(fd.dshSessionCount, 2);
      assert.equal(fd.dshWaitCount, 3, '窗口外那次等待不算');
      assert.equal(fd.completedCount, 1);
      assert.equal(fd.stillRunningCount, 1);
      assert.equal(fd.stalledCount, 1);
      assert.equal(fd.totalElapsedSec, 4.25, '1.5 + 2.25 + 0.5');
      assert.equal(fd.avgElapsedSec, 1.4167, '4.25 / 3');
      assert.equal(fd.omittedIntermediateCount, 3, '2 + 0 + 1');
      assert.equal(fd.totalReturnedChars, 80, '40 + 10 + 30');

      // 原有口径必须保持不变
      assert.equal(stats.agyRun.total, 0);
      assert.equal(stats.delegation.dshExecCount, 0);

      const line = formatBridgeStatsLine(stats);
      assert.match(line, /正向委派 2 会话\/3 等待（完工 1）/);
      assert.match(line, /agy_run 0 次/, '原有片段必须保留');

      // 聚合结果与摘要行都不得回吐任何原文
      assert.doesNotMatch(line, /LEAK/, '摘要不得泄露原文');
      assert.ok(!JSON.stringify(stats).includes('LEAK'), '统计结果不得含原文');
    },
  );
});

test('t18-9 模型回退 / 切换失败分开计数，且与 ACP 通道回退不混用', () => {
  return withAuditFile(
    [
      // 纯模型回退（CLI 内部换模型）
      at(-1 * HOUR, {
        type: 'agy_run',
        ok: true,
        code: 'OK',
        model: 'gemini-4-hydrogen-medium',
        requestedModel: 'claude-opus-9-9-high',
        modelFallbackFrom: 'claude-opus-9-9-high',
        fallbackFrom: 'claude-opus-9-9-high',
        modelConfirmed: true,
      }),
      // 双重回退：通道回退 + 模型回退，两者都算
      at(-2 * HOUR, {
        type: 'agy_run',
        ok: true,
        code: 'OK',
        model: 'gemini-4-hydrogen-medium',
        requestedModel: 'gemini-4-neon-high',
        modelFallbackFrom: 'gemini-4-neon-high',
        fallbackFrom: 'acp',
        modelConfirmed: true,
      }),
      // 仅 ACP 切换失败（仍成功），不产生模型回退
      at(-3 * HOUR, {
        type: 'agy_run',
        ok: true,
        code: 'OK',
        model: 'gemini-4-carbon-medium',
        requestedModel: 'gemini-4-neon-high',
        modelSwitchFailed: true,
        modelSwitchFailureKind: 'timeout',
        fallbackFrom: '',
        modelConfirmed: true,
      }),
      // 旧记录：只有 fallbackFrom 模型 id
      at(-4 * HOUR, {
        type: 'agy_run',
        ok: true,
        code: 'OK',
        model: 'gemini-4-hydrogen-medium',
        fallbackFrom: 'gemini-4-carbon-medium',
      }),
      // 无任何回退
      at(-5 * HOUR, { type: 'agy_run', ok: true, code: 'OK', model: 'gemini-4-carbon-medium' }),
    ],
    ({ auditFile }) => {
      const stats = summarizeBridgeAudit({ auditFile, windowMs: 24 * HOUR, now: NOW });
      assert.equal(stats.agyRun.acpFallbackCount, 1, 'ACP 通道回退只数 fallbackFrom==="acp"');
      assert.equal(stats.agyRun.modelFallbackCount, 3, '模型级回退含旧字段兼容路径');
      assert.equal(stats.agyRun.modelSwitchFailedCount, 1);

      const line = formatBridgeStatsLine(stats);
      assert.match(line, /ACP 回退 1/);
      assert.match(line, /模型回退 3/);
      assert.match(line, /模型切换失败 1/);
    },
  );
});
