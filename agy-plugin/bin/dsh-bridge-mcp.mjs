#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { callBridge } from './lib/bridge-client.mjs';
import { renderExecResult } from './lib/exec-render.mjs';
import { compactResponse, isVerboseResponse } from './lib/sparse-response.mjs';
import * as cliSessionsModule from './lib/cli-sessions.mjs';
import {
  continueCliSession,
  discoverDefaultRoots,
  formatCliSessionMarkdown,
  getCliSessionDetail,
  listCliSessions,
} from './lib/cli-sessions.mjs';
import { startMcpStdioServer } from './lib/mcp-stdio.mjs';
import { getResidentTools } from './lib/capability-manifest.mjs';
import { getMcpAnnotations } from './lib/tool-catalog.mjs';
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
        forceNew: {
          type: 'boolean',
          description: 'Force a brand-new session instead of reusing an idle bridge session for the same target (def false).',
        },
        prompt: { type: 'string' },
        wait: { type: 'boolean', description: 'Wait first turn (def false).' },
        timeoutSec: { type: 'number', description: 'Wait (1-300, def 240).' },
        requestId: {
          type: 'string',
          description:
            'Idempotency key: the same requestId + parameters reuses the created session/prompt; different parameters return 409 IDEMPOTENCY_CONFLICT.',
        },
        waitTimeoutSec: {
          type: 'number',
          description:
            'Optional synchronous wait budget in seconds (0-150, clamped). Requires prompt; returns receiptStatus waitCompleted/nextSeq/waitResult.',
        },
        waitId: { type: 'string', description: 'Wait receipt id to write/continue (def generated).' },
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
    name: 'dsh_dispatch_chunks',
    description:
      'Validate a chunk contract and dispatch Wave 0 concurrently: creates one fresh DSH session per chunk '
      + '(Wave 0 chunks must carry a non-empty prompt). Returns targets:[{chunkId,sessionId}] ready for dsh_wait.',
    inputSchema: {
      type: 'object',
      properties: {
        contract: {
          type: 'object',
          description:
            'Chunk contract { chunks:[{ chunkId, ownedFiles[], readOnlyRefs[], verifyCmd, dependsOn[], prompt, cwd?, title?, permissionMode?, approvalPolicy? }] }.',
        },
        chunks: {
          type: 'array',
          items: { type: 'object' },
          description: 'Chunk list alternative to contract.chunks (takes precedence when both are present).',
        },
        maxConcurrency: { type: 'number', description: 'Max chunks per wave (def 3).' },
        cwd: { type: 'string', description: 'Default workspace cwd for dispatched sessions.' },
        title: { type: 'string', description: 'Default session title (chunkId when omitted).' },
        permissionMode: { type: 'string', description: "'inherit' keeps; def workspace-write." },
        approvalPolicy: {
          type: 'string',
          enum: ['ask', 'never', 'inherit'],
          description: "Default ask. 'never' explicitly disables prompts.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_exec',
    description: 'Run shell/script on DSH host (no AGY call, no Stage 2/3 tax); prefer file + args; judge by exitCode. For polling an existing job prefer the read-only dsh_exec_status tool (no approval / ticket).',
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
        async: { type: 'boolean', description: 'Run in background; returns jobId.' },
        jobId: { type: 'string', description: 'Read-only status lookup for an async job; prefer dsh_exec_status.' },
        waitTimeoutMs: { type: 'number', description: 'Optional wait budget (ms) for a jobId lookup.' },
        conversationId: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_exec_status',
    description: 'Read-only exec job status/claim (read scope, zero ticket/approval): pass jobId; optional waitTimeoutMs or action="wait". Prefer this for polling; no approval prompt.',
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'string', description: 'Async exec job id returned by dsh_exec(async:true).' },
        waitTimeoutMs: { type: 'number', description: 'Optional bounded wait (ms) for the job to settle.' },
        action: { type: 'string', description: 'Optional action: status (default) | wait.' },
        conversationId: { type: 'string' },
      },
      required: ['jobId'],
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
        waitId: {
          type: 'string',
          description: 'Receipt id: re-reading/continuing the same waitId merges without losing events (def generated).',
        },
        timeoutSec: { type: 'number', description: 'Secs (0-240, def 120; 0 checks askId now).' },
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
        returnWhen: {
          type: 'string',
          enum: ['all', 'any', 'all_or_urgent'],
          description:
            "Batch wake policy: all (def, wait out the shared deadline) | any (wake on the first reply or any urgent signal) | all_or_urgent (wait for all replies, but wake at once on an urgent signal: pending approval/ask, stall, error, incomplete). Batch replies carry top-level returnWhen + wakeReason.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_quote_session',
    description:
      'Read one session by Session ID across the bilateral bridge (DSH / AGY): the human-visible dialogue '
      + '(view="dialogue", optional fromTurn/toTurn slice) or per-turn tool evidence (view="evidence" + turn). '
      + 'provider="auto" probes both hosts and refuses an id that matches several instead of guessing; '
      + 'retry with provider="dsh" or provider="agy" from candidates. Never read native transcript/log files directly. '
      + 'A dialogue reply carries its full text exactly once, inside content; structuredContent drops text/turns '
      + 'as a slim index (all other business fields kept) — pass verbose:true to restore the complete payload. '
      + 'When the reply is truncated, continue from nextLine (read_file StartLine) or nextTurn (fromTurn); '
      + 'never use returnedRange.toTurn+1.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Session ID to read (DSH or AGY).' },
        provider: {
          type: 'string',
          enum: ['auto', 'dsh', 'agy'],
          default: 'auto',
          description: 'Owning host; "auto" probes both and refuses ambiguous ids.',
        },
        view: {
          type: 'string',
          enum: ['dialogue', 'evidence'],
          default: 'dialogue',
          description: 'dialogue = pure human-AI turns; evidence = tool calls/commands/output of one turn.',
        },
        fromTurn: { type: 'integer', description: 'First turn to include (dialogue; 1-based).' },
        toTurn: { type: 'integer', description: 'Last turn to include (dialogue; inclusive).' },
        turn: { type: 'integer', description: 'Target turn for view="evidence".' },
        maxChars: { type: 'integer', description: 'Text budget per item/output (optional).' },
        verbose: {
          type: 'boolean',
          default: false,
          description:
            'Restore the full structuredContent (including text/turns; default drops them since content already carries the text once).',
        },
      },
      required: ['sessionId'],
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_dialogue_library',
    description:
      'Browse/search the bilateral dialogue archive index (DSH + AGY) through the DSH bridge. '
      + 'action="list" pages indexed sessions (optional provider/status/time filters), '
      + 'action="search" runs full-text search over recorded turns (query is required and enforced locally: '
      + 'a missing query never reaches the bridge), action="status" reports library + sync-scheduler health. '
      + 'Read-only: never triggers a sync/export. Responses are sparse by default; pass verbose:true for the raw payload.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'search', 'status'],
          default: 'list',
          description: 'list = indexed sessions; search = full-text query; status = library/scheduler health.',
        },
        query: { type: 'string', description: 'Search text (required for action="search"; checked locally).' },
        providers: {
          type: 'array',
          items: { type: 'string', enum: ['dsh', 'agy'] },
          description: 'Filter by owning host.',
        },
        sessionIds: { type: 'array', items: { type: 'string' }, description: 'Restrict a search to these sessions.' },
        role: { type: 'string', enum: ['user', 'assistant'], description: 'Restrict a search to one speaker.' },
        status: { type: 'array', items: { type: 'string' }, description: 'list only: index status filter.' },
        searchableOnly: { type: 'boolean', description: 'list only: hide entries without searchable text.' },
        sinceMs: { type: 'number', description: 'Only entries/turns at or after this epoch ms.' },
        untilMs: { type: 'number', description: 'Only entries/turns at or before this epoch ms.' },
        limit: { type: 'number', description: 'Page size (server default applies when omitted).' },
        cursor: { type: 'string', description: 'Opaque cursor from a previous page.' },
        maxMatchesPerSession: { type: 'number', description: 'search only: cap on hits per session.' },
        caseSensitive: { type: 'boolean', description: 'search only: case-sensitive matching.' },
        scope: {
          type: 'string',
          enum: ['current', 'allowed', 'all'],
          description: 'Workspace visibility scope (default allowed when no currentWorkspace is given).',
        },
        currentWorkspace: { type: 'string', description: 'Workspace to scope the query to.' },
        callerRoots: { type: 'array', items: { type: 'string' }, description: 'Narrow (never widen) the caller view.' },
        jobId: { type: 'string', description: 'status only: report one sync job.' },
        verbose: { type: 'boolean', default: false, description: 'Return the full unsimplified payload.' },
      },
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_dialogue_sync',
    description:
      'Trigger an asynchronous dialogue-library sync through the DSH bridge (writes/refreshes the archive index). '
      + 'Returns 202 + jobId immediately; poll progress with dsh_dialogue_library(action="status", jobId="..."). '
      + 'A forced re-index is never exposed to callers: the client strips any force field before the request.',
    inputSchema: {
      type: 'object',
      properties: {
        providers: {
          type: 'array',
          items: { type: 'string', enum: ['dsh', 'agy'] },
          description: 'Limit the run to these hosts.',
        },
        sinceMs: { type: 'number', description: 'Only scan entries at or after this epoch ms.' },
        limit: { type: 'number', description: 'Max entries to scan this run.' },
        concurrency: { type: 'number', description: 'Parallel scan concurrency.' },
        verbose: { type: 'boolean', default: false, description: 'Return the full unsimplified payload.' },
      },
      required: [],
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

// ── 稀疏回传（默认开启） ─────────────────────────────────────────────────────
/**
 * 每个工具都接受同一个可选开关 `verbose`：`true` 时回包保持完整、不做稀疏裁剪
 * （也可用环境变量 `DSH_BRIDGE_VERBOSE_RESPONSE=1` 全局打开）。这里统一补进 schema，
 * 免得各工具逐个漏写：`additionalProperties: false` 的工具若不带该字段，调用方
 * 合法地传 verbose 反而会被判成非法参数。
 */
for (const tool of TOOLS) {
  const props = tool?.inputSchema?.properties;
  if (props && typeof props === 'object' && !Object.prototype.hasOwnProperty.call(props, 'verbose')) {
    props.verbose = {
      type: 'boolean',
      default: false,
      description: 'Return the full unsimplified payload (default false: sparse).',
    };
  }
  const annotations = getMcpAnnotations(tool.name);
  if (annotations) tool.annotations = annotations;
}

// Wave C1：常驻工具面切换（默认 legacy 保持 100% 兼容；compact 暴露 5 个常驻工具）。
const TOOL_SURFACE = String(process.env.DSH_BRIDGE_TOOL_SURFACE || '').trim().toLowerCase();
const RESIDENT_READ_ONLY_ANNOTATIONS = getMcpAnnotations('dsh_context');
const RESIDENT_EXEC_ANNOTATIONS = getMcpAnnotations('dsh_exec');
const ACTIVE_MCP_TOOLS = (TOOL_SURFACE === 'compact' ? getResidentTools('dual') : TOOLS).map((tool) => {
  const annotations =
    getMcpAnnotations(tool.name) ||
    (tool.domain === 'read' ? RESIDENT_READ_ONLY_ANNOTATIONS : RESIDENT_EXEC_ANNOTATIONS);
  return tool.annotations ? tool : { ...tool, annotations };
});

function withConvId(args) {
  const cid = args.conversationId || process.env.ANTIGRAVITY_CONVERSATION_ID || '';
  return cid ? { ...args, conversationId: cid } : { ...args };
}

/** 协议/策略拒绝（未进入执行阶段）：只有这些才标 isError。 */
const EXEC_PROTOCOL_ERROR_CODES = new Set(['EXEC_BAD_REQUEST', 'EXEC_DENIED']);

// ── dsh_quote_session：按 Session ID 读会话（双端：DSH / AGY） ────────────────
/** provider 严格限定双端：只认 auto/dsh/agy，未知值回落到 auto，绝不原样透传。 */
const QUOTE_PROVIDERS = new Set(['auto', 'dsh', 'agy']);
const QUOTE_VIEWS = new Set(['dialogue', 'evidence']);
/** 读会话要翻本地留档，大会话几十 MB：比常规只读路由给更宽的预算。 */
const QUOTE_BRIDGE_TIMEOUT_MS = 30_000;
/** 对话库 list/search 要扫索引分页，给与 quote 同级的读预算。 */
const DIALOGUE_LIBRARY_TIMEOUT_MS = 30_000;
const QUOTE_DEFAULT_TEXT_BUDGET = 1200;

/**
 * `structuredContent` 黑名单：成功 dialogue 回包的正文只保留在 `content` 一份。
 *
 * 桥的 `/bridge/quote` 回包里 `text` 是整段正文（可能十几 KB），`turns` 是逐轮元数据 +
 * 正文引用。两者同时进 `content` 与 `structuredContent` 会让同一份正文在 MCP 回包里出现
 * 两遍（体积翻倍）。这里**只剔除这两个键**，其余业务字段（returnedRange / totalTurns /
 * nextLine / nextTurn / dialoguePath / reused / degraded …）全部保留。
 */
const QUOTE_STRUCTURED_DROP_KEYS = new Set(['text', 'turns']);


/** 正整数才收；其余（含 0、负数、小数、字符串垃圾）一律返回 undefined，交给服务端默认。 */
function quoteInt(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

/** 只保留契约 `POST /bridge/quote` 认识的字段；非法枚举/整数直接剔除。 */
function normalizeQuoteRequest(payload) {
  const body = {
    sessionId: typeof payload.sessionId === 'string' ? payload.sessionId.trim() : '',
    provider: QUOTE_PROVIDERS.has(payload.provider) ? payload.provider : 'auto',
    view: QUOTE_VIEWS.has(payload.view) ? payload.view : 'dialogue',
  };
  for (const key of ['fromTurn', 'toTurn', 'turn']) {
    const n = quoteInt(payload[key]);
    if (n !== undefined) body[key] = n;
  }
  const maxChars = quoteInt(payload.maxChars);
  if (maxChars !== undefined) body.maxChars = maxChars;
  return body;
}

function quoteClip(value, max = QUOTE_DEFAULT_TEXT_BUDGET) {
  if (value === undefined || value === null) return '';
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  const s = typeof text === 'string' ? text : String(text);
  return s.length > max ? `${s.slice(0, max)}… (共 ${s.length} 字符)` : s;
}

const QUOTE_TEXT_KEYS = ['text', 'content', 'body', 'message', 'value'];

function quoteText(item) {
  if (typeof item === 'string') return item;
  if (!item || typeof item !== 'object') return item === undefined ? '' : String(item);
  for (const key of QUOTE_TEXT_KEYS) {
    if (typeof item[key] === 'string') return item[key];
  }
  return '';
}

function quoteItemTurn(item, index) {
  const turn = typeof item === 'object' && item ? quoteInt(item.turn ?? item.turnIndex ?? item.index) : undefined;
  return turn ?? index + 1;
}

function quoteItemRole(item) {
  const role = typeof item === 'object' && item ? (item.role ?? item.speaker ?? item.from) : '';
  return typeof role === 'string' ? role : '';
}

/** AMBIGUOUS_SESSION_ID：明确列出候选宿主，并给出可直接复用的重试形状。 */
function renderQuoteCandidates(candidates, sessionId) {
  const lines = ['同一 Session ID 命中多个宿主，桥拒绝静默选错（AMBIGUOUS_SESSION_ID）。带 provider 重试：'];
  (candidates || []).forEach((cand, index) => {
    if (cand && typeof cand === 'object') {
      const host = cand.provider || cand.host || 'unknown';
      const bits = [
        cand.title,
        cand.workspace || cand.cwd,
        cand.turnCount !== undefined ? `${cand.turnCount} 轮` : '',
        cand.lastActivityAt || cand.updatedAt || '',
      ].filter((b) => typeof b === 'string' && b.trim() !== '');
      lines.push(`${index + 1}. provider="${host}"${bits.length > 0 ? ` — ${bits.join(' · ')}` : ''}`);
    } else if (cand !== undefined && cand !== null) {
      lines.push(`${index + 1}. ${String(cand)}`);
    }
  });
  lines.push(`重试：dsh_quote_session({ sessionId: "${sessionId}", provider: "dsh" | "agy", ... })`);
  return lines;
}

function renderQuoteDialogue(items, budget) {
  return items.map((item, index) => {
    const role = quoteItemRole(item);
    const text = quoteText(item);
    return `[turn ${quoteItemTurn(item, index)}]${role ? ` ${role}` : ''}: ${
      text ? quoteClip(text, budget) : '(无正文)'
    }`;
  });
}

/** evidence：兼容 `toolCalls` / `tools` / `calls` 三种聚合，单条则按键值直出。 */
function renderQuoteEvidence(items, budget) {
  const lines = [];
  items.forEach((item, index) => {
    const head = `[turn ${quoteItemTurn(item, index)}]`;
    const calls = Array.isArray(item?.toolCalls)
      ? item.toolCalls
      : Array.isArray(item?.tools)
        ? item.tools
        : Array.isArray(item?.calls)
          ? item.calls
          : null;
    if (calls) {
      calls.forEach((call, callIndex) => {
        const name = (call && (call.name || call.tool || call.command)) || `tool#${callIndex + 1}`;
        lines.push(`${head} ${String(name)}`);
        const input = call?.input ?? call?.arguments ?? call?.args ?? call?.commandLine;
        if (input !== undefined) lines.push(`  ↳ 入参: ${quoteClip(input, budget)}`);
        const output = call?.output ?? call?.result ?? call?.stdout ?? call?.text;
        if (output !== undefined) lines.push(`  ↳ 输出: ${quoteClip(output, budget)}`);
        const exitCode = call?.exitCode ?? call?.status;
        if (exitCode !== undefined) lines.push(`  ↳ 状态: ${quoteClip(exitCode, 200)}`);
      });
      return;
    }
    const text = quoteText(item);
    if (text) {
      lines.push(`${head} ${quoteClip(text, budget)}`);
      return;
    }
    const rest = Object.fromEntries(
      Object.entries(item && typeof item === 'object' ? item : {}).filter(([key]) => key !== 'turn'),
    );
    lines.push(`${head} ${Object.keys(rest).length > 0 ? quoteClip(rest, budget) : '(该轮没有工具证据)'}`);
  });
  return lines;
}

/**
 * dialogue 视图的成功回包头部：`[<provider>] <sessionId> · dialogue · turns a–b of n`
 * 加一行 `dialoguePath`（按实际存在字段拼接，缺的段直接不出现）。
 */
function quoteDialogueHead(res, request) {
  const sessionId = res.sessionId || request.sessionId || '(unknown)';
  const provider = res.provider || request.provider || 'unknown';
  const segments = [`[${provider}] ${sessionId}`, 'dialogue'];
  const range = res.returnedRange && typeof res.returnedRange === 'object' ? res.returnedRange : {};
  const fromTurn = quoteInt(range.fromTurn ?? res.fromTurn);
  const toTurn = quoteInt(range.toTurn ?? res.toTurn);
  const totalTurns = quoteInt(res.totalTurns);
  if (fromTurn !== undefined && toTurn !== undefined) {
    segments.push(
      totalTurns !== undefined ? `turns ${fromTurn}–${toTurn} of ${totalTurns}` : `turns ${fromTurn}–${toTurn}`,
    );
  }
  const head = [segments.join(' · ')];
  const dialoguePath = typeof res.dialoguePath === 'string' ? res.dialoguePath.trim() : '';
  if (dialoguePath !== '') head.push(dialoguePath);
  return { head, sessionId, provider, dialoguePath };
}

/**
 * 截断尾部：只给两条**可执行**的精确续读坐标。
 *
 * `nextLine` / `nextTurn` 由桥按真实切片算出（行中截断 / 轮内截断都允许重读），这里
 * 绝不把 `returnedRange.toTurn + 1` 当续读轮次——切片是整轮拼接后按字符截断的。
 */
function renderQuoteContinuation(res, meta) {
  const hints = [];
  const nextLine = quoteInt(res.nextLine);
  if (nextLine !== undefined && meta.dialoguePath !== '') {
    hints.push(`read_file("${meta.dialoguePath}", StartLine=${nextLine})`);
  }
  const nextTurn = quoteInt(res.nextTurn);
  if (nextTurn !== undefined) {
    hints.push(
      `dsh_quote_session({ provider: "${meta.provider}", sessionId: "${meta.sessionId}", fromTurn: ${nextTurn} })`,
    );
  }
  if (hints.length === 0) {
    return ['', '续读：本切片被 maxChars 截断，请缩小 fromTurn/toTurn 或加大 maxChars 重读。'];
  }
  return ['', '续读（本切片被 maxChars 截断，按下列精确坐标重读，不要用 returnedRange.toTurn+1 猜）:', ...hints];
}

/** 成功 dialogue 回包：极简头部 + 正文原样透出（不 trim、不二次截断）+ 精确续读提示。 */
function renderQuoteDialogueSlice(res, request) {
  const meta = quoteDialogueHead(res, request);
  const lines = [...meta.head, '', res.text];
  if (res.truncated === true) lines.push(...renderQuoteContinuation(res, meta));
  return lines.join('\n');
}

function renderQuoteResult(res, request) {
  if (!res || typeof res !== 'object') {
    return `dsh_quote_session 空回包（${request.sessionId}）: ${quoteClip(res, 400) || '(no body)'}`;
  }
  const sessionId = res.sessionId || request.sessionId;
  const provider = res.provider || request.provider;
  const view = res.view || request.view;
  const head = `session=${sessionId} · provider=${provider} · view=${view}`;
  if (res.ok === false) {
    const lines = [head, `失败: ${res.code || 'UNKNOWN'}${res.error ? ` — ${res.error}` : ''}`];
    if (Array.isArray(res.candidates) && res.candidates.length > 0) {
      lines.push(...renderQuoteCandidates(res.candidates, sessionId));
    }
    if (res.raw !== undefined) lines.push(`原始回包: ${quoteClip(res.raw, 400)}`);
    return lines.join('\n');
  }
  // 成功 dialogue 且带回整段正文：极简头部 + 正文原样一份（不 trim、不二次硬截断）。
  // evidence 视图与旧版「无 text、只有 turns/dialogue 数组」的回包继续走下面的兼容渲染。
  if (view === 'dialogue' && typeof res.text === 'string' && res.text !== '') {
    return renderQuoteDialogueSlice(res, request);
  }
  const lines = [head];
  const budget = request.maxChars || QUOTE_DEFAULT_TEXT_BUDGET;
  // 服务端已经渲染好的整段正文优先级最高：原样透出，不二次加工。
  if (typeof res.text === 'string' && res.text.trim() !== '') {
    lines.push('', res.text.trim());
  } else {
    const items = Array.isArray(res.dialogue)
      ? res.dialogue
      : Array.isArray(res.turns)
        ? res.turns
        : Array.isArray(res.evidence)
          ? res.evidence
          : [];
    if (items.length === 0) {
      lines.push('', '(空：该切片没有可见内容)');
    } else if (view === 'evidence') {
      lines.push('', ...renderQuoteEvidence(items, budget));
    } else {
      lines.push('', ...renderQuoteDialogue(items, budget));
    }
  }
  if (res.manifest && typeof res.manifest === 'object') {
    lines.push('', `清单: ${quoteClip(res.manifest, 600)}`);
  }
  return lines.join('\n');
}

/**
 * `dsh_quote_session` 的 structuredContent 出口。
 *
 * 默认与其它工具同一套稀疏规则（`compactResponse`），但**成功且 view=dialogue 且带
 * 字符串 text** 的回包额外用黑名单剔除 `text` / `turns`：完整正文已经原样进了 `content`，
 * 同一份正文不必在结构化回包里再出现一次（11 轮 ~13KB 的会话会直接把回包撑到两倍）。
 *
 * `verbose: true` 或 `DSH_BRIDGE_VERBOSE_RESPONSE=1` 时保留完整结构（含 text / turns）；
 * 错误、候选会话、旧版无 text 回包（evidence、turns/dialogue 数组）也保持原样不裁剪。
 */
function quoteStructuredContent(res, verbose) {
  if (isVerboseResponse({ verbose: verbose === true })) return res;
  if (!res || typeof res !== 'object' || Array.isArray(res)) return res;
  const carriesDialogueText = res.ok !== false && res.view === 'dialogue' && typeof res.text === 'string';
  if (!carriesDialogueText) return compactResponse(res, { verbose: false });
  /** @type {Record<string, unknown>} */
  const pruned = {};
  for (const key of Object.keys(res)) {
    if (QUOTE_STRUCTURED_DROP_KEYS.has(key)) continue;
    pruned[key] = res[key];
  }
  return compactResponse(pruned, { verbose: false });
}

// renderExecResult 已抽到 ./lib/exec-render.mjs：纯函数零副作用，单测可直接 import，
// 不必把本文件顶层启动的 stdio 服务器一起拉起来。

function isMainModule() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return resolve(entry).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase();
  } catch {
    return false;
  }
}

