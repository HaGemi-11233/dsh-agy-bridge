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

const TOOLS = [
  {
    name: 'dsh_context',
    description:
      'Read DSH context. Without sessionId (discovery mode), returns workspaces, main sessions, and recent messages; with sessionId (incremental mode), omits static metadata by default and supports sinceSeq/roles filtering.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Optional DSH session ID.' },
        limit: { type: 'number', description: 'Max recent messages (default 8, max 50).' },
        sinceSeq: { type: 'number', description: 'Only return messages with seq > sinceSeq.' },
        roles: {
          type: 'array',
          items: { type: 'string', enum: ['user', 'assistant'] },
          description: 'Optional role filter, e.g. ["assistant"].',
        },
        includeSystem: { type: 'boolean', description: 'Include DSH framework system-reminder/discipline noise (default false).' },
        includeMeta: {
          type: 'boolean',
          description: 'Include workspaces/sessions/liveAgents/notifications (default true without sessionId, false with sessionId).',
        },
        includeSubagents: { type: 'boolean', description: 'Include subagent sessions in sessions list (default false).' },
        maxTextChars: { type: 'number', description: 'Max chars per message text (200-50000, default 4000).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_notify',
    description: 'Send a non-blocking progress notification or artifact update to DSH.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Short notification title.' },
        message: { type: 'string', description: 'Notification message.' },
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
    description: 'Ask DSH a question and wait for DSH to reply via agy_bridge_reply.',
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string', description: 'Question for DSH.' },
        options: { type: 'array', items: { type: 'string' } },
        context: { type: 'string' },
        conversationId: { type: 'string' },
        sessionId: { type: 'string' },
        promptSession: { type: 'boolean', description: 'Also nudge DSH session via sessionController.prompt.' },
        wait: { type: 'boolean', description: 'Block until answered or timed out (default true).' },
        timeoutSec: { type: 'number', description: 'Timeout in seconds (1-300, default 240).' },
      },
      required: ['question'],
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_approve',
    description: 'Request an approval decision (allow/deny) from DSH before a sensitive action.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', description: 'Action requiring approval.' },
        detail: { type: 'string' },
        risk: { type: 'string', description: 'low | medium | high' },
        conversationId: { type: 'string' },
        sessionId: { type: 'string' },
        promptSession: {
          type: 'boolean',
          description: 'Wake the target DSH session via sessionController.prompt (default true).',
        },
        wait: { type: 'boolean', description: 'Block until decided (default true); false returns immediately.' },
        timeoutSec: { type: 'number', description: 'Timeout in seconds (1-300, default 240).' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_create_session',
    description:
      'Create a new DSH session (optionally in a workspace or cwd), set its title, bind the current AGY conversation, and optionally prompt + wait for the first turn.',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceId: {
          type: 'string',
          description:
            'Optional DSH workspace ID (from dsh_context.workspaces). Exclusive with cwd; if omitted and cwd matches a registered workspace, auto-attaches to that workspace.',
        },
        cwd: { type: 'string', description: 'Optional working directory path for the new DSH session.' },
        title: { type: 'string', description: 'Optional session title applied via sessionController.rename.' },
        agentPreset: { type: 'string', description: 'Optional DSH agent preset name.' },
        permissionMode: {
          type: 'string',
          description:
            "Optional permission preset applied after creation (e.g. 'workspace-write', 'danger-full-access'). 'inherit' keeps the current preset; omitted falls back to the bridge config defaultSessionPermissionMode (workspace-write).",
        },
        approvalPolicy: {
          type: 'string',
          enum: ['ask', 'never', 'inherit'],
          description:
            "Optional approval policy: 'never' auto-approves workspace-scoped work, 'ask' restores prompts, 'inherit' leaves it untouched; omitted falls back to the bridge config defaultSessionApprovalPolicy (never).",
        },
        autoRegisterWorkspace: {
          type: 'boolean',
          description:
            'When cwd matches no registered workspace or its subtree, auto-register it as a named workspace (default true). false forces plain cwd binding.',
        },
        prompt: {
          type: 'string',
          description: 'Optional initial message to send immediately into the newly created session.',
        },
        wait: {
          type: 'boolean',
          description:
            'When prompt is provided, wait for the first DSH turn to complete and return assistant messages (default false).',
        },
        timeoutSec: { type: 'number', description: 'Wait timeout in seconds when wait=true (1-300, default 240).' },
        messagesMode: {
          type: 'string',
          enum: ['final_only', 'all'],
          description:
            'Returned messages mode: final_only (default, last message only + omittedIntermediateCount) or all.',
        },
        bind: {
          type: 'boolean',
          description: 'Bind current AGY conversationId to this new DSH sessionId for subsequent calls (default true).',
        },
        conversationId: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_exec',
    description:
      'Run a shell command or script file locally on the DSH host instead of inside AGY: no AGY model call, so it avoids Stage 2/3 audit tax. Prefer passing a script file pointer (file + args); use command only as an escape hatch. Destructive commands are denied; runs are time/output bounded and audited. A command that runs but exits non-zero still returns the full stdout/stderr — judge by exitCode, not by whether the tool reported an error.',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Shell command to run (mutually exclusive with file).' },
        file: { type: 'string', description: 'Script file path to execute (mutually exclusive with command).' },
        interpreter: {
          type: 'string',
          enum: ['auto', 'bash', 'pwsh', 'node', 'python', 'cmd'],
          description: 'Interpreter (default auto: by file extension; cmd on Windows, bash elsewhere for commands).',
        },
        args: { type: 'array', items: { type: 'string' }, description: 'Arguments passed to the script file.' },
        cwd: { type: 'string', description: 'Working directory (defaults to the DSH host cwd).' },
        timeoutSec: { type: 'number', description: 'Timeout seconds (1-600, default 120).' },
        maxOutputChars: { type: 'number', description: 'Max captured characters per stream (default 20000).' },
        conversationId: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_send_message',
    description: 'Send a prompt into a DSH session via sessionController.prompt (steer or queue).',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Message text to send to DSH.' },
        sessionId: { type: 'string' },
        mode: { type: 'string', enum: ['auto', 'steer', 'queue'] },
        interrupt: {
          type: 'boolean',
          description:
            'Hard-interrupt first: cancel the running turn, wait for it to leave running, then deliver (default false). Falls back to plain steer when the host cannot cancel.',
        },
        conversationId: { type: 'string' },
      },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_wait',
    description:
      'Wait for a DSH turn to finish (and return newly produced assistant messages) or collect a pending/late reply for askId without polling dsh_context.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Target DSH session ID (optional; defaults to bound/latest).' },
        askId: { type: 'string', description: 'Optional ask_* ID to wait for or retrieve a late reply.' },
        approvalId: {
          type: 'string',
          description: 'Optional apr_* ID to wait for or retrieve an approval decision (ask_*/apr_* are auto-routed by prefix).',
        },
        sinceSeq: { type: 'number', description: 'Baseline event seq; defaults to current session lastSeq.' },
        timeoutSec: { type: 'number', description: 'Wait timeout in seconds (0-300, default 240; 0 checks askId immediately).' },
        stallTimeoutSec: {
          type: 'number',
          description:
            'Stall early-exit: return status "stalled" when the session stays running with no activity for this many seconds (default 90, range 15-300; 0 disables).',
        },
        roles: {
          type: 'array',
          items: { type: 'string', enum: ['user', 'assistant'] },
          description: 'Roles to include in returned messages (default ["assistant"]).',
        },
        maxTextChars: { type: 'number', description: 'Max chars per returned message (200-50000, default 8000).' },
        includeSystem: { type: 'boolean', description: 'Include DSH system noise (default false).' },
        messagesMode: {
          type: 'string',
          enum: ['final_only', 'all'],
          description:
            'Returned messages mode: final_only (default, last message only + omittedIntermediateCount) or all.',
        },
        conversationId: { type: 'string' },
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
        sessionId: { type: 'string', description: 'Target DSH session ID (optional; defaults to bound/latest).' },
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
        // 契约 §3.4：prompt + wait:true 时按 timeoutSec 放大 HTTP 超时。
        const waitSec = Math.max(1, Math.min(300, Number(payload.timeoutSec) || 240));
        const timeoutMs =
          payload.prompt && payload.wait === true
            ? Math.min(315_000, waitSec * 1000 + 15_000)
            : 25_000;
        return await callBridge('/bridge/create-session', {
          method: 'POST',
          body: { ...payload, messagesMode: payload.messagesMode || 'final_only' },
          timeoutMs,
        });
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
      case 'dsh_send_message':
        return await callBridge('/bridge/prompt-dsh', { method: 'POST', body: payload, timeoutMs: 25_000 });
      case 'dsh_cancel_turn':
        return await callBridge('/bridge/cancel-turn', { method: 'POST', body: payload, timeoutMs: 15_000 });
      case 'dsh_wait': {
        const rawSec = Number(payload.timeoutSec);
        const waitSec = Number.isFinite(rawSec) ? (rawSec <= 0 ? 0 : Math.min(300, Math.max(1, rawSec))) : 240;
        const timeoutMs = waitSec <= 0 ? 10_000 : Math.min(315_000, waitSec * 1000 + 10_000);
        return await callBridge('/bridge/wait-turn', {
          method: 'POST',
          body: { ...payload, messagesMode: payload.messagesMode || 'final_only' },
          timeoutMs,
        });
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
