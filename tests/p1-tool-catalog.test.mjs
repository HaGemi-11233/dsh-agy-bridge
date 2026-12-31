/**
 * P1-0: 双端工具目录契约测试。
 *
 * 验证：
 *   - 双端 MCP 全部 25 个工具名均在册，且包含 dsh_exec_status、Batch C/D
 *     工具 dsh_settings / dsh_session_manage / dsh_handoff_draft / dsh_pilots
 *     与 Bridge 设置面板 dsh_settings_panel；
 *   - 11 类副作用分级与 5 级副作用取值完整合法；
 *   - dsh_exec 不在 auto-allow，dsh_exec_status 为只读 auto-allow；
 *   - 无双端之外的对端专属工具、字段或字符串残留；
 *   - 允许/拒绝规则均为精确规则，无通配；
 *   - AGY 薄客户端副本与 dsh-plugin 真源字节一致。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as catalog from '../dsh-plugin/lib/tool-catalog.mjs';
import * as thinCatalog from '../agy-plugin/bin/lib/tool-catalog.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');
const DUAL_MCP = path.join(REPO_ROOT, 'agy-plugin', 'bin', 'dsh-bridge-mcp.mjs');
const SOURCE_CATALOG = path.join(REPO_ROOT, 'dsh-plugin', 'lib', 'tool-catalog.mjs');
const THIN_CATALOG = path.join(REPO_ROOT, 'agy-plugin', 'bin', 'lib', 'tool-catalog.mjs');
const PEER_WORD = ['co', 'dex'].join('');

const VALID_SCOPES = new Set(['read', 'consult', 'exec']);
const VALID_SIDE_EFFECTS = new Set(['none', 'low', 'stateful', 'exec', 'interactive']);
const WIDE_RULES = ['command(*)', 'read_file(*)', 'write_file(*)', 'read_url(*)', 'mcp(*)'];

function extractToolNames(filePath) {
  const source = fs.readFileSync(filePath, 'utf8');
  const start = source.indexOf('const TOOLS = [');
  assert.ok(start >= 0, `${path.basename(filePath)} must declare const TOOLS = [`);
  const end = source.indexOf('\n];', start);
  assert.ok(end > start, `${path.basename(filePath)} tool array must terminate`);
  const block = source.slice(start, end);
  return [...block.matchAll(/\bname:\s*'([a-z][a-z0-9_]*)'/g)].map((match) => match[1]);
}

test('双端 MCP 全部 25 个工具名均在册，且包含 Batch C/D 工具', () => {
  const discovered = extractToolNames(DUAL_MCP);
  assert.equal(discovered.length, 25, 'dual MCP should expose 25 tools (including dsh_exec_status, Batch C/D and dsh_settings_panel)');
  assert.equal(new Set(discovered).size, discovered.length);

  const catalogNames = catalog.listAllToolNames();
  assert.equal(new Set(catalogNames).size, catalogNames.length, 'duplicate tool names');
  for (const name of discovered) {
    assert.ok(catalogNames.includes(name), `${name} is missing from dual tool catalog`);
  }
  for (const name of [
    'dsh_exec_status',
    'dsh_settings',
    'dsh_session_manage',
    'dsh_handoff_draft',
    'dsh_pilots',
    'dsh_settings_panel',
  ]) {
    assert.ok(discovered.includes(name), `${name} must be exposed by the dual MCP`);
    assert.ok(catalogNames.includes(name), `${name} must be in the dual tool catalog`);
  }
  assert.equal(catalogNames.length, 25, 'dual projection should keep 25 tools');
});

test('11 类分级与字段投影合法：无对端专属工具/字段', () => {
  assert.equal(catalog.TOOL_CATEGORIES.length, 11);
  assert.equal(new Set(catalog.TOOL_CATEGORIES).size, 11);
  assert.ok(Object.isFrozen(catalog.TOOL_CATEGORIES));

  const specs = catalog.TOOL_CATALOG;
  assert.equal(specs.length, 25);
  const expectedKeys = ['agyAutoAllow', 'annotations', 'category', 'name', 'scope', 'sideEffect'];
  const annotationKeys = ['destructiveHint', 'idempotentHint', 'openWorldHint', 'readOnlyHint'];
  const forbiddenField = PEER_WORD + 'AutoAllow';

  for (const spec of specs) {
    assert.deepEqual(Object.keys(spec).sort(), expectedKeys, `${spec.name} keys`);
    assert.ok(!spec.name.startsWith(PEER_WORD + '_'), `forbidden tool in dual catalog: ${spec.name}`);
    assert.equal(Object.prototype.hasOwnProperty.call(spec, forbiddenField), false);
    assert.ok(catalog.TOOL_CATEGORIES.includes(spec.category), `${spec.name} category`);
    assert.ok(VALID_SCOPES.has(spec.scope), `${spec.name} scope`);
    assert.ok(VALID_SIDE_EFFECTS.has(spec.sideEffect), `${spec.name} sideEffect`);
    assert.equal(typeof spec.agyAutoAllow, 'boolean');
    assert.ok(Object.isFrozen(spec.annotations));
    assert.deepEqual(Object.keys(spec.annotations).sort(), annotationKeys);
    for (const key of annotationKeys) assert.equal(typeof spec.annotations[key], 'boolean');
  }

  for (const file of [SOURCE_CATALOG, THIN_CATALOG]) {
    const text = fs.readFileSync(file, 'utf8');
    assert.ok(!text.toLowerCase().includes(PEER_WORD), `${path.basename(file)} contains peer residue`);
    assert.ok(!text.includes(PEER_WORD + '_'), `${path.basename(file)} contains peer tool residue`);
  }
  assert.ok(!JSON.stringify(specs).toLowerCase().includes(PEER_WORD));
});

test('dsh_exec 不自动放行；dsh_exec_status 为只读自动放行', () => {
  const exec = catalog.getToolSpec('dsh_exec');
  assert.ok(exec);
  assert.equal(exec.scope, 'exec');
  assert.equal(exec.sideEffect, 'exec');
  assert.equal(exec.agyAutoAllow, false);
  assert.equal(exec.annotations.readOnlyHint, false);
  assert.equal(exec.annotations.destructiveHint, true);

  const status = catalog.getToolSpec('dsh_exec_status');
  assert.ok(status);
  assert.equal(status.scope, 'read');
  assert.equal(status.sideEffect, 'none');
  assert.equal(status.agyAutoAllow, true);
  assert.deepEqual(status.annotations, {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  });

  const autoAllow = catalog.listAgyAutoAllowTools();
  assert.ok(autoAllow.includes('dsh_exec_status'));
  assert.ok(!autoAllow.includes('dsh_exec'));
  assert.ok(!autoAllow.includes('dsh_cancel_turn'));
  assert.ok(!autoAllow.includes('dsh_create_session'));
  assert.ok(!autoAllow.includes('dsh_dialogue_sync'));
  assert.ok(!autoAllow.includes('cli_app_continue'));
  assert.ok(autoAllow.includes('dsh_context'));

  assert.equal(catalog.getToolSpec('no_such_tool'), undefined);
  assert.equal(catalog.getMcpAnnotations('no_such_tool'), undefined);
  assert.deepEqual(catalog.getMcpAnnotations('dsh_context'), {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  });
});

test('精确 allow 列表无通配，精确 deny 列表无宽泛规则', () => {
  const allow = catalog.buildExactAgyPermissionAllowList();
  const autoAllow = catalog.listAgyAutoAllowTools();
  assert.equal(allow.length, autoAllow.length);
  for (const rule of allow) {
    assert.match(rule, /^mcp\([A-Za-z0-9_.-]+\/[a-z][a-z0-9_]*\)$/);
    assert.ok(!rule.includes('*'), `wildcard allow rule: ${rule}`);
    assert.ok(!WIDE_RULES.includes(rule));
  }
  assert.ok(allow.includes('mcp(dsh-agy-bridge_dsh/dsh_exec_status)'));
  assert.ok(!allow.includes('mcp(dsh-agy-bridge_dsh/dsh_exec)'));

  const deny = catalog.buildSensitiveDenyRules('/home/tester');
  assert.ok(deny.length >= 10);
  for (const rule of deny) {
    assert.match(rule, /^(?:read_file|write_file)\(\/.+\)$/);
    assert.ok(!rule.includes('*'), `wildcard deny rule: ${rule}`);
    assert.ok(!WIDE_RULES.includes(rule), `wide deny rule: ${rule}`);
  }
  assert.ok(deny.includes('read_file(/home/tester/.ssh)'));
  assert.ok(deny.includes('write_file(/home/tester/.ssh)'));
  assert.ok(deny.includes('read_file(/home/tester/.dsh/.credentials.yaml)'));
  assert.ok(deny.includes('write_file(/home/tester/.dsh/profiles)'));

  const winDeny = catalog.buildSensitiveDenyRules('C:\\Users\\tester');
  assert.ok(winDeny.includes('read_file(/Users/tester/.ssh)'));
  assert.ok(winDeny.every((rule) => !rule.includes('*')));
});

test('AGY 薄客户端副本与 dsh-plugin 真源字节一致', () => {
  assert.deepEqual(fs.readFileSync(SOURCE_CATALOG), fs.readFileSync(THIN_CATALOG));
  assert.deepEqual(thinCatalog.listAllToolNames(), catalog.listAllToolNames());
  assert.equal(thinCatalog.getToolSpec('dsh_exec_status').agyAutoAllow, true);
  assert.equal(thinCatalog.getToolSpec('dsh_exec').agyAutoAllow, false);
});
