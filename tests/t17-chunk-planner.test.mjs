/**
 * T12 分块契约校验与波次编排回归。
 *
 * 正向用例直接用 `docs/handoff-next-phase-2026-12-04.md` 里那份 T10–T14 真实分块契约，
 * 确保「报告里写得通」与「代码判得过」是同一件事。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  CHUNK_PLAN_CODES,
  normalizeContractPath,
  pathsOverlap,
  planChunks,
} from '../dsh-plugin/lib/chunk-planner.mjs';
import { registerDshBridgeTools } from '../dsh-plugin/lib/dsh-tools.mjs';

/** 最小 store 桩：够 registerDshBridgeTools 注册用。 */
function makeStoreStub() {
  return {
    noteSessionActivity() {},
    bindConversation() {},
    getLastAgyRun() {
      return null;
    },
    noteAgySuccess() {},
    noteAgyRun() {
      return 1;
    },
    recordAudit() {},
    snapshotCounts() {
      return {
        notificationsUnread: 0,
        pendingAsks: 0,
        pendingApprovals: 0,
        steerQueued: 0,
        bindings: 0,
      };
    },
    auditFile: '',
  };
}

/** 复刻 DSH 宿主与 e2e 桩的硬约束：工具必须带 output.render，否则注册即抛。 */
function makeCtx() {
  const tools = new Map();
  return {
    tools,
    ctx: {
      tools: {
        register(def) {
          if (!def.output || typeof def.output.render !== 'function') {
            throw new TypeError(`tool "${def.name}" missing output.render`);
          }
          tools.set(def.name, def);
          return () => tools.delete(def.name);
        },
      },
    },
  };
}

function chunk(chunkId, ownedFiles, extra = {}) {
  return { chunkId, ownedFiles, verifyCmd: `node --test ${chunkId}`, ...extra };
}

const REAL_CONTRACT = {
  chunks: [
    {
      chunkId: 'c1-driver-error-codes',
      ownedFiles: [
        'dsh-plugin/lib/acp-driver.mjs',
        'dsh-plugin/lib/cli-driver.mjs',
        'dsh-plugin/lib/agy-driver.mjs',
        'tests/t8-acp-driver.test.mjs',
        'tests/agy-driver.test.mjs',
      ],
      readOnlyRefs: ['dsh-plugin/lib/dsh-tools.mjs', 'dsh-plugin/lib/model-router.mjs'],
      verifyCmd: 'node --test tests/t8-acp-driver.test.mjs tests/agy-driver.test.mjs',
      dependsOn: [],
    },
    {
      chunkId: 'c2-mcp-exec-render',
      ownedFiles: ['agy-plugin/bin/dsh-bridge-mcp.mjs', 'tests/t12-exec-delegate.test.mjs'],
      readOnlyRefs: ['dsh-plugin/lib/exec-delegate.mjs'],
      verifyCmd: 'node --test tests/t12-exec-delegate.test.mjs',
      dependsOn: [],
    },
    {
      chunkId: 'c3-chunk-planner',
      ownedFiles: ['dsh-plugin/lib/chunk-planner.mjs', 'tests/t17-chunk-planner.test.mjs'],
      readOnlyRefs: ['docs/routing-rules.md', 'dsh-plugin/lib/bridge-store.mjs'],
      verifyCmd: 'node --test tests/t17-chunk-planner.test.mjs',
      dependsOn: [],
    },
    {
      chunkId: 'c4-audit-stats',
      ownedFiles: ['dsh-plugin/lib/audit-stats.mjs', 'tests/t18-audit-stats.test.mjs'],
      readOnlyRefs: ['dsh-plugin/lib/bridge-store.mjs'],
      verifyCmd: 'node --test tests/t18-audit-stats.test.mjs',
      dependsOn: [],
    },
    {
      chunkId: 'c5-ops-scripts',
      ownedFiles: ['scripts/gate-and-sync.mjs', 'scripts/report-economics.mjs'],
      readOnlyRefs: [
        'dsh-plugin/lib/audit-stats.mjs',
        'scripts/scan-agy-risk-control.mjs',
        'scripts/sync-installed-agy-plugin.mjs',
      ],
      verifyCmd: 'node scripts/report-economics.mjs --window 24h',
      dependsOn: ['c4-audit-stats'],
    },
  ],
};

test('t17-1 真实 T10–T14 契约：零冲突、零告警，按 3 并发切成两波', () => {
  const plan = planChunks(REAL_CONTRACT, { maxConcurrency: 3 });
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assert.deepEqual(plan.errors, []);
  assert.deepEqual(plan.warnings, [], '显式声明过的依赖不得再报隐式依赖');
  assert.deepEqual(plan.layers, [
    ['c1-driver-error-codes', 'c2-mcp-exec-render', 'c3-chunk-planner', 'c4-audit-stats'],
    ['c5-ops-scripts'],
  ]);
  // 4 个就绪块 + 并发上限 3 → 3 + 1，再收口 c5
  assert.deepEqual(plan.waves, [
    ['c1-driver-error-codes', 'c2-mcp-exec-render', 'c3-chunk-planner'],
    ['c4-audit-stats'],
    ['c5-ops-scripts'],
  ]);
});

