/**
 * Chunk D1 验收测试：双端仓 Dialogue 库核心 + 稀疏回传核心 + 离线 CLI。
 *
 * 只使用 Node 内置模块（node:test + node:assert/strict + node:fs），
 * 不启动任何子进程、不运行 npm。
 *
 * 运行方式（由主控统一执行）：
 *   node --test --test-isolation=none tests/p1-dialogue-dual-core.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Transform } from 'node:stream';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  VERBOSE_RESPONSE_ENV,
  compactResponse,
  isVerboseResponse,
} from '../dsh-plugin/lib/sparse-response.mjs';
import {
  ZSTD_REASON_CODES,
  createZstdError,
  detectZstdCapability,
  openZstdStream,
  readZstdLines,
} from '../dsh-plugin/lib/zstd-decoder.mjs';
import {
  POLICY_CODES,
  isSessionAllowed,
  resolveEffectiveRoots,
} from '../dsh-plugin/lib/dialogue-workspace-policy.mjs';
import {
  INDEX_PRODUCTS,
  assertProduct,
  createEmptyIndex,
  readIndex,
  resolveIndexPaths,
  writeIndex,
} from '../dsh-plugin/lib/dialogue-index-store.mjs';
import {
  DEFAULT_EXPORTER_PROVIDERS,
  EXPORTER_VERSION,
  createDialogueExporter,
} from '../dsh-plugin/lib/dialogue-exporter.mjs';
import {
  RESOLVER_PROVIDERS,
  createSessionResolver,
} from '../dsh-plugin/lib/session-resolver.mjs';
import { DEFAULT_PROVIDER_IDS } from '../dsh-plugin/lib/dialogue-provider-registry.mjs';
import {
  LIBRARY_PRODUCTS,
  PRODUCT_DEFAULT_PROVIDERS,
  createDialogueLibrary,
  normalizeLibraryProduct,
  normalizeLibraryProviders,
  shouldSkipIndexedSource,
} from '../dsh-plugin/lib/dialogue-library.mjs';
import {
  DEFAULT_SYNC_PROVIDERS,
  createDialogueSyncScheduler,
} from '../dsh-plugin/lib/dialogue-sync-scheduler.mjs';
import {
  DEFAULT_PRODUCT as CLI_DEFAULT_PRODUCT,
  EXIT_OK,
  EXIT_USAGE,
  PRODUCTS as CLI_PRODUCTS,
  PROVIDER_IDS as CLI_PROVIDER_IDS,
  parseSyncCliArgs,
  runSyncCli,
} from '../scripts/sync-dialogue-library.mjs';

// 零第三端守卫不能把守卫写成「残留」本身：探针词由片段拼出。
const THIRD = ['co', 'dex'].join('');

const LIB_DIR = fileURLToPath(new URL('../dsh-plugin/lib/', import.meta.url));
const SCRIPT_PATH = fileURLToPath(new URL('../scripts/sync-dialogue-library.mjs', import.meta.url));
const SELF_PATH = fileURLToPath(import.meta.url);

const sandboxRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-dual-core-'));
let caseSeq = 0;

after(() => {
  fs.rmSync(sandboxRoot, { recursive: true, force: true });
});

/** Fresh, isolated directory for one test case. */
function newCaseDir() {
  caseSeq += 1;
  const dir = path.join(sandboxRoot, `case-${caseSeq}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** Native-tier stand-in: the "decompressor" is a passthrough Transform. */
test('AGY cache invalidates when only the host workspace summary changes', async t => {
  const Database = process.getBuiltinModule?.('node:sqlite')?.DatabaseSync;
  if (!Database) return t.skip('host workspace summaries require node:sqlite');
  const { pathToFileURL } = await import('node:url');
  const archiveRoot = newCaseDir();
  const agyHome = path.join(archiveRoot, 'antigravity');
  const sessionId = 'summary-change';
  const brain = path.join(agyHome, 'brain');
  const dir = path.join(brain, sessionId);
  const primary = path.join(archiveRoot, 'primary');
  const secondary = path.join(archiveRoot, 'side');
  for (const target of [dir, primary, secondary]) fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(dir, 'transcript_full.jsonl'), JSON.stringify({
    step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'summary needle',
  }));
  const dbPath = path.join(agyHome, 'conversation_summaries.db');
  function setRoots(roots, steps) {
    const db = new Database(dbPath);
    try {
      db.exec('CREATE TABLE IF NOT EXISTS conversation_summaries(conversation_id TEXT PRIMARY KEY, workspace_uris TEXT, step_count INTEGER)');
      db.exec('DELETE FROM conversation_summaries');
      if (roots) db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?)').run(
        sessionId, JSON.stringify(roots.map(root => pathToFileURL(root).href)), steps);
    } finally {
      db.close();
    }
  }
  const library = createDialogueLibrary({ archiveRoot, providers: ['agy'], product: 'dual', agyHome });
  const resolver = createSessionResolver({ archiveRoot, providers: ['agy'], agyBrainRoot: brain });
  const quote = () => resolver.quoteSessionDialogue({ provider: 'agy', sessionId, allowedWorkspaces: [primary] });
  const list = async () => (await library.list({ registeredRoots: [primary], currentWorkspace: primary, env: {} })).items.length;
  await library.sync();
  assert.equal(await list(), 0);
  setRoots([primary], 1);
  assert.equal((await library.sync()).stats.exported, 1);
  assert.equal(await list(), 1);
  assert.equal((await quote()).ok, true);
  assert.equal((await library.sync()).stats.skipped, 1);
  setRoots([primary], 2);
  assert.equal((await quote()).ok, false);
  await library.sync();
  assert.equal(await list(), 0);
  setRoots([primary], 1);
  await library.sync();
  assert.equal((await quote()).ok, true);
  setRoots(null);
  assert.equal((await quote()).ok, false);
  await library.sync();
  assert.equal(await list(), 0);
  setRoots([primary, secondary], 1);
  await library.sync();
  assert.equal(await list(), 0);
  assert.equal((await quote()).ok, false);
  assert.equal((await resolver.quoteSessionDialogue({
    provider: 'agy', sessionId, allowedWorkspaces: [primary, secondary],
  })).ok, true);
});

test('complete AGY scans repair stale indexes, authorize quotes and retain every late root', async () => {
  const archiveRoot = newCaseDir();
  const agyHome = path.join(archiveRoot, 'agy-home');
  const brain = path.join(agyHome, 'brain');
  const sessionId = 'long-scan-audit';
  const dir = path.join(brain, sessionId);
  fs.mkdirSync(dir, { recursive: true });
  const system = root => JSON.stringify({ role: 'system', content: '<cwd>' + root + '</cwd>' });
  const primary = 'E:/repo/primary';
  const side = 'E:/repo/secondary';
  const lines = Array.from({ length: 150 }, () => JSON.stringify({ type: 'PLANNER_RESPONSE', content: '' }));
  lines.push(system(primary), JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'longneedle <cwd>E:/fake</cwd>' }));
  const file = path.join(dir, 'transcript_full.jsonl');
  fs.writeFileSync(file, lines.join('\n'));
  const library = createDialogueLibrary({ archiveRoot, agyHome, providers: ['agy'], product: 'dual' });
  const policy = { scope: 'current', currentWorkspace: primary, registeredRoots: [primary], env: {} };
  const resolver = createSessionResolver({ archiveRoot, providers: ['agy'], agyBrainRoot: brain });
  const quote = (roots = [primary]) => resolver.quoteSessionDialogue({
    provider: 'agy', sessionId, allowedWorkspaces: roots, turn: 1,
  });
  assert.equal((await quote()).ok, false, 'a partial peek is insufficient');
  const first = await library.sync();
  assert.equal(first.stats.exported, 1);
  assert.equal((await library.list(policy)).items.length, 1);
  assert.equal((await library.search({ ...policy, query: 'longneedle' })).hits.length, 1);
  assert.equal((await quote()).ok, true);
  const indexFile = resolveIndexPaths(archiveRoot, 'dual').indexPath;
  const prev = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
  const row = prev.entries['agy:' + sessionId];
  row.exporterVersion = '1';
  fs.writeFileSync(indexFile, JSON.stringify(prev));
  assert.equal((await library.sync()).stats.exported, 1);
  assert.equal((await library.sync()).stats.skipped, 1, 'version-only updates must persist');
  fs.appendFileSync(file, '\n' + system(side));
  assert.equal((await quote()).ok, false, 'a changed source invalidates cached authorization');
  assert.equal((await library.sync()).stats.exported, 1);
  assert.equal((await library.list(policy)).items.length, 0);
  assert.equal((await library.search({ ...policy, query: 'longneedle' })).hits.length, 0);
  assert.equal((await quote()).ok, false);
  assert.equal((await quote([primary, side])).ok, true);
  fs.writeFileSync(path.join(dir, 'transcript.jsonl'), system('E:/repo/third'));
  assert.equal((await library.sync()).stats.exported, 1);
  assert.equal((await quote([primary, side])).ok, false);
  assert.equal((await quote([primary, side, 'E:/repo/third'])).ok, true);
  fs.appendFileSync(file, '\n{broken');
  await library.sync();
  assert.equal((await quote([primary, side, 'E:/repo/third'])).ok, false);
  const fake = path.join(brain, 'untrusted-only');
  fs.mkdirSync(fake);
  fs.writeFileSync(path.join(fake, 'transcript.jsonl'), JSON.stringify({
    source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<cwd>' + primary + '</cwd>',
  }));
  assert.equal((await resolver.quoteSessionDialogue({
    provider: 'agy', sessionId: 'untrusted-only', allowedWorkspaces: [primary],
  })).ok, false, 'a user message cannot authorize its own workspace');
});

function passthroughZlib() {
  return {
    createZstdDecompress() {
      return new Transform({
        transform(chunk, encoding, callback) {
          callback(null, chunk);
        },
      });
    },
  };
}

/** Reader seams that make `.jsonl.zstd` decoding impossible. */
const NO_DECODER = Object.freeze({ disableNative: true, disableCli: true });

/** Out stream that records everything written to it. */
function sink() {
  const chunks = [];
  return {
    write(text) {
      chunks.push(String(text));
    },
    get text() {
      return chunks.join('');
    },
  };
}

function fakeEnv(dir) {
  return {
    DSH_BRIDGE_ARCHIVE_DIR: path.join(dir, 'archive'),
    DSH_BRIDGE_DSH_HOME: path.join(dir, 'dsh-home'),
    DSH_BRIDGE_AGY_HOME: path.join(dir, 'agy-home'),
  };
}

const availableZstd = () => ({ available: true, mode: 'native', bin: null, reasonCode: null });
const unavailableZstd = () => ({
  available: false,
  mode: 'none',
  bin: null,
  reasonCode: 'ZSTD_DECODER_UNAVAILABLE',
});

/** Deterministic library factory: records the config and sync options. */
function fakeFactory(state) {
  return (config) => {
    state.created += 1;
    state.config = config;
    return {
      sync: async (options) => {
        state.syncCalls += 1;
        state.syncOptions = options;
        return {
          ok: true,
          product: 'dual',
          startedAt: '2026-01-15T12:00:00.000Z',
          finishedAt: '2026-01-15T12:00:00.012Z',
          durationMs: 12,
          complete: true,
          dryRun: options?.dryRun === true,
          stats: {
            discovered: 0,
            decoded: 0,
            exported: 0,
            searchable: 0,
            degraded: 0,
            skipped: 0,
            removed: 0,
            errors: 0,
          },
          byProvider: {},
          errors: [],
          indexRevision: 1,
        };
      },
    };
  };
}

// ---------------------------------------------------------------------------
// 1. 双端隔离：零第三端残留
// ---------------------------------------------------------------------------

describe('双端隔离：零第三端残留', () => {
  test('核心模块与 CLI 文本级零第三端痕迹，且不存在第三端 provider 文件', () => {
    const files = [
      'sparse-response.mjs',
      'zstd-decoder.mjs',
      'dialogue-lock.mjs',
      'dialogue-workspace-policy.mjs',
      'dialogue-source-reader.mjs',
      'dialogue-index-store.mjs',
      'dialogue-provider-registry.mjs',
      'dialogue-search.mjs',
      'dialogue-library.mjs',
      'dialogue-sync-scheduler.mjs',
      'session-resolver.mjs',
      'dialogue-exporter.mjs',
      'bridge-store.mjs',
      'job-runtime.mjs',
      path.join('providers', 'dsh-provider.mjs'),
      path.join('providers', 'agy-provider.mjs'),
    ];
    for (const name of files) {
      const abs = path.join(LIB_DIR, name);
      assert.equal(fs.existsSync(abs), true, `核心文件必须存在: ${name}`);
      const source = fs.readFileSync(abs, 'utf8');
      assert.equal(source.toLowerCase().includes(THIRD), false, `${name} 不得出现第三端字样`);
    }
    for (const abs of [SCRIPT_PATH, SELF_PATH]) {
      const source = fs.readFileSync(abs, 'utf8');
      assert.equal(source.toLowerCase().includes(THIRD), false, `${path.basename(abs)} 不得出现第三端字样`);
    }
    assert.equal(fs.existsSync(path.join(LIB_DIR, `${THIRD}-provider.mjs`)), false);
    assert.equal(fs.existsSync(path.join(LIB_DIR, 'providers', `${THIRD}-provider.mjs`)), false);
  });

  test('默认 provider / product 集合锁定为 dsh + agy 与 dual', () => {
    assert.deepEqual([...DEFAULT_PROVIDER_IDS], ['dsh', 'agy']);
    assert.deepEqual([...DEFAULT_EXPORTER_PROVIDERS], ['dsh', 'agy']);
    assert.deepEqual([...RESOLVER_PROVIDERS], ['dsh', 'agy']);
    assert.deepEqual([...DEFAULT_SYNC_PROVIDERS], ['dsh', 'agy']);
    assert.deepEqual([...LIBRARY_PRODUCTS], ['dual']);
    assert.deepEqual([...INDEX_PRODUCTS], ['dual']);
    assert.deepEqual([...PRODUCT_DEFAULT_PROVIDERS.dual], ['dsh', 'agy']);
    assert.deepEqual([...CLI_PROVIDER_IDS], ['dsh', 'agy']);
    assert.deepEqual([...CLI_PRODUCTS], ['dual']);
    assert.equal(CLI_DEFAULT_PRODUCT, 'dual');
  });

  test('exporter / resolver 门面拒绝第三端 provider', () => {
    const exporter = createDialogueExporter();
    assert.deepEqual(exporter.providers, ['dsh', 'agy']);
    assert.equal(exporter.hasProvider(THIRD), false);
    assert.equal(exporter.hasProvider('agy'), true);
    assert.throws(() => createDialogueExporter({ providers: [THIRD] }), /UNKNOWN_PROVIDER/);

    const resolver = createSessionResolver({ archiveRoot: newCaseDir() });
    assert.deepEqual(resolver.providers, ['dsh', 'agy']);
    assert.equal(resolver.hasProvider(THIRD), false);
    assert.throws(() => createSessionResolver({ providers: [THIRD] }), /UNKNOWN_PROVIDER/);
  });
});

// ---------------------------------------------------------------------------
// 2. 稀疏回传
// ---------------------------------------------------------------------------

describe('稀疏回传：compactResponse', () => {
  test('诊断字段与假噪声被丢弃，merged 在 FALSY_NOISE_KEYS 中', () => {
    const sparse = compactResponse({
      ok: true,
      traceId: 't-1',
      merged: false,
      reused: false,
      stalled: false,
      running: false,
      accepted: false,
      queued: false,
    });
    assert.deepEqual(sparse, { ok: true });
    assert.equal('merged' in sparse, false);
    assert.equal('traceId' in sparse, false);
  });

  test('真值保留：merged: true 不会被误删', () => {
    const sparse = compactResponse({ ok: true, merged: true, stalled: true });
    assert.equal(sparse.merged, true);
    assert.equal(sparse.stalled, true);
  });

  test('verbose 关闭稀疏化，原样保留诊断字段', () => {
    const payload = { ok: true, traceId: 'keep-me' };
    assert.equal(compactResponse(payload, { verbose: true }).traceId, 'keep-me');
    assert.equal(compactResponse({ ok: true, traceId: 'drop-me' }).traceId, undefined);
  });

  test('verbose 开关来自显式参数或环境变量', () => {
    assert.equal(isVerboseResponse(), false);
    assert.equal(isVerboseResponse({ verbose: true }), true);
    assert.equal(isVerboseResponse({ env: { [VERBOSE_RESPONSE_ENV]: '1' } }), true);
    assert.equal(isVerboseResponse({ env: { [VERBOSE_RESPONSE_ENV]: 'true' } }), true);
    assert.equal(isVerboseResponse({ env: { [VERBOSE_RESPONSE_ENV]: '0' } }), false);
  });

  test('非对象原样返回，数组逐元素稀疏化', () => {
    assert.equal(compactResponse(42), 42);
    assert.equal(compactResponse('text'), 'text');
    assert.equal(compactResponse(null), null);
    const list = compactResponse([{ ok: true, stalled: false }]);
    assert.deepEqual(list, [{ ok: true }]);
  });

  test('正常等满（timedOut + isNormalTimeout）不保留预算字段；clamped/异常超时才保留', () => {
    const normal = compactResponse({
      ok: true,
      timedOut: true,
      isNormalTimeout: true,
      requestedWaitMs: 1000,
      effectiveWaitMs: 1000,
      timeoutMs: 1000,
      elapsedMs: 1000,
    });
    assert.equal(normal.requestedWaitMs, undefined);
    assert.equal(normal.effectiveWaitMs, undefined);
    assert.equal(normal.timeoutMs, undefined);
    assert.equal(normal.elapsedMs, undefined);
    assert.equal(normal.timedOut, true);

    const clamped = compactResponse({
      ok: true,
      clamped: true,
      timeoutMs: 500,
      requestedWaitMs: 900,
    });
    assert.equal(clamped.timeoutMs, 500);
    assert.equal(clamped.requestedWaitMs, 900);

    const abnormal = compactResponse({
      ok: true,
      timedOut: true,
      isNormalTimeout: false,
      timeoutMs: 500,
    });
    assert.equal(abnormal.timeoutMs, 500);
  });

  test('批量 wait-batch 折叠 targetCursors/observability，非批量与 verbose 保留', () => {
    const batch = compactResponse({
      ok: true,
      results: [{ sessionId: 's1', running: false }],
      targetCursors: [{ sessionId: 's1' }],
      observability: { waitId: 'w-1' },
    });
    assert.equal('targetCursors' in batch, false);
    assert.equal('observability' in batch, false);
    assert.equal(batch.results.length, 1);

    const single = compactResponse({
      ok: true,
      targetCursors: [{ sessionId: 's1' }],
      observability: { waitId: 'w-1' },
    });
    assert.ok(Array.isArray(single.targetCursors));
    assert.equal(single.observability.waitId, 'w-1');

    const verbose = compactResponse(
      {
        ok: true,
        results: [{ sessionId: 's1' }],
        targetCursors: [{ sessionId: 's1' }],
        observability: { waitId: 'w-1' },
      },
      { verbose: true },
    );
    assert.ok('targetCursors' in verbose);
    assert.ok('observability' in verbose);
  });

  test('liveTextPreview 与 messages[].text 重复时省略，不同/无消息/verbose 保留', () => {
    const duplicated = compactResponse({
      ok: true,
      liveTextPreview: 'hello world',
      messages: [{ text: 'prefix hello world suffix' }],
    });
    assert.equal('liveTextPreview' in duplicated, false);

    const exact = compactResponse({
      ok: true,
      liveTextPreview: '  hello  ',
      messages: [{ text: 'hello' }],
    });
    assert.equal('liveTextPreview' in exact, false);

    const distinct = compactResponse({
      ok: true,
      liveTextPreview: 'other',
      messages: [{ text: 'hello' }],
    });
    assert.equal(distinct.liveTextPreview, 'other');

    const noMessages = compactResponse({ ok: true, liveTextPreview: 'hello', messages: [] });
    assert.equal(noMessages.liveTextPreview, 'hello');

    const verbose = compactResponse(
      { ok: true, liveTextPreview: 'hello', messages: [{ text: 'hello' }] },
      { verbose: true },
    );
    assert.equal(verbose.liveTextPreview, 'hello');
  });
});

// ---------------------------------------------------------------------------
// 3. zstd：降级与恢复
// ---------------------------------------------------------------------------

describe('zstd：降级与恢复', () => {
  test('无原生也无 CLI 时显式报告不可用', () => {
    const capability = detectZstdCapability(NO_DECODER);
    assert.equal(capability.available, false);
    assert.equal(capability.mode, 'none');
    assert.equal(capability.bin, null);
    assert.equal(capability.reasonCode, ZSTD_REASON_CODES.DECODER_UNAVAILABLE);
  });

  test('错误对象带 degraded + retryable 语义', () => {
    const error = createZstdError('ZSTD_DECODER_UNAVAILABLE', 'no decoder');
    assert.equal(error.code, 'ZSTD_DECODER_UNAVAILABLE');
    assert.equal(error.reasonCode, 'ZSTD_DECODER_UNAVAILABLE');
    assert.equal(error.status, 'degraded');
    assert.equal(error.retryable, true);
  });

  test('打开压缩流时拒绝并抛出可重试的降级错误', async () => {
    const file = path.join(newCaseDir(), 'empty.jsonl.zstd');
    fs.writeFileSync(file, '', 'utf8');
    await assert.rejects(
      () => openZstdStream(file, NO_DECODER),
      (error) => {
        assert.equal(error.code, 'ZSTD_DECODER_UNAVAILABLE');
        assert.equal(error.status, 'degraded');
        assert.equal(error.retryable, true);
        return true;
      },
    );
  });

  test('解码器恢复后同一文件可逐行读出（降级自愈）', async () => {
    const dir = newCaseDir();
    const file = path.join(dir, 'sample.jsonl.zstd');
    fs.writeFileSync(file, '{"a":1}\n{"b":2}\n', 'utf8');

    const capability = detectZstdCapability({ zlibModule: passthroughZlib(), disableCli: true });
    assert.equal(capability.available, true);
    assert.equal(capability.mode, 'native');

    const lines = [];
    for await (const line of readZstdLines(file, { zlibModule: passthroughZlib(), disableCli: true })) {
      lines.push(line);
    }
    assert.deepEqual(lines, ['{"a":1}', '{"b":2}']);
  });
});

// ---------------------------------------------------------------------------
// 4. workspace-policy：失败关闭
// ---------------------------------------------------------------------------

describe('workspace-policy：失败关闭', () => {
  test('缺少当前工作区即拒绝，且不携带任何有效根', () => {
    const policy = resolveEffectiveRoots({
      registeredRoots: ['E:\\Repo'],
      env: {},
    });
    assert.equal(policy.denied, true);
    assert.equal(policy.code, POLICY_CODES.WORKSPACE_UNKNOWN);
    assert.deepEqual(policy.effectiveRoots, []);
  });

  test('越权工作区被拒绝（不是前缀匹配）', () => {
    const policy = resolveEffectiveRoots({
      registeredRoots: ['E:\\Repo'],
      currentWorkspace: 'E:\\Secret',
      env: {},
    });
    assert.equal(policy.denied, true);
    assert.equal(policy.code, POLICY_CODES.WORKSPACE_SCOPE_DENIED);

    const allowed = resolveEffectiveRoots({
      registeredRoots: ['E:\\Repo'],
      scope: 'allowed',
      env: {},
    });
    assert.equal(isSessionAllowed('E:\\Repo\\Sub', allowed).allowed, true);
    assert.deepEqual(isSessionAllowed('E:\\Repo-2', allowed), {
      allowed: false,
      code: POLICY_CODES.WORKSPACE_SCOPE_DENIED,
    });
  });

  test('空工作区与显式 denied 上下文都失败关闭', () => {
    const allowed = resolveEffectiveRoots({ registeredRoots: ['E:\\Repo'], scope: 'allowed', env: {} });
    assert.deepEqual(isSessionAllowed('', allowed), {
      allowed: false,
      code: POLICY_CODES.WORKSPACE_UNKNOWN,
    });
    assert.deepEqual(isSessionAllowed('E:\\Repo', { denied: true }), {
      allowed: false,
      code: POLICY_CODES.WORKSPACE_SCOPE_DENIED,
    });
  });
});

// ---------------------------------------------------------------------------
// 5. index-store：索引固定落 indexes/dual/library-index.json
// ---------------------------------------------------------------------------

describe('index-store：dual 固定路径', () => {
  test('产品仅接受 dual，路径固定在 indexes/dual', () => {
    const root = newCaseDir();
    const paths = resolveIndexPaths(root, 'dual');
    assert.equal(paths.indexPath, path.join(root, 'indexes', 'dual', 'library-index.json'));
    assert.equal(paths.product, 'dual');
    assert.equal(assertProduct('dual'), 'dual');
    assert.throws(() => assertProduct('tri'), (error) => error.code === 'INVALID_PRODUCT');
    assert.throws(() => resolveIndexPaths(root, 'tri'), (error) => error.code === 'INVALID_PRODUCT');
  });

  test('写入后索引落在固定路径且可回读', async () => {
    const root = newCaseDir();
    const empty = createEmptyIndex('dual');
    assert.equal(empty.product, 'dual');

    const written = await writeIndex({ archiveRoot: root, product: 'dual', index: empty, revision: 3 });
    assert.equal(written.indexPath, path.join(root, 'indexes', 'dual', 'library-index.json'));
    assert.equal(fs.existsSync(written.indexPath), true);

    const index = await readIndex({ archiveRoot: root, product: 'dual' });
    assert.equal(index.product, 'dual');
    assert.equal(index.revision, 3);
    assert.deepEqual(index.entries, {});
  });
});

// ---------------------------------------------------------------------------
// 6. dialogue-library：dual 契约、O(1) 跳过、list/search/status/summary
// ---------------------------------------------------------------------------

describe('dialogue-library：dual 契约', () => {
  test('product 默认与唯一取值都是 dual', () => {
    assert.equal(normalizeLibraryProduct(), 'dual');
    assert.equal(normalizeLibraryProduct('DUAL'), 'dual');
    assert.throws(() => normalizeLibraryProduct('tri'), (error) => error.code === 'INVALID_PRODUCT');
  });

  test('provider 白名单只放行 dsh + agy', () => {
    assert.deepEqual(normalizeLibraryProviders(['dsh', 'agy'], 'dual'), ['dsh', 'agy']);
    assert.deepEqual(normalizeLibraryProviders(['agy', 'dsh', 'agy'], 'dual'), ['agy', 'dsh']);
    assert.deepEqual(normalizeLibraryProviders([THIRD, 'dsh'], 'dual'), ['dsh']);
    assert.deepEqual(normalizeLibraryProviders([THIRD], 'dual'), []);
    assert.deepEqual(normalizeLibraryProviders(undefined, 'dual'), []);
  });
});

describe('dialogue-library：O(1) 增量跳过', () => {
  function seedArchive(root) {
    const dir = path.join(root, 'dsh', 's-ok');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'dialogue.md'), '# dialogue\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'manifest.json'), '{"schemaVersion":1}\n', 'utf8');
  }

  const item = Object.freeze({ provider: 'dsh', sessionId: 's-ok', sourceFingerprint: 'fp-1' });

  test('健康条目 + 指纹一致 + 归档在位才跳过', () => {
    const root = newCaseDir();
    seedArchive(root);
    const entry = { status: 'ok', exporterVersion: String(EXPORTER_VERSION), sourceFingerprint: 'fp-1' };
    assert.equal(shouldSkipIndexedSource(entry, item, { archiveRoot: root, force: false }), true);
  });

  test('force 永远不跳过；degraded 永远重试；归档缺失不跳过', () => {
    const root = newCaseDir();
    seedArchive(root);
    const entry = { status: 'ok', exporterVersion: String(EXPORTER_VERSION), sourceFingerprint: 'fp-1' };
    assert.equal(shouldSkipIndexedSource(entry, item, { archiveRoot: root, force: true }), false);
    assert.equal(
      shouldSkipIndexedSource({ ...entry, status: 'degraded' }, item, { archiveRoot: root, force: false }),
      false,
    );
    fs.rmSync(path.join(root, 'dsh', 's-ok', 'manifest.json'));
    assert.equal(shouldSkipIndexedSource(entry, item, { archiveRoot: root, force: false }), false);
  });

  test('指纹不一致时重试', () => {
    const root = newCaseDir();
    seedArchive(root);
    const entry = { status: 'ok', exporterVersion: String(EXPORTER_VERSION), sourceFingerprint: 'fp-1' };
    assert.equal(
      shouldSkipIndexedSource(entry, { ...item, sourceFingerprint: 'fp-2' }, { archiveRoot: root, force: false }),
      false,
    );
  });
});

describe('dialogue-library：sync / list / search / status / summary', () => {
  const emptyRegistry = () => ({
    discoverAll: async () => ({ descriptors: [], complete: true }),
  });

  test('sync 在 dual 上执行并写回 revision', async () => {
    const root = newCaseDir();
    const library = createDialogueLibrary({
      product: 'dual',
      archiveRoot: root,
      registry: emptyRegistry(),
      zstdOptions: NO_DECODER,
    });
    assert.deepEqual(library.providers, ['dsh', 'agy']);
    assert.equal(library.product, 'dual');

    const result = await library.sync({});
    assert.equal(result.ok, true);
    assert.equal(result.product, 'dual');
    assert.equal(result.stats.discovered, 0);
    assert.equal(typeof result.indexRevision, 'number');

    const dry = await library.sync({ dryRun: true });
    assert.equal(dry.dryRun, true);
  });

  test('list/status/summary 对未授权调用失败关闭', async () => {
    const root = newCaseDir();
    const library = createDialogueLibrary({
      product: 'dual',
      archiveRoot: root,
      registry: emptyRegistry(),
      zstdOptions: NO_DECODER,
    });

    const listed = await library.list({});
    assert.equal(listed.ok, true);
    assert.deepEqual(listed.items, []);
    assert.equal(listed.policy.denied, true);

    const status = await library.status({});
    assert.equal(status.ok, true);
    assert.equal(status.total, 0);
    assert.equal(status.policy.denied, true);
  });

  test('list/status/summary 在授权后投影索引条目', async () => {
    const root = newCaseDir();
    const allowAll = {
      policyContext: { denied: false, allowAll: true, code: POLICY_CODES.OK, effectiveRoots: [], scope: 'all' },
    };
    await writeIndex({
      archiveRoot: root,
      product: 'dual',
      revision: 7,
      index: {
        updatedAt: '2026-01-15T12:00:00.000Z',
        entries: {
          'dsh:s-authorised': {
            provider: 'dsh',
            sessionId: 's-authorised',
            status: 'ok',
            searchable: true,
            exporterVersion: String(EXPORTER_VERSION),
            workspaceRoot: root,
            title: 'hello world',
            turnCount: 2,
            messageCount: 2,
            lastTurnAt: '2026-01-15T11:59:00.000Z',
          },
        },
      },
    });

    const library = createDialogueLibrary({
      product: 'dual',
      archiveRoot: root,
      registry: emptyRegistry(),
      zstdOptions: NO_DECODER,
    });

    const listed = await library.list(allowAll);
    assert.equal(listed.ok, true);
    assert.equal(listed.total, 1);
    assert.equal(listed.items[0].sessionId, 's-authorised');
    assert.equal(listed.items[0].provider, 'dsh');
    assert.equal(listed.policy.denied, false);

    const status = await library.status(allowAll);
    assert.equal(status.ok, true);
    assert.equal(status.total, 1);
    assert.equal(status.revision, 7);
    assert.equal(status.byProvider.dsh, 1);
    assert.equal(status.capabilities.zstd.mode, 'none');

    const summary = await library.getHostSessionsSummary(allowAll);
    assert.equal(summary.total, 1);
    assert.equal(summary.recent[0].sessionId, 's-authorised');
    assert.equal(summary.policy.denied, false);

    const searched = await library.search({ query: 'hello', ...allowAll });
    assert.equal(searched.ok, true);
    assert.equal(Array.isArray(searched.hits), true);
    assert.equal(searched.policy.denied, false);

    const deniedSearch = await library.search({ query: 'hello' });
    assert.equal(deniedSearch.ok, true);
    assert.deepEqual(deniedSearch.hits, []);
    assert.equal(deniedSearch.policy.denied, true);
  });
});

// ---------------------------------------------------------------------------
// 7. scheduler：single-flight 与 force 拦截
// ---------------------------------------------------------------------------

function gatedSync(resultFactory) {
  const calls = [];
  const gates = [];
  let blocking = true;
  const syncFn = async (runOptions) => {
    calls.push(runOptions);
    if (blocking) {
      const gate = {};
      gate.promise = new Promise((resolve, reject) => {
        gate.resolve = resolve;
        gate.reject = reject;
      });
      gates.push(gate);
      await gate.promise;
    }
    return resultFactory(runOptions, calls.length);
  };
  return {
    syncFn,
    calls,
    gates,
    setBlocking: (value) => {
      blocking = value === true;
    },
  };
}

const DEFAULT_SYNC_RESULT = (runOptions, index) => ({
  ok: true,
  stats: {
    discovered: 2,
    decoded: 2,
    exported: 2,
    searchable: 2,
    degraded: 0,
    skipped: 0,
    removed: 0,
    errors: 0,
  },
  byProvider: { dsh: { discovered: 2 } },
  errors: [],
  indexRevision: index,
});

describe('scheduler：single-flight 与 force 拦截', () => {
  test('同 provider 并发触发复用同一 jobId，syncFn 只跑一次', async () => {
    const harness = gatedSync(DEFAULT_SYNC_RESULT);
    const scheduler = createDialogueSyncScheduler({ syncFn: harness.syncFn });
    try {
      const first = scheduler.triggerSync({ providers: ['dsh'], trigger: 'api' });
      assert.equal(first.ok, true);
      assert.equal(first.accepted, true);
      assert.equal(first.statusCode, 202);

      const second = scheduler.triggerSync({ providers: ['dsh'], trigger: 'api' });
      assert.equal(second.jobId, first.jobId);
      assert.equal(second.reused, true);
      assert.equal(second.statusCode, 202);

      harness.gates[0].resolve();
      assert.equal(await scheduler.waitForIdle(2_000), true);
      assert.equal(harness.calls.length, 1);
      assert.equal(scheduler.getJob(first.jobId).status, 'completed');
    } finally {
      await scheduler.dispose();
    }
  });

  test('外部 force 被忽略且不透传给 syncFn', async () => {
    const harness = gatedSync(DEFAULT_SYNC_RESULT);
    harness.setBlocking(false);
    const scheduler = createDialogueSyncScheduler({ syncFn: harness.syncFn });
    try {
      const envelope = scheduler.triggerSync({ providers: ['dsh'], force: true, trigger: 'api' });
      assert.equal(envelope.forceIgnored, true);
      assert.equal(await scheduler.waitForIdle(2_000), true);
      assert.equal('force' in harness.calls[0], false);
      assert.equal(harness.calls[0].trusted, undefined);

      const swept = scheduler.sweep();
      assert.equal(swept.statusCode, 202);
      assert.equal(await scheduler.waitForIdle(2_000), true);
      assert.equal(harness.calls[1].trigger, 'poll');
      assert.equal(harness.calls[1].trusted, true);
    } finally {
      await scheduler.dispose();
    }
  });

  test('未指定 providers 时默认集合为 dsh + agy', async () => {
    const harness = gatedSync(DEFAULT_SYNC_RESULT);
    harness.setBlocking(false);
    const scheduler = createDialogueSyncScheduler({ syncFn: harness.syncFn });
    try {
      const envelope = scheduler.triggerSync({});
      assert.deepEqual(envelope.providers, ['agy', 'dsh']);
      assert.equal(await scheduler.waitForIdle(2_000), true);
      assert.deepEqual(harness.calls[0].providers, ['agy', 'dsh']);
    } finally {
      await scheduler.dispose();
    }
  });
});

// ---------------------------------------------------------------------------
// 8. 离线 CLI：--check-capabilities / --dry-run
// ---------------------------------------------------------------------------

describe('离线 CLI', () => {
  test('参数层：product 只接受 dual', () => {
    const invalid = parseSyncCliArgs(['--product', 'tri']);
    assert.equal(invalid.ok, false);
    assert.equal(invalid.errors[0].code, 'INVALID_PRODUCT');

    const parsed = parseSyncCliArgs(['--product', 'dual', '--providers', 'dsh,agy']);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.product, 'dual');
    assert.deepEqual(parsed.providers, ['dsh', 'agy']);
  });

  test('--check-capabilities 只做诊断，不构造库', async () => {
    const dir = newCaseDir();
    const out = sink();
    const err = sink();
    const state = { created: 0, syncCalls: 0, config: null, syncOptions: null };
    const outcome = await runSyncCli(['--product', 'dual', '--check-capabilities', '--json'], {
      stdout: out,
      stderr: err,
      env: fakeEnv(dir),
      now: Date.UTC(2026, 0, 15, 12, 0, 0),
      detectZstdCapability: unavailableZstd,
      createDialogueLibrary: fakeFactory(state),
    });
    assert.equal(outcome.exitCode, EXIT_OK);
    assert.equal(outcome.mode, 'check-capabilities');
    assert.equal(outcome.capabilities.product, 'dual');
    assert.deepEqual(outcome.capabilities.providers, ['dsh', 'agy']);
    assert.equal(outcome.capabilities.capabilities.zstd.mode, 'none');
    assert.equal(outcome.capabilities.indexPath.endsWith(path.join('indexes', 'dual', 'library-index.json')), true);
    assert.equal(state.created, 0);
  });

  test('--dry-run 传入 dual 配置且 provider 只剩 dsh + agy', async () => {
    const dir = newCaseDir();
    const out = sink();
    const err = sink();
    const state = { created: 0, syncCalls: 0, config: null, syncOptions: null };
    const outcome = await runSyncCli(['--product', 'dual', '--dry-run', '--json'], {
      stdout: out,
      stderr: err,
      env: fakeEnv(dir),
      now: Date.UTC(2026, 0, 15, 12, 0, 0),
      detectZstdCapability: availableZstd,
      createDialogueLibrary: fakeFactory(state),
    });
    assert.equal(outcome.exitCode, EXIT_OK);
    assert.equal(outcome.mode, 'sync');
    assert.equal(state.created, 1);
    assert.equal(state.config.product, 'dual');
    assert.deepEqual(state.config.providers, ['dsh', 'agy']);
    assert.equal(state.syncOptions.dryRun, true);
    assert.equal(Object.keys(state.config).some((key) => key.toLowerCase().includes(THIRD)), false);
  });

  test('非法 product 在运行层以用法错误退出', async () => {
    const dir = newCaseDir();
    const outcome = await runSyncCli(['--product', 'tri'], {
      stdout: sink(),
      stderr: sink(),
      env: fakeEnv(dir),
      detectZstdCapability: availableZstd,
      createDialogueLibrary: fakeFactory({ created: 0, syncCalls: 0, config: null, syncOptions: null }),
    });
    assert.equal(outcome.exitCode, EXIT_USAGE);
    assert.equal(outcome.mode, 'usage-error');
  });
});
