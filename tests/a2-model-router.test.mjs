import test, { after } from 'node:test';
import assert from 'node:assert/strict';

import {
  clearQuotaAlertDedup,
  selectModelForTask,
} from '../dsh-plugin/lib/model-router.mjs';
import {
  createAgyModelCatalog,
  modelFamilyKey,
  normalizeAvailableModels,
  selectAgyModel,
  selectModelForTask as selectCatalogModelForTask,
} from '../dsh-plugin/lib/model-catalog.mjs';

after(() => {
  clearQuotaAlertDedup();
});

const COMPLEX_TASK = '做一次深度架构重构设计方案';
const NEW_FAMILY_CATALOG = ['gemini-3.5-pro-low', 'gemini-3.5-pro-medium'];

function lowQuotaSnapshot(remainingPct = 1) {
  return {
    ok: true,
    probedAt: new Date().toISOString(),
    families: {
      gemini: {
        fiveHour: { remainingPct, resetText: '2026-12-30T17:00:00Z' },
      },
    },
    lowestRemainingPct: remainingPct,
  };
}

test('A3: 点名新家族要求 high 而候选仅 low/medium 时，两入口一致拒绝且不替换家族', () => {
  const viaRouter = selectModelForTask({
    model: 'gemini-3.5-pro',
    effort: 'high',
    task: COMPLEX_TASK,
    availableModels: NEW_FAMILY_CATALOG,
  });
  const viaCatalog = selectCatalogModelForTask({
    model: 'gemini-3.5-pro',
    effort: 'high',
    task: COMPLEX_TASK,
    availableModels: NEW_FAMILY_CATALOG,
  });
  const viaCatalogApi = selectAgyModel({
    model: 'gemini-3.5-pro',
    effort: 'high',
    task: COMPLEX_TASK,
    availableModels: NEW_FAMILY_CATALOG,
  });

  for (const result of [viaRouter, viaCatalog, viaCatalogApi]) {
    assert.equal(result.ok, false, '不可用必须返回结构化失败');
    assert.equal(result.unavailable, true);
    assert.equal(result.reason, 'effort-unavailable');
    assert.equal(result.requestedModel, 'gemini-3.5-pro');
    assert.equal(result.requestedFamily, 'gemini-3.5-pro');
    assert.equal(result.selectedModel, null);
    assert.equal(result.model, null);
    assert.deepEqual(result.availableAlternatives, NEW_FAMILY_CATALOG);
    assert.equal(result.substitutionReason, undefined, '不得擅自替换成无关家族/强度');
    assert.equal(result.availableModels.includes('gemini-4-neon-medium'), false);
  }
  assert.deepEqual(viaRouter.availableAlternatives, viaCatalog.availableAlternatives);
  assert.equal(viaRouter.reason, viaCatalog.reason);
  assert.equal(viaRouter.requestedModel, viaCatalog.requestedModel);

  assert.equal(modelFamilyKey('gemini-3.5-pro-high'), 'gemini-3.5-pro');
});

test('A3: 显式允许强度回退时两入口采用一致的就近不越级规则', () => {
  const input = {
    model: 'gemini-3.5-pro',
    effort: 'high',
    task: COMPLEX_TASK,
    availableModels: NEW_FAMILY_CATALOG,
    allowEffortFallback: true,
  };
  const viaRouter = selectModelForTask(input);
  const viaCatalog = selectCatalogModelForTask(input);
  for (const result of [viaRouter, viaCatalog]) {
    assert.equal(result.ok, true);
    assert.equal(result.selectedModel, 'gemini-3.5-pro-medium');
    assert.equal(result.model, 'gemini-3.5-pro-medium');
    assert.equal(result.substitutionReason, 'effort-fallback:high->medium');
    assert.equal(result.requestedEffort, 'high');
    assert.equal(result.selectedEffort, 'medium');
  }

  // high -> medium -> low：没有 low 时回退到 medium；不越级升档。
  const lowOnlyUpgrade = selectModelForTask({
    model: 'gemini-3.5-pro',
    effort: 'low',
    availableModels: ['gemini-3.5-pro-medium'],
    allowEffortFallback: true,
  });
  assert.equal(lowOnlyUpgrade.ok, false);
  assert.equal(lowOnlyUpgrade.unavailable, true);
  assert.equal(lowOnlyUpgrade.reason, 'effort-unavailable');
});