test('t17-2 空契约与必填项缺失', () => {
  assert.equal(planChunks({}).errors[0].code, CHUNK_PLAN_CODES.EMPTY_CHUNKS);
  assert.equal(planChunks({ chunks: [] }).ok, false);

  const missing = planChunks({
    chunks: [{ chunkId: '', ownedFiles: [], verifyCmd: '' }, { chunkId: 'b', ownedFiles: ['b.mjs'], verifyCmd: '' }],
  });
  const codes = missing.errors.map((err) => err.code);
  assert.ok(codes.includes(CHUNK_PLAN_CODES.EMPTY_CHUNK_ID));
  assert.ok(codes.includes(CHUNK_PLAN_CODES.EMPTY_OWNED_FILES));
  assert.ok(codes.includes(CHUNK_PLAN_CODES.EMPTY_VERIFY_CMD));
  assert.equal(missing.ok, false);
});

test('t17-3 重复 chunkId 必须拦下', () => {
  const plan = planChunks({
    chunks: [
      { chunkId: 'dup', ownedFiles: ['a.mjs'], verifyCmd: 'x' },
      { chunkId: 'dup', ownedFiles: ['b.mjs'], verifyCmd: 'y' },
    ],
  });
  assert.equal(plan.ok, false);
  assert.equal(
    plan.errors.filter((err) => err.code === CHUNK_PLAN_CODES.DUPLICATE_CHUNK_ID).length,
    1,
  );
});

test('t17-4 文件重叠：同文件、目录父子、大小写与反斜杠差异都要认出来', () => {
  const same = planChunks({
    chunks: [chunk('a', ['lib/x.mjs']), chunk('b', ['lib/x.mjs'])],
  });
  assert.equal(same.ok, false);
  assert.equal(same.errors[0].code, CHUNK_PLAN_CODES.FILE_OVERLAP);
  assert.deepEqual(same.errors[0].chunkIds, ['a', 'b']);
  assert.equal(same.errors[0].file, 'lib/x.mjs');
  assert.match(same.sharedRecommendations[0], /lib\/x\.mjs/);

  const caseDiff = planChunks({
    chunks: [chunk('a', ['Docs/A.md']), chunk('b', ['docs\\a.md'])],
  });
  assert.equal(caseDiff.ok, false, 'Windows 大小写不敏感：必须判重叠');

  const nested = planChunks({
    chunks: [chunk('a', ['lib']), chunk('b', ['lib/deep/x.mjs'])],
  });
  assert.equal(nested.ok, false);
  assert.equal(nested.errors[0].file, 'lib', '冲突路径应取较浅的目录');

  const disjoint = planChunks({
    chunks: [chunk('a', ['lib/a.mjs']), chunk('b', ['libs/b.mjs'])],
  });
  assert.equal(disjoint.ok, true, 'lib 与 libs 是不同目录，不得误判');
});

test('t17-5 依赖不存在与依赖成环', () => {
  const unknown = planChunks({ chunks: [chunk('a', ['a.mjs'], { dependsOn: ['ghost'] })] });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.errors[0].code, CHUNK_PLAN_CODES.UNKNOWN_DEPENDENCY);

  const cycle = planChunks({
    chunks: [chunk('a', ['a.mjs'], { dependsOn: ['b'] }), chunk('b', ['b.mjs'], { dependsOn: ['a'] })],
  });
  assert.equal(cycle.ok, false);
  const cycleErr = cycle.errors.find((err) => err.code === CHUNK_PLAN_CODES.DEPENDENCY_CYCLE);
  assert.ok(cycleErr, '必须报 DEPENDENCY_CYCLE');
  assert.ok(cycleErr.cycle.length >= 3, `环路径应首尾闭合：${cycleErr.cycle.join(' -> ')}`);
  assert.equal(cycleErr.cycle[0], cycleErr.cycle[cycleErr.cycle.length - 1]);

  const self = planChunks({ chunks: [chunk('a', ['a.mjs'], { dependsOn: ['a'] })] });
  assert.equal(self.ok, false);
  assert.equal(self.errors[0].code, CHUNK_PLAN_CODES.DEPENDENCY_CYCLE);
});

test('t17-6 隐式依赖：readOnlyRefs 命中别人的独占文件 → 自动串行并告警', () => {
  const plan = planChunks({
    chunks: [
      chunk('reader', ['r.mjs'], { readOnlyRefs: ['shared/api.mjs'] }),
      chunk('writer', ['shared/api.mjs']),
    ],
  });
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assert.equal(plan.warnings.length, 1);
  assert.equal(plan.warnings[0].code, CHUNK_PLAN_CODES.IMPLICIT_READ_AFTER_WRITE_DEP);
  assert.deepEqual(plan.warnings[0].chunkIds, ['writer', 'reader']);

  const reader = plan.chunks.find((item) => item.chunkId === 'reader');
  assert.deepEqual(reader.dependsOn, [], '显式依赖保持原样');
  assert.deepEqual(reader.implicitDependsOn, ['writer']);
  assert.deepEqual(reader.effectiveDependsOn, ['writer']);

  // 隐式依赖必须真的把两块拆到不同波次，不能并排跑
  assert.deepEqual(plan.layers, [['writer'], ['reader']]);
});

