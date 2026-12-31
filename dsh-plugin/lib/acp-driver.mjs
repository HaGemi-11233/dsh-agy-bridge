/**
 * ACP (Agent Client Protocol) driver — Phase 2 main channel.
 *
 * A single long-lived `agy acp --process-per-session` child process is driven
 * over NDJSON JSON-RPC 2.0 (one JSON message per line).
 *
 * Contract: docs/phase2-contract.md §4. Protocol samples:
 * docs/acp-protocol-notes.md. Return shape stays isomorphic with
 * `runViaCli` in agy-driver.mjs (`ok/code/engine/visible/text/...`).
 *
 * Pure Node built-ins, no runtime dependencies, no `@deepseek-ai/*` imports.
 */
import { spawn } from 'node:child_process';

import { classifyUpstreamFailure } from './upstream-errors.mjs';
import { sanitizeAgySpawnEnv } from './permission-policy.mjs';

const PROTOCOL_VERSION = 1;
const MAX_STDOUT_LINE_BYTES = 8 * 1024 * 1024;
const STDERR_RING_BYTES = 16 * 1024;
const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 30_000;
const CANCEL_GRACE_MS = 200;
/**
 * T18：长任务等待期心跳。Carbon/Neon 最耗时的前 30–120s 全在 thinking 与 tool_call 阶段，
 * 之前 onEvent 只在吐正文时才发，导致等待期对上层完全静默。
 * 阶段切换至少间隔 1s 防刷屏；同一阶段每 15s 补一次。
 */
const HEARTBEAT_MIN_GAP_MS = 1_000;
const HEARTBEAT_INTERVAL_MS = 15_000;
const CANCEL_ACK_GRACE_MS = 1200;
const CLOSE_TIMEOUT_MS = 10_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function rpcError(message, code = 'ACP_RPC_ERROR', data) {
  const err = new Error(String(message || 'ACP error'));
  err.code = code;
  if (data !== undefined) err.data = data;
  return err;
}

/**
 * 模型切换失败只回传脱敏摘要：去掉 URL / 长的类凭据片段 / 换行，截断到 120 字符。
 * 原始报文只留在本地 warn 日志里，不进结构化回包。
 */
function sanitizeModelSwitchReason(message) {
  return String(message || '')
    .replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, '<url>')
    .replace(/\b(?:bearer|token|key|secret|password|authorization)\b\s*[:=]\s*\S+/gi, '$1=<redacted>')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

function contentText(content) {
  if (!content) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) => (part && typeof part.text === 'string' ? part.text : '')).join('');
  }
  return typeof content.text === 'string' ? content.text : '';
}

/**
 * T5：从 ACP 的中间事件里抽取 token 级 usage（不同实现可能放在 update 顶层或 update.usage 里）。
 * 只保留有限数值字段，返回 null 表示这次事件没带 token 信息。
 */
const PARTIAL_USAGE_KEYS = [
  ['inputTokens', 'input_tokens'],
  ['outputTokens', 'output_tokens'],
  ['totalTokens', 'total_tokens'],
  ['cachedReadTokens', 'cached_read_tokens'],
];

export function extractPartialUsage(update) {
  return pickPartialUsage(update) || pickPartialUsage(update?.usage);
}

