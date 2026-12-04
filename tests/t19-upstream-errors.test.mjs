/**
 * T10 上游错误分类器回归。
 *
 * 边界口径（对齐 docs/evaluation-plan.md 的 I-05 与 phase2-contract §4.7）：
 *  - `429` / 配额耗尽 / 余额不足 → `RATE_LIMITED`，**永不重试**；
 *  - `502/503/504` / 网关 / 连接重置 → `UPSTREAM_ERROR`，仅「零流式输出 + 零工具调用」回合可重试；
 *  - 模型选择 / 权限 / 上下文超限等确定性错误 → 不归类，由驱动保留自己的错误码。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  RATE_LIMITED,
  UPSTREAM_ERROR,
  classifyUpstreamFailure,
  extractStatusCodes,
  isRateLimitedCode,
  isRetryableUpstreamCode,
} from '../dsh-plugin/lib/upstream-errors.mjs';

test('t10-1 限流语义归 RATE_LIMITED（永不重试）', () => {
  const samples = [
    '429 Too Many Requests',
    'HTTP 429',
    'error: (429) quota exceeded',
    'resource_exhausted: retry later',
    'Resource Exhausted',
    'rate limit reached',
    'rate_limited by upstream',
    'quota_exceeded for this project',
    'You have exceeded your quota',
    'credit balance is too low',
  ];
  for (const sample of samples) {
    assert.equal(classifyUpstreamFailure(sample), RATE_LIMITED, `应为 RATE_LIMITED: ${sample}`);
  }
});

test('t10-2 瞬时网关/网络错误归 UPSTREAM_ERROR（可重试）', () => {
  const samples = [
    '502 Bad Gateway',
    '503 Service Unavailable',
    'HTTP 504',
    'gateway timeout',
    'upstream connect error',
    'overloaded',
    'internal server error',
    'read ECONNRESET',
    'connect ECONNREFUSED 127.0.0.1:443',
    'write EPIPE',
    'socket hang up',
    'stream interrupted',
    'connection reset by peer',
    'UND_ERR_SOCKET',
  ];
  for (const sample of samples) {
    assert.equal(classifyUpstreamFailure(sample), UPSTREAM_ERROR, `应为 UPSTREAM_ERROR: ${sample}`);
  }
});

test('t10-3 确定性错误不归类，保留驱动原码', () => {
  const samples = [
    'invalid model selection: gemini-9',
    'model not found',
    'unsupported model: foo',
    'permission denied',
    'unauthorized',
    '403 forbidden',
    'invalid api key',
    'context length exceeded',
    'too many tokens in prompt',
    'agy exited with code 1',
  ];
  for (const sample of samples) {
    assert.equal(classifyUpstreamFailure(sample), '', `不得归类: ${sample}`);
  }
});

test('t10-4 状态码误命中防护：数字后紧跟单位时不算状态码', () => {
  assert.equal(classifyUpstreamFailure('took 503ms'), '');
  assert.equal(classifyUpstreamFailure('wrote 429 bytes'), '');
  assert.equal(classifyUpstreamFailure('read 502 lines'), '');
  // 但真正的状态码仍要命中
  assert.equal(classifyUpstreamFailure('failed with 503'), UPSTREAM_ERROR);
  assert.equal(extractStatusCodes('took 503ms; then 502 Bad Gateway').has(502), true);
  assert.equal(extractStatusCodes('took 503ms; then 502 Bad Gateway').has(503), false);
});

test('t10-5 判定顺序写死：确定性错误优先于限流与瞬时', () => {
  // "permission denied (503)" 不得被当成瞬时故障重试。
  assert.equal(classifyUpstreamFailure('permission denied (503)'), '');
  assert.equal(classifyUpstreamFailure('invalid model (429)'), '');
  // 限流优先于瞬时：同时出现时取不可重试那边。
  assert.equal(classifyUpstreamFailure('429 from upstream after 503'), RATE_LIMITED);
});

test('t10-6 入参容错：Error 对象、空值、显式 statusCode', () => {
  assert.equal(classifyUpstreamFailure(new Error('502 Bad Gateway')), UPSTREAM_ERROR);
  assert.equal(classifyUpstreamFailure({ message: '429 Too Many Requests' }), RATE_LIMITED);
  assert.equal(classifyUpstreamFailure(''), '');
  assert.equal(classifyUpstreamFailure(null), '');
  assert.equal(classifyUpstreamFailure(undefined), '');
  assert.equal(classifyUpstreamFailure('upstream failed', { statusCode: 503 }), UPSTREAM_ERROR);
  assert.equal(classifyUpstreamFailure('upstream failed', { statusCode: 429 }), RATE_LIMITED);
  assert.equal(classifyUpstreamFailure('upstream failed', { statusCode: 400 }), '');
});

test('t10-7 辅助判定：只有 UPSTREAM_ERROR 可重试，RATE_LIMITED 明确禁止', () => {
  assert.equal(isRetryableUpstreamCode(UPSTREAM_ERROR), true);
  assert.equal(isRetryableUpstreamCode(RATE_LIMITED), false);
  assert.equal(isRetryableUpstreamCode('EMPTY_RESULT'), false);
  assert.equal(isRateLimitedCode(RATE_LIMITED), true);
  assert.equal(isRateLimitedCode(UPSTREAM_ERROR), false);
  assert.equal(isRateLimitedCode(''), false);
});
