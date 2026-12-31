/**
 * Batch D Wave 0 Chunk T：双端工具目录与能力清单契约测试。
 *
 * 覆盖：
 *   - 双端 tool-catalog.mjs LF 归一化后字节完全一致；
 *   - 双端 capability-manifest.mjs 字节完全一致；
 *   - Batch C/D 工具锁定为 exec 且不自动放行，精确 allow 规则无通配；
 *   - PEER_CALL_MODES 与 resolvePeerCallMode 全矩阵（含冲突与非法值）；
 *   - 双端 tool-catalog 与 capability-manifest 零对端工具、零对端路由。
 *
 * 纯 node:test + node 内置模块（无子进程、无网络）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as dshCatalog from '../dsh-plugin/lib/tool-catalog.mjs';
import * as agyCatalog from '../agy-plugin/bin/lib/tool-catalog.mjs';
import * as dshManifest from '../dsh-plugin/lib/capability-manifest.mjs';
import * as agyManifest from '../agy-plugin/bin/lib/capability-manifest.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');

/* 双端仓必须零对端残留；测试断言字面量同样按拼接方式构造。 */
const PEER_WORD = ['co', 'dex'].join('');
const PEER_REGEX = new RegExp(PEER_WORD, 'i');
const PEER_TOOL_RE = new RegExp(`${PEER_WORD}_`, 'i');
const PEER_ROUTE = `/bridge/peer/${PEER_WORD}`;
const PEER_ROUTE_RE = new RegExp(PEER_ROUTE);

const CATALOG_FILES = Object.freeze({
  'dsh-plugin': path.join(REPO_ROOT, 'dsh-plugin', 'lib', 'tool-catalog.mjs'),
  'agy-plugin': path.join(REPO_ROOT, 'agy-plugin', 'bin', 'lib', 'tool-catalog.mjs'),
});

const MANIFEST_FILES = Object.freeze({
  'dsh-plugin': path.join(REPO_ROOT, 'dsh-plugin', 'lib', 'capability-manifest.mjs'),
  'agy-plugin': path.join(REPO_ROOT, 'agy-plugin', 'bin', 'lib', 'capability-manifest.mjs'),
});

const CATALOGS = Object.freeze([
  ['dsh-plugin', dshCatalog],
  ['agy-plugin', agyCatalog],
]);

const MANIFESTS = Object.freeze([
  ['dsh-plugin', dshManifest],
  ['agy-plugin', agyManifest],
]);