test('t17-7 隐式依赖成环同样拦下', () => {
  const plan = planChunks({
    chunks: [
      chunk('a', ['a.mjs'], { readOnlyRefs: ['b.mjs'], dependsOn: ['b'] }),
      chunk('b', ['b.mjs'], { readOnlyRefs: ['a.mjs'] }),
    ],
  });
  // a 显式依赖 b；b 只读引用 a 的独占文件 → b→a；合成 a↔b 环
  assert.equal(plan.ok, false);
  assert.ok(
    plan.errors.some((err) => err.code === CHUNK_PLAN_CODES.DEPENDENCY_CYCLE),
    JSON.stringify(plan.errors),
  );
});

test('t17-8 maxConcurrency 切波：5 个独立块按上限 2 切成 2+2+1', () => {
  const plan = planChunks(
    { chunks: ['a', 'b', 'c', 'd', 'e'].map((id) => chunk(id, [`${id}.mjs`])) },
    { maxConcurrency: 2 },
  );
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.layers, [['a', 'b', 'c', 'd', 'e']]);
  assert.deepEqual(plan.waves, [['a', 'b'], ['c', 'd'], ['e']]);
  assert.equal(plan.maxConcurrency, 2);

  // 非法并发值回落默认 3
  assert.equal(planChunks({ chunks: [chunk('a', ['a.mjs'])] }, { maxConcurrency: 0 }).maxConcurrency, 3);
});

test('t17-9 路径规范化：剥盘符 / 反斜杠 / 大小写 / 首尾斜杠', () => {
  assert.equal(normalizeContractPath('D:\\workspace\\demo\\a\\B.mjs'), 'workspace/demo/a/b.mjs');
  assert.equal(normalizeContractPath('/src/x.mjs'), 'src/x.mjs');
  assert.equal(normalizeContractPath('./src/x.mjs'), 'src/x.mjs');
  assert.equal(normalizeContractPath('  src//x.mjs '), 'src/x.mjs');
  assert.equal(normalizeContractPath(''), '');

  assert.equal(pathsOverlap('lib', 'lib/x.mjs'), true);
  assert.equal(pathsOverlap('lib', 'libs'), false);
  assert.equal(pathsOverlap('lib/x.mjs', 'lib/y.mjs'), false);
});

// ---------------------------------------------------------------------------
// 注册接线：bridge_plan_chunks 必须走 makeTool（带 output.render），
// 否则 DSH 宿主与 e2e 桩都会在 register 阶段直接抛错。
// ---------------------------------------------------------------------------
test('t17-10 bridge_plan_chunks 经 makeTool 注册并可执行渲染', async () => {
  const { ctx, tools } = makeCtx();
  const dispose = registerDshBridgeTools(ctx, {
    store: makeStoreStub(),
    serverInfo: () => ({ host: '127.0.0.1', port: 1, discoveryFile: 'mock' }),
    config: { routerLlm: false, retryBackoffMs: 0 },
  });
  try {
    const def = tools.get('bridge_plan_chunks');
    assert.ok(def, 'bridge_plan_chunks 必须被注册');
    assert.equal(typeof def.output.render, 'function');
    assert.equal(def.parameters.additionalProperties, false);

    const raw = await def.execute({ contract: REAL_CONTRACT, maxConcurrency: 3 });
    assert.equal(raw.data.ok, true, JSON.stringify(raw.data.errors));
    assert.match(raw.text, /分块契约通过：5 块 \/ 3 波/);
    assert.match(raw.text, /- 波 1: c1-driver-error-codes, c2-mcp-exec-render, c3-chunk-planner/);

    const rendered = def.output.render({}, raw);
    assert.equal(rendered[0].type, 'text');
    assert.match(rendered[0].text, /波 3: c5-ops-scripts/);
  } finally {
    dispose();
  }
});

test('t17-11 bridge_plan_chunks 遇冲突契约时如实报错', async () => {
  const { ctx, tools } = makeCtx();
  const dispose = registerDshBridgeTools(ctx, {
    store: makeStoreStub(),
    serverInfo: () => ({ host: '127.0.0.1', port: 1, discoveryFile: 'mock' }),
    config: { routerLlm: false, retryBackoffMs: 0 },
  });
  try {
    const def = tools.get('bridge_plan_chunks');
    const raw = await def.execute({
      contract: { chunks: [chunk('a', ['lib/x.mjs']), chunk('b', ['lib/x.mjs'])] },
    });
    assert.equal(raw.data.ok, false);
    assert.match(raw.text, /分块契约未通过/);
    assert.match(raw.text, /FILE_OVERLAP/);
  } finally {
    dispose();
  }
});
