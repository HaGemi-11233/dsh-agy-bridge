import test from 'node:test';
import assert from 'node:assert/strict';
import {
  resolveDynamicFamilyAlias,
  resolveModel,
  resolveModelAndEffort,
} from '../dsh-plugin/lib/model-router.mjs';
import {
  buildDynamicModelCatalog,
  filterModelCatalog,
  resolveCatalogSelection,
} from '../dsh-plugin/lib/agy-model-catalog.mjs';

const PROBED_MODELS = [
  'gemini-4-helium-low',
  'gemini-4-helium-medium',
  'gemini-4-helium-high',
  'gemini-4-helium-xhigh',
  'gemini-4-neon-low',
  'gemini-4-neon-medium',
  'gemini-4-neon-high',
  'gemini-4-carbon-low',
  'gemini-4-carbon-medium',
  'gemini-4-carbon-high',
  'gemini-4-hydrogen-medium',
  'claude-sonnet-4-6-medium',
  'claude-sonnet-4-6-high',
];

test('resolveDynamicFamilyAlias matches new model families without hardcoding', () => {
  const res = resolveDynamicFamilyAlias('helium', PROBED_MODELS);
  assert.ok(res);
  assert.equal(res.base, 'gemini-4-helium');
  assert.equal(res.defaultEffort, 'medium');
  assert.equal(res.allowXHigh, true);
  assert.deepEqual(res.efforts, ['low', 'medium', 'high', 'xhigh']);

  // Ambiguous alias across multiple versions returns null instead of guessing.
  const ambiguous = resolveDynamicFamilyAlias('helium', [
    'gemini-4-helium-medium',
    'gemini-5-helium-medium',
  ]);
  assert.equal(ambiguous, null);
});

test('resolveModelAndEffort honors probed efforts while keeping legacy fallback', () => {
  // Helium dynamically resolves and allows xhigh when probed.
  const heliumXHigh = resolveModelAndEffort('helium', 'xhigh', 'cli', {
    availableModels: PROBED_MODELS,
  });
  assert.equal(heliumXHigh.model, 'gemini-4-helium-xhigh');
  assert.equal(heliumXHigh.dynamicFamily, true);
  assert.equal(heliumXHigh.cliEffort, null);

  // Carbon has no probed xhigh, so it clamps to high.
  const carbonXHigh = resolveModelAndEffort('carbon', 'xhigh', 'cli', {
    availableModels: PROBED_MODELS,
  });
  assert.equal(carbonXHigh.model, 'gemini-4-carbon-high');

  // Without availableModels, existing behavior stays unchanged.
  const legacy = resolveModel('helium', 'cli');
  assert.equal(legacy.unknownTier, true);
});

test('buildDynamicModelCatalog groups models, tags new Gemini families, and supports filtering', () => {
  const catalog = buildDynamicModelCatalog(PROBED_MODELS);
  const helium = catalog.find((m) => m.id === 'gemini-4-helium');
  const neon = catalog.find((m) => m.id === 'gemini-4-neon');
  const claude = catalog.find((m) => m.id === 'claude-sonnet-4-6');
  const auto = catalog.find((m) => m.id === 'auto');

  assert.ok(helium);
  assert.equal(helium.displayName, 'Gemini 4 Helium');
  assert.equal(helium.isNew, true);
  assert.deepEqual(helium.efforts, ['low', 'medium', 'high', 'xhigh']);

  assert.ok(neon);
  assert.equal(neon.isNew, false);

  assert.ok(claude);
  assert.equal(claude.displayName, 'Claude Sonnet 4.6');
  assert.equal(claude.vendor, 'claude');

  assert.ok(auto);
  assert.equal(auto.isAuto, true);

  assert.deepEqual(
    filterModelCatalog(catalog, { query: 'helium' }).map((m) => m.id),
    ['gemini-4-helium'],
  );
  assert.deepEqual(
    filterModelCatalog(catalog, { vendor: 'claude' }).map((m) => m.id),
    ['claude-sonnet-4-6'],
  );
  assert.deepEqual(
    filterModelCatalog(catalog, { onlyNew: true }).map((m) => m.id),
    ['gemini-4-helium'],
  );

  assert.equal(resolveCatalogSelection(helium, 'high'), 'gemini-4-helium-high');
  assert.equal(resolveCatalogSelection(claude, 'xhigh'), 'claude-sonnet-4-6-medium');
  assert.equal(resolveCatalogSelection(auto, 'high'), 'auto');
});
