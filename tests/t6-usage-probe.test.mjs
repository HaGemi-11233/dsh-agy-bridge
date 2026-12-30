import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_FIVE_HOUR_QUOTA_THRESHOLD,
  DEFAULT_LOW_QUOTA_THRESHOLD,
  DEFAULT_USAGE_PROBE_TIMEOUT_MS,
  DEFAULT_WEEKLY_QUOTA_THRESHOLD,
  clearUsageCache,
  getCachedAgyUsage,
  parseAgyUsageOutput,
  probeAgyUsage,
} from '../dsh-plugin/lib/usage-probe.mjs';
import { selectModelForTask } from '../dsh-plugin/lib/agy-driver.mjs';

const REAL_TEXT = [
  'Gemini Models\tWeekly Limit Remaining\t76%\t2026-12-08T09:57:51Z',
  'Gemini Models\tFive Hour Limit Remaining\t96%\t2026-12-02T07:55:38Z',
  'Claude and GPT models\tWeekly Limit Remaining\t0%\t2026-12-03T11:11:18Z',
  'Claude and GPT models\tFive Hour Limit Remaining\tdisabled\t',
].join('\n');

test('parseAgyUsageOutput: 真实 TSV 输出（Gemini/Claude 双族）', () => {
  const parsed = parseAgyUsageOutput(REAL_TEXT);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.buckets.weekly.remainingPct, 76);
  assert.equal(parsed.buckets.fiveHour.remainingPct, 96);
  assert.equal(parsed.buckets.weekly.resetText, '2026-12-08T09:57:51Z');
  assert.equal(parsed.families.gemini.weekly.remainingPct, 76);
  assert.equal(parsed.families.claude.weekly.remainingPct, 0);
  assert.equal(parsed.families.claude.fiveHour.disabled, true);
  // 降档只看 Gemini 族：Claude 的 0% 不能误伤 Gemini 路由。
  assert.equal(parsed.lowestRemainingPct, 76);
});

test('parseAgyUsageOutput: 空串 / 乱码 / 缺字段 → ok:false 且不抛异常', () => {
  for (const raw of ['', '   \n\n', 'hello world', 'Gemini Models\tWeekly Limit Remaining']) {
    const parsed = parseAgyUsageOutput(raw);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.lowestRemainingPct, null);
  }
});

test('probeAgyUsage: TTL 缓存命中不重复 spawn，force 才重探', async () => {
  clearUsageCache();
  const bin = 'fake-bin-ttl';
  let calls = 0;
  const runner = (b, args, opts, cb) => {
    calls += 1;
    setTimeout(() => cb(null, REAL_TEXT, ''), 5);
  };
  const first = await probeAgyUsage(bin, { runner, ttlMs: 60_000 });
  assert.equal(first.ok, true);
  const second = await probeAgyUsage(bin, { runner, ttlMs: 60_000 });
  assert.equal(second.ok, true);
  assert.equal(calls, 1, 'TTL 内不应再次 spawn');
  await probeAgyUsage(bin, { runner, force: true });
  assert.equal(calls, 2, 'force 应重探');
  assert.equal(getCachedAgyUsage(bin).ok, true);
});

test('probeAgyUsage: 并发合并（2 次并发只 spawn 1 次）', async () => {
  clearUsageCache();
  const bin = 'fake-bin-concurrent';
  let calls = 0;
  const runner = (b, args, opts, cb) => {
    calls += 1;
    setTimeout(() => cb(null, REAL_TEXT, ''), 30);
  };
  const [a, b] = await Promise.all([
    probeAgyUsage(bin, { runner }),
    probeAgyUsage(bin, { runner }),
  ]);
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.equal(calls, 1);
});

test('probeAgyUsage: 失败静默 + 15s 退避内不再拉起', async () => {
  clearUsageCache();
  const bin = 'fake-bin-fail';
  let calls = 0;
  const runner = (b, args, opts, cb) => {
    calls += 1;
    setTimeout(() => cb(new Error('spawn failed')), 5);
  };
  const first = await probeAgyUsage(bin, { runner });
  assert.equal(first.ok, false);
  assert.match(first.error, /spawn failed/);
  const second = await probeAgyUsage(bin, { runner });
  assert.equal(second.ok, false);
  assert.equal(calls, 1, '失败退避内不应重复拉起');
});

