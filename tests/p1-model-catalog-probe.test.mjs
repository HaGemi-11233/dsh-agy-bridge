/**
 * P1-C: 双端仓外派模型目录按需探测 + 缓存管理。
 *
 * Pure in-process unit tests: adapters are inline functions, no subprocess use,
 * no network access, and no $HOME / filesystem mutation. Run with:
 *   node --test --test-isolation=none tests/p1-model-catalog-probe.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_DISPATCH_MODEL_CATALOG_TTL_MS,
  DEFAULT_DISPATCH_MODEL_PROBE_TIMEOUT_MS,
  DISPATCH_MODEL_AUTO,
  DISPATCH_MODEL_DEFAULT,
  DISPATCH_MODEL_FIXED_HEAD,
  DISPATCH_MODEL_INHERIT,
  DISPATCH_MODEL_POLICY,
  DISPATCH_MODEL_ROUTES,
  DISPATCH_MODEL_TARGETS,
  clearDispatchModelCatalogCache,
  getDispatchModelCatalogCacheSize,
  invalidateDispatchModelCatalogCache,
  probeDispatchModelCatalog,
  resetDispatchModelCatalogCache,
  resolveDispatchModelSelection,
} from '../dsh-plugin/lib/model-catalog.mjs';
import * as modelCatalog from '../dsh-plugin/lib/model-catalog.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CATALOG_SOURCE = path.join(HERE, '..', 'dsh-plugin', 'lib', 'model-catalog.mjs');
const PEER_WORD = ['co', 'dex'].join('');
const CHILD_PROCESS_WORD = ['child', '_process'].join('');

function newCache() {
  return new Map();
}

/* ------------------------------------------------------------------ *
 * 1. Core principles and fixed option head
 * ------------------------------------------------------------------ */

test('P1-C: 固定首项 inherit、次项 auto，默认继承目标端配置且不接管 DSH 自身模型', () => {
  assert.deepEqual([...DISPATCH_MODEL_FIXED_HEAD], ['inherit', 'auto']);
  assert.equal(DISPATCH_MODEL_INHERIT, 'inherit');
  assert.equal(DISPATCH_MODEL_AUTO, 'auto');
  assert.equal(DISPATCH_MODEL_DEFAULT, 'inherit');
  assert.equal(DISPATCH_MODEL_POLICY.dshModelOwner, 'dsh');
  assert.equal(DISPATCH_MODEL_POLICY.defaultSelection, 'inherit');
  assert.equal(DISPATCH_MODEL_POLICY.automaticCrossEndpointFallback, false);
  assert.equal(DEFAULT_DISPATCH_MODEL_PROBE_TIMEOUT_MS > 0, true);
  assert.equal(DEFAULT_DISPATCH_MODEL_CATALOG_TTL_MS, 5 * 60 * 1000);
  assert.deepEqual([...DISPATCH_MODEL_ROUTES], ['dsh->agy']);
  assert.deepEqual([...DISPATCH_MODEL_TARGETS], ['agy']);

  for (const value of [undefined, null, '', '   ', 'inherit', 'INHERIT', ' Inherit ']) {
    const selection = resolveDispatchModelSelection(value);
    assert.equal(selection.mode, 'inherit');
    assert.equal(selection.passModel, false, 'inherit must not pass a model parameter');
    assert.equal(selection.model, '');
  }

  const auto = resolveDispatchModelSelection('auto');
  assert.equal(auto.mode, 'auto');
  assert.equal(auto.model, 'auto');
  assert.equal(auto.passModel, true);

  const explicit = resolveDispatchModelSelection('Gemini-4-Neon-High');
  assert.equal(explicit.mode, 'explicit');
  assert.equal(explicit.model, 'Gemini-4-Neon-High');
  assert.equal(explicit.passModel, true);
});

/* ------------------------------------------------------------------ *
 * 2. On-demand dynamic merge with dedupe
 * ------------------------------------------------------------------ */