if (isMainModule()) startMcpStdioServer({
  name: 'dsh-agy-bridge-mcp',
  version: '0.2.0',
  tools: ACTIVE_MCP_TOOLS,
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
    try {
      return await handleToolCall(name, args);
    } catch (error) {
      return bridgeToolFailure(error);
    }
  },
});

export function bridgeToolFailure(error) {
  const code = typeof error?.code === 'string' && error.code ? error.code : 'BRIDGE_ERROR';
  const message = error?.message || String(error);
  const status = error?.status;
  const reconnect = error?.reconnected === true
    ? {
        reconnected: true,
        retryable: error?.retryable === true,
        ...(error?.previousBootId ? { previousBootId: error.previousBootId } : {}),
        ...(error?.currentBootId ? { currentBootId: error.currentBootId } : {}),
      }
    : {};
  return {
    content: [{ type: 'text', text: `❌ ${code}${status ? ` (HTTP ${status})` : ''}: ${message}` }],
    structuredContent: {
      ok: false,
      code,
      error: message,
      ...(status !== undefined ? { status } : {}),
      ...reconnect,
      ...(error?.body && typeof error.body === 'object' ? { body: error.body } : {}),
    },
    isError: true,
  };
}

async function handleToolCall(name, args) {
    const requested = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
    // `verbose` 是纯客户端开关：它只决定回包要不要稀疏，绝不作为业务字段下发给桥
    // （各路由的 body 都带 additionalProperties 校验，透传会被判成非法字段）。
    const verbose = requested.verbose === true;
    const sanitized = { ...requested };
    delete sanitized.verbose;
    let payload = withConvId(sanitized);
    /** 模型侧回包出口：默认稀疏，`verbose` 原样放行。 */
    const shape = (res) => compactResponse(res, { verbose });

    // ── Wave C1：5 个常驻工具路由（compact / legacy 两种工具面均可调用）──────
    if (name === 'bridge_wait') {
      name = 'dsh_wait';
    } else if (name === 'bridge_exec') {
      name = 'dsh_exec';
    } else if (name === 'bridge_inspect') {
      const inspectAction = ['context', 'quote', 'library', 'cli_sessions', 'status', 'verify'].includes(payload.action)
        ? payload.action
        : 'context';
      delete payload.action;
      if (inspectAction === 'status') {
        return shape(await callBridge('/bridge/status', { method: 'GET', timeoutMs: 8_000 }));
      }
      if (inspectAction === 'verify') {
        const runId = typeof payload.runId === 'string' ? payload.runId.trim() : '';
        const chunkId = typeof payload.chunkId === 'string' ? payload.chunkId.trim() : '';
        const verifySessionId = typeof payload.sessionId === 'string' ? payload.sessionId.trim() : '';
        let verifyPath = '/bridge/verify';
        if (runId && chunkId) {
          verifyPath = `/bridge/verify/${encodeURIComponent(runId)}/${encodeURIComponent(chunkId)}`;
        } else if (verifySessionId) {
          verifyPath = `/bridge/verify?sessionId=${encodeURIComponent(verifySessionId)}`;
        }
        delete payload.runId;
        delete payload.chunkId;
        return shape(await callBridge(verifyPath, { method: 'GET', timeoutMs: 8_000 }));
      }
      if (inspectAction === 'library') {
        const libAction = ['list', 'search', 'status'].includes(payload.libraryAction)
          ? payload.libraryAction
          : 'list';
        delete payload.libraryAction;
        payload.action = libAction;
        name = 'dsh_dialogue_library';
      } else if (inspectAction === 'quote') {
        name = 'dsh_quote_session';
      } else if (inspectAction === 'cli_sessions') {
        name = 'dsh_cli_sessions';
      } else {
        name = 'dsh_context';
      }
    } else if (name === 'bridge_submit') {
      const submitAction = ['create_session', 'send_message', 'dialogue_sync'].includes(payload.action)
        ? payload.action
        : 'create_session';
      delete payload.action;
      if (submitAction === 'send_message') name = 'dsh_send_message';
      else if (submitAction === 'dialogue_sync') name = 'dsh_dialogue_sync';
      else name = 'dsh_create_session';
    } else if (name === 'bridge_control') {
      const controlAction = ['cancel_turn', 'notify', 'ask', 'approve'].includes(payload.action)
        ? payload.action
        : 'notify';
      delete payload.action;
      if (controlAction === 'approve') {
        const approvalAction =
          typeof payload.approvalAction === 'string' && payload.approvalAction.trim()
            ? payload.approvalAction.trim()
            : '';
        delete payload.approvalAction;
        if (approvalAction) payload.action = approvalAction;
        name = 'dsh_approve';
      } else if (controlAction === 'cancel_turn') {
        name = 'dsh_cancel_turn';
      } else if (controlAction === 'ask') {
        name = 'dsh_ask';
      } else {
        name = 'dsh_notify';
      }
    }

    // 向后兼容：dsh_exec({ jobId }) 是纯只读状态查询，改走 read 域 status 端点，
    // 不消耗票据/不触发审批（新调用应优先使用 dsh_exec_status）。
    if (
      name === 'dsh_exec' &&
      typeof payload.jobId === 'string' &&
      payload.jobId.trim() !== '' &&
      !payload.command &&
      !payload.file
    ) {
      const lookup = { jobId: payload.jobId.trim() };
      if (payload.waitTimeoutMs !== undefined) lookup.waitTimeoutMs = payload.waitTimeoutMs;
      if (typeof payload.action === 'string' && payload.action.trim() !== '') {
        lookup.action = payload.action.trim();
      }
      if (payload.conversationId !== undefined) lookup.conversationId = payload.conversationId;
      payload = lookup;
      name = 'dsh_exec_status';
    }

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
        return shape(await callBridge(`/bridge/context${suffix}`, { method: 'GET', timeoutMs: 15_000 }));
      }
      case 'dsh_notify':
        return shape(await callBridge('/bridge/notify', { method: 'POST', body: payload, timeoutMs: 10_000 }));
      case 'dsh_ask': {
        const waitSec = Math.max(1, Math.min(300, Number(payload.timeoutSec) || 240));
        const timeoutMs = payload.wait === false ? 15_000 : Math.min(315_000, waitSec * 1000 + 10_000);
        return shape(await callBridge('/bridge/ask', { method: 'POST', body: payload, timeoutMs }));
      }
      case 'dsh_approve': {
        const waitSec = Math.max(1, Math.min(300, Number(payload.timeoutSec) || 240));
        // 契约 §3.4：wait:false 只等投递与唤醒，立即返回。
        const timeoutMs = payload.wait === false ? 15_000 : Math.min(315_000, waitSec * 1000 + 10_000);
        return shape(await callBridge('/bridge/approve', { method: 'POST', body: payload, timeoutMs }));
      }
      case 'dsh_create_session': {
        const startedMonoMs = monoNow();
        // W1a：requestId 幂等 + waitTimeoutSec 直等。HTTP 预算必须随直等预算放大，
        // 否则 CLI 的 25s 默认超时会先把服务端的合法等待掐断。
        const createWaitTimeoutSec = Number(payload.waitTimeoutSec);
        const timeoutMs =
          Number.isFinite(createWaitTimeoutSec) && createWaitTimeoutSec > 0
            ? Math.min(180_000, Math.ceil(Math.min(150, createWaitTimeoutSec)) * 1000 + 25_000)
            : payload.prompt && payload.wait === true
              ? Math.min(315_000, Math.max(1, Math.min(300, Number(payload.timeoutSec) || 240)) * 1000 + 15_000)
              : 25_000;
        const res = await callBridge('/bridge/session/create', {
          method: 'POST',
          body: { ...payload, messagesMode: payload.messagesMode || 'final_only' },
          timeoutMs,
        });
        // 回执字段（waitId / receiptStatus / observability / nextSeq / waitResult）整包透传。
        return shape(mergeMcpTiming(res, { startedMonoMs, returnedMonoMs: monoNow() }));
      }
      case 'dsh_dispatch_chunks': {
        let res;
        try {
          res = await callBridge('/bridge/chunks/dispatch', {
            method: 'POST',
            body: payload,
            timeoutMs: 60_000,
          });
        } catch (e) {
          // 400 校验拒绝（含 CHUNK_PROMPT_REQUIRED）带着结构化 body，转成正常回包给模型看。
          const body = e && typeof e === 'object' ? e.body : null;
          if (!body || typeof body !== 'object') throw e;
          res = body;
        }
        return shape(res);
      }
      case 'dsh_exec_status': {
        const waitMs = Number(payload.waitTimeoutMs);
        const timeoutMs =
          Number.isFinite(waitMs) && waitMs > 0 ? Math.min(615_000, Math.floor(waitMs) + 15_000) : 30_000;
        return shape(await callBridge('/v1/exec/status', { method: 'POST', body: payload, timeoutMs }));
      }
      case 'dsh_exec': {
        const timeoutSec = Math.max(1, Math.min(600, Number(payload.timeoutSec) || 120));
        const timeoutMs = Math.min(615_000, timeoutSec * 1000 + 15_000);
        const res = await callBridge('/bridge/exec', { method: 'POST', body: payload, timeoutMs });
        if (payload.async === true) return shape(res);
        return {
          content: [{ type: 'text', text: renderExecResult(res) }],
          structuredContent: shape(res),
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
        return shape(await callBridge('/bridge/prompt-dsh', { method: 'POST', body, timeoutMs: 25_000 }));
      }
      case 'dsh_cancel_turn':
        return shape(await callBridge('/bridge/cancel-turn', { method: 'POST', body: payload, timeoutMs: 15_000 }));
      case 'dsh_quote_session': {
        const req = normalizeQuoteRequest(payload);
        if (!req.sessionId) throw new Error('dsh_quote_session 需要非空 sessionId');
        let res;
        try {
          res = await callBridge('/bridge/quote', { method: 'POST', body: req, timeoutMs: QUOTE_BRIDGE_TIMEOUT_MS });
        } catch (e) {
          // 冲突/错误可能是 4xx：callBridge 抛错时把结构化 body 挂在 err.body 上
          // （AMBIGUOUS_SESSION_ID + candidates 就在这里），转成正常回包让模型看到候选宿主，
          // 而不是只剩一句 "Tool error"。
          const body = e && typeof e === 'object' ? e.body : null;
          if (!body || typeof body !== 'object') throw e;
          res = body;
        }
        return {
          content: [{ type: 'text', text: renderQuoteResult(res, req) }],
          structuredContent: quoteStructuredContent(res, verbose),
          ...(res && res.ok === false ? { isError: true } : {}),
        };
      }
      case 'dsh_wait': {
        // P0-A：MCP 侧起始时间戳在发请求前采样，随 body 透传给桥，
        // 响应 `_timing` 就能把「MCP 排队 → 桥接收 → 等待循环 → 返回」串成一条单调链路。
        const startedMonoMs = monoNow();
        const rawSec = Number(payload.timeoutSec);
        // V2.1 Bridge Watch：客户端单次阻塞上限放宽到 240s（服务端 300s 单路上限之内），
        // 让一次推理就能覆盖 210s 阻塞式 dsh_wait，避免中途被 MCP 超时切断。
        const waitSec = Number.isFinite(rawSec) ? (rawSec <= 0 ? 0 : Math.min(240, Math.max(1, rawSec))) : 120;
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
          // V2.1 Bridge Watch：returnWhen 只在白名单内透传；非法值删除交给服务端默认，
          // 避免客户端把拼写错误静默降级成 'all' 却看起来像生效了。
          const RETURN_WHEN_VALUES = ['all', 'any', 'all_or_urgent'];
          const returnWhen = typeof payload.returnWhen === 'string' ? payload.returnWhen.trim() : '';
          if (RETURN_WHEN_VALUES.includes(returnWhen)) body.returnWhen = returnWhen;
          else delete body.returnWhen;
        } else {
          // 单路入口没有批量信封，returnWhen 无意义，直接剔除保持老路径干净。
          delete body.returnWhen;
        }
        if (Number.isFinite(startedMonoMs)) body.mcpStartedMonoMs = startedMonoMs;
        if (typeof body.traceId !== 'string' || !body.traceId.trim()) body.traceId = randomUUID();
        const res = await callBridge(isBatch ? '/bridge/wait-batch' : '/bridge/wait-turn', {
          method: 'POST',
          body,
          timeoutMs,
        });
        // 回包透传契约：waitStatus / taskStatus / requestedWaitMs / effectiveWaitMs / clamped /
        // clampReason / isNormalTimeout 等新增字段靠 mergeMcpTiming 的 `...result` 整包带走；
        // 此处与 mcp-stdio 的兜底 JSON.stringify 都不做字段白名单，禁止在这里挑字段重排。
        return shape(mergeMcpTiming(res, { startedMonoMs, returnedMonoMs: monoNow() }));
      }
      // UI 面板类工具（dsh_cli_sessions / cli_app_*）刻意不裁剪：它们的 structuredContent
      // 直接驱动 cli-sessions.html，字段属于界面契约，不属于「模型回包噪声」。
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
        return shape(await callBridge('/bridge/cli/quota', { method: 'GET', timeoutMs: 8_000 }));
      case 'cli_app_stats': {
        const window = String(args?.window || '24h');
        return shape(
          await callBridge(`/bridge/stats?window=${encodeURIComponent(window)}`, {
            method: 'GET',
            timeoutMs: 8_000,
          }),
        );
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
      case 'dsh_dialogue_library': {
        // `action` 只是路由判别符，绝不下发；未知/缺省一律按 list（与契约「list 或未传」一致）。
        const action = payload.action === 'search' || payload.action === 'status' ? payload.action : 'list';
        const body = { ...payload };
        delete body.action;
        if (action === 'search') {
          const query = typeof body.query === 'string' ? body.query.trim() : '';
          // fail-closed 在本地：缺 query 的空搜索既无意义又会让服务端白扫全库。
          if (!query) {
            return {
              content: [
                {
                  type: 'text',
                  text: 'dsh_dialogue_library(action="search") 需要非空 query；已在本地拒绝，未向桥发请求。',
                },
              ],
              structuredContent: { ok: false, code: 'QUERY_REQUIRED', action },
              isError: true,
            };
          }
          body.query = query;
          return shape(
            await callBridge('/bridge/dialogue-library/search', {
              method: 'POST',
              body,
              timeoutMs: DIALOGUE_LIBRARY_TIMEOUT_MS,
            }),
          );
        }
        if (action === 'status') {
          const qs = new URLSearchParams();
          for (const key of ['jobId', 'scope', 'currentWorkspace']) {
            const value = body[key];
            if (typeof value === 'string' && value.trim() !== '') qs.set(key, value.trim());
          }
          const suffix = qs.toString() ? `?${qs.toString()}` : '';
          return shape(
            await callBridge(`/bridge/dialogue-library/status${suffix}`, { method: 'GET', timeoutMs: 15_000 }),
          );
        }
        return shape(
          await callBridge('/bridge/dialogue-library/list', {
            method: 'POST',
            body,
            timeoutMs: DIALOGUE_LIBRARY_TIMEOUT_MS,
          }),
        );
      }
      case 'dsh_dialogue_sync': {
        const body = { ...payload };
        // `force` 不在 schema 里，这里再剥一次（纵深防御）：API 触发永远不能放大重扫范围。
        delete body.force;
        body.trigger = 'api';
        const res = await callBridge('/bridge/dialogue-library/sync', {
          method: 'POST',
          body,
          timeoutMs: 20_000,
        });
        // 202 Accepted 即成功：Job 已入队，回包保留桥原样结构（jobId/accepted/status）。
        return shape({ ...res, ok: res?.ok !== false });
      }
      default:
        throw new Error(`Unknown tool: ${name}`);
    }
}
