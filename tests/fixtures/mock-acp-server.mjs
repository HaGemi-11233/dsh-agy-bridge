#!/usr/bin/env node
/**
 * Mock ACP agent for tests/t8-acp-driver.test.mjs.
 *
 * Pure Node, NDJSON JSON-RPC 2.0 over stdin/stdout, launched with
 * `process.execPath <this file>`; the driver always appends the real
 * `acp --process-per-session --add-dir <cwd>` argv, which this script ignores.
 *
 * Behaviour switch (env):
 *   MOCK_ACP_MODE=normal      full happy path (default)
 *   MOCK_ACP_MODE=crash-pre   exit immediately, before answering initialize
 *   MOCK_ACP_MODE=crash-mid   stream one chunk, then exit during session/prompt
 *   MOCK_ACP_MODE=permission  send session/request_permission before finishing
 *   MOCK_ACP_MODE=slow        stream chunks until session/cancel arrives
 *   MOCK_ACP_MODE=empty       answer session/prompt with zero text/thought/tool calls (T10)
 *   MOCK_ACP_MODE=rpc-error   answer session/prompt with a JSON-RPC error (T10 classifier)
 *   MOCK_ACP_ERROR_MESSAGE=<text>  message used by rpc-error mode
 *   MOCK_ACP_NEW_ERROR_MESSAGE=<text>  make session/new fail with this message (T10 acquire path)
 *   MOCK_ACP_RESUME_FAIL=1    make session/resume fail (forces session/new fallback)
 *   MOCK_ACP_CURRENT_MODEL=<id|''>  currentModelId returned by session/new|resume ('' = unknown, Issue #1)
 *   MOCK_ACP_SET_MODEL_ERROR=<text>  reject session/set_model with this message (Issue #1)
 *   MOCK_ACP_SET_MODEL_SILENT=1    never answer session/set_model (driver-side timeout, Issue #1)
 *   MOCK_ACP_LOG=<path>       append one JSON record per event (methods + permission outcomes)
 */
import { appendFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import process from 'node:process';
import readline from 'node:readline';

const MODE = process.env.MOCK_ACP_MODE || 'normal';
const LOG_PATH = process.env.MOCK_ACP_LOG || '';
const RESUME_FAIL = process.env.MOCK_ACP_RESUME_FAIL === '1';
const USAGE = {
  inputTokens: 12,
  outputTokens: 34,
  cachedReadTokens: 0,
  cachedWriteTokens: 0,
  thoughtTokens: 5,
  totalTokens: 46,
};
const AVAILABLE_MODELS = [
  { modelId: 'mock-model-a', name: 'Mock Model A' },
  { modelId: 'mock-model-b', name: 'Mock Model B' },
];

/** session/new|resume 回报的 models 字段；currentModelId 缺省即「未知」。 */
function modelsPayload() {
  const configured = process.env.MOCK_ACP_CURRENT_MODEL;
  const currentModelId = configured === undefined ? 'mock-model-a' : String(configured);
  return currentModelId
    ? { availableModels: AVAILABLE_MODELS, currentModelId }
    : { availableModels: AVAILABLE_MODELS };
}

function record(entry) {
  if (!LOG_PATH) return;
  try {
    appendFileSync(LOG_PATH, `${JSON.stringify({ at: Date.now(), ...entry })}\n`);
  } catch {
    /* logging is best-effort */
  }
  if (entry.method) recordMethods.push(entry.method);
}

const recordMethods = [];

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function reply(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function replyError(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

function notify(method, params) {
  send({ jsonrpc: '2.0', method, params });
}

function updateChunk(sessionId, text) {
  notify('session/update', {
    sessionId,
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
  });
}

// ---------------------------------------------------------------------------
// crash-pre: die before any RPC can be answered.
// ---------------------------------------------------------------------------
if (MODE === 'crash-pre') {
  record({ event: 'crash-pre' });
  process.stderr.write('mock-acp: crash-pre\n');
  process.exit(3);
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
const sessions = new Map();
let nextServerRequestId = 1000;
let activePrompt = null;
let pendingPermission = null;

function finishPrompt(prompt, stopReason = 'end_turn') {
  if (!prompt || prompt.done) return;
  prompt.done = true;
  if (prompt.timer) clearInterval(prompt.timer);
  if (activePrompt === prompt) activePrompt = null;
  reply(prompt.id, { stopReason, usage: { ...USAGE } });
}

function streamHappyPath(prompt) {
  const { sessionId } = prompt;
  notify('session/update', {
    sessionId,
    update: { sessionUpdate: 'usage_update', used: 0, size: 1048576 },
  });
  notify('session/update', {
    sessionId,
    update: { sessionUpdate: 'session_info_update', title: 'Mock ACP Turn' },
  });
  notify('session/update', {
    sessionId,
    update: {
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: 'thinking about it' },
    },
  });
  updateChunk(sessionId, 'Hello');
  updateChunk(sessionId, ' from ACP');
  notify('session/update', {
    sessionId,
    update: {
      sessionUpdate: 'tool_call',
      toolCallId: 'call-1',
      name: 'write_file',
      args: { Path: '/tmp/mock.txt', Content: 'OK' },
      status: 'in_progress',
      kind: 'edit',
      title: 'File /tmp/mock.txt',
      locations: [{ path: '/tmp/mock.txt' }],
      rawInput: { Path: '/tmp/mock.txt', Content: 'OK' },
    },
  });
  notify('session/update', {
    sessionId,
    update: {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call-1',
      name: 'write_file',
      status: 'completed',
      kind: 'edit',
      title: 'File /tmp/mock.txt',
      locations: [{ path: '/tmp/mock.txt' }],
      rawInput: { Path: '/tmp/mock.txt', Content: 'OK' },
      rawOutput: {},
      content: [{ type: 'diff', path: '/tmp/mock.txt', newText: 'OK' }],
    },
  });
  notify('session/update', {
    sessionId,
    update: { sessionUpdate: 'usage_update', used: 46, size: 1048576 },
  });
  finishPrompt(prompt, 'end_turn');
}

function requestPermission(prompt) {
  const requestId = ++nextServerRequestId;
  pendingPermission = { requestId, prompt };
  send({
    jsonrpc: '2.0',
    id: requestId,
    method: 'session/request_permission',
    params: {
      sessionId: prompt.sessionId,
      toolCall: {
        toolCallId: 'call-perm-1',
        name: 'write_file',
        kind: 'edit',
        title: 'Write /tmp/mock-perm.txt',
        status: 'pending',
        args: { Path: '/tmp/mock-perm.txt' },
        rawInput: { Path: '/tmp/mock-perm.txt' },
      },
      options: [
        { optionId: 'opt-allow-once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'opt-allow-always', name: 'Always allow', kind: 'allow_always' },
        { optionId: 'opt-reject-once', name: 'Reject once', kind: 'reject_once' },
        { optionId: 'opt-reject-always', name: 'Always reject', kind: 'reject_always' },
      ],
    },
  });
}

function handlePermissionResponse(message) {
  if (!pendingPermission || message.id !== pendingPermission.requestId) return;
  const pending = pendingPermission;
  pendingPermission = null;
  const outcome = message.result?.outcome || {};
  const optionId = outcome.outcome === 'selected' ? String(outcome.optionId || '') : '';
  record({ event: 'permission-response', outcome: outcome.outcome || '', optionId });
  if (optionId.startsWith('opt-allow')) {
    updateChunk(pending.prompt.sessionId, 'permission granted');
    finishPrompt(pending.prompt, 'end_turn');
  } else {
    finishPrompt(pending.prompt, 'cancelled');
  }
}

function handlePrompt(id, params) {
  const sessionId = String(params?.sessionId || '');
  const prompt = { id, sessionId, done: false, timer: null };
  activePrompt = prompt;

  if (MODE === 'crash-mid') {
    updateChunk(sessionId, 'PARTIAL');
    process.stdout.write('', () => process.exit(1));
    return;
  }
  if (MODE === 'permission') {
    requestPermission(prompt);
    return;
  }
  if (MODE === 'empty') {
    // 零文本 / 零思考 / 零工具调用：驱动层应判 EMPTY_RESULT，且不丢 usage。
    finishPrompt(prompt, 'end_turn');
    return;
  }
  if (MODE === 'rpc-error') {
    prompt.done = true;
    if (activePrompt === prompt) activePrompt = null;
    replyError(prompt.id, -32000, process.env.MOCK_ACP_ERROR_MESSAGE || 'mock: upstream failed');
    return;
  }
  if (MODE === 'delayed-cancel') {
    if (params.prompt[0].text === 'old') {
      updateChunk(sessionId, 'old-start');
    } else {
      setTimeout(() => {
        updateChunk(sessionId, 'new-answer');
        finishPrompt(prompt);
      }, 120);
    }
    return;
  }
  if (MODE === 'slow') {
    updateChunk(sessionId, 'slow-0 ');
    let tick = 1;
    prompt.timer = setInterval(() => {
      if (prompt.done) return;
      updateChunk(sessionId, `tick-${tick++} `);
    }, 25);
    return;
  }
  streamHappyPath(prompt);
}

function handleCancel(params) {
  const sessionId = String(params?.sessionId || '');
  if (activePrompt && activePrompt.sessionId === sessionId && !activePrompt.done) {
    if (MODE === 'delayed-cancel') {
      const previous = activePrompt;
      setTimeout(() => {
        updateChunk(sessionId, 'old-tail');
        finishPrompt(previous, 'cancelled');
      }, Number(process.env.MOCK_CANCEL_DELAY || 50));
      return;
    }
    finishPrompt(activePrompt, 'cancelled');
  } else {
    record({ event: 'cancel-ignored', sessionId });
  }
}

function handleMessage(message) {
  if (!message || typeof message !== 'object') return;

  if (typeof message.method === 'string') {
    record({ method: message.method, ...(message.id !== undefined ? { request: true } : {}), params: message.params });
    switch (message.method) {
      case 'initialize':
        reply(message.id, {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            sessionCapabilities: { resume: {}, close: {}, load: {}, list: {} },
          },
          agentInfo: { name: 'mock-acp-server', version: '0.0.1' },
          authMethods: [],
        });
        break;
      case 'session/new': {
        if (process.env.MOCK_ACP_NEW_ERROR_MESSAGE) {
          replyError(message.id, -32000, process.env.MOCK_ACP_NEW_ERROR_MESSAGE);
          break;
        }
        const sessionId = randomUUID();
        const models = modelsPayload();
        sessions.set(sessionId, { cwd: String(message.params?.cwd || ''), model: String(models.currentModelId || '') });
        reply(message.id, {
          sessionId,
          models,
          modes: {
            currentModeId: 'default',
            availableModes: [
              { id: 'default', name: 'Default' },
              { id: 'auto', name: 'Auto' },
            ],
          },
          configOptions: [],
        });
        break;
      }
      case 'session/resume': {
        const sessionId = String(message.params?.sessionId || '');
        if (RESUME_FAIL || !sessionId) {
          replyError(message.id, -32000, 'mock: resume not possible');
          break;
        }
        const stored = sessions.get(sessionId);
        const models = modelsPayload();
        // 真实 ACP 会回报会话当前模型；mock 记住 set_model 的结果以便测「后续锁模」。
        if (stored?.model) models.currentModelId = stored.model;
        sessions.set(sessionId, { cwd: String(message.params?.cwd || ''), model: stored?.model || '' });
        reply(message.id, {
          sessionId,
          models,
        });
        break;
      }
      case 'session/prompt':
        handlePrompt(message.id, message.params || {});
        break;
      case 'session/set_model':
        if (process.env.MOCK_ACP_SET_MODEL_SILENT === '1') {
          record({ event: 'set-model-silent' });
          break;
        }
        if (process.env.MOCK_ACP_SET_MODEL_ERROR) {
          record({ event: 'set-model-rejected' });
          replyError(message.id, -32602, process.env.MOCK_ACP_SET_MODEL_ERROR);
          break;
        }
        {
          const entry = sessions.get(String(message.params?.sessionId || ''));
          if (entry) entry.model = String(message.params?.modelId || '');
        }
        reply(message.id, {});
        break;
      case 'session/set_mode':
        reply(message.id, {});
        break;
      case 'session/close':
        sessions.delete(String(message.params?.sessionId || ''));
        reply(message.id, {});
        break;
      case 'session/cancel':
        handleCancel(message.params || {});
        break;
      default:
        if (message.id !== undefined) {
          replyError(message.id, -32601, `Method not found: ${message.method}`);
        }
        break;
    }
    return;
  }

  if (message.id !== undefined) handlePermissionResponse(message);
}

process.stdout.on('error', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let message;
  try {
    message = JSON.parse(trimmed);
  } catch {
    record({ event: 'parse-error' });
    return;
  }
  handleMessage(message);
});
rl.on('close', () => {
  if (activePrompt && !activePrompt.done) finishPrompt(activePrompt, 'cancelled');
  process.exit(0);
});
