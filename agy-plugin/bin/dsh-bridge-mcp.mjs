#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { callBridge } from './lib/bridge-client.mjs';
import { renderExecResult } from './lib/exec-render.mjs';
import * as cliSessionsModule from './lib/cli-sessions.mjs';
import {
  continueCliSession,
  discoverDefaultRoots,
  formatCliSessionMarkdown,
  getCliSessionDetail,
  listCliSessions,
} from './lib/cli-sessions.mjs';
import { startMcpStdioServer } from './lib/mcp-stdio.mjs';
import { performance } from 'node:perf_hooks';
import { randomUUID } from 'node:crypto';

const __dirname = dirname(fileURLToPath(import.meta.url));
const APP_URI = 'ui://dsh-agy-bridge/cli-sessions.html';
const DEFAULT_APP_HTML_PATH = resolve(__dirname, '..', 'ui', 'cli-sessions.html');

// B 组负责在 cli-sessions.mjs 导出 CLI_MODEL_OPTIONS；暂缺时按契约 §5.3 的权威列表回退。
const CLI_MODEL_OPTIONS =
  Array.isArray(cliSessionsModule.CLI_MODEL_OPTIONS) && cliSessionsModule.CLI_MODEL_OPTIONS.length > 0
    ? cliSessionsModule.CLI_MODEL_OPTIONS
    : [
        { value: '', label: '默认: auto (按复杂度自动选单模型并锁定)' },
        { value: 'cheap', label: 'cheap (Hydrogen-Low · 极简快答)' },
        { value: 'light', label: 'light (Hydrogen-Medium · 常规执行)' },
        { value: 'daily', label: 'daily (Neon-Medium · 复杂任务)' },
        { value: 'audit', label: 'audit (Carbon-Medium · 规划与审计)' },
        { value: 'flagship', label: 'flagship (Neon-High · 重型旗舰)' },
      ];

function readAppHtml() {
  const target = process.env.DSH_CLI_APP_HTML || DEFAULT_APP_HTML_PATH;
  return readFileSync(target, 'utf8');
}

// ── P0-A：MCP 层跨层排队探针 ────────────────────────────────────────────────
/** 单调时钟（毫秒）：只在 `_timing` 里用，不与墙上时间混算。 */
function monoNow() {
  return Number(performance.now().toFixed(3));
}

/**
 * 把 MCP 侧起止时间戳合进桥响应已有的 `_timing`。
 * 只做加法：缺 `_timing` 时补一个；已有字段一律保留，`mcpStarted/Returned` 只在未知时写入。
 */
function mergeMcpTiming(result, { startedMonoMs, returnedMonoMs }) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return result;
  const prev = result._timing && typeof result._timing === 'object' ? result._timing : {};
  const start = Number(startedMonoMs);
  const end = Number(returnedMonoMs);
  // 单调钳制：MCP 起止与桥内各阶段共处一个可比值域（同为 performance.now 口径）。
  const bridgeReceived = Number(prev.bridgeReceivedMonoMs);
  const waitFinished = Number(prev.waitFinishedMonoMs);
  const started = Number.isFinite(start) ? start : Number.isFinite(bridgeReceived) ? bridgeReceived : 0;
  const returned = Number.isFinite(end) ? Math.max(end, started) : started;
  return {
    ...result,
    _timing: {
      ...prev,
      mcpStartedMonoMs: started,
      mcpReturnedMonoMs: returned,
      mcpOverheadMs: Number((returned - started).toFixed(3)),
      ...(Number.isFinite(bridgeReceived) && bridgeReceived > started
        ? { mcpToBridgeGapMs: Number((bridgeReceived - started).toFixed(3)) }
        : {}),
      ...(Number.isFinite(waitFinished) && waitFinished > 0
        ? { mcpTailMs: Number(Math.max(0, returned - waitFinished).toFixed(3)) }
        : {}),
    },
  };
}

