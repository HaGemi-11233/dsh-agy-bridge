import test from 'node:test';
import assert from 'node:assert/strict';

import {
  clearCliModelsCache,
  probeCliModels,
  probeCliModelsAsync,
} from '../dsh-plugin/lib/model-router.mjs';

// 用 node.exe 冒充 agy：`node models` 会快速以非 0 退出，正好模拟「探测失败」。
const FAKE_BIN = process.execPath;

async function waitForModelCache() {
  const deadline = Date.now() + 8_000;
  do {
    const result = await probeCliModelsAsync(FAKE_BIN, { timeoutMs: 5_000 });
    if (!result.refreshing) return result;
    await new Promise((resolve) => setTimeout(resolve, 40));
  } while (Date.now() < deadline);
  assert.fail('后台模型探测未在限定时间内写入缓存');
}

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

  const second = await waitForModelCache();
  assert.equal(second.refreshing, undefined, '后台刷新完成后应返回真实缓存');
  assert.ok(second.probedAt > 0);
  assert.ok(second.error, '本次刷新应记录失败原因（node 不认识 models 子命令）');
});

test('probeCliModelsAsync: 有缓存且 TTL 内不重复起进程', async () => {
  clearCliModelsCache();
  await probeCliModelsAsync(FAKE_BIN, { timeoutMs: 5_000 });
  const cached = await waitForModelCache();
  const again = await probeCliModelsAsync(FAKE_BIN, { timeoutMs: 5_000 });
  assert.equal(again.probedAt, cached.probedAt, 'TTL 内应直接返回同一缓存');
  assert.equal(again.stale, false);
});

// ---------------------------------------------------------------------------
// Issue #1：CLI 模型回退必须确定（同族精确、跨族同档、顺序无关、不猜未验证条目）
// ---------------------------------------------------------------------------

import {
  MODEL_CATALOG,
  isKnownCliModelId,
  modelEffort,
  modelFamilyKey,
  parseAgyModelsOutput,
  parseAvailableModelsFromError,
  pickCliFallbackModel,
} from '../dsh-plugin/lib/model-router.mjs';

test('t13-4 同族键精确：gemini-4 / gemini 不再当同族前缀', () => {
  assert.equal(modelFamilyKey('gemini-4-neon-high'), 'gemini-4-neon');
  assert.equal(modelFamilyKey('gemini-4-hydrogen-medium'), 'gemini-4-hydrogen');
  assert.notEqual(modelFamilyKey('gemini-4-neon-high'), modelFamilyKey('gemini-4-hydrogen-medium'));
  assert.equal(modelFamilyKey('claude-opus-5-5-low'), 'claude-opus');
  assert.equal(modelEffort('gemini-4-neon-xhigh'), 'xhigh');
  assert.equal(modelEffort('gemini-4-neon'), '');
  assert.equal(isKnownCliModelId('per-xyz-high'), false);
  assert.equal(isKnownCliModelId('expert-alpha'), false);
});

test('t13-5 同族优先且跨族同档：与列表顺序无关', () => {
  const failed = 'gemini-4-neon-high';
  const tiers = [
    'gemini-4-neon-low',
    'gemini-4-neon-medium',
    'gemini-4-neon-xhigh',
    'gemini-4-hydrogen-low',
    'gemini-4-hydrogen-medium',
    'gemini-4-carbon-medium',
    'gemini-4-argon-medium',
    'gemini-4-neon-high',
  ];
  const forward = [...tiers];
  const reversed = [...tiers].reverse();
  const pick = (list) => pickCliFallbackModel(failed, list, new Set([failed]), 1);
  assert.equal(pick(forward), 'gemini-4-neon-xhigh', '同族里最接近 high 的是 xhigh');
  assert.equal(pick(reversed), pick(forward), '结果不得依赖列表顺序');

  // 无同族候选时跨族按同档优先：high 比 medium 更接近 high。
  const cross = ['gemini-4-hydrogen-medium', 'gemini-4-neon-high'];
  assert.equal(
    pickCliFallbackModel('gemini-4-carbon-high', cross, new Set(['gemini-4-carbon-high']), 1),
    'gemini-4-neon-high',
  );
  assert.equal(
    pickCliFallbackModel('gemini-4-carbon-high', [...cross].reverse(), new Set(['gemini-4-carbon-high']), 1),
    'gemini-4-neon-high',
  );
});