test('P1-C: 动态型号合并去重，首两项固定且静态目录只补充不越位', async () => {
  const calls = [];
  const cache = newCache();
  const result = await probeDispatchModelCatalog({
    target: 'agy',
    endpointVersion: '2026.12',
    adapters: {
      agy: async (context) => {
        calls.push(context);
        return [
          'Model-B',
          'model-a',
          'MODEL-B',
          'inherit',
          'auto',
          { id: 'model-c' },
          'Gemini 4 Neon (High)',
        ];
      },
    },
    staticModels: ['gemini-4-neon-medium', 'model-a'],
    cache,
    now: 1_000,
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].target, 'agy');
  assert.equal(calls[0].source, 'dsh');
  assert.equal(calls[0].route, 'dsh->agy');
  assert.equal(calls[0].endpointVersion, '2026.12');
  assert.equal(calls[0].reason, 'on-demand');
  assert.deepEqual(result.models, [
    'inherit',
    'auto',
    'model-b',
    'model-a',
    'model-c',
    'gemini-4-neon-high',
    'gemini-4-neon-medium',
  ]);
  assert.equal(result.models[0], 'inherit');
  assert.equal(result.models[1], 'auto');
  assert.deepEqual(result.options.map((option) => option.value), result.models);
  assert.equal(result.options[0].value, 'inherit');
  assert.equal(result.options[1].value, 'auto');
  assert.equal(result.options[0].kind, 'inherit');
  assert.equal(result.options[1].kind, 'auto');
  assert.equal(new Set(result.models).size, result.models.length, 'models must be unique');
  assert.equal(result.dynamicModels.includes('inherit'), false);
  assert.equal(result.dynamicModels.includes('auto'), false);
  assert.equal(result.staticModels.includes('inherit'), false);
  assert.equal(result.degraded, false);
  assert.equal(result.fallbackReason, '');
  assert.equal(result.cacheHit, false);
  assert.equal(result.cacheKey, 'agy:2026.12');
});

/* ------------------------------------------------------------------ *
 * 3. Dual-repo purity
 * ------------------------------------------------------------------ */

test('P1-C: 双端仓无对端 Codex 目标/工具残留，未知路由安全降级且不写缓存', async () => {
  const source = fs.readFileSync(CATALOG_SOURCE, 'utf8');
  assert.equal(
    source.toLowerCase().includes(PEER_WORD),
    false,
    'dual model catalog must not reference the third endpoint',
  );
  assert.equal(
    new RegExp(`import\\s+[^;]*['"]node:${CHILD_PROCESS_WORD}['"]`).test(source),
    false,
    'probe module must not import a process launcher',
  );
  assert.deepEqual([...DISPATCH_MODEL_TARGETS], ['agy']);
  assert.deepEqual([...DISPATCH_MODEL_ROUTES], ['dsh->agy']);
  for (const route of DISPATCH_MODEL_ROUTES) assert.equal(route.includes(PEER_WORD), false);

  const cache = newCache();
  const result = await probeDispatchModelCatalog({
    target: PEER_WORD,
    source: 'dsh',
    adapters: { [PEER_WORD]: ['third-endpoint-model'] },
    staticModels: ['gemini-4-neon-medium'],
    cache,
    now: 2_000,
  });
  assert.equal(result.degraded, true);
  assert.equal(result.fallbackReason, 'unsupported-route');
  assert.deepEqual(result.models, ['inherit', 'auto', 'gemini-4-neon-medium']);
  assert.equal(result.cacheHit, false);
  assert.equal(getDispatchModelCatalogCacheSize(cache), 0, 'unsupported route must not pollute cache');
});

/* ------------------------------------------------------------------ *
 * 4. Cache by target + endpoint version
 * ------------------------------------------------------------------ */

