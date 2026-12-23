import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// 不依赖 process.cwd()：从本文件位置反推仓库根。
const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const HOOK = join(REPO_ROOT, 'agy-plugin', 'bin', 'hook-pre-tool-use.mjs');
const ALLOWED_PRE_TOOL_USE_KEYS = new Set([
  'decision',
  'reason',
  'permissionOverrides',
  'overwrite',
]);

function assertProtoJsonCompatible(json, rawStdout) {
  assert.ok(json && typeof json === 'object' && !Array.isArray(json), rawStdout);
  for (const key of Object.keys(json)) {
    assert.ok(
      ALLOWED_PRE_TOOL_USE_KEYS.has(key),
      `PreToolUse 输出包含非标准顶层字段 "${key}"（会导致 Antigravity protojson 解析失败）: ${rawStdout}`,
    );
  }
}

function runHook(input, extraEnv = {}) {
  const payload = typeof input === 'string' ? input : JSON.stringify(input);
  const res = spawnSync(process.execPath, [HOOK], {
    input: payload,
    encoding: 'utf8',
    env: { ...process.env, ...extraEnv },
  });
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

test('敏感工具和伪造 dispatcher 参数交回宿主审批', () => {
  for (const name of ['dsh_create_session', 'dsh_send_message', 'dsh_cancel_turn', 'dsh_exec', 'dsh_approve', 'cli_app_continue']) {
    assert.deepEqual(runHook(eager('mcp_dsh-bridge_dsh_' + name)).json, { decision: 'ask' });
    assert.deepEqual(runHook(lazy('dsh-agy-bridge_dsh', name)).json, { decision: 'ask' });
  }
  const foreign = lazy('dsh', 'dsh_wait');
  foreign.toolCall.name = 'command';
  assert.deepEqual(runHook(foreign).json, { decision: 'ask' });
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

test('预算前置交接（软/硬阈值）仅输出 protojson 合法顶层字段，不附带 handoff/additionalContext', () => {
  const dir = mkdtempSync(join(tmpdir(), 't1-hook-budget-'));
  const statePath = join(dir, 'hook-budget.json');
  try {
    const soft = runHook(eager('mcp_dsh-bridge_dsh_dsh_wait'), {
      DSH_BRIDGE_HOOK_STATE: statePath,
      DSH_BRIDGE_ROUND_LIMIT: '20',
      DSH_BRIDGE_TOOL_ROUNDS: '16',
    });
    assert.equal(soft.code, 0, soft.stderr);
    assertProtoJsonCompatible(soft.json, soft.stdout);
    assert.equal(soft.json.decision, 'allow', soft.stdout);
    assert.match(soft.json.reason, /\[预算前置交接 · trigger=rounds_soft · escalation=handoff-recommended\]/);

    const hard = runHook(eager('mcp_dsh-bridge_dsh_dsh_wait'), {
      DSH_BRIDGE_HOOK_STATE: statePath,
      DSH_BRIDGE_ROUND_LIMIT: '20',
      DSH_BRIDGE_TOOL_ROUNDS: '20',
    });
    assert.equal(hard.code, 0, hard.stderr);
    assertProtoJsonCompatible(hard.json, hard.stdout);
    assert.equal(hard.json.decision, 'allow', hard.stdout);
    assert.match(hard.json.reason, /\[预算前置交接 · trigger=rounds_hard · escalation=handoff-required\]/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('切换 conversationId 时自动重置轮次计数，不跨会话串扰', () => {
  const dir = mkdtempSync(join(tmpdir(), 't1-hook-conv-'));
  const statePath = join(dir, 'hook-budget.json');
  try {
    const env = { DSH_BRIDGE_HOOK_STATE: statePath, DSH_BRIDGE_ROUND_LIMIT: '2' };
    // 会话 A 连续两次调用触发硬阈值
    runHook({ conversationId: 'conv-A', toolCall: { name: 'mcp_dsh-bridge_dsh_dsh_wait', args: {} } }, env);
    const hit = runHook(
      { conversationId: 'conv-A', toolCall: { name: 'mcp_dsh-bridge_dsh_dsh_wait', args: {} } },
      env,
    );
    assertProtoJsonCompatible(hit.json, hit.stdout);
    assert.match(hit.json.reason, /预算前置交接/);

    // 切换到会话 B 第 1 轮（roundLimit=2, warnAt=2），不应被会话 A 的历史计数误伤
    const fresh = runHook(
      { conversationId: 'conv-B', toolCall: { name: 'mcp_dsh-bridge_dsh_dsh_wait', args: {} } },
      env,
    );
    assertProtoJsonCompatible(fresh.json, fresh.stdout);
    assert.equal(fresh.json.decision, 'allow', fresh.stdout);
    assert.doesNotMatch(fresh.json.reason, /预算前置交接/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('PreToolUse: dsh_wait 写入共享绝对 cacheDeadlineAt 状态（args > env > TTL clamp）', () => {
  const dir = mkdtempSync(join(tmpdir(), 't1-hook-deadline-'));
  const statePath = join(dir, 'wait-deadline-state.json');
  try {
    const baseEnv = {
      DSH_BRIDGE_HOOK_BUDGET: 'off',
      DSH_BRIDGE_HOOK_WAIT_CONTINUE: 'on',
      DSH_BRIDGE_WAIT_DEADLINE_STATE_FILE: statePath,
      DSH_BRIDGE_CACHE_DEADLINE_AT: '',
    };

    // 1) 显式 args.cacheDeadlineAt 优先于环境变量与 TTL
    const explicitCall = {
      conversationId: 'agy-conv-t1',
      toolCall: {
        name: 'call_mcp_tool',
        args: {
          ServerName: 'dsh-agy-bridge_dsh',
          ToolName: 'dsh_wait',
          Arguments: { sessionId: 's1', cacheDeadlineAt: 1800000000000 },
        },
      },
    };
    const explicit = runHook(explicitCall, {
      ...baseEnv,
      DSH_BRIDGE_CACHE_DEADLINE_AT: '1700000000000',
      DSH_BRIDGE_CACHE_TTL_SEC: '60',
    });
    assert.equal(explicit.code, 0, explicit.stderr);
    assertProtoJsonCompatible(explicit.json, explicit.stdout);
    assert.equal(explicit.json.decision, 'allow', explicit.stdout);
    const explicitWaitId = explicit.json.overwrite?.Arguments?.waitId;
    assert.match(explicitWaitId, /^wrc_/);
    let state = JSON.parse(readFileSync(statePath, 'utf8'));
    assert.equal(state[explicitWaitId].cacheDeadlineAt, 1800000000000);
    assert.equal(state[explicitWaitId].toolName, 'dsh_wait');
    assert.equal(typeof state[explicitWaitId].startedAt, 'number');

    // 2) 环境变量 DSH_BRIDGE_CACHE_DEADLINE_AT 次之
    const fromEnv = runHook(lazy('dsh-agy-bridge_dsh', 'dsh_wait'), {
      ...baseEnv,
      DSH_BRIDGE_CACHE_DEADLINE_AT: '1700000000000',
      DSH_BRIDGE_CACHE_TTL_SEC: '60',
    });
    assert.equal(fromEnv.code, 0, fromEnv.stderr);
    const envWaitId = fromEnv.json.overwrite?.Arguments?.waitId;
    assert.match(envWaitId, /^wrc_/);
    state = JSON.parse(readFileSync(statePath, 'utf8'));
    assert.equal(state[envWaitId].cacheDeadlineAt, 1700000000000);

    // 3) 缺省 TTL：来自 now + clamp(DSH_BRIDGE_CACHE_TTL_SEC, 30..600)，并扣除调度余量后的绝对时间
    const before = Date.now();
    const fromTtl = runHook(lazy('dsh-agy-bridge_dsh', 'dsh_wait'), {
      ...baseEnv,
      DSH_BRIDGE_CACHE_TTL_SEC: '5',
    });
    const after = Date.now();
    assert.equal(fromTtl.code, 0, fromTtl.stderr);
    const ttlWaitId = fromTtl.json.overwrite?.Arguments?.waitId;
    assert.match(ttlWaitId, /^wrc_/);
    state = JSON.parse(readFileSync(statePath, 'utf8'));
    const ttlDeadline = state[ttlWaitId].cacheDeadlineAt;
    assert.ok(
      ttlDeadline >= before + 30_000 && ttlDeadline <= after + 30_000,
      `expected clamped TTL deadline around +30s, got ${ttlDeadline} (before=${before}, after=${after})`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('PreToolUse: dsh_create_session(waitTimeoutSec>0) 保持 ask，仅附加 overwrite 并写共享截止状态', () => {
  const dir = mkdtempSync(join(tmpdir(), 't1-hook-create-deadline-'));
  const statePath = join(dir, 'wait-deadline-state.json');
  try {
    const env = {
      DSH_BRIDGE_HOOK_BUDGET: 'off',
      DSH_BRIDGE_HOOK_WAIT_CONTINUE: 'on',
      DSH_BRIDGE_WAIT_DEADLINE_STATE_FILE: statePath,
      DSH_BRIDGE_CACHE_DEADLINE_AT: '',
      DSH_BRIDGE_CACHE_TTL_SEC: '60',
    };
    const input = {
      conversationId: 'agy-conv-t1',
      toolCall: {
        name: 'call_mcp_tool',
        args: {
          ServerName: 'dsh-agy-bridge_dsh',
          ToolName: 'dsh_create_session',
          Arguments: { cwd: '/tmp/x', prompt: 'go', waitTimeoutSec: 30 },
        },
      },
    };
    const before = Date.now();
    const r = runHook(input, env);
    const after = Date.now();
    assert.equal(r.code, 0, r.stderr);
    assertProtoJsonCompatible(r.json, r.stdout);
    assert.equal(r.json.decision, 'ask', r.stdout);
    const waitId = r.json.overwrite?.Arguments?.waitId;
    assert.match(waitId, /^wrc_/);
    const state = JSON.parse(readFileSync(statePath, 'utf8'));
    assert.equal(state[waitId].toolName, 'dsh_create_session');
    assert.ok(
      state[waitId].cacheDeadlineAt >= before + 60_000 &&
        state[waitId].cacheDeadlineAt <= after + 60_000,
      `expected shared cacheDeadlineAt around +60s, got ${state[waitId].cacheDeadlineAt}`,
    );

    // waitTimeoutSec<=0 时保持严格最小 ask 回包（无 overwrite，不写截止状态）
    const zeroWait = runHook(
      {
        conversationId: 'agy-conv-t1',
        toolCall: {
          name: 'call_mcp_tool',
          args: {
            ServerName: 'dsh-agy-bridge_dsh',
            ToolName: 'dsh_create_session',
            Arguments: { cwd: '/tmp/x', prompt: 'go', waitTimeoutSec: 0 },
          },
        },
      },
      env,
    );
    assert.equal(zeroWait.code, 0, zeroWait.stderr);
    assert.deepEqual(zeroWait.json, { decision: 'ask' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('read_file 不再被全局 read-guard 拦截（hooks.json 无该组，PreToolUse 回 ask）', () => {
  const hooks = JSON.parse(readFileSync(join(REPO_ROOT, 'agy-plugin', 'hooks.json'), 'utf8'));
  assert.equal(hooks['dsh-agy-bridge-read-guard'], undefined);

  const r = runHook(
    {
      conversationId: 'agy-conv-t1',
      toolCall: { name: 'read_file', args: { Path: 'analysis.js' } },
    },
    { DSH_BRIDGE_HOOK_BUDGET: 'off' },
  );
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json?.decision, 'ask', r.stdout);
});
