#!/usr/bin/env node
/**
 * Drop-in replacement for legacy `tools/agy-delegate/mcp-server.mjs`.
 * Exposes `delegate_to_agy`, `continue_agy`, and `steer_agy` over stdio MCP.
 */
import { TIER_NAMES, runAgy } from '../dsh-plugin/lib/agy-driver.mjs';
import { DEFAULT_MAX_OUTPUT_CHARS, capOutputWithSpill, clampMaxOutputChars, resolveSteerTarget } from '../dsh-plugin/lib/dsh-tools.mjs';
import { callBridge } from '../agy-plugin/bin/lib/bridge-client.mjs';
import { startMcpStdioServer } from '../agy-plugin/bin/lib/mcp-stdio.mjs';

const TOOLS = [
  {
    name: 'delegate_to_agy',
    description:
      '将任务委派给本机 Antigravity（默认走静默免弹框 ACP，按复杂度选单模型并锁定会话：simple=Hydrogen-Low / medium=Hydrogen-Medium / complex=Neon-Medium / audit=Carbon-Medium；engine="cli" 为按需短进程回退）。非用户明确要求勿调 flagship。',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: '任务正文。' },
        complexity: { type: 'string', enum: ['auto', 'simple', 'medium', 'complex', 'audit'] },
        model: { type: 'string', description: `可选显式模型覆盖（${TIER_NAMES.join('/')} 或模型 ID）。` },
        engine: { type: 'string', enum: ['auto', 'acp', 'cli'] },
        mode: { type: 'string', enum: ['accept-edits', 'auto', 'plan'] },
        effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max'] },
        cwd: { type: 'string' },
        files: { type: 'array', items: { type: 'string' } },
        addDirs: { type: 'array', items: { type: 'string' } },
        permissionProfile: { type: 'string', enum: ['collab', 'full', 'workspace', 'bridge-only'] },
        maxOutputChars: { type: 'number' },
        timeoutSec: { type: 'number' },
        title: { type: 'string' },
      },
      required: ['task'],
      additionalProperties: false,
    },
  },
  {
    name: 'continue_agy',
    description: '续接已有 AGY CLI 会话（复用锁定模型）。',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: { type: 'string' },
        task: { type: 'string' },
        complexity: { type: 'string', enum: ['auto', 'simple', 'medium', 'complex'] },
        model: { type: 'string' },
        effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max'] },
        cwd: { type: 'string' },
        files: { type: 'array', items: { type: 'string' } },
        addDirs: { type: 'array', items: { type: 'string' } },
        permissionProfile: { type: 'string', enum: ['collab', 'full', 'workspace', 'bridge-only'] },
        maxOutputChars: { type: 'number' },
        timeoutSec: { type: 'number' },
      },
      required: ['conversationId', 'task'],
      additionalProperties: false,
    },
  },
  {
    name: 'steer_agy',
    description: '向运行中的 AGY 回合注入转向/中止指令。',
    inputSchema: {
      type: 'object',
      properties: {
        message: { type: 'string' },
        conversationId: { type: 'string', description: '目标 AGY 会话 ID；省略时必须显式传 broadcast: true。' },
        broadcast: { type: 'boolean', description: '显式广播到所有 AGY 会话（默认 false；terminate 模式禁止广播）。' },
        mode: { type: 'string', enum: ['user', 'system', 'terminate'] },
      },
      required: ['message'],
      additionalProperties: false,
    },
  },
];

startMcpStdioServer({
  name: 'dsh-agy-compat-mcp',
  version: '2.2.0',
  tools: TOOLS,
  async onToolCall(name, args) {
    if (name === 'delegate_to_agy' || name === 'continue_agy') {
      const res = await runAgy({
        task: args.task,
        complexity: args.complexity,
        model: args.model,
        conversationId: args.conversationId,
        engine: name === 'continue_agy' ? 'cli' : args.engine || 'auto',
        mode: args.mode,
        effort: args.effort,
        cwd: args.cwd,
        files: args.files,
        addDirs: args.addDirs,
        permissionProfile: args.permissionProfile || 'collab',
        timeoutSec: args.timeoutSec,
        title: args.title,
      });
      if (!res.ok) {
        return { isError: true, ...res };
      }
      const capped = capOutputWithSpill(res.text, {
        maxChars: clampMaxOutputChars(args.maxOutputChars, DEFAULT_MAX_OUTPUT_CHARS),
        conversationId: res.conversationId,
      });
      const usageText = res.usage ? ` tokens=${res.usage.total_tokens ?? '?'}` : '';
      const compTag = res.complexity ? ` complexity=${res.complexity}` : '';
      const fileTag = capped.outputFile ? ` fullOutput=${capped.outputFile}` : '';
      return `${capped.text}\n\n---\n[agy/${res.engine}] model=${res.model}${compTag} elapsed=${(res.elapsedMs / 1000).toFixed(1)}s conv=${res.conversationId}${usageText}${fileTag}`;
    }
    if (name === 'steer_agy') {
      const target = resolveSteerTarget({
        conversationId: args.conversationId,
        broadcast: args.broadcast === true,
        mode: args.mode,
        boundConversationId: '',
      });
      if (!target.ok) throw new Error(target.error);
      return await callBridge('/bridge/steer/enqueue', {
        method: 'POST',
        body: {
          conversationId: target.conversationId,
          message: args.message,
          mode: target.mode,
        },
        timeoutMs: 5000,
      });
    }
    throw new Error(`Unknown tool: ${name}`);
  },
});