test('P1-C: 按 target:endpointVersion 命中缓存，forceRefresh/refresh 刷新，TTL 过期重探', async () => {
  let probes = 0;
  const cache = newCache();
  const adapters = {
    agy: async () => {
      probes += 1;
      return [`probe-${probes}`];
    },
  };
  const t0 = 10_000;
  const base = { target: 'agy', adapters, cache };

  const first = await probeDispatchModelCatalog({ ...base, endpointVersion: 'v1', now: t0 });
  assert.equal(first.cacheHit, false);
  assert.equal(first.cacheKey, 'agy:v1');
  assert.deepEqual(first.models.slice(0, 3), ['inherit', 'auto', 'probe-1']);
  assert.equal(probes, 1);

  const second = await probeDispatchModelCatalog({ ...base, endpointVersion: 'v1', now: t0 + 1_000 });
  assert.equal(second.cacheHit, true);
  assert.deepEqual(second.models, first.models);
  assert.equal(second.probedAt, first.probedAt);
  assert.equal(probes, 1);

  const otherVersion = await probeDispatchModelCatalog({ ...base, endpointVersion: 'v2', now: t0 + 2_000 });
  assert.equal(otherVersion.cacheHit, false);
  assert.equal(otherVersion.cacheKey, 'agy:v2');
  assert.deepEqual(otherVersion.models.slice(0, 3), ['inherit', 'auto', 'probe-2']);
  assert.equal(probes, 2);

  const defaultVersion = await probeDispatchModelCatalog({ ...base, now: t0 + 3_000 });
  assert.equal(defaultVersion.cacheHit, false);
  assert.equal(defaultVersion.cacheKey, 'agy:default');
  assert.equal(defaultVersion.models[2], 'probe-3');
  assert.equal(probes, 3);

  const forced = await probeDispatchModelCatalog({
    ...base,
    endpointVersion: 'v1',
    now: t0 + 4_000,
    forceRefresh: true,
  });
  assert.equal(forced.cacheHit, false);
  assert.equal(forced.models[2], 'probe-4');
  assert.equal(probes, 4);

  const refreshed = await probeDispatchModelCatalog({
    ...base,
    endpointVersion: 'v1',
    now: t0 + 5_000,
    refresh: true,
  });
  assert.equal(refreshed.cacheHit, false);
  assert.equal(refreshed.models[2], 'probe-5');
  assert.equal(probes, 5);

  const cachedAgain = await probeDispatchModelCatalog({ ...base, endpointVersion: 'v1', now: t0 + 6_000 });
  assert.equal(cachedAgain.cacheHit, true);
  assert.equal(cachedAgain.models[2], 'probe-5');
  assert.equal(probes, 5);

  const afterTtl = await probeDispatchModelCatalog({
    ...base,
    endpointVersion: 'v1',
    now: t0 + 5_000 + DEFAULT_DISPATCH_MODEL_CATALOG_TTL_MS + 1,
  });
  assert.equal(afterTtl.cacheHit, false);
  assert.equal(afterTtl.models[2], 'probe-6');
  assert.equal(probes, 6);
});

/* ------------------------------------------------------------------ *
 * 5. Failure fallback
 * ------------------------------------------------------------------ */

