import test from 'node:test';
import assert from 'node:assert/strict';

import {
  clearCliModelsCache,
  probeCliModels,
  probeCliModelsAsync,
} from '../dsh-plugin/lib/model-router.mjs';

// 用 node.exe 冒充 agy：`node models` 会快速以非 0 退出，正好模拟「探测失败」。
const FAKE_BIN = process.execPath;

test('probeCliModels: 失败结果受 TTL 约束，不再永久缓存', () => {
  clearCliModelsCache();
  const first = probeCliModels(FAKE_BIN, { timeoutMs: 5_000, ttlMs: 60_000 });
  assert.equal(first.models.length, 0);
  assert.ok(first.error, '非 0 退出应记录 error');
  assert.equal(first.stale, true);

  const second = probeCliModels(FAKE_BIN, { timeoutMs: 5_000, ttlMs: 60_000 });
  assert.equal(second.probedAt, first.probedAt, 'TTL 内必须命中缓存，不得重新起进程');

  const expired = probeCliModels(FAKE_BIN, { timeoutMs: 5_000, ttlMs: 0 });
  assert.ok(expired.probedAt >= first.probedAt, 'TTL=0 应触发重新探测');
});

test('probeCliModelsAsync: 无缓存先返回 refreshing，后台刷新后落地', async () => {
  clearCliModelsCache();
  const first = await probeCliModelsAsync(FAKE_BIN, { timeoutMs: 5_000 });
  assert.equal(first.refreshing, true, '首次调用不得阻塞等待子进程');
  assert.equal(first.stale, true);

  await new Promise((resolve) => setTimeout(resolve, 600));
  const second = await probeCliModelsAsync(FAKE_BIN, { timeoutMs: 5_000 });
  assert.equal(second.refreshing, undefined, '后台刷新完成后应返回真实缓存');
  assert.ok(second.probedAt > 0);
  assert.ok(second.error, '本次刷新应记录失败原因（node 不认识 models 子命令）');
});

test('probeCliModelsAsync: 有缓存且 TTL 内不重复起进程', async () => {
  clearCliModelsCache();
  await probeCliModelsAsync(FAKE_BIN, { timeoutMs: 5_000 });
  await new Promise((resolve) => setTimeout(resolve, 600));
  const cached = await probeCliModelsAsync(FAKE_BIN, { timeoutMs: 5_000 });
  const again = await probeCliModelsAsync(FAKE_BIN, { timeoutMs: 5_000 });
  assert.equal(again.probedAt, cached.probedAt, 'TTL 内应直接返回同一缓存');
  assert.equal(again.stale, false);
});