const TOOLS = [
  {
    name: 'dsh_context',
    description: 'Read DSH context. No sessionId: discovery; else incremental.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        limit: { type: 'number', description: 'Max recent msgs (def 8, max 50; compact 3).' },
        sinceSeq: { type: 'number' },
        roles: {
          type: 'array',
          items: { type: 'string', enum: ['user', 'assistant'] },
        },
        includeSystem: { type: 'boolean', description: 'Include system noise (def false).' },
        includeMeta: { type: 'boolean', description: 'Include meta (def true without sessionId).' },
        includeSubagents: { type: 'boolean', description: 'Include subagents (def false).' },
        maxTextChars: { type: 'number', description: 'Max chars/msg (200-50000; def 4000, compact 600).' },
        maxMessageChars: {
          type: 'number',
          description:
            'Incremental summary budget per message (200-50000). Prefer this over maxTextChars; summarized items carry truncated/originalChars.',
        },
        full: {
          type: 'boolean',
          description:
            'Opt-in full message bodies (default false). Only set when a summary is not enough; expansion costs context.',
        },
        compact: { type: 'boolean', description: 'Compact discovery payload (default true when no sessionId).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_notify',
    description: 'Non-blocking progress/artifact notification.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        message: { type: 'string' },
        kind: { type: 'string', description: 'info | progress | done | error | artifact' },
        conversationId: { type: 'string' },
        sessionId: { type: 'string' },
        artifacts: { type: 'array', items: { type: 'string' } },
      },
      required: ['title', 'message'],
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_ask',
    description: 'Ask DSH; reply via agy_bridge_reply.',
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string' },
        options: { type: 'array', items: { type: 'string' } },
        context: { type: 'string' },
        conversationId: { type: 'string' },
        sessionId: { type: 'string' },
        promptSession: { type: 'boolean', description: 'Nudge DSH (controller.prompt).' },
        wait: { type: 'boolean', description: 'Block until answered (def true).' },
        timeoutSec: { type: 'number', description: 'Seconds (1-300, def 240).' },
      },
      required: ['question'],
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_approve',
    description: 'Request allow/deny before sensitive action.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string' },
        detail: { type: 'string' },
        risk: { type: 'string', description: 'low | medium | high' },
        conversationId: { type: 'string' },
        sessionId: { type: 'string' },
        promptSession: { type: 'boolean', description: 'Wake via sessionController.prompt (def true).' },
        wait: { type: 'boolean', description: 'Block until decided (def true).' },
        timeoutSec: { type: 'number', description: 'Seconds (1-300, def 240).' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_create_session',
    description: 'Create DSH session (optional workspace/cwd), title, bind AGY conversation, optionally prompt + wait.',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceId: { type: 'string', description: 'Exclusive with cwd.' },
        cwd: { type: 'string' },
        title: { type: 'string' },
        agentPreset: { type: 'string' },
        permissionMode: { type: 'string', description: "'inherit' keeps; def workspace-write." },
        approvalPolicy: {
          type: 'string',
          enum: ['ask', 'never', 'inherit'],
          description: "Default ask. 'never' explicitly disables prompts.",
        },
        autoRegisterWorkspace: { type: 'boolean', description: 'Auto-register cwd (def true).' },
        prompt: { type: 'string' },
        wait: { type: 'boolean', description: 'Wait first turn (def false).' },
        timeoutSec: { type: 'number', description: 'Wait (1-300, def 240).' },
        messagesMode: {
          type: 'string',
          enum: ['final_only', 'all'],
          description: 'final_only (def) | all.',
        },
        bind: { type: 'boolean', description: 'Bind conversationId to sessionId (def true).' },
        conversationId: { type: 'string' },
        runId: { type: 'string', description: 'Chunk run id for durable state (opt).' },
        chunkId: { type: 'string', description: 'Chunk id inside runId (opt).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_exec',
    description: 'Run shell/script on DSH host (no AGY call, no Stage 2/3 tax); prefer file + args; judge by exitCode.',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Exclusive with file.' },
        file: { type: 'string', description: 'Script; exclusive with command.' },
        interpreter: {
          type: 'string',
          enum: ['auto', 'bash', 'pwsh', 'node', 'python', 'cmd'],
          description: 'auto (by ext) | bash | pwsh | node | python | cmd',
        },
        args: { type: 'array', items: { type: 'string' } },
        cwd: { type: 'string', description: 'Def: host cwd.' },
        timeoutSec: { type: 'number', description: 'Seconds (1-600, def 120).' },
        maxOutputChars: { type: 'number', description: 'Def 20000.' },
        conversationId: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_send_message',
    description: 'Send a prompt into a DSH session (steer or queue). Prefer text; message/prompt are deprecated aliases.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Prompt body. Canonical field; aliases below are only for old callers.' },
        message: { type: 'string', description: 'Deprecated alias of text (precedence: text > message > prompt).' },
        prompt: { type: 'string', description: 'Deprecated alias of text (precedence: text > message > prompt).' },
        sessionId: { type: 'string', description: 'Target session ID. Omit only with a valid conversation binding.' },
        mode: { type: 'string', enum: ['auto', 'steer', 'queue'] },
        interrupt: { type: 'boolean', description: 'Send only after stop is confirmed.' },
        conversationId: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_wait',
    description: 'Wait for a turn or collect pending/late reply; no dsh_context polling.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Def: bound/latest.' },
        askId: { type: 'string', description: 'Fetch late ask_* reply.' },
        approvalId: { type: 'string', description: 'Wait apr_* decision.' },
        sinceSeq: { type: 'number', description: 'Baseline seq (def lastSeq).' },
        timeoutSec: { type: 'number', description: 'Secs (0-150, def 120; 0 checks askId now).' },
        stallTimeoutSec: { type: 'number', description: '"stalled" after N idle secs (def 90; 0 off).' },
        waitMode: {
          type: 'string',
          enum: ['legacy', 'turn_end'],
          description:
            "legacy (def) keeps the current idle-based stall rule; 'turn_end' only reports stall when the turn is still running but its content froze.",
        },
        compactUnsettled: {
          type: 'boolean',
          description: 'Drop unresolved empty placeholders from the payload (def true) to keep the reply small.',
        },
        roles: {
          type: 'array',
          items: { type: 'string', enum: ['user', 'assistant'] },
          description: 'Default ["assistant"].',
        },
        maxTextChars: { type: 'number', description: 'Max chars/msg (200-50000, def 8000).' },
        includeSystem: { type: 'boolean', description: 'Include system noise (def false).' },
        messagesMode: {
          type: 'string',
          enum: ['final_only', 'all'],
          description: 'final_only (def) | all.',
        },
        conversationId: { type: 'string' },
        runId: { type: 'string', description: 'Chunk run id; binds cursor to RunStore (opt).' },
        chunkId: { type: 'string', description: 'Chunk id inside runId (opt).' },
        traceId: { type: 'string', description: 'Queue-probe trace id (def auto UUID).' },
        targets: {
          type: 'array',
          description: 'Batch: wait up to 8 sessions within ONE shared deadline.',
          items: {
            type: 'object',
            properties: {
              chunkId: { type: 'string', description: 'Chunk id inside runId (opt).' },
              sessionId: { type: 'string', description: 'Target DSH session ID.' },
              sinceSeq: { type: 'number', description: 'Baseline seq for this target (opt).' },
            },
            required: ['sessionId'],
            additionalProperties: false,
          },
        },
        mode: { type: 'string', enum: ['all'], description: 'Batch mode (def all; only all).' },
        maxConcurrency: { type: 'number', description: 'Batch workers (def 4, max 4).' },
        maxTextCharsPerTarget: { type: 'number', description: 'Batch chars/target (def 8000).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_cancel_turn',
    description:
      'Cancel/abort the currently running DSH turn for a session (hard interrupt). Idempotent when the session is already idle; reports CANCEL_UNSUPPORTED when the host exposes no cancel method.',
    inputSchema: {
      type: 'object',
      properties: {
        expectedTurnId: { type: 'string', description: 'Reject if the host turn has changed.' },
        sessionId: { type: 'string', description: 'Target session ID. Omit only with a valid conversation binding.' },
        conversationId: { type: 'string' },
        reason: {
          type: 'string',
          description: 'Optional reason recorded in the audit trail and forwarded to the host cancel call.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_cli_sessions',
    title: 'CLI 会话 (DSH)',
    description:
      'Open the Antigravity CLI Sessions viewer & @[Quote] panel to browse ~/.gemini/antigravity-cli conversations, inspect trajectories, quote into desktop chat, or continue CLI sessions.',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: { type: 'string', description: 'Optional CLI conversation ID to pre-select.' },
        query: { type: 'string', description: 'Optional search filter.' },
        limit: { type: 'number', description: 'Max sessions to return (default 40).' },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: { resourceUri: APP_URI },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'CLI 会话 (DSH)' },
          { type: 'global', title: 'CLI 会话 (DSH)' },
        ],
      },
    },
  },
  {
    name: 'cli_app_usage',
    description: 'App-only tool to read the AGY 5h/7d quota snapshot cached by the DSH bridge (no cost estimate, no token conversion).',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  {
    name: 'cli_app_stats',
    description:
      'App-only tool to read bridge economics for the panel capsule (resume rate / cache hit rate / failure rate). Aggregated numbers only, never transcript text.',
    inputSchema: {
      type: 'object',
      properties: {
        window: { type: 'string', description: '1h | 24h | 7d | all' },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  {
    name: 'cli_app_list',
    description: 'App-only tool to list and filter local Antigravity CLI conversations.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        limit: { type: 'number' },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  {
    name: 'cli_app_get',
    description: 'App-only tool to fetch full parsed transcript and turns for one CLI conversation.',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: { type: 'string' },
      },
      required: ['conversationId'],
      additionalProperties: false,
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  {
    name: 'cli_app_continue',
    description: 'App-only tool to continue an existing CLI conversation or start a new background CLI task.',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: { type: 'string' },
        prompt: { type: 'string' },
        model: { type: 'string' },
        effort: { type: 'string' },
        cwd: { type: 'string' },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
];

function withConvId(args) {
  const cid = args.conversationId || process.env.ANTIGRAVITY_CONVERSATION_ID || '';
  return cid ? { ...args, conversationId: cid } : { ...args };
}

/** 协议/策略拒绝（未进入执行阶段）：只有这些才标 isError。 */
const EXEC_PROTOCOL_ERROR_CODES = new Set(['EXEC_BAD_REQUEST', 'EXEC_DENIED']);

// renderExecResult 已抽到 ./lib/exec-render.mjs：纯函数零副作用，单测可直接 import，
// 不必把本文件顶层启动的 stdio 服务器一起拉起来。

startMcpStdioServer({
  name: 'dsh-agy-bridge-mcp',
  version: '0.2.0',
  tools: TOOLS,
  resourceTemplates: [
    {
      uriTemplate: 'cli-session://{conversationId}',
      name: 'CLI 会话完整记录',
      description: '读取指定 Antigravity CLI 会话的完整 Markdown 对话轨迹。',
      mimeType: 'text/markdown',
    },
  ],
  async listResources() {
    const base = [
      {
        uri: APP_URI,
        name: 'CLI 会话 (DSH)',
        description: 'Antigravity CLI 会话浏览器与 @[Quote] 引用面板',
        mimeType: 'text/html;profile=mcp-app',
        _meta: { ui: { prefersBorder: false } },
      },
    ];
    try {
      const list = await listCliSessions({ limit: 20, roots: discoverDefaultRoots() });
      for (const s of list.sessions || []) {
        base.push({
          uri: s.resourceUri,
          name: `CLI: ${s.title}`,
          description: `${s.workspaceName || 'CLI'} · ${s.turnCount} 轮 · ${s.shortId}`,
          mimeType: 'text/markdown',
        });
      }
    } catch {
      /* ignore */
    }
    return base;
  },
  async onReadResource(uri) {
    if (uri === APP_URI) {
      const html = readAppHtml();
      return {
        contents: [
          {
            uri: APP_URI,
            mimeType: 'text/html;profile=mcp-app',
            text: html,
            _meta: { ui: { prefersBorder: false } },
          },
        ],
      };
    }
    if (uri.startsWith('cli-session://')) {
      const cid = uri.slice('cli-session://'.length).trim();
      const detail = await getCliSessionDetail({ conversationId: cid, roots: discoverDefaultRoots() });
      if (!detail.ok) return null;
      return {
        contents: [
          {
            uri,
            mimeType: 'text/markdown',
            text: formatCliSessionMarkdown(detail),
          },
        ],
      };
    }
    return null;
  },
  async onToolCall(name, args) {
    const payload = withConvId(args);
    switch (name) {
      case 'dsh_context': {
        const qs = new URLSearchParams();
        if (payload.sessionId) qs.set('sessionId', String(payload.sessionId));
        if (payload.limit !== undefined) qs.set('limit', String(payload.limit));
        if (payload.sinceSeq !== undefined) qs.set('sinceSeq', String(payload.sinceSeq));
        if (Array.isArray(payload.roles) && payload.roles.length > 0) {
          qs.set('roles', payload.roles.join(','));
        } else if (typeof payload.roles === 'string' && payload.roles.trim()) {
          qs.set('roles', payload.roles.trim());
        }
        if (payload.includeSystem !== undefined) qs.set('includeSystem', String(payload.includeSystem));
        if (payload.includeMeta !== undefined) qs.set('includeMeta', String(payload.includeMeta));
        if (payload.includeSubagents !== undefined) qs.set('includeSubagents', String(payload.includeSubagents));
        if (payload.maxTextChars !== undefined) qs.set('maxTextChars', String(payload.maxTextChars));
        // 增量摘要：maxMessageChars 走 query，full 显式开全文（默认闭合，避免整段回包）。
        if (payload.maxMessageChars !== undefined) qs.set('maxMessageChars', String(payload.maxMessageChars));
        if (payload.full !== undefined) qs.set('full', String(payload.full));
        if (payload.compact !== undefined) qs.set('compact', String(payload.compact));
        const suffix = qs.toString() ? `?${qs.toString()}` : '';
        return await callBridge(`/bridge/context${suffix}`, { method: 'GET', timeoutMs: 15_000 });
      }
      case 'dsh_notify':
        return await callBridge('/bridge/notify', { method: 'POST', body: payload, timeoutMs: 10_000 });
      case 'dsh_ask': {
        const waitSec = Math.max(1, Math.min(300, Number(payload.timeoutSec) || 240));
        const timeoutMs = payload.wait === false ? 15_000 : Math.min(315_000, waitSec * 1000 + 10_000);
        return await callBridge('/bridge/ask', { method: 'POST', body: payload, timeoutMs });
      }
      case 'dsh_approve': {
        const waitSec = Math.max(1, Math.min(300, Number(payload.timeoutSec) || 240));
        // 契约 §3.4：wait:false 只等投递与唤醒，立即返回。
        const timeoutMs = payload.wait === false ? 15_000 : Math.min(315_000, waitSec * 1000 + 10_000);
        return await callBridge('/bridge/approve', { method: 'POST', body: payload, timeoutMs });
      }
      case 'dsh_create_session': {
        const startedMonoMs = monoNow();
        // 契约 §3.4：prompt + wait:true 时按 timeoutSec 放大 HTTP 超时。
        const waitSec = Math.max(1, Math.min(300, Number(payload.timeoutSec) || 240));
        const timeoutMs =
          payload.prompt && payload.wait === true
            ? Math.min(315_000, waitSec * 1000 + 15_000)
            : 25_000;
        const res = await callBridge('/bridge/create-session', {
          method: 'POST',
          body: { ...payload, messagesMode: payload.messagesMode || 'final_only' },
          timeoutMs,
        });
        return mergeMcpTiming(res, { startedMonoMs, returnedMonoMs: monoNow() });
      }
      case 'dsh_exec': {
        const timeoutSec = Math.max(1, Math.min(600, Number(payload.timeoutSec) || 120));
        const timeoutMs = Math.min(615_000, timeoutSec * 1000 + 15_000);
        const res = await callBridge('/bridge/exec', { method: 'POST', body: payload, timeoutMs });
        return {
          content: [{ type: 'text', text: renderExecResult(res) }],
          structuredContent: res,
          ...(EXEC_PROTOCOL_ERROR_CODES.has(res?.code) ? { isError: true } : {}),
        };
      }
      case 'dsh_send_message': {
        // 兼容别名：text（规范）> message > prompt；空串等同未提供，三个都空才报协议错。
        const nonEmpty = (value) => (typeof value === 'string' && value.trim() !== '' ? value : '');
        const text = nonEmpty(payload.text) || nonEmpty(payload.message) || nonEmpty(payload.prompt);
        if (!text) throw new Error('dsh_send_message 需要非空 text（message / prompt 仅为兼容别名）');
        const body = { ...payload, text };
        delete body.message;
        delete body.prompt;
        return await callBridge('/bridge/prompt-dsh', { method: 'POST', body, timeoutMs: 25_000 });
      }
      case 'dsh_cancel_turn':
        return await callBridge('/bridge/cancel-turn', { method: 'POST', body: payload, timeoutMs: 15_000 });
      case 'dsh_wait': {
        // P0-A：MCP 侧起始时间戳在发请求前采样，随 body 透传给桥，
        // 响应 `_timing` 就能把「MCP 排队 → 桥接收 → 等待循环 → 返回」串成一条单调链路。
        const startedMonoMs = monoNow();
        const rawSec = Number(payload.timeoutSec);
        const waitSec = Number.isFinite(rawSec) ? (rawSec <= 0 ? 0 : Math.min(150, Math.max(1, rawSec))) : 120;
        // P1-A：非空 targets 数组 → 走批量入口（一个共享 deadline，N 路不再各自叠加等待）。
        // 单路 `dsh_wait` 完全保持旧行为：只有显式传了非空 targets 才会改道。
        const batchTargets = Array.isArray(payload.targets)
          ? payload.targets.filter((t) => t && typeof t === 'object' && !Array.isArray(t))
          : [];
        const isBatch = batchTargets.length > 0;
        const timeoutMs = Math.ceil(waitSec * 1000) + 15_000;
        const body = { ...payload, timeoutSec: waitSec, messagesMode: payload.messagesMode || 'final_only' };
        // waitMode / compactUnsettled 原样透传；非法枚举值直接剔除，交给服务端默认，避免静默误判。
        const waitMode = payload.waitMode === 'turn_end' || payload.waitMode === 'legacy' ? payload.waitMode : '';
        if (waitMode) body.waitMode = waitMode;
        else delete body.waitMode;
        if (typeof payload.compactUnsettled === 'boolean') body.compactUnsettled = payload.compactUnsettled;
        else delete body.compactUnsettled;
        if (isBatch) {
          body.targets = batchTargets;
          if (typeof payload.mode === 'string' && payload.mode.trim()) body.mode = payload.mode.trim();
          else body.mode = 'all';
        }
        if (Number.isFinite(startedMonoMs)) body.mcpStartedMonoMs = startedMonoMs;
        if (typeof body.traceId !== 'string' || !body.traceId.trim()) body.traceId = randomUUID();
        const res = await callBridge(isBatch ? '/bridge/wait-batch' : '/bridge/wait-turn', {
          method: 'POST',
          body,
          timeoutMs,
        });
        return mergeMcpTiming(res, { startedMonoMs, returnedMonoMs: monoNow() });
      }
      case 'dsh_cli_sessions': {
        const listRes = await listCliSessions({
          query: args.query,
          limit: args.limit ?? 40,
          roots: discoverDefaultRoots(),
        });
        const targetCid =
          (typeof args.conversationId === 'string' && args.conversationId.trim()) ||
          listRes.sessions?.[0]?.conversationId ||
          '';
        const selectedSession = targetCid
          ? await getCliSessionDetail({ conversationId: targetCid, roots: discoverDefaultRoots() })
          : null;
        const summaryLines = [
          `共找到 ${listRes.totalCount} 个 Antigravity CLI 会话（DSH 桥状态: ${
            listRes.bridgeOnline ? '在线' : '离线独立模式'
          }）。`,
          ...(listRes.sessions || []).slice(0, 8).map(
            (s) =>
              `- [${s.shortId}] ${s.title}${
                s.workspaceName ? ` (${s.workspaceName})` : ''
              } — ${s.turnCount} 轮`,
          ),
        ];
        return {
          content: [{ type: 'text', text: summaryLines.join('\n') }],
          structuredContent: {
            sessions: listRes.sessions,
            totalCount: listRes.totalCount,
            bridgeOnline: listRes.bridgeOnline,
            warmSessionIds: listRes.warmSessionIds,
            selectedSession: selectedSession?.ok ? selectedSession : null,
            modelOptions: CLI_MODEL_OPTIONS,
          },
        };
      }
      case 'cli_app_usage':
        return await callBridge('/bridge/cli/quota', { method: 'GET', timeoutMs: 8_000 });
      case 'cli_app_stats': {
        const window = String(args?.window || '24h');
        return await callBridge(`/bridge/stats?window=${encodeURIComponent(window)}`, {
          method: 'GET',
          timeoutMs: 8_000,
        });
      }
      case 'cli_app_list': {
        const listRes = await listCliSessions({
          query: args.query,
          limit: args.limit ?? 40,
          roots: discoverDefaultRoots(),
        });
        return {
          content: [{ type: 'text', text: `Listed ${listRes.sessions.length} CLI sessions.` }],
          structuredContent: { ...listRes, modelOptions: CLI_MODEL_OPTIONS },
        };
      }
      case 'cli_app_get': {
        const detail = await getCliSessionDetail({
          conversationId: args.conversationId,
          roots: discoverDefaultRoots(),
        });
        return {
          content: [
            {
              type: 'text',
              text: detail.ok ? `Loaded ${detail.conversationId}` : detail.error || 'Failed to load session',
            },
          ],
          structuredContent: {
            selectedSession: detail.ok ? detail : null,
            bridgeOnline: Boolean(detail.bridgeOnline),
            error: detail.ok ? undefined : detail.error,
          },
          ...(detail.ok ? {} : { isError: true }),
        };
      }
      case 'cli_app_continue': {
        const res = await continueCliSession({
          conversationId: args.conversationId,
          prompt: args.prompt,
          model: args.model,
          effort: args.effort,
          cwd: args.cwd,
        });
        return {
          content: [
            {
              type: 'text',
              text: res.ok
                ? res.text || `Done (${res.conversationId})`
                : res.error || 'Failed to continue CLI session',
            },
          ],
          structuredContent: res,
          ...(res.ok ? {} : { isError: true }),
        };
      }
      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  },
});