test('selectModelForTask: 5h/7d 分层降档（complex 与 audit，显式开启 autoQuotaDowngrade）', () => {
  const snapshot = (fiveHour, weekly) => ({
    ok: true,
    families: { gemini: { fiveHour: { remainingPct: fiveHour }, weekly: { remainingPct: weekly } } },
    lowestRemainingPct: Math.min(fiveHour, weekly),
  });
  const base = { task: '做一次深度架构重构设计方案', engine: 'cli', autoQuotaDowngrade: true };

  // 默认关闭自动降档时，即使低配额也保持原模型
  const defaultPreserved = selectModelForTask({
    task: base.task,
    engine: 'cli',
    quotaSnapshot: snapshot(30, 80),
  });
  assert.equal(defaultPreserved.model, 'gemini-4-neon-medium');
  assert.equal(defaultPreserved.quotaDowngraded, undefined);

  const by5h = selectModelForTask({ ...base, quotaSnapshot: snapshot(30, 80) });
  assert.equal(by5h.model, 'gemini-4-hydrogen-medium');
  assert.equal(by5h.quotaDowngradeReason, 'five-hour');

  const by7d = selectModelForTask({ ...base, quotaSnapshot: snapshot(80, 15) });
  assert.equal(by7d.model, 'gemini-4-hydrogen-medium');
  assert.equal(by7d.quotaDowngradeReason, 'weekly');

  const healthy = selectModelForTask({ ...base, quotaSnapshot: snapshot(40, 30) });
  assert.equal(healthy.model, 'gemini-4-neon-medium');
  assert.equal(healthy.quotaDowngraded, undefined);

  const audit = selectModelForTask({ ...base, complexity: 'audit', quotaSnapshot: snapshot(30, 80) });
  assert.equal(audit.model, 'gemini-4-hydrogen-medium');
  assert.equal(audit.quotaDowngradeFrom, 'gemini-4-carbon-medium');

  const explicit = selectModelForTask({
    ...base,
    model: 'gemini-4-neon-high',
    quotaSnapshot: snapshot(30, 80),
  });
  assert.equal(explicit.model, 'gemini-4-neon-high');
  assert.equal(explicit.quotaDowngraded, undefined);

  assert.equal(DEFAULT_FIVE_HOUR_QUOTA_THRESHOLD, 35);
  assert.equal(DEFAULT_WEEKLY_QUOTA_THRESHOLD, 20);
});

test('selectModelForTask: auto+complex 在显式开启低配额降档时降档，显式 model/flagship 不降档', () => {
  const lowQuota = { ok: true, lowestRemainingPct: 15 };
  const normalQuota = { ok: true, lowestRemainingPct: 76 };
  const base = {
    task: '对这份规格做深度架构评审与重构方案设计',
    complexity: 'complex',
    engine: 'cli',
    autoQuotaDowngrade: true,
  };

  const downgraded = selectModelForTask({ ...base, quotaSnapshot: lowQuota });
  assert.equal(downgraded.complexity, 'complex');
  assert.equal(downgraded.model, 'gemini-4-hydrogen-medium');
  assert.equal(downgraded.quotaDowngraded, true);
  assert.equal(downgraded.quotaDowngradeFrom, 'gemini-4-neon-medium');

  const normal = selectModelForTask({ ...base, quotaSnapshot: normalQuota });
  assert.equal(normal.model, 'gemini-4-neon-medium');
  assert.equal(normal.quotaDowngraded, undefined);

  const explicit = selectModelForTask({ ...base, model: 'gemini-4-neon-high', quotaSnapshot: lowQuota });
  assert.equal(explicit.model, 'gemini-4-neon-high');
  assert.equal(explicit.quotaDowngraded, undefined);

  const noQuota = selectModelForTask({ ...base });
  assert.equal(noQuota.model, 'gemini-4-neon-medium');
  assert.equal(DEFAULT_LOW_QUOTA_THRESHOLD, 20);

  // 边界：刚好 20% 不降档（必须严格小于阈值）。
  const boundary = selectModelForTask({ ...base, quotaSnapshot: { ok: true, lowestRemainingPct: 20 } });
  assert.equal(boundary.model, 'gemini-4-neon-medium');
  const justBelow = selectModelForTask({ ...base, quotaSnapshot: { ok: true, lowestRemainingPct: 19.9 } });
  assert.equal(justBelow.model, 'gemini-4-hydrogen-medium');

  // 修复回归：lowestRemainingPct 为 null 时绝不能被 Number(null)===0 误降档，且默认探测超时为 15000ms。
  assert.equal(DEFAULT_USAGE_PROBE_TIMEOUT_MS, 15_000);
  const nullLegacy = selectModelForTask({ ...base, quotaSnapshot: { ok: true, lowestRemainingPct: null } });
  assert.equal(nullLegacy.model, 'gemini-4-neon-medium');
  assert.equal(nullLegacy.quotaDowngraded, undefined);
});