test('A3: selectModelForTask 显式接收并下传 availableModels（空/过期/重名/无强度/兼容）', () => {
  const empty = selectModelForTask({
    model: 'gemini-3.5-pro',
    effort: 'high',
    availableModels: [],
  });
  assert.equal(empty.ok, false);
  assert.equal(empty.unavailable, true);
  assert.equal(empty.reason, 'empty-catalog');
  assert.deepEqual(empty.availableAlternatives, []);
  assert.deepEqual(empty.availableModels, []);

  const stale = {
    models: ['gemini-3.5-pro-low', 'gemini-3.5-pro-medium'],
    stale: true,
  };
  const staleResult = selectModelForTask({
    model: 'gemini-3.5-pro',
    effort: 'high',
    availableModels: stale,
  });
  assert.equal(staleResult.ok, false);
  assert.equal(staleResult.unavailable, true);
  assert.equal(staleResult.reason, 'catalog-stale');
  assert.equal(staleResult.catalogStale, true);
  assert.equal(staleResult.catalogStatus, 'stale');

  // 过期（probedAt 超过 TTL）同样按 stale 处理。
  const expired = createAgyModelCatalog({
    models: ['gemini-3.5-pro-low'],
    probedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
  });
  assert.equal(expired.status, 'stale');
  assert.equal(expired.stale, true);

  // 过期目录中请求精确命中的模型：保留请求本身但明确标注过期。
  const staleExact = selectModelForTask({
    model: 'gemini-3.5-pro',
    effort: 'high',
    availableModels: { models: ['gemini-3.5-pro-high'], stale: true },
  });
  assert.equal(staleExact.ok, true);
  assert.equal(staleExact.selectedModel, 'gemini-3.5-pro-high');
  assert.equal(staleExact.catalogStale, true);
  assert.equal(staleExact.catalogStatus, 'stale');

  const duplicates = [
    'gemini-3.5-pro-high',
    'GEMINI-3.5-PRO-HIGH',
    'gemini-3.5-pro-high',
    'gemini-3.5-pro-low',
    'gemini-3.5-pro-low',
  ];
  assert.deepEqual(normalizeAvailableModels(duplicates), [
    'gemini-3.5-pro-high',
    'gemini-3.5-pro-low',
  ]);
  const dedupedCatalog = createAgyModelCatalog(duplicates);
  assert.equal(dedupedCatalog.models.length, 2);
  assert.ok(dedupedCatalog.duplicates.length > 0);

  const viaTaskEntry = selectModelForTask({
    model: 'gemini-3.5-pro',
    effort: 'high',
    availableModels: duplicates,
  });
  assert.equal(viaTaskEntry.ok, true);
  assert.equal(viaTaskEntry.selectedModel, 'gemini-3.5-pro-high');
  assert.deepEqual(viaTaskEntry.availableModels, [
    'gemini-3.5-pro-high',
    'gemini-3.5-pro-low',
  ]);

  // 家族下的候选会直达自动路由结果；列表本身也随结果返回。
  const auto = selectModelForTask({
    task: 'ping',
    availableModels: ['gemini-3.5-pro-low', 'gemini-3.5-pro-medium'],
  });
  assert.equal(auto.ok, true);
  assert.equal(auto.model, 'gemini-3.5-pro-low');
  assert.equal(auto.substitutionReason, 'catalog-fallback:gemini-4-hydrogen-low->gemini-3.5-pro-low');
  assert.deepEqual(auto.availableModels, ['gemini-3.5-pro-low', 'gemini-3.5-pro-medium']);

  // 未指定强度时留在点名家族内，按默认强度选择并记录原因。
  const familyDefault = selectModelForTask({
    model: 'gemini-3.5-pro',
    availableModels: NEW_FAMILY_CATALOG,
  });
  assert.equal(familyDefault.ok, true);
  assert.equal(familyDefault.selectedModel, 'gemini-3.5-pro-medium');
  assert.equal(familyDefault.substitutionReason, 'default-effort:medium');
});

