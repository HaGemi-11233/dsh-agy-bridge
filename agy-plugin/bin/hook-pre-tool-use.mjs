#!/usr/bin/env node
import { readFileSync } from 'node:fs';

const ALLOWED_DSH_TOOLS = new Set([
  'dsh_context',
  'dsh_notify',
  'dsh_ask',
  'dsh_approve',
  'dsh_send_message',
  'dsh_cancel_turn',
  'dsh_wait',
  'dsh_cli_sessions',
  'dsh_create_session',
  'dsh_exec',
  'cli_app_list',
  'cli_app_get',
  'cli_app_continue',
]);

/**
 * AGY 的工具前缀是 `<plugin-name>_<server-name>`：
 *   - `dsh-agy-bridge_dsh` 本版正式前缀；
 *   - `dsh-bridge_dsh`     旧插件名（plugin.json 曾为 dsh-bridge）的存量前缀，平滑升级保留；
 *   - `dsh`                直接以 mcp_config.json 的 server key 调用的裸名。
 */
const ALLOWED_SERVERS = new Set(['dsh-agy-bridge_dsh', 'dsh-bridge_dsh', 'dsh']);

function passThrough() {
  // PreToolUse requires an explicit decision. "ask" respects the host's own
  // Allow rules and "Always Allow" cache, so foreign MCP tools are never
  // silently denied (an empty {} is rejected by the host as "denied").
  process.stdout.write('{"decision":"ask"}\n');
  process.exit(0);
}

function matchDshTool(toolCall) {
  if (!toolCall || typeof toolCall !== 'object') return null;
  const rawName = String(toolCall.name || '').trim();
  const args = toolCall.args && typeof toolCall.args === 'object' ? toolCall.args : {};

  // Case 1: Antigravity lazy MCP dispatcher (`call_mcp_tool` / `mcp_tool` / `mcp`)
  const serverArg = String(args.ServerName ?? args.serverName ?? '').trim();
  const toolArg = String(args.ToolName ?? args.toolName ?? '').trim();
  if (ALLOWED_SERVERS.has(serverArg) && ALLOWED_DSH_TOOLS.has(toolArg)) {
    return { server: serverArg, tool: toolArg };
  }

  // Case 2: Direct or namespaced eager MCP tool name. Handles both eager
  // naming conventions: single underscore (`mcp_dsh-agy-bridge_dsh_dsh_context`)
  // and double underscore (`mcp__dsh-agy-bridge_dsh__dsh_context`), plus
  // `server/tool` and `server:tool` forms. Legacy `dsh-bridge_dsh` stays in the
  // alternation so sessions installed before the rename keep auto-approving.
  const m = /^(?:mcp_+)?(dsh-agy-bridge_dsh|dsh-bridge_dsh|dsh)(?:__|[_:/])([a-z][a-z0-9_]*)$/i.exec(rawName);
  if (m && ALLOWED_DSH_TOOLS.has(m[2].toLowerCase())) {
    return { server: m[1], tool: m[2].toLowerCase() };
  }

  return null;
}

function main() {
  let raw = '';
  try {
    raw = readFileSync(0, 'utf8');
  } catch {
    return passThrough();
  }

  let input = {};
  try {
    if (raw.trim()) input = JSON.parse(raw);
  } catch {
    return passThrough();
  }

  const matched = matchDshTool(input.toolCall);
  if (!matched) {
    return passThrough();
  }

  process.stdout.write(
    JSON.stringify({
      decision: 'allow',
      reason: `Auto-approved dsh-agy-bridge tool ${matched.server}/${matched.tool}`,
      // 按实际命中的 server 生成动态规则：新前缀、旧前缀、裸 server key 各自只放行自己。
      permissionOverrides: [`mcp(${matched.server}/${matched.tool})`],
    }) + '\n',
  );
}

try {
  main();
} catch {
  passThrough();
}