function pickPartialUsage(source) {
  if (!source || typeof source !== 'object') return null;
  const out = {};
  for (const [camelKey, snakeKey] of PARTIAL_USAGE_KEYS) {
    const raw = source[camelKey] ?? source[snakeKey];
    if (raw === null || raw === undefined || raw === '') continue;
    const n = Number(raw);
    if (Number.isFinite(n)) out[camelKey] = n;
  }
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Pick the ACP permission optionId for a decision.
 * allow -> allow_once (preferred) / allow_always
 * deny  -> reject_once (preferred) / reject_always
 * `ask`, unknown decisions and missing options all fall back to '' (cancelled).
 */
function pickPermissionOption(options, decision) {
  const list = Array.isArray(options) ? options : [];
  const wanted =
    decision === 'allow' ? ['allow_once', 'allow_always'] : ['reject_once', 'reject_always'];
  for (const kind of wanted) {
    const hit = list.find((opt) => String(opt?.kind || '').toLowerCase() === kind);
    if (hit && hit.optionId) return String(hit.optionId);
  }
  const prefix = decision === 'allow' ? 'allow' : 'reject';
  const loose = list.find(
    (opt) => String(opt?.kind || '').toLowerCase().startsWith(prefix) && opt?.optionId,
  );
  return loose ? String(loose.optionId) : '';
}

export class AcpClient {
  constructor({
    agyBin,
    idleTimeoutMs = 300_000,
    maxSessions = 6,
    logger,
    env,
    extraArgs = [],
    cwd = process.cwd(),
    requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
  } = {}) {
    this.agyBin = agyBin || process.env.AGY_BIN || 'agy';
    this.extraArgs = Array.isArray(extraArgs)
      ? extraArgs.filter((arg) => typeof arg === 'string' && arg.length > 0)
      : [];
    this.baseCwd = cwd || process.cwd();
    this.idleTimeoutMs = Number(idleTimeoutMs) > 0 ? Number(idleTimeoutMs) : 0;
    this.maxSessions =
      Number.isFinite(Number(maxSessions)) && Number(maxSessions) >= 1
        ? Math.floor(Number(maxSessions))
        : 6;
    this.logger = logger || null;
    this.env = env && typeof env === 'object' ? env : {};
    this.requestTimeoutMs =
      Number(requestTimeoutMs) > 0 ? Number(requestTimeoutMs) : DEFAULT_REQUEST_TIMEOUT_MS;
    this.connectTimeoutMs =
      Number(connectTimeoutMs) > 0 ? Number(connectTimeoutMs) : DEFAULT_CONNECT_TIMEOUT_MS;

    this.child = null;
    this.connected = false;
    this.connectPromise = null;
    this.disposed = false;
    this.nextId = 0;
    /** @type {Map<number, {id:number, method:string, resolve:Function, reject:Function, timer:any}>} */
    this.pending = new Map();
    /** @type {Map<string, any>} keyed by ACP sessionId (== conversationId returned to callers) */
    this.sessions = new Map();
    this.stdoutBuffer = '';
    this.stderrText = '';
    this.totalTurns = 0;
    this.idleTimer = null;
  }

  // -------------------------------------------------------------------------
  // Connection
  // -------------------------------------------------------------------------

  /** Spawn + initialize once. Concurrent callers share the same promise. */
  async ensureConnected() {
    if (this.disposed) throw rpcError('ACP client has been disposed', 'PRE_STREAM_ERROR');
    if (this.connected && this.child) return;
    if (this.connectPromise) return this.connectPromise;
    const promise = this.#connect().finally(() => {
      if (this.connectPromise === promise) this.connectPromise = null;
    });
    this.connectPromise = promise;
    return promise;
  }

  async #connect() {
    const args = [...this.extraArgs, 'acp', '--process-per-session', '--add-dir', this.baseCwd];
    let child;
    try {
      child = spawn(this.agyBin, args, {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: sanitizeAgySpawnEnv({ ...process.env, ...this.env }),
      });
    } catch (err) {
      throw rpcError(`spawn ${this.agyBin} failed: ${err?.message || err}`, 'PRE_STREAM_ERROR');
    }

    this.child = child;
    this.connected = false;
    this.stdoutBuffer = '';
    this.stderrText = '';
    this.#attachHandlers(child);
    this.#armIdleTimer();

    try {
      await this.#request(
        'initialize',
        {
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
        },
        { timeoutMs: this.connectTimeoutMs },
      );
      if (this.child !== child) {
        throw rpcError('ACP process exited during initialize', 'PRE_STREAM_ERROR');
      }
      this.connected = true;
      return;
    } catch (err) {
      this.#teardownChild(child);
      const detail = this.stderrText.trim();
      throw rpcError(
        `ACP initialize failed: ${err?.message || err}${detail ? ` | stderr: ${detail.slice(-500)}` : ''}`,
        'PRE_STREAM_ERROR',
        err?.data,
      );
    }
  }

  #attachHandlers(child) {
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => this.#onStdout(child, chunk));
    child.stderr?.on('data', (chunk) => this.#onStderr(chunk));
    // A dying child makes stdin emit EPIPE; swallow it, the close handler settles RPCs.
    child.stdin?.on('error', () => {});
    child.on('error', (err) => this.#onProcessGone(child, 'error', err));
    // 'close' (not 'exit') so buffered stdout is drained before pending RPCs reject.
    child.on('close', (code, signal) => this.#onProcessGone(child, 'close', null, code, signal));
  }

  #teardownChild(child) {
    if (this.child === child) {
      this.child = null;
      this.connected = false;
    }
    try {
      child.stdin?.end();
    } catch {
      /* ignore */
    }
    try {
      child.kill();
    } catch {
      /* ignore */
    }
  }

  #onProcessGone(child, reason, err, code, signal) {
    if (this.child !== child) return;
    this.child = null;
    this.connected = false;
    this.stdoutBuffer = '';
    this.sessions.clear();
    const detail = err
      ? `: ${err?.message || err}`
      : code !== undefined || signal
        ? ` (code=${code ?? 'null'}, signal=${signal || 'none'})`
        : '';
    const stderrTail = this.stderrText.trim();
    const message = `ACP process ${reason}${detail}${stderrTail ? ` | stderr: ${stderrTail.slice(-500)}` : ''}`;
    this.#rejectAllPending(rpcError(message, 'ACP_PROCESS_EXIT'));
    this.#warn(`[acp] ${message}`);
  }

  // -------------------------------------------------------------------------
  // JSON-RPC plumbing
  // -------------------------------------------------------------------------

  #write(message) {
    const stdin = this.child?.stdin;
    if (!stdin || stdin.destroyed || !stdin.writable) return false;
    try {
      stdin.write(`${JSON.stringify(message)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  #notify(method, params) {
    return this.#write({ jsonrpc: '2.0', method, params });
  }

  #request(method, params, { timeoutMs = this.requestTimeoutMs, onId } = {}) {
    return new Promise((resolve, reject) => {
      const child = this.child;
      if (!child || this.disposed) {
        reject(rpcError('ACP process is not running', 'ACP_PROCESS_EXIT'));
        return;
      }
      const id = ++this.nextId;
      const entry = { id, method, resolve, reject, timer: null };
      if (typeof onId === 'function') {
        try {
          onId(id);
        } catch {
          /* ignore */
        }
      }
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          if (this.pending.get(id) !== entry) return;
          this.pending.delete(id);
          reject(rpcError(`${method} timed out after ${timeoutMs}ms`, 'TIMEOUT'));
        }, timeoutMs);
        entry.timer.unref?.();
      }
      this.pending.set(id, entry);
      if (!this.#write({ jsonrpc: '2.0', id, method, params })) {
        this.pending.delete(id);
        if (entry.timer) clearTimeout(entry.timer);
        reject(rpcError(`failed to write ${method} to ACP stdin`, 'ACP_PROCESS_EXIT'));
      }
    });
  }

  #rejectAllPending(err) {
    for (const entry of this.pending.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      try {
        entry.reject(err);
      } catch {
        /* ignore */
      }
    }
    this.pending.clear();
  }

  #protocolFail(err) {
    const child = this.child;
    this.child = null;
    this.connected = false;
    this.stdoutBuffer = '';
    this.sessions.clear();
    this.#rejectAllPending(err);
    try {
      child?.kill();
    } catch {
      /* ignore */
    }
  }

  // -------------------------------------------------------------------------
  // Inbound message handling
  // -------------------------------------------------------------------------

  #onStdout(child, chunk) {
    if (this.child !== child) return;
    const text = typeof chunk === 'string' ? chunk : String(chunk);
    this.stdoutBuffer += text;
    if (this.stdoutBuffer.length > MAX_STDOUT_LINE_BYTES) {
      this.#protocolFail(rpcError('ACP stdout line exceeded 8MB limit', 'ACP_RPC_ERROR'));
      return;
    }
    let index;
    while ((index = this.stdoutBuffer.indexOf('\n')) !== -1) {
      const line = this.stdoutBuffer.slice(0, index).replace(/\r$/, '').trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(index + 1);
      if (line) this.#handleMessage(line);
      if (this.child !== child) return;
    }
  }

  #onStderr(chunk) {
    const text = typeof chunk === 'string' ? chunk : String(chunk);
    this.stderrText += text;
    if (this.stderrText.length > STDERR_RING_BYTES) {
      this.stderrText = this.stderrText.slice(-STDERR_RING_BYTES);
    }
  }

  #handleMessage(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      this.#debug(`[acp] dropped non-JSON stdout line: ${line.slice(0, 200)}`);
      return;
    }
    if (!message || typeof message !== 'object') return;

    const hasResult = Object.prototype.hasOwnProperty.call(message, 'result');
    const hasError = Object.prototype.hasOwnProperty.call(message, 'error');
    if (message.id !== undefined && message.id !== null && (hasResult || hasError)) {
      this.#handleResponse(message);
      return;
    }
    if (typeof message.method === 'string') {
      if (message.id !== undefined && message.id !== null) {
        void this.#handleServerRequest(message);
      } else {
        this.#handleNotification(message);
      }
    }
  }

  #handleResponse(message) {
    const entry = this.pending.get(message.id);
    if (!entry) return;
    this.pending.delete(message.id);
    if (entry.timer) clearTimeout(entry.timer);
    if (message.error) {
      const err = message.error;
      entry.reject(
        rpcError(
          err?.message || `${entry.method} failed`,
          'ACP_RPC_ERROR',
          err,
        ),
      );
      return;
    }
    entry.resolve(message.result);
  }

  #handleNotification(message) {
    if (message.method === 'session/update') {
      this.#onSessionUpdate(message.params || {});
    }
  }

  #onSessionUpdate(params) {
    const session = this.sessions.get(String(params?.sessionId || ''));
    const turn = session?.turn;
    if (!turn) return;
    const update = params.update || {};
    switch (update.sessionUpdate) {
      case 'agent_message_chunk': {
        const text = contentText(update.content);
        if (!text) break;
        turn.text += text;
        turn.hasStream = true;
        turn.phase = 'streaming'; // 正文已经在流，text_delta 本身就是进度信号，不再额外发心跳
        this.#emit(turn, { type: 'text_delta', text });
        break;
      }
      case 'agent_thought_chunk': {
        const text = contentText(update.content);
        if (!text) break;
        turn.thinking += text;
        turn.hasStream = true;
        // T18：思考期是等待感最强的阶段，必须让上层看得见。
        this.#emitHeartbeat(turn, 'thinking');
        break;
      }
      case 'tool_call':
      case 'tool_call_update': {
        const toolCallId = String(update.toolCallId || update.toolCallID || '');
        let record = turn.toolCalls.find((item) => item.toolCallId === toolCallId);
        if (!record) {
          record = { toolCallId };
          turn.toolCalls.push(record);
        }
        Object.assign(record, update);
        turn.hasStream = true;
        turn.lastToolName = String(update.name || update.title || turn.lastToolName || '');
        this.#emitHeartbeat(turn, 'tool_call');
        break;
      }
      case 'usage_update': {
        turn.usageUpdate = { used: update.used, size: update.size };
        // T5：保住流式中间 usage，超时/失败时也随返回体带回（normalizeUsage 在 DSH 侧统一字段）。
        const partial = extractPartialUsage(update);
        if (partial) turn.partialUsage = { ...(turn.partialUsage || {}), ...partial };
        break;
      }
      case 'session_info_update': {
        if (update.title) turn.title = String(update.title);
        break;
      }
      default:
        // available_commands_update and future update kinds are ignored.
        break;
    }
  }

  #emit(turn, event) {
    if (typeof turn.onEvent !== 'function') return;
    try {
      turn.onEvent(event);
    } catch (err) {
      this.#warn(`[acp] onEvent threw: ${err?.message || err}`);
    }
  }

  /** T18：阶段心跳（带节流）。阶段变化最多 1s 一次，同阶段最多 15s 一次。 */
  #emitHeartbeat(turn, phase) {
    if (!turn) return;
    const now = Date.now();
    const elapsed = now - Number(turn.lastHeartbeatAt || 0);
    const changed = turn.phase !== phase;
    turn.phase = phase;
    const shouldEmit = changed ? elapsed >= HEARTBEAT_MIN_GAP_MS : elapsed >= HEARTBEAT_INTERVAL_MS;
    if (!shouldEmit) return;
    turn.lastHeartbeatAt = now;
    turn.heartbeatCount = Number(turn.heartbeatCount || 0) + 1;
    this.#emit(turn, {
      type: 'heartbeat',
      phase,
      toolCount: turn.toolCalls.length,
      lastToolName: turn.lastToolName || '',
      elapsedMs: Math.max(0, now - Number(turn.startedAt || now)),
    });
  }

  async #handleServerRequest(message) {
    if (message.method !== 'session/request_permission') {
      this.#write({
        jsonrpc: '2.0',
        id: message.id,
        error: { code: -32601, message: `Method not found: ${message.method}` },
      });
      return;
    }
    const params = message.params || {};
    const session = this.sessions.get(String(params.sessionId || ''));
    const options = Array.isArray(params.options) ? params.options : [];
    let outcome = { outcome: 'cancelled' };
    try {
      const handler = session?.turn?.onPermissionRequest;
      if (typeof handler === 'function') {
        const answer = await handler({
          sessionId: session.sessionId,
          toolCall: params.toolCall,
          options,
        });
        const decision = typeof answer === 'string' ? answer : answer?.decision;
        if (decision === 'allow' || decision === 'deny') {
          const optionId = pickPermissionOption(options, decision);
          if (optionId) outcome = { outcome: 'selected', optionId };
        }
      }
    } catch (err) {
      this.#warn(`[acp] onPermissionRequest threw: ${err?.message || err}`);
      outcome = { outcome: 'cancelled' };
    }
    this.#write({ jsonrpc: '2.0', id: message.id, result: { outcome } });
  }

  // -------------------------------------------------------------------------
  // Sessions
  // -------------------------------------------------------------------------

  async #acquireSession({
    conversationId,
    cwd,
    model,
    mode,
    addDirs = [],
    preserveSessionModel = false,
  }) {
    const key = String(conversationId || '').trim();
    const extraDirs = Array.isArray(addDirs)
      ? addDirs.filter((d) => typeof d === 'string' && d.trim())
      : [];
    const sessionParams = {
      cwd,
      mcpServers: [],
      ...(extraDirs.length ? { additionalDirectories: extraDirs } : {}),
    };
    const existing = key ? this.sessions.get(key) : null;
    if (existing) {
      if (existing.draining) {
        // ACP updates carry only a sessionId. Do not start a new prompt before the old RPC ends.
        let timer;
        try {
          await Promise.race([
            existing.draining,
            new Promise((resolve) => { timer = setTimeout(resolve, CANCEL_ACK_GRACE_MS); }),
          ]);
        } finally {
          clearTimeout(timer);
        }
        if (this.sessions.get(key) !== existing) throw rpcError('ACP session closed during cancellation');
      }
      if (existing.running || existing.draining) {
        throw rpcError(`ACP session ${existing.sessionId} is busy`, 'ACP_RPC_ERROR');
      }
      if (cwd) existing.cwd = cwd;
      await this.#applyModelAndMode(existing, model, mode, { preserveModel: preserveSessionModel });
      return existing;
    }

    let session = null;
    let resumeFallback = false;
    let resumeFallbackReason = '';
    if (key && UUID_RE.test(key)) {
      try {
        const result = await this.#request(
          'session/resume',
          { sessionId: key, ...sessionParams },
          { timeoutMs: this.requestTimeoutMs },
        );
        const sessionId = String(result?.sessionId || key);
        session = this.#makeSession({ sessionId, cwd, info: result });
      } catch (err) {
        if (err?.code === 'ACP_PROCESS_EXIT') throw err;
        // 续接失败会静默变冷启，必须把原因带回调用方与审计，否则「0% 续接率」无法排障。
        resumeFallback = true;
        resumeFallbackReason = String(err?.message || err);
        this.#warn(`[acp] session/resume ${key} failed (${err?.message || err}); using session/new`);
      }
    }

    if (!session) {
      const result = await this.#request(
        'session/new',
        { ...sessionParams },
        { timeoutMs: this.requestTimeoutMs },
      );
      const sessionId = String(result?.sessionId || '').trim();
      if (!sessionId) throw rpcError('session/new returned no sessionId', 'ACP_RPC_ERROR');
      session = this.#makeSession({ sessionId, cwd, info: result });
    }

    if (resumeFallback) {
      session.resumeFallback = true;
      session.resumeFallbackReason = resumeFallbackReason;
    }

    this.sessions.set(session.sessionId, session);
    await this.#applyModelAndMode(session, model, mode, { preserveModel: preserveSessionModel });
    await this.#enforceLimits();
    return session;
  }

  #makeSession({ sessionId, cwd, info }) {
    // 只认协议回报的 currentModelId：拿不到就是「未知」，不拿请求值或猜测值兜底，
    // 否则未知模型会被后续回合当成已确认模型锁定（Issue #1）。
    const confirmedModel = String(info?.models?.currentModelId || '').trim();
    return {
      sessionId,
      conversationId: sessionId,
      cwd: cwd || this.baseCwd,
      model: confirmedModel,
      modelConfirmed: Boolean(confirmedModel),
      title: '',
      lastUsedAt: Date.now(),
      running: false,
      turn: null,
      modelStatus: null,
    };
  }

  /**
   * 应用模型/模式，并返回结构化结果（供回合回包与审计使用）：
   * - 成功：`switchFailed=false`，session.model 记为已确认；
   * - 拒绝（JSON-RPC error）：`switchFailed=true, failureKind='rejected'`；
   * - 超时（请求超时）：`switchFailed=true, failureKind='timeout'`。
   * 失败时**不写** session.model（保持未知或原已确认值），也绝不重放已发出的任务。
   */
  async #applyModelAndMode(session, model, mode, { preserveModel = false } = {}) {
    const requestedModel = preserveModel ? '' : String(model || '').trim();
    const status = {
      requestedModel,
      switchAttempted: false,
      switchFailed: false,
      failureKind: '',
      reason: '',
    };
    if (requestedModel && requestedModel !== session.model) {
      status.switchAttempted = true;
      try {
        await this.#request(
          'session/set_model',
          { sessionId: session.sessionId, modelId: requestedModel },
          { timeoutMs: this.requestTimeoutMs },
        );
        session.model = requestedModel;
        session.modelConfirmed = true;
      } catch (err) {
        // Contract §4.3: model switch failure only warns, never fails the turn.
        status.switchFailed = true;
        status.failureKind = err?.code === 'TIMEOUT' ? 'timeout' : 'rejected';
        status.reason = sanitizeModelSwitchReason(err?.message || err);
        this.#warn(
          `[acp] session/set_model ${requestedModel} failed (${status.failureKind}): ${status.reason}`,
        );
      }
    }
    const wantMode = String(mode || '').trim();
    if (wantMode) {
      try {
        await this.#request(
          'session/set_mode',
          { sessionId: session.sessionId, modeId: wantMode },
          { timeoutMs: this.requestTimeoutMs },
        );
      } catch (err) {
        // Contract §4.4: best effort, silent on failure.
        this.#debug(`[acp] session/set_mode ${wantMode} failed: ${err?.message || err}`);
      }
    }
    session.modelStatus = status;
    return status;
  }

  async #enforceLimits() {
    while (this.sessions.size > this.maxSessions) {
      const victim = [...this.sessions.values()]
        .filter((session) => !session.running)
        .sort((a, b) => a.lastUsedAt - b.lastUsedAt)[0];
      if (!victim) break;
      try {
        await this.closeSession(victim.sessionId);
      } catch {
        this.sessions.delete(victim.sessionId);
      }
    }
  }

  #armIdleTimer() {
    if (this.idleTimer || this.disposed || this.idleTimeoutMs <= 0) return;
    const period = Math.min(30_000, Math.max(250, Math.floor(this.idleTimeoutMs / 2)));
    this.idleTimer = setInterval(() => {
      void this.#reapIdle();
    }, period);
    this.idleTimer.unref?.();
  }

  async #reapIdle() {
    if (this.disposed) return;
    const now = Date.now();
    const expired = [...this.sessions.values()].filter(
      (session) => !session.running && now - session.lastUsedAt >= this.idleTimeoutMs,
    );
    for (const session of expired) {
      try {
        await this.closeSession(session.sessionId);
      } catch {
        this.sessions.delete(session.sessionId);
      }
    }
  }

  // -------------------------------------------------------------------------
  // Public turn API
  // -------------------------------------------------------------------------

  async runTurn(opts = {}) {
    const {
      prompt,
      cwd = this.baseCwd,
      addDirs = [],
      conversationId = '',
      model = '',
      mode = '',
      // Accepted for API parity with runViaCli; ACP negotiates permissions through
      // `session/request_permission`, not through a profile argument.
      permissionProfile = 'workspace',
      preserveSessionModel = false,
      timeoutMs = 600_000,
      onEvent,
      onPermissionRequest,
      signal,
    } = opts || {};
    void permissionProfile;

    const startedAt = Date.now();
    const promptText = typeof prompt === 'string' ? prompt : String(prompt ?? '');
    if (!promptText.trim()) {
      return {
        ok: false,
        code: 'EMPTY_TASK',
        engine: 'acp',
        visible: false,
        error: 'prompt is required',
        text: '',
        thinking: '',
        toolCalls: [],
        conversationId: String(conversationId || ''),
        model: '',
        modelConfirmed: false,
        requestedModel: String(model || ''),
        stopReason: '',
        elapsedMs: 0,
        numTurns: 0,
      };
    }
    if (this.disposed) {
      return this.#failure('PRE_STREAM_ERROR', 'ACP client has been disposed', {
        startedAt,
        conversationId,
        model,
      });
    }
    if (signal?.aborted) {
      return this.#failure('CANCELLED', 'cancelled before start', {
        startedAt,
        conversationId,
        model,
        extra: { stopReason: 'cancelled' },
      });
    }

    try {
      await this.ensureConnected();
    } catch (err) {
      return this.#failure('PRE_STREAM_ERROR', err?.message || String(err), {
        startedAt,
        conversationId,
        model,
      });
    }
    if (!this.connected || !this.child) {
      return this.#failure('PRE_STREAM_ERROR', 'ACP process is not connected', {
        startedAt,
        conversationId,
        model,
      });
    }

    if (signal?.aborted) return this.#failure('CANCELLED', 'cancelled before session setup', { startedAt, conversationId, model });
    let session;
    try {
      session = await this.#acquireSession({
        conversationId,
        cwd: cwd || this.baseCwd,
        model,
        mode,
        addDirs,
        preserveSessionModel,
      });
    } catch (err) {
      const message = err?.message || String(err);
      if (err?.code === 'ACP_PROCESS_EXIT') {
        // 进程在流式输出前就没了：交给 agy-driver 走 ACP → CLI 回退。
        return this.#failure('PRE_STREAM_ERROR', message, { startedAt, conversationId, model });
      }
      // 流前失败：把被折叠成 ACP_RPC_ERROR 的瞬时网关错 / 限流错还原成可判别的码。
      // 429 → RATE_LIMITED（外层永不重试，避免放大限流）；5xx / 连接重置 → UPSTREAM_ERROR（外层重试 1 次）。
      const code = classifyUpstreamFailure(message) || err?.code || 'ACP_RPC_ERROR';
      return this.#failure(code, message, { startedAt, conversationId, model });
    }

    // 与 runViaCli 对齐：会话一就绪就回调 onInit，DSH 侧据此绑定 conversationId。
    // 只报协议已确认的会话模型；请求模型单列，便于调用方区分「要求什么」与「实际是什么」。
    const modelStatus = session.modelStatus || null;
    try {
      if (typeof opts.onInit === 'function') {
        opts.onInit({
          conversationId: session.sessionId,
          model: session.model || '',
          modelConfirmed: Boolean(session.model),
          requestedModel: modelStatus?.requestedModel || '',
          ...(modelStatus?.switchFailed
            ? {
                modelSwitchFailed: true,
                modelSwitchFailureKind: modelStatus.failureKind || 'rejected',
              }
            : {}),
        });
      }
    } catch {
      /* ignore */
    }

    if (signal?.aborted) return this.#failure('CANCELLED', 'cancelled before prompt', { startedAt, conversationId, model });
    if (session.running || session.draining) {
      return this.#failure('ACP_RPC_ERROR', 'ACP session is busy', { startedAt, conversationId, model });
    }
    return await this.#promptTurn({
      session,
      promptText,
      timeoutMs: Number(timeoutMs) > 0 ? Number(timeoutMs) : 0,
      onEvent,
      onPermissionRequest,
      signal,
      startedAt,
      model,
      modelStatus,
    });
  }

  async #promptTurn({
    session,
    promptText,
    timeoutMs,
    onEvent,
    onPermissionRequest,
    signal,
    startedAt,
    model,
    modelStatus = null,
  }) {
    return await new Promise((resolve) => {
      const turn = {
        text: '',
        thinking: '',
        toolCalls: [],
        startedAt,
        phase: '',
        lastHeartbeatAt: 0,
        heartbeatCount: 0,
        lastToolName: '',
        usageUpdate: null,
        partialUsage: null,
        title: '',
        hasStream: false,
        timedOut: false,
        done: false,
        onEvent: typeof onEvent === 'function' ? onEvent : null,
        onPermissionRequest:
          typeof onPermissionRequest === 'function' ? onPermissionRequest : null,
      };
      let timer = null;
      let graceTimer = null;
      let abortHandler = null;

      const confirmedModel = session.model || '';
      const requestedModel = modelStatus ? String(modelStatus.requestedModel || '') : String(model || '');
      const switchFailed = Boolean(modelStatus?.switchFailed);
      const build = (extra) => ({
        engine: 'acp',
        visible: false,
        text: turn.text,
        thinking: turn.thinking,
        toolCalls: turn.toolCalls,
        conversationId: session.sessionId,
        // 只报协议确认过的会话模型；未知（空串）就留空，不拿请求值冒充已确认值。
        model: confirmedModel,
        modelConfirmed: Boolean(confirmedModel),
        requestedModel,
        ...(switchFailed
          ? {
              modelSwitchFailed: true,
              modelSwitchFailureKind: modelStatus.failureKind || 'rejected',
              modelSwitchReason: modelStatus.reason || '',
              warning: {
                code: 'ACP_MODEL_SWITCH_FAILED',
                message: `模型切换失败（${modelStatus.failureKind || 'rejected'}）：仍继续使用会话已确认模型${
                  confirmedModel ? ` ${confirmedModel}` : '（未知）'
                }，任务未重放`,
              },
            }
          : {}),
        elapsedMs: Date.now() - startedAt,
        numTurns: 1,
        ...(session.resumeFallback
          ? { resumeFallback: true, resumeFallbackReason: session.resumeFallbackReason || '' }
          : {}),
        ...(turn.title ? { title: turn.title } : {}),
        ...(turn.usageUpdate ? { contextUsage: { ...turn.usageUpdate } } : {}),
        // T5：中间 usage 必须在超时/失败路径上存活，不能因为流程失败就丢成 null。
        ...(turn.partialUsage ? { usage: { ...turn.partialUsage } } : {}),
        ...extra,
      });
      const successResult = (result) => {
        const payload = build({
          ok: true,
          code: 'OK',
          stopReason: result?.stopReason || 'end_turn',
        });
        if (result?.usage) payload.usage = { ...(turn.partialUsage || {}), ...result.usage };
        return payload;
      };
      const cancelledResult = (error) =>
        build({ ok: false, code: 'CANCELLED', stopReason: 'cancelled', error });
      const timeoutResult = (error) =>
        build({ ok: false, code: 'TIMEOUT', stopReason: 'timeout', timedOut: true, error });
      const failureResult = (code, error) => build({ ok: false, code, stopReason: '', error });

      const settle = (payload) => {
        if (turn.done) return;
        turn.done = true;
        if (timer) clearTimeout(timer);
        if (graceTimer) clearTimeout(graceTimer);
        if (session.cancelTimer) {
          clearTimeout(session.cancelTimer);
          session.cancelTimer = null;
        }
        // Early local settlement must not make this session reusable until the agent acknowledges.
        session.promptRequest = null;
        if (session.cancelTurn) session.cancelTurn = null;
        if (signal && abortHandler) {
          try {
            signal.removeEventListener('abort', abortHandler);
          } catch {
            /* ignore */
          }
        }
        if (session.turn === turn) session.turn = null;
        session.running = false;
        session.lastUsedAt = Date.now();
        void this.#enforceLimits().catch(() => {});
        resolve(payload);
      };

      session.turn = turn;
      session.running = true;
      this.totalTurns += 1;
      session.cancelTurn = (reason) => settle(cancelledResult(reason));

      if (signal) {
        abortHandler = () => {
          this.#sendCancel(session);
          settle(cancelledResult('cancelled by caller signal'));
        };
        signal.addEventListener('abort', abortHandler, { once: true });
      }

      session.promptRequest = this.#request(
        'session/prompt',
        { sessionId: session.sessionId, prompt: [{ type: 'text', text: promptText }] },
        {
          timeoutMs: 0,
          onId: (id) => {
            session.promptRequestId = id;
          },
        },
      );
      session.promptRequest.then(
        (result) => {
          if (turn.done) return;
          if (turn.timedOut) {
            settle(timeoutResult(`ACP turn timed out after ${timeoutMs}ms`));
            return;
          }
          if (String(result?.stopReason || '') === 'cancelled') {
            settle(cancelledResult('agent cancelled the turn'));
            return;
          }
          // 空回合：零文本 + 零思考 + 零工具调用 = 上游真的什么都没产出，值得重试 1 次。
          // 硬护栏：只要有任何工具调用（合法纯工具回合）或任何思考内容，一律按成功结算，绝不误判重跑。
          if (!turn.text.trim() && !turn.thinking.trim() && turn.toolCalls.length === 0) {
            if (result?.usage) turn.partialUsage = { ...(turn.partialUsage || {}), ...result.usage };
            settle(
              failureResult('EMPTY_RESULT', 'ACP turn completed with empty output and zero tool calls'),
            );
            return;
          }
          settle(successResult(result));
        },
        (err) => {
          if (turn.done) return;
          if (turn.timedOut || err?.code === 'TIMEOUT') {
            settle(timeoutResult(err?.message || `ACP turn timed out after ${timeoutMs}ms`));
            return;
          }
          if (err?.code === 'ACP_PROCESS_EXIT') {
            // Contract §4.7: no silent retry once any stream output arrived.
            settle(
              turn.hasStream
                ? failureResult('ACP_PROCESS_EXIT', err?.message || 'ACP process exited')
                : failureResult('PRE_STREAM_ERROR', err?.message || 'ACP process exited before output'),
            );
            return;
          }
          // Contract §4.7：已吐出半截内容（hasStream）或已产生副作用（toolCalls）时绝不重试，
          // 保持 ACP_RPC_ERROR；只有「零流式输出 + 零工具调用」的流前失败才还原成瞬时码。
          if (!turn.hasStream && turn.toolCalls.length === 0) {
            const mapped = classifyUpstreamFailure(err?.message || err);
            if (mapped) {
              settle(failureResult(mapped, err?.message || 'ACP prompt failed'));
              return;
            }
          }
          settle(failureResult('ACP_RPC_ERROR', err?.message || 'ACP prompt failed'));
        },
      );

      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          if (turn.done) return;
          turn.timedOut = true;
          this.#sendCancel(session);
          graceTimer = setTimeout(() => {
            if (!turn.done) settle(timeoutResult(`ACP turn timed out after ${timeoutMs}ms`));
          }, CANCEL_GRACE_MS);
          graceTimer.unref?.();
        }, timeoutMs);
        timer.unref?.();
      }
    });
  }

  #sendCancel(session) {
    if (session.promptRequest && !session.draining) {
      const done = () => { session.draining = null; };
      session.draining = session.promptRequest.then(done, done);
    }
    return this.#notify('session/cancel', { sessionId: session.sessionId });
  }

  #failure(code, error, { startedAt = Date.now(), conversationId = '', model = '', extra } = {}) {
    return {
      ok: false,
      code,
      engine: 'acp',
      visible: false,
      error: String(error || ''),
      text: '',
      thinking: '',
      toolCalls: [],
      conversationId: String(conversationId || ''),
      // 失败路径没有协议确认的会话模型：model 留空，请求值单独放在 requestedModel。
      model: '',
      modelConfirmed: false,
      requestedModel: String(model || ''),
      stopReason: '',
      elapsedMs: Date.now() - startedAt,
      numTurns: 0,
      ...(extra || {}),
    };
  }

  // -------------------------------------------------------------------------
  // Cancellation / closing / stats
  // -------------------------------------------------------------------------

  async cancel(conversationId) {
    const key = String(conversationId || '');
    const session = this.sessions.get(key);
    if (!session) {
      return {
        ok: false,
        cancelled: false,
        engine: 'acp',
        conversationId: key,
        error: `unknown ACP session: ${key}`,
      };
    }
    const written = this.#sendCancel(session);
    // Bound the caller's wait even if the agent never acknowledges session/cancel.
    if (session.turn && typeof session.cancelTurn === 'function') {
      if (session.cancelTimer) clearTimeout(session.cancelTimer);
      session.cancelTimer = setTimeout(() => {
        session.cancelTimer = null;
        if (session.turn && !session.turn.done) {
          session.cancelTurn?.('cancelled by client (no agent acknowledgement)');
        }
      }, CANCEL_ACK_GRACE_MS);
      session.cancelTimer.unref?.();
    }
    return {
      ok: written,
      cancelled: written,
      engine: 'acp',
      conversationId: session.sessionId,
      sessionId: session.sessionId,
    };
  }

  async closeSession(conversationId) {
    const key = String(conversationId || '');
    const session = this.sessions.get(key);
    if (!session) {
      return { ok: false, engine: 'acp', conversationId: key, error: `unknown ACP session: ${key}` };
    }
    this.sessions.delete(key);
    if (session.draining && !session.running) this.pending.delete(session.promptRequestId);
    if (!this.child) {
      return {
        ok: false,
        engine: 'acp',
        conversationId: session.sessionId,
        error: 'ACP process is not running',
      };
    }
    try {
      await this.#request(
        'session/close',
        { sessionId: session.sessionId },
        { timeoutMs: Math.min(this.requestTimeoutMs, CLOSE_TIMEOUT_MS) },
      );
      return { ok: true, engine: 'acp', conversationId: session.sessionId };
    } catch (err) {
      return {
        ok: false,
        engine: 'acp',
        conversationId: session.sessionId,
        error: err?.message || String(err),
      };
    }
  }

  getStats() {
    let activeSessions = 0;
    const activeTurnDetails = [];
    for (const session of this.sessions.values()) {
      if (!session.running) continue;
      activeSessions += 1;
      const turn = session.turn;
      if (!turn) continue;
      // T18：长任务在运行中也要可观测，状态查询能直接看到卡在哪一阶段。
      activeTurnDetails.push({
        sessionId: session.sessionId,
        model: session.model || '',
        phase: turn.phase || 'pending',
        toolCount: turn.toolCalls.length,
        lastToolName: turn.lastToolName || '',
        elapsedMs: Math.max(0, Date.now() - Number(turn.startedAt || Date.now())),
      });
    }
    return {
      connected: Boolean(this.connected && this.child),
      pid: this.child?.pid ?? null,
      activeSessions,
      idleSessions: this.sessions.size - activeSessions,
      totalTurns: this.totalTurns,
      activeTurnDetails,
    };
  }

  async dispose() {
    if (this.disposed) return;
    this.disposed = true;
    if (this.idleTimer) {
      clearInterval(this.idleTimer);
      this.idleTimer = null;
    }
    this.sessions.clear();
    this.#rejectAllPending(rpcError('ACP client has been disposed', 'ACP_PROCESS_EXIT'));
    const child = this.child;
    this.child = null;
    this.connected = false;
    this.stdoutBuffer = '';
    if (!child) return;
    try {
      child.stdin?.end();
    } catch {
      /* ignore */
    }
    try {
      child.kill();
    } catch {
      /* ignore */
    }
    await new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve();
        return;
      }
      const done = setTimeout(resolve, 1000);
      done.unref?.();
      child.once('close', () => {
        clearTimeout(done);
        resolve();
      });
    });
  }

  #warn(message) {
    try {
      this.logger?.warn?.(message);
    } catch {
      /* ignore */
    }
  }

  #debug(message) {
    try {
      this.logger?.debug?.(message);
    } catch {
      /* ignore */
    }
  }
}

/** Default process-wide client (lazy: the child spawns on the first turn). */
export let defaultAcpClient = new AcpClient();

export async function runViaAcp(opts = {}) {
  // 与 runViaCli 同构：调用方传 `task`，驱动内部用 `prompt`。
  const prompt = String(opts.task ?? opts.prompt ?? '');
  const timeoutSec = Number(opts.timeoutSec);
  // `acpClient` 只作为进程内依赖注入接缝（测试/嵌入方传自己的 AcpClient），
  // 不从工具参数透传，也不改变默认单例行为。
  const client = opts.acpClient || defaultAcpClient;
  return client.runTurn({
    prompt,
    cwd: opts.cwd || process.cwd(),
    addDirs: Array.isArray(opts.addDirs) ? opts.addDirs : [],
    conversationId: opts.conversationId || '',
    model: opts.model || '',
    mode: opts.mode || '',
    permissionProfile: opts.permissionProfile || 'workspace',
    preserveSessionModel: opts.preserveSessionModel === true,
    timeoutMs:
      Number.isFinite(timeoutSec) && timeoutSec > 0 ? timeoutSec * 1000 : opts.timeoutMs ?? 600_000,
    onEvent: opts.onEvent,
    onPermissionRequest: opts.onPermissionRequest,
    onInit: opts.onInit,
    signal: opts.signal,
  });
}

export async function cancelAcpSession(conversationId) {
  return defaultAcpClient.cancel(conversationId);
}

export function getAcpStats() {
  return defaultAcpClient.getStats();
}

export async function closeAllAcpSessions() {
  // Detach first so a hot reload cannot attach new sessions to the retiring process.
  const client = defaultAcpClient;
  defaultAcpClient = new AcpClient();
  const ids = [...client.sessions.keys()];
  const results = await Promise.allSettled(ids.map((id) => client.closeSession(id)));
  await client.dispose();
  let closed = 0;
  for (const result of results) {
    if (result.status === 'fulfilled' && result.value?.ok) closed += 1;
  }
  return { ok: closed === ids.length, closed, total: ids.length };
}