test('A3: 老调用不传 availableModels 时维持既有默认行为', () => {
  assert.equal(selectModelForTask({ task: 'ping' }).model, 'gemini-4-hydrogen-low');
  assert.equal(
    selectModelForTask({ task: '修复 auth.js 里的报错' }).model,
    'gemini-4-hydrogen-medium',
  );
  assert.equal(
    selectModelForTask({ task: 'ping', complexity: 'complex' }).model,
    'gemini-4-neon-medium',
  );
  assert.equal(
    selectModelForTask({ task: 'ping', complexity: 'audit' }).model,
    'gemini-4-carbon-medium',
  );
  assert.equal(
    selectModelForTask({ model: 'gemini-4-neon-high', task: 'ping' }).model,
    'gemini-4-neon-high',
  );
  const explicitAlias = selectModelForTask({
    model: 'gemini-3.5-pro',
    effort: 'high',
    task: 'ping',
  });
  assert.equal(explicitAlias.model, 'gemini-3.5-pro');
  assert.equal(explicitAlias.cliEffort, 'high');
});

test('A4: autoQuotaDowngrade 默认 false，1% 配额保留路由且告警按周期/同桶去重', () => {
  clearQuotaAlertDedup();
  const quotaSnapshot = lowQuotaSnapshot(1);

  const first = selectModelForTask({
    task: COMPLEX_TASK,
    complexity: 'complex',
    quotaSnapshot,
  });
  assert.equal(first.model, 'gemini-4-neon-medium');
  assert.equal(first.selectedModel, 'gemini-4-neon-medium');
  assert.equal(first.quotaDowngraded, undefined);
  assert.notEqual(first.model, 'gemini-4-hydrogen-medium');
  assert.equal(first.quotaLow, true);
  assert.equal(first.quotaAlerts.length, 1);
  assert.equal(first.quotaAlerts[0].bucket, 'fiveHour');
  assert.ok(first.quotaWarning, '低配额应返回告警');
  assert.equal(first.quotaDowngradeSuppressed, true);

  const second = selectModelForTask({
    task: COMPLEX_TASK,
    complexity: 'complex',
    quotaSnapshot,
    autoQuotaDowngrade: false,
  });
  assert.equal(second.model, 'gemini-4-neon-medium');
  assert.equal(second.quotaDowngraded, undefined);
  assert.deepEqual(second.quotaAlerts, []);
  assert.equal(second.quotaWarning, undefined);
  assert.equal(second.quotaAlertDeduped, true);
  assert.equal(second.quotaLow, true);

  // 同一配额放任重复调用，不应再次产生告警。
  const third = selectModelForTask({
    task: COMPLEX_TASK,
    complexity: 'complex',
    quotaSnapshot,
    autoQuotaDowngrade: false,
  });
  assert.equal(third.quotaAlerts.length, 0);
  assert.equal(third.quotaWarning, undefined);
  clearQuotaAlertDedup();
});