test('P1-C: 适配器缺失/报错/超时无缝回退 inherit+auto+静态目录，且失败不写缓存', async () => {
  const staticModels = ['gemini-4-neon-medium'];
  const now = 20_000;

  const missing = await probeDispatchModelCatalog({ target: 'agy', cache: newCache(), staticModels, now });
  assert.equal(missing.degraded, true);
  assert.equal(missing.fallbackReason, 'adapter-unavailable');
  assert.deepEqual(missing.models, ['inherit', 'auto', 'gemini-4-neon-medium']);
  assert.equal(missing.options[0].value, 'inherit');
  assert.equal(missing.options[1].value, 'auto');

  let calls = 0;
  let shouldFail = true;
  const cache = newCache();
  const adapters = {
    agy: async () => {
      calls += 1;
      if (shouldFail) throw new Error('offline');
      return ['recovered-model'];
    },
  };

  const failed = await probeDispatchModelCatalog({
    target: 'agy',
    adapters,
    cache,
    staticModels,
    endpointVersion: 'v1',
    now,
  });
  assert.equal(failed.degraded, true);
  assert.equal(failed.fallbackReason, 'adapter-error');
  assert.deepEqual(failed.models, ['inherit', 'auto', 'gemini-4-neon-medium']);
  assert.equal(failed.cacheHit, false);
  assert.equal(getDispatchModelCatalogCacheSize(cache), 0, 'failed probe must not be cached');

  shouldFail = false;
  const recovered = await probeDispatchModelCatalog({
    target: 'agy',
    adapters,
    cache,
    staticModels,
    endpointVersion: 'v1',
    now: now + 1,
  });
  assert.equal(recovered.degraded, false);
  assert.deepEqual(recovered.models, ['inherit', 'auto', 'recovered-model', 'gemini-4-neon-medium']);
  assert.equal(calls, 2);

  const timeout = await probeDispatchModelCatalog({
    target: 'agy',
    adapters: { agy: () => new Promise(() => {}) },
    cache: newCache(),
    staticModels,
    timeoutMs: 20,
    now,
  });
  assert.equal(timeout.degraded, true);
  assert.equal(timeout.fallbackReason, 'timeout');
  assert.deepEqual(timeout.models, ['inherit', 'auto', 'gemini-4-neon-medium']);
  assert.equal(timeout.cacheHit, false);

  const partial = await probeDispatchModelCatalog({
    target: 'agy',
    adapters: {
      agy: () => ({ models: ['partial-model'], degraded: true, reason: 'quota-offline' }),
    },
    cache: newCache(),
    staticModels,
    now,
  });
  assert.equal(partial.degraded, true);
  assert.equal(partial.fallbackReason, 'quota-offline');
  assert.deepEqual(partial.models, ['inherit', 'auto', 'partial-model', 'gemini-4-neon-medium']);
});

/* ------------------------------------------------------------------ *
 * 6. Cache management
 * ------------------------------------------------------------------ */

test('P1-C: 默认缓存按需生效，可按 target+version 失效或整体清理', async () => {
  let probes = 0;
  const adapters = {
    agy: async () => {
      probes += 1;
      return [`model-${probes}`];
    },
  };
  const version = 'p1c-bridge-default-cache';
  clearDispatchModelCatalogCache();

  const first = await probeDispatchModelCatalog({ target: 'agy', endpointVersion: version, adapters, now: 30_000 });
  assert.equal(first.cacheHit, false);
  assert.ok(getDispatchModelCatalogCacheSize() >= 1);

  const second = await probeDispatchModelCatalog({ target: 'agy', endpointVersion: version, adapters, now: 30_100 });
  assert.equal(second.cacheHit, true);
  assert.equal(probes, 1);

  assert.equal(invalidateDispatchModelCatalogCache('agy', { endpointVersion: version }), true);
  const afterInvalidate = await probeDispatchModelCatalog({
    target: 'agy',
    endpointVersion: version,
    adapters,
    now: 30_200,
  });
  assert.equal(afterInvalidate.cacheHit, false);
  assert.equal(probes, 2);

  clearDispatchModelCatalogCache();
  resetDispatchModelCatalogCache();
  assert.equal(getDispatchModelCatalogCacheSize(), 0);
});

/* ------------------------------------------------------------------ *
 * 7. Backward compatibility of existing exports
 * ------------------------------------------------------------------ */

test('P1-C: 既有模型目录导出保持向后兼容', () => {
  const existingNames = [
    'MODEL_CATALOG',
    'AGY_MODEL_CATALOG',
    'TIERS',
    'createAgyModelCatalog',
    'normalizeAvailableModels',
    'selectAgyModel',
    'selectModelForTask',
    'resolveModel',
    'resolveModelAndEffort',
    'evaluateQuotaSnapshot',
    'clearQuotaAlertDedup',
  ];
  for (const name of existingNames) {
    assert.equal(Object.prototype.hasOwnProperty.call(modelCatalog, name), true, `${name} export missing`);
  }

  const catalog = modelCatalog.createAgyModelCatalog(['gemini-4-neon-medium']);
  assert.deepEqual(catalog.models, ['gemini-4-neon-medium']);
  const selection = modelCatalog.selectAgyModel({
    model: 'gemini-4-neon-medium',
    availableModels: ['gemini-4-neon-medium'],
  });
  assert.equal(selection.ok, true);
  assert.equal(selection.selectedModel, 'gemini-4-neon-medium');
});
