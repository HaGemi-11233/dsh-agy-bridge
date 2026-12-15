import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  buildPromptCacheKey,
  computeTier0PrefixHash,
  serializeTier0Prefix,
} from '../dsh-plugin/lib/capability-manifest.mjs';

const DSH_MANIFEST_PATH = fileURLToPath(
  new URL('../dsh-plugin/lib/capability-manifest.mjs', import.meta.url),
);
const AGY_MANIFEST_PATH = fileURLToPath(
  new URL('../agy-plugin/bin/lib/capability-manifest.mjs', import.meta.url),
);

test('prefix stability: 100 组动态环境噪声下 Tier 0 前缀哈希恒等（dual / tri）', () => {
  const savedNoise = process.env.DSH_BRIDGE_TEST_NOISE;
  const savedDiscovery = process.env.DSH_AGY_BRIDGE_FILE;
  try {
    const baselineDual = computeTier0PrefixHash({ profile: 'dual' });
    const baselineTri = computeTier0PrefixHash({ profile: 'tri' });
    assert.match(baselineDual, /^[0-9a-f]{16}$/);
    assert.match(baselineTri, /^[0-9a-f]{16}$/);
    assert.notEqual(baselineDual, baselineTri);
    assert.equal(
      serializeTier0Prefix({ profile: 'dual' }),
      serializeTier0Prefix({ profile: 'dual' }),
    );

    for (let i = 0; i < 100; i += 1) {
      const noise = {
        cwd: `/tmp/ws-${randomUUID()}`,
        timestamp: Date.now() + i * 7919,
        sessionId: `sess_${randomUUID()}`,
        port: 40000 + ((i * 97) % 20000),
      };
      process.env.DSH_BRIDGE_TEST_NOISE = JSON.stringify(noise);
      process.env.DSH_AGY_BRIDGE_FILE = `/tmp/noise-${randomUUID()}.json`;
      assert.equal(
        computeTier0PrefixHash({ profile: 'dual' }),
        baselineDual,
        `dual hash drifted on noise iteration ${i}`,
      );
      assert.equal(
        computeTier0PrefixHash({ profile: 'tri' }),
        baselineTri,
        `tri hash drifted on noise iteration ${i}`,
      );
      // 显式静态规则仍会影响前缀（不是恒坏常量）。
      assert.notEqual(
        computeTier0PrefixHash({ profile: 'dual', staticRules: `rule-${i}` }),
        baselineDual,
      );
    }
  } finally {
    if (savedNoise === undefined) delete process.env.DSH_BRIDGE_TEST_NOISE;
    else process.env.DSH_BRIDGE_TEST_NOISE = savedNoise;
    if (savedDiscovery === undefined) delete process.env.DSH_AGY_BRIDGE_FILE;
    else process.env.DSH_AGY_BRIDGE_FILE = savedDiscovery;
  }
});

test('prefix stability: dsh-plugin 与 agy-plugin 两份 capability-manifest 字节完全一致', () => {
  const dshBytes = fs.readFileSync(DSH_MANIFEST_PATH);
  const agyBytes = fs.readFileSync(AGY_MANIFEST_PATH);
  assert.ok(dshBytes.length > 0);
  assert.equal(dshBytes.length, agyBytes.length);
  assert.equal(Buffer.compare(dshBytes, agyBytes), 0);
});

test('prefix stability: buildPromptCacheKey 跨仓共享与确定性强分片', () => {
  const tier0Hash = computeTier0PrefixHash({ profile: 'dual' });
  const sharedA = buildPromptCacheKey({
    profile: 'dual',
    tier0Hash,
    workspaceId: '/repo/alpha',
    hotShards: 1,
  });
  const sharedB = buildPromptCacheKey({
    profile: 'dual',
    tier0Hash,
    workspaceId: '/repo/beta',
    hotShards: 1,
  });
  const sharedDefault = buildPromptCacheKey({ profile: 'dual', tier0Hash });
  assert.equal(sharedA, `bridge:dual:${tier0Hash}`);
  assert.equal(sharedA, sharedB);
  assert.equal(sharedA, sharedDefault);
  // hotShards <= 1 同样不分片
  assert.equal(
    buildPromptCacheKey({ profile: 'dual', tier0Hash, workspaceId: '/repo/x', hotShards: 0 }),
    `bridge:dual:${tier0Hash}`,
  );

  const seen = new Set();
  for (let i = 0; i < 24; i += 1) {
    const workspaceId = `/repo/ws-${i}-${randomUUID()}`;
    const keyA = buildPromptCacheKey({
      profile: 'tri',
      tier0Hash,
      workspaceId,
      hotShards: 4,
    });
    const keyB = buildPromptCacheKey({
      profile: 'tri',
      tier0Hash,
      workspaceId,
      hotShards: 4,
    });
    assert.equal(keyA, keyB, '分片必须确定性');
    const match = /^bridge:tri:([0-9a-f]{16}):([0-3])$/.exec(keyA);
    assert.ok(match, `unexpected cache key shape: ${keyA}`);
    assert.equal(match[1], tier0Hash);
    const digest = createHash('sha256').update(workspaceId, 'utf8').digest('hex');
    const expectedShard = (parseInt(digest.slice(0, 8), 16) >>> 0) % 4;
    assert.equal(Number(match[2]), expectedShard);
    assert.ok(Number(match[2]) >= 0 && Number(match[2]) <= 3);
    seen.add(Number(match[2]));
  }
  assert.ok(seen.size >= 2, '不同 workspaceId 应分布到多个分片');
});