const EXEC_TOOL_SPECS = Object.freeze([
  {
    name: 'dsh_settings',
    category: 'status',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'dsh_session_manage',
    category: 'session',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'dsh_handoff_draft',
    category: 'session',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'dsh_pilots',
    category: 'status',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
]);

const EXPECTED_AGY_AUTO_ALLOW = Object.freeze([
  'dsh_context',
  'dsh_notify',
  'dsh_ask',
  'dsh_approve',
  'dsh_wait',
  'dsh_quote_session',
  'dsh_dialogue_library',
  'dsh_cli_sessions',
  'dsh_settings_panel',
  'cli_app_usage',
  'cli_app_stats',
  'cli_app_list',
  'cli_app_get',
  'dsh_exec_status',
]);

const WIDE_RULES = Object.freeze(['command(*)', 'read_file(*)', 'write_file(*)', 'read_url(*)', 'mcp(*)']);
const EXACT_RULE = /^mcp\([^/()]+\/[^/()]+\)$/;

const PEER_OK_CASES = Object.freeze([
  { label: '缺省 undefined', input: undefined, mode: 'sync' },
  { label: '空对象', input: {}, mode: 'sync' },
  { label: 'async=false', input: { async: false }, mode: 'sync' },
  { label: 'async=true 旧行为', input: { async: true }, mode: 'async_poll' },
  { label: 'async=false + 显式 sync', input: { async: false, dshPeerCallMode: 'sync' }, mode: 'sync' },
  { label: '显式 sync', input: { dshPeerCallMode: 'sync' }, mode: 'sync' },
  { label: '显式 async_poll', input: { dshPeerCallMode: 'async_poll' }, mode: 'async_poll' },
  { label: '显式 async_event', input: { dshPeerCallMode: 'async_event' }, mode: 'async_event' },
  { label: 'async=true + async_poll', input: { async: true, dshPeerCallMode: 'async_poll' }, mode: 'async_poll' },
  { label: 'async=true + async_event', input: { async: true, dshPeerCallMode: 'async_event' }, mode: 'async_event' },
]);

const PEER_CONFLICT_CASES = Object.freeze([
  { label: 'async=false + async_poll', input: { async: false, dshPeerCallMode: 'async_poll' } },
  { label: 'async=false + async_event', input: { async: false, dshPeerCallMode: 'async_event' } },
  { label: 'async=true + sync', input: { async: true, dshPeerCallMode: 'sync' } },
  { label: '未知模式值', input: { dshPeerCallMode: 'bogus' } },
  { label: '空字符串模式值', input: { dshPeerCallMode: '' } },
  { label: '非字符串模式值', input: { dshPeerCallMode: 7 } },
  { label: 'async=false + 未知模式值', input: { async: false, dshPeerCallMode: 'bogus' } },
]);

function normalizeLf(text) {
  return String(text).replace(/\r\n/g, '\n');
}

function readNormalized(file) {
  return normalizeLf(fs.readFileSync(file, 'utf8'));
}

test('双端 tool-catalog.mjs LF 归一化后字节完全一致', () => {
  const baseline = readNormalized(CATALOG_FILES['dsh-plugin']);
  assert.equal(readNormalized(CATALOG_FILES['agy-plugin']), baseline, 'bridge tool-catalog copies diverged');
  for (const [label, catalog] of CATALOGS) {
    assert.deepEqual(catalog.listAllToolNames(), dshCatalog.listAllToolNames(), `${label} tool names`);
  }
});

test('双端 capability-manifest.mjs 字节完全一致', () => {
  const dshBytes = fs.readFileSync(MANIFEST_FILES['dsh-plugin']);
  const agyBytes = fs.readFileSync(MANIFEST_FILES['agy-plugin']);
  assert.equal(Buffer.compare(dshBytes, agyBytes), 0, 'capability-manifest mirrors must be byte-identical');
  assert.ok(dshBytes.length > 0);
});

test('Batch C/D 工具锁定为 exec 且不自动放行，精确 allow 无通配', () => {
  for (const [label, catalog] of CATALOGS) {
    assert.equal(typeof catalog.PEER_CALL_MODES, 'object', `${label}: PEER_CALL_MODES export missing`);
    assert.equal(typeof catalog.resolvePeerCallMode, 'function', `${label}: resolvePeerCallMode export missing`);
    assert.deepEqual(catalog.listAllToolNames(), dshCatalog.listAllToolNames(), `${label} tool names`);
    assert.equal(new Set(catalog.listAllToolNames()).size, catalog.listAllToolNames().length, `${label}: duplicate tool names`);

    for (const expected of EXEC_TOOL_SPECS) {
      const spec = catalog.getToolSpec(expected.name);
      assert.ok(spec, `${label}: missing ${expected.name}`);
      assert.equal(spec.name, expected.name);
      assert.equal(spec.category, expected.category, `${label}: ${expected.name} category`);
      assert.equal(spec.scope, 'exec', `${label}: ${expected.name} scope must stay exec`);
      assert.equal(spec.sideEffect, 'stateful', `${label}: ${expected.name} sideEffect`);
      assert.equal(spec.agyAutoAllow, false, `${label}: ${expected.name} agyAutoAllow must stay false`);
      assert.equal(
        Object.prototype.hasOwnProperty.call(spec, `${PEER_WORD}AutoAllow`),
        false,
        `${label}: ${expected.name} must not carry a peer auto-allow field`,
      );
      assert.ok(Object.isFrozen(spec.annotations), `${label}: ${expected.name} annotations must be frozen`);
      assert.deepEqual(spec.annotations, expected.annotations, `${label}: ${expected.name} annotations`);
    }

    assert.deepEqual(
      catalog.listAgyAutoAllowTools(),
      [...EXPECTED_AGY_AUTO_ALLOW],
      `${label}: AGY auto-allow set changed`,
    );
    for (const { name } of EXEC_TOOL_SPECS) {
      assert.equal(catalog.listAgyAutoAllowTools().includes(name), false, `${label}: ${name} must not be auto-allowed`);
    }
    assert.equal(catalog.listAgyAutoAllowTools().includes('dsh_exec_status'), true);
    assert.equal(catalog.listAgyAutoAllowTools().includes('dsh_exec'), false);

    const rules = catalog.buildExactAgyPermissionAllowList();
    assert.ok(Array.isArray(rules) && rules.length > 0, `${label}: exact allow list must be non-empty`);
    for (const rule of rules) {
      assert.equal(typeof rule, 'string', `${label}: allow rule must be a string`);
      assert.match(rule, EXACT_RULE, `${label}: non-exact allow rule emitted: ${rule}`);
      assert.equal(rule.includes('*'), false, `${label}: wildcard allow rule emitted: ${rule}`);
      assert.equal(WIDE_RULES.includes(rule), false, `${label}: wide allow rule emitted: ${rule}`);
    }
    for (const { name } of EXEC_TOOL_SPECS) {
      assert.equal(
        rules.some((rule) => rule.endsWith(`/${name})`)),
        false,
        `${label}: ${name} must never be auto-allowed`,
      );
    }
    assert.ok(rules.includes('mcp(dsh-agy-bridge_dsh/dsh_exec_status)'), `${label}: dsh_exec_status must stay auto-allowed`);
    assert.equal(rules.includes('mcp(dsh-agy-bridge_dsh/dsh_exec)'), false, `${label}: dsh_exec must never be auto-allowed`);
  }
});

test('resolvePeerCallMode 全矩阵：兼容 async，冲突与非法值返回 CALL_MODE_CONFLICT', () => {
  for (const [label, catalog] of CATALOGS) {
    assert.ok(Object.isFrozen(catalog.PEER_CALL_MODES), `${label}: PEER_CALL_MODES must be frozen`);
    assert.deepEqual([...catalog.PEER_CALL_MODES], ['sync', 'async_poll', 'async_event'], `${label}: modes`);

    assert.deepEqual(catalog.resolvePeerCallMode(), { ok: true, mode: 'sync' }, `${label}: default call`);
    for (const item of PEER_OK_CASES) {
      const result = catalog.resolvePeerCallMode(item.input);
      assert.deepEqual(result, { ok: true, mode: item.mode }, `${label} / ${item.label}`);
    }
    for (const item of PEER_CONFLICT_CASES) {
      const result = catalog.resolvePeerCallMode(item.input);
      assert.equal(result.ok, false, `${label} / ${item.label}: must be rejected`);
      assert.equal(result.errorCode, 'CALL_MODE_CONFLICT', `${label} / ${item.label}: errorCode`);
      assert.equal(typeof result.message, 'string', `${label} / ${item.label}: message`);
      assert.ok(result.message.length > 0, `${label} / ${item.label}: message must not be empty`);
      assert.equal(
        Object.prototype.hasOwnProperty.call(result, 'mode'),
        false,
        `${label} / ${item.label}: rejected result must not expose a mode`,
      );
    }
  }
});

test('双端 tool-catalog 与 capability-manifest 零对端工具、零对端路由', () => {
  for (const [label, file] of Object.entries(CATALOG_FILES)) {
    const text = fs.readFileSync(file, 'utf8');
    assert.equal(PEER_REGEX.test(text), false, `${label} tool-catalog contains peer residue`);
    assert.equal(PEER_ROUTE_RE.test(text), false, `${label} tool-catalog contains peer route`);
  }
  for (const [label, file] of Object.entries(MANIFEST_FILES)) {
    const text = fs.readFileSync(file, 'utf8');
    assert.equal(PEER_TOOL_RE.test(text), false, `${label} capability-manifest contains peer tool name`);
    assert.equal(PEER_ROUTE_RE.test(text), false, `${label} capability-manifest contains peer route`);
  }

  for (const [label, catalog] of CATALOGS) {
    for (const name of catalog.listAllToolNames()) {
      assert.equal(PEER_TOOL_RE.test(name), false, `${label}: forbidden peer tool exposed: ${name}`);
    }
    for (const spec of catalog.TOOL_CATALOG) {
      assert.equal(PEER_TOOL_RE.test(spec.name), false, `${label}: forbidden peer spec: ${spec.name}`);
      assert.equal(
        Object.prototype.hasOwnProperty.call(spec, `${PEER_WORD}AutoAllow`),
        false,
        `${label}: forbidden peer field on ${spec.name}`,
      );
    }
  }

  for (const [label, mod] of MANIFESTS) {
    const manifestJson = JSON.stringify(mod.CAPABILITY_MANIFEST);
    assert.equal(PEER_REGEX.test(manifestJson), false, `${label}: capability manifest contains peer residue`);
    assert.equal(PEER_ROUTE_RE.test(manifestJson), false, `${label}: capability manifest contains peer route`);
    for (const profile of ['dual', 'tri']) {
      for (const tool of mod.getResidentTools(profile)) {
        assert.equal(PEER_TOOL_RE.test(tool.name), false, `${label}/${profile}: peer tool ${tool.name}`);
      }
    }
    for (const route of mod.CAPABILITY_MANIFEST.routeDomains) {
      assert.equal(PEER_ROUTE_RE.test(String(route.pathPrefix)), false, `${label}: peer route registered`);
    }
    assert.equal(mod.resolveToolDomain(`${PEER_WORD}_consult`), null, `${label}: peer tool domain must be absent`);
    assert.equal(mod.resolveRequiredDomain('GET', PEER_ROUTE), 'exec', `${label}: unknown peer route must fail closed`);
  }
});

test('capability-manifest 声明 Batch C/D 能力标识与未启用高阶项', () => {
  const expectedFlags = {
    unifiedSettings: true,
    handoffDraftTrackA: true,
    pilotsPolicy: true,
    asyncEventWake: false,
    bridgeCapsuleCdp: false,
  };
  expectedFlags[`${PEER_WORD}LongWait`] = false;

  for (const [label, mod] of MANIFESTS) {
    const flags = mod.CAPABILITY_FLAGS;
    assert.ok(flags && typeof flags === 'object', `${label}: CAPABILITY_FLAGS export required`);
    assert.equal(Object.isFrozen(flags), true, `${label}: CAPABILITY_FLAGS must be frozen`);
    assert.deepEqual({ ...flags }, expectedFlags, `${label}: capability flags`);
    assert.equal(Object.keys(flags).length, 6, `${label}: capability flags must stay explicit and closed`);

    assert.equal(mod.CAPABILITY_MANIFEST.version, '1.0.0', `${label}: manifest version`);
    assert.equal(mod.CAPABILITY_MANIFEST.domains.read.secretField, 'readSecret');
    assert.equal(mod.CAPABILITY_MANIFEST.domains.consult.secretField, 'consultSecret');
    assert.equal(mod.CAPABILITY_MANIFEST.domains.exec.secretField, 'execSecret');
    assert.equal(typeof mod.getResidentTools, 'function');
    assert.equal(typeof mod.resolveToolDomain, 'function');
    assert.equal(typeof mod.resolveRequiredDomain, 'function');
    assert.equal(typeof mod.resolveClientDomainForPath, 'function');
    assert.equal(typeof mod.serializeTier0Prefix, 'function');
    assert.equal(typeof mod.computeTier0PrefixHash, 'function');
    assert.equal(typeof mod.buildPromptCacheKey, 'function');
  }
});
