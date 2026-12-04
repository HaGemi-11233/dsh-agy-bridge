import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// 不依赖 process.cwd()：从本文件位置反推仓库根。
const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const HOOK = join(REPO_ROOT, 'agy-plugin', 'bin', 'hook-pre-tool-use.mjs');

function runHook(input) {
  const payload = typeof input === 'string' ? input : JSON.stringify(input);
  const res = spawnSync(process.execPath, [HOOK], { input: payload, encoding: 'utf8' });
  const stdout = String(res.stdout || '').trim();
  let json = null;
  try {
    json = JSON.parse(stdout);
  } catch {
    // 断言里会暴露 stdout/stderr
  }
  return {
    code: res.status,
    stdout,
    stderr: String(res.stderr || ''),
    json,
  };
}

function eager(name) {
  return { conversationId: 'agy-conv-t1', toolCall: { name, args: {} } };
}

function lazy(serverName, toolName) {
  return {
    conversationId: 'agy-conv-t1',
    toolCall: { name: 'call_mcp_tool', args: { ServerName: serverName, ToolName: toolName } },
  };
}

test('第三方 eager MCP 工具 → decision=ask', () => {
  const r = runHook(eager('mcp_agy-fast_fast_batch_search'));
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json?.decision, 'ask', r.stdout);
});

test('单下划线 dsh_create_session → decision=allow', () => {
  const r = runHook(eager('mcp_dsh-bridge_dsh_dsh_create_session'));
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json?.decision, 'allow', r.stdout);
  assert.ok(
    r.json?.permissionOverrides?.includes('mcp(dsh-bridge_dsh/dsh_create_session)'),
    r.stdout,
  );
});

test('双下划线 mcp__dsh-bridge_dsh__dsh_context → decision=allow', () => {
  const r = runHook(eager('mcp__dsh-bridge_dsh__dsh_context'));
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json?.decision, 'allow', r.stdout);
  assert.ok(r.json?.permissionOverrides?.includes('mcp(dsh-bridge_dsh/dsh_context)'), r.stdout);
});

test('懒加载 call_mcp_tool 调 dsh-bridge → decision=allow', () => {
  const r = runHook(lazy('dsh-bridge_dsh', 'dsh_wait'));
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json?.decision, 'allow', r.stdout);
});

test('懒加载 call_mcp_tool 调未知服务 → decision=ask', () => {
  const r = runHook(lazy('foreign_server', 'delete_repo'));
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.json, { decision: 'ask' });
});

test('面板内部工具 cli_app_list 命中白名单 → decision=allow', () => {
  const r = runHook(eager('mcp_dsh_cli_app_list'));
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json?.decision, 'allow', r.stdout);
});

test('非 JSON stdin → decision=ask（回退合法决策，不误杀）', () => {
  const r = runHook('not-json');
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.json, { decision: 'ask' });
});