test('t13-6 八档列表换序仍选同一模型（旧实现会随顺序漂移）', () => {
  const failed = 'gemini-4-carbon-high';
  const eight = [
    'gemini-4-hydrogen-low',
    'gemini-4-hydrogen-medium',
    'gemini-4-hydrogen-high',
    'gemini-4-hydrogen-xhigh',
    'gemini-4-neon-low',
    'gemini-4-neon-medium',
    'gemini-4-neon-high',
    'gemini-4-neon-xhigh',
  ];
  const neonFirst = [
    'gemini-4-neon-low',
    'gemini-4-neon-medium',
    'gemini-4-neon-high',
    'gemini-4-neon-xhigh',
    'gemini-4-hydrogen-low',
    'gemini-4-hydrogen-medium',
    'gemini-4-hydrogen-high',
    'gemini-4-hydrogen-xhigh',
  ];
  const a = pickCliFallbackModel(failed, eight, new Set([failed]), 2);
  const b = pickCliFallbackModel(failed, neonFirst, new Set([failed]), 2);
  assert.equal(a, b, '换序必须得到同一备选');
  assert.equal(modelEffort(a), 'high', '跨族应当同档优先');
});

test('t13-7 不猜 per-/expert：解析与选型都不接受未验证前缀', () => {
  const stdout = [
    'Fetching available models...',
    'gemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)',
    'per-xyz-high\tPer Xyz (High)',
    'expert-alpha\tExpert Alpha',
    'claude-opus-5-5-low\tClaude Opus 5.5 (Low)',
  ].join('\n');
  assert.deepEqual(parseAgyModelsOutput(stdout), [
    'gemini-4-hydrogen-medium',
    'claude-opus-5-5-low',
  ]);

  const picked = pickCliFallbackModel(
    'gemini-4-carbon-high',
    ['per-xyz-high', 'expert-alpha'],
    new Set(['gemini-4-carbon-high']),
    1,
  );
  assert.equal(picked, MODEL_CATALOG.cli.medium, '无已验证候选时退回目录 medium，不猜 per-/expert');

  const withKnown = pickCliFallbackModel(
    'gemini-4-carbon-high',
    ['per-xyz-high', 'gemini-4-hydrogen-low'],
    new Set(['gemini-4-carbon-high']),
    1,
  );
  assert.equal(withKnown, 'gemini-4-hydrogen-low');
});

test('t13-8 从错误文本解析的可用模型同样顺序无关', () => {
  const errorText = [
    'error: invalid model selection (--model "gemini-4-carbon-high"): not recognized',
    'Available models:',
    '  Gemini 4 Neon (Low)',
    '  Gemini 4 Neon (Medium)',
    '  Gemini 4 Neon (High)',
    '  Gemini 4 Hydrogen (Low)',
    '  Gemini 4 Hydrogen (Medium)',
  ].join('\n');
  const parsed = parseAvailableModelsFromError(errorText);
  assert.ok(parsed.includes('gemini-4-neon-high'));
  const first = pickCliFallbackModel('gemini-4-carbon-high', parsed, new Set(['gemini-4-carbon-high']), 1);
  const second = pickCliFallbackModel(
    'gemini-4-carbon-high',
    [...parsed].reverse(),
    new Set(['gemini-4-carbon-high']),
    1,
  );
  assert.equal(first, second);
  assert.equal(first, 'gemini-4-neon-high');
});