test('A4: 配额缺失/null/NaN 或 stale/过期时不得当零处理，不降档也不告警', () => {
  clearQuotaAlertDedup();
  const cases = [
    undefined,
    { ok: true },
    { ok: true, lowestRemainingPct: null },
    { ok: true, lowestRemainingPct: undefined },
    { ok: true, families: { gemini: { fiveHour: { remainingPct: null }, weekly: { remainingPct: null } } } },
    {
      ok: true,
      families: { gemini: { fiveHour: { remainingPct: NaN }, weekly: { remainingPct: NaN } } },
      lowestRemainingPct: NaN,
    },
    {
      ok: true,
      lowestRemainingPct: 1,
      families: { gemini: { fiveHour: { remainingPct: 1 } } },
      stale: true,
    },
    {
      ok: true,
      lowestRemainingPct: 1,
      families: { gemini: { fiveHour: { remainingPct: 1 } } },
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
    },
    {
      ok: true,
      lowestRemainingPct: 1,
      families: { gemini: { fiveHour: { remainingPct: 1 } } },
      probedAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
    },
    { ok: false, lowestRemainingPct: 1, families: { gemini: { fiveHour: { remainingPct: 1 } } } },
  ];

  for (const quotaSnapshot of cases) {
    const result = selectModelForTask({
      task: COMPLEX_TASK,
      complexity: 'complex',
      quotaSnapshot,
      autoQuotaDowngrade: true,
    });
    assert.equal(result.model, 'gemini-4-neon-medium', '未知配额不得触发降档');
    assert.equal(result.quotaDowngraded, undefined);
    assert.equal(result.substitutionReason, undefined);
    assert.equal(result.quotaWarning, undefined, '未知/过期配额不得产生低配额告警');
    assert.equal((result.quotaAlerts || []).length, 0);
  }
  clearQuotaAlertDedup();
});

test('A4: autoQuotaDowngrade=true 且配额有效偏低时才降档并写明 substitutionReason', () => {
  clearQuotaAlertDedup();
  const low = selectModelForTask({
    task: COMPLEX_TASK,
    complexity: 'complex',
    quotaSnapshot: lowQuotaSnapshot(1),
    autoQuotaDowngrade: true,
  });
  assert.equal(low.model, 'gemini-4-hydrogen-medium');
  assert.equal(low.selectedModel, 'gemini-4-hydrogen-medium');
  assert.equal(low.requestedModel, 'gemini-4-neon-medium');
  assert.equal(low.substitutionReason, 'quota-downgrade:five-hour');
  assert.equal(low.quotaDowngraded, true);
  assert.equal(low.quotaDowngradeFrom, 'gemini-4-neon-medium');
  assert.equal(low.quotaDowngradeReason, 'five-hour');
  assert.equal(low.quotaAlerts.length, 1);

  // 阈值边界：等于阈值不降档，低于才降。
  const atThreshold = selectModelForTask({
    task: COMPLEX_TASK,
    complexity: 'complex',
    quotaSnapshot: { ok: true, lowestRemainingPct: 20 },
    autoQuotaDowngrade: true,
  });
  assert.equal(atThreshold.model, 'gemini-4-neon-medium');
  assert.equal(atThreshold.quotaDowngraded, undefined);
  assert.equal(atThreshold.quotaLow, false);

  const belowThreshold = selectModelForTask({
    task: COMPLEX_TASK,
    complexity: 'complex',
    quotaSnapshot: { ok: true, lowestRemainingPct: 19.9 },
    autoQuotaDowngrade: true,
  });
  assert.equal(belowThreshold.model, 'gemini-4-hydrogen-medium');
  assert.equal(belowThreshold.requestedModel, 'gemini-4-neon-medium');
  assert.equal(belowThreshold.selectedModel, 'gemini-4-hydrogen-medium');
  assert.ok(belowThreshold.substitutionReason.startsWith('quota-downgrade:'));

  // 显式点名 model 永远不因配额被替换。
  const explicit = selectModelForTask({
    model: 'gemini-4-neon-high',
    task: COMPLEX_TASK,
    quotaSnapshot: lowQuotaSnapshot(1),
    autoQuotaDowngrade: true,
  });
  assert.equal(explicit.model, 'gemini-4-neon-high');
  assert.equal(explicit.quotaDowngraded, undefined);
  assert.equal(explicit.substitutionReason, undefined);
  clearQuotaAlertDedup();
});
