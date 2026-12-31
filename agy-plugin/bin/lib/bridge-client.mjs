import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { resolveClientDomainForPath } from './capability-manifest.mjs';

/** Process-stable caller identity for job ownership when the host provides none. */
const PROCESS_CALLER_SESSION_ID = `mcp-agy-${process.pid}-${randomUUID().slice(0, 8)}`;

function resolveClientId() {
  const raw = typeof process.env.DSH_BRIDGE_CLIENT_ID === 'string' ? process.env.DSH_BRIDGE_CLIENT_ID.trim() : '';
  return raw !== '' ? raw : 'agy';
}

function resolveCallerSessionId() {
  for (const key of ['ANTIGRAVITY_CONVERSATION_ID', 'DSH_CALLER_SESSION_ID', 'DSH_BRIDGE_CALLER_SESSION_ID']) {
    const value = typeof process.env[key] === 'string' ? process.env[key].trim() : '';
    if (value !== '') return value;
  }
  return PROCESS_CALLER_SESSION_ID;
}

function usableAbortSignal(value) {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof value.aborted === 'boolean' &&
    typeof value.addEventListener === 'function' &&
    typeof value.removeEventListener === 'function'
  );
}

/** Explicit cancellation error: never collapsed into DSH_BRIDGE_OFFLINE. */
export function createBridgeAbortError() {
  const error = new Error('BRIDGE_REQUEST_CANCELLED: request aborted by caller');
  error.name = 'AbortError';
  error.code = 'BRIDGE_REQUEST_CANCELLED';
  error.aborted = true;
  return error;
}

function isBridgeAbortError(error) {
  return Boolean(
    error &&
      typeof error === 'object' &&
      (error.code === 'BRIDGE_REQUEST_CANCELLED' || error.name === 'AbortError'),
  );
}

export function resolveDiscoveryFile() {
  const fromEnv = process.env.DSH_AGY_BRIDGE_FILE;
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') {
    return resolve(fromEnv.trim());
  }
  return join(homedir(), '.dsh', 'dsh-agy-bridge.json');
}

/* ------------------------------------------------------------------ *
 * Discovery cache + hot-restart state (Wave P2-B).
 *
 * The cached discovery is reused until a request proves the bridge moved
 * (connection refused/reset/socket hang up) or the secret went stale (401).
 * Only then is the cache discarded and the file re-read. A changed
 * (host, port, bootId, secrets) tuple clears boot-bound client state so a
 * restarted bridge never reuses old credentials or stale cached results.
 * ------------------------------------------------------------------ */

const DISCOVERY_CACHE = new Map();
const REQUEST_INFLIGHT = new Map();
const REQUEST_COMPLETED = new Map();
const RECONNECT_DEDUPE_TTL_MS = 30_000;
const RECONNECT_DEDUPE_MAX = 200;
let LAST_RECONNECT = null;

function statSignature(stat) {
  return `${stat.mtimeMs}:${stat.size}`;
}

function topologyKey(discovery) {
  if (!discovery || discovery.ok !== true) return '';
  const secrets = discovery.secrets && typeof discovery.secrets === 'object' ? discovery.secrets : {};
  return [
    discovery.host,
    discovery.port,
    discovery.bootId || '',
    discovery.secret || '',
    secrets.read || '',
    secrets.exec || '',
    secrets.hook || '',
  ].join('|');
}

function topologyChanged(previous, current) {
  return Boolean(previous && current && topologyKey(previous) !== topologyKey(current));
}

function clearBootScopedState() {
  // Keep in-flight promises registered so a duplicate request at the restart
  // instant still coalesces with the request that is already self-healing.
  REQUEST_COMPLETED.clear();
}

function noteReconnect(previous, current) {
  const info = {
    reconnected: true,
    previousBootId: previous?.bootId || '',
    currentBootId: current?.bootId || '',
  };
  LAST_RECONNECT = { ...info, at: Date.now() };
  return info;
}

function observeDiscoveryChange(previous, current) {
  if (!topologyChanged(previous, current)) return null;
  clearBootScopedState();
  return noteReconnect(previous, current);
}

function cacheDiscovery(file, discovery) {
  if (!discovery || discovery.ok !== true) {
    DISCOVERY_CACHE.delete(file);
    return;
  }
  DISCOVERY_CACHE.set(file, {
    discovery,
    mtimeMs: discovery.mtimeMs,
    signature: discovery.signature,
    bootId: discovery.bootId,
  });
}

function readBridgeDiscoveryFresh() {
  const file = resolveDiscoveryFile();
  try {
    const raw = readFileSync(file, 'utf8');
    let stat = null;
    try {
      stat = statSync(file);
    } catch {
      stat = null;
    }
    const data = JSON.parse(raw);
    if (!data || typeof data.port !== 'number' || !data.secret) {
      return { ok: false, code: 'INVALID_DISCOVERY', file, error: 'Bridge discovery file is malformed' };
    }
    const host = typeof data.host === 'string' && data.host ? data.host : '127.0.0.1';
    if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host)) {
      return { ok: false, code: 'NON_LOOPBACK_DISCOVERY', error: 'Bridge must be local' };
    }
    const bootId =
      typeof data.bootId === 'string' && data.bootId.trim() !== ''
        ? data.bootId.trim()
        : typeof data.instanceId === 'string'
          ? data.instanceId.trim()
          : '';
    return {
      ok: true,
      file,
      host: host === '::1' ? '[::1]' : host,
      port: data.port,
      secret: data.secret,
      secrets: data.secrets && typeof data.secrets === 'object' ? data.secrets : null,
      bootId,
      mtimeMs: stat ? stat.mtimeMs : 0,
      signature: stat ? statSignature(stat) : '',
      data,
    };
  } catch (e) {
    return {
      ok: false,
      code: 'DSH_BRIDGE_OFFLINE',
      file,
      error: `Cannot read DSH bridge discovery file (${file}): ${e?.message || e}`,
    };
  }
}

/**
 * Read and validate the discovery file. Cached per path and refreshed when the
 * file's mtime/size changes; pass `{ force: true }` to discard the cache.
 */
export function readBridgeDiscovery(options = {}) {
  const file = resolveDiscoveryFile();
  const force = options && options.force === true;
  const existing = DISCOVERY_CACHE.get(file);

  if (!force && existing) {
    try {
      const stat = statSync(file);
      if (statSignature(stat) === existing.signature) return existing.discovery;
    } catch {
      /* fall through to a fresh read / offline result */
    }
  }

  const fresh = readBridgeDiscoveryFresh();
  if (!fresh.ok) {
    DISCOVERY_CACHE.delete(file);
    return fresh;
  }
  observeDiscoveryChange(existing?.discovery, fresh);
  cacheDiscovery(file, fresh);
  return fresh;
}

function getCachedOrFreshDiscovery() {
  const file = resolveDiscoveryFile();
  const cached = DISCOVERY_CACHE.get(file);
  if (cached) return cached.discovery;
  return readBridgeDiscovery();
}

function forceRediscover(previousHint = null) {
  const file = resolveDiscoveryFile();
  const previous = DISCOVERY_CACHE.get(file)?.discovery || previousHint;
  const fresh = readBridgeDiscoveryFresh();
  if (!fresh.ok) {
    DISCOVERY_CACHE.delete(file);
    return fresh;
  }
  if (previous) observeDiscoveryChange(previous, fresh);
  cacheDiscovery(file, fresh);
  return fresh;
}

/** Test/diagnostic view: no secrets are exposed. */
export function getBridgeClientState() {
  const file = resolveDiscoveryFile();
  const cached = DISCOVERY_CACHE.get(file);
  return {
    file,
    cached: Boolean(cached),
    bootId: cached?.bootId || '',
    mtimeMs: cached?.mtimeMs ?? null,
    signature: cached?.signature || '',
    lastReconnect: LAST_RECONNECT ? { ...LAST_RECONNECT } : null,
    inflight: REQUEST_INFLIGHT.size,
    completed: REQUEST_COMPLETED.size,
  };
}

/** Test isolation helper: clear cached discovery and dedupe windows. */
export function resetBridgeClientStateForTests() {
  DISCOVERY_CACHE.clear();
  REQUEST_INFLIGHT.clear();
  REQUEST_COMPLETED.clear();
  LAST_RECONNECT = null;
}

function httpRequestOnce({ host, port, path, method, headers, bodyText, timeoutMs, signal }) {
  if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host)) {
    throw Object.assign(new Error('Bridge must be local'), { code: 'NON_LOOPBACK_DISCOVERY' });
  }
  return new Promise((resolvePromise, rejectPromise) => {
    const abortSignal = usableAbortSignal(signal) ? signal : null;
    if (abortSignal && abortSignal.aborted) {
      rejectPromise(createBridgeAbortError());
      return;
    }

    let settled = false;
    let timedOut = false;
    let timer = null;
    let req = null;
    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (abortSignal) {
        try {
          abortSignal.removeEventListener('abort', onAbort);
        } catch {
          /* listener already detached */
        }
      }
    };
    const settleResolve = (value) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolvePromise(value);
    };
    const settleReject = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectPromise(error);
    };
    const onAbort = () => {
      const error = createBridgeAbortError();
      settleReject(error);
      try {
        req?.destroy(error);
      } catch {
        /* socket may already be gone */
      }
    };

    const reqHeaders = { ...headers, connection: 'close' };
    let bodyBuf = null;
    if (bodyText !== undefined) {
      bodyBuf = Buffer.from(bodyText, 'utf8');
      reqHeaders['content-length'] = String(bodyBuf.length);
    }

    req = http.request(
      {
        hostname: String(host).replace(/^\[|\]$/g, ''),
        port,
        path,
        method,
        headers: reqHeaders,
        agent: false,
      },
      (res) => {
        const status = Number(res.statusCode) || 0;
        if (status >= 300 && status < 400) {
          res.resume();
          const redirectErr = new Error(`unexpected redirect HTTP ${status}`);
          redirectErr.code = 'DSH_BRIDGE_REDIRECT';
          settleReject(redirectErr);
          return;
        }
        const chunks = [];
        res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on('end', () => {
          settleResolve({
            ok: status >= 200 && status < 300,
            status,
            text: Buffer.concat(chunks).toString('utf8'),
          });
        });
        res.on('error', (err) => {
          settleReject(abortSignal && abortSignal.aborted ? createBridgeAbortError() : err);
        });
      },
    );

    req.setTimeout(0);

    timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      const err = new Error(`request timed out after ${timeoutMs}ms`);
      err.name = 'TimeoutError';
      err.code = 'BRIDGE_TIMEOUT';
      settleReject(err);
      req.destroy(err);
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    req.on('error', (err) => {
      if (timedOut && err && !err.code) {
        err.name = 'TimeoutError';
        err.code = 'BRIDGE_TIMEOUT';
      }
      settleReject(abortSignal && abortSignal.aborted ? createBridgeAbortError() : err);
    });

    if (abortSignal) {
      abortSignal.addEventListener('abort', onAbort, { once: true });
      if (abortSignal.aborted) {
        onAbort();
        return;
      }
    }

    if (bodyBuf !== null) req.write(bodyBuf);
    req.end();
  });
}

function isReconnectNetworkFailure(error) {
  const codes = [error?.networkCode, error?.cause?.code, error?.code].filter(Boolean);
  if (codes.some((code) => ['ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'ECONNABORTED', 'EHOSTUNREACH', 'ENETUNREACH'].includes(code))) {
    return true;
  }
  return /socket hang up/i.test(String(error?.message || ''));
}

function isIdempotentBridgeRequest({ method, clientDomain, path, requestId }) {
  if (requestId) return true;
  if (method === 'GET' || method === 'HEAD') return true;
  if (clientDomain === 'read') return true;
  const pathname = String(path).split('?')[0];
  if (/^\/bridge\/peer\/[^/]+\/(?:status|wait)$/.test(pathname)) return true;
  if (/^\/bridge\/dialogue-library\/(?:status|list|search)$/.test(pathname)) return true;
  return false;
}

function requestIdFrom(options, body) {
  const fromOptions = typeof options?.requestId === 'string' ? options.requestId.trim() : '';
  if (fromOptions !== '') return fromOptions;
  return body && typeof body === 'object' && !Array.isArray(body) && typeof body.requestId === 'string'
    ? body.requestId.trim()
    : '';
}

function bodyDigest(method, body) {
  if (method === 'GET' || method === 'HEAD' || body === undefined) return '';
  let text;
  try {
    text = JSON.stringify(body);
  } catch {
    text = String(body);
  }
  return createHash('sha1').update(String(text)).digest('hex');
}

function attachReconnectMetadata(value, info) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  for (const [key, fieldValue] of Object.entries(info)) {
    try {
      Object.defineProperty(value, key, {
        value: fieldValue,
        enumerable: false,
        configurable: true,
        writable: true,
      });
    } catch {
      /* state still records the reconnect */
    }
  }
  return value;
}

function buildUnsafeRetryError({ previous, current, routePath, original }) {
  const previousBootId = previous?.bootId || '';
  const currentBootId = current?.bootId || '';
  const message =
    `Bridge restarted (boot ${previousBootId || 'unknown'} -> ${currentBootId || 'unknown'}); ` +
    `refusing to resend non-idempotent request ${routePath} without a requestId`;
  const err = new Error(message);
  err.code = 'BRIDGE_RECONNECTED_UNSAFE_RETRY';
  err.reconnected = true;
  err.retryable = true;
  err.previousBootId = previousBootId;
  err.currentBootId = currentBootId;
  err.route = routePath;
  if (original?.status) err.status = original.status;
  if (original?.code) err.originalCode = original.code;
  err.body = {
    ok: false,
    code: 'BRIDGE_RECONNECTED_UNSAFE_RETRY',
    error: message,
    reconnected: true,
    retryable: true,
    previousBootId,
    currentBootId,
    route: routePath,
    ...(original?.status ? { status: original.status } : {}),
  };
  return err;
}

function resolveScopedSecret(discovery, clientDomain) {
  if (
    discovery.secrets &&
    typeof discovery.secrets === 'object' &&
    typeof discovery.secrets[clientDomain] === 'string' &&
    discovery.secrets[clientDomain].trim() !== ''
  ) {
    return discovery.secrets[clientDomain];
  }
  return discovery.secret;
}

function buildBridgeHeaders(discovery, clientDomain, hook) {
  const headers = {
    'x-bridge-secret': resolveScopedSecret(discovery, clientDomain),
    'x-dsh-client-id': resolveClientId(),
    'x-dsh-caller-session-id': resolveCallerSessionId(),
  };
  // 可信用户 Hook 通道凭据：仅当调用方显式声明 hook=true 时附带，
  // 普通 bridge 请求永远拿不到/不会自动发送该凭据。
  if (hook === true) {
    const hookSecret =
      discovery.secrets && typeof discovery.secrets === 'object' && typeof discovery.secrets.hook === 'string'
        ? discovery.secrets.hook
        : '';
    if (hookSecret !== '') headers['x-dsh-hook-secret'] = hookSecret;
  }
  return headers;
}

async function sendDiscoveryRequest({ discovery, path, method, clientDomain, body, timeoutMs, hook, signal }) {
  const abortSignal = usableAbortSignal(signal) ? signal : null;
  if (abortSignal && abortSignal.aborted) throw createBridgeAbortError();
  const url = `http://${discovery.host}:${discovery.port}${path}`;
  const headers = buildBridgeHeaders(discovery, clientDomain, hook);
  let bodyText;
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    bodyText = JSON.stringify(body);
  }

  let res;
  try {
    res = await httpRequestOnce({
      host: discovery.host,
      port: discovery.port,
      path,
      method,
      headers,
      bodyText,
      timeoutMs,
      signal: abortSignal,
    });
  } catch (e) {
    if ((abortSignal && abortSignal.aborted) || isBridgeAbortError(e)) {
      throw isBridgeAbortError(e) ? e : createBridgeAbortError();
    }
    const causeCode = e?.cause?.code;
    const isTimeout =
      e?.name === 'TimeoutError' ||
      e?.code === 'BRIDGE_TIMEOUT' ||
      causeCode === 'UND_ERR_HEADERS_TIMEOUT' ||
      causeCode === 'UND_ERR_BODY_TIMEOUT';
    const err = new Error(`DSH bridge request failed (${url}): ${e?.message || e}`);
    err.code = isTimeout ? 'BRIDGE_TIMEOUT' : e?.code === 'DSH_BRIDGE_REDIRECT' ? e.code : 'DSH_BRIDGE_OFFLINE';
    err.networkCode = e?.code || causeCode || '';
    err.cause = e;
    throw err;
  }

  const text = res.text;
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    parsed = { raw: text };
  }

  if (!res.ok) {
    const err = new Error(parsed?.error || `HTTP ${res.status}: ${text.slice(0, 200)}`);
    err.status = res.status;
    // 4xx 的结构化 body（code/error/stdout/stderr 等）必须随错误一起保留，
    // 否则调用方只能看到一句 error 文本（dsh_exec 早期就是这样吞掉输出的）。
    err.body = parsed;
    if (parsed && typeof parsed.code === 'string' && parsed.code) err.code = parsed.code;
    throw err;
  }
  return parsed;
}

async function performBridgeRequest({ routePath, method, body, timeoutMs, hook, requestId, signal }) {
  const abortSignal = usableAbortSignal(signal) ? signal : null;
  if (abortSignal && abortSignal.aborted) throw createBridgeAbortError();
  const pathnameOnly = String(routePath).split('?')[0];
  const clientDomain = resolveClientDomainForPath(method, pathnameOnly);
  const idempotent = isIdempotentBridgeRequest({ method, clientDomain, path: routePath, requestId });
  const discovery = getCachedOrFreshDiscovery();
  if (!discovery.ok) {
    const err = new Error(discovery.error);
    err.code = discovery.code;
    throw err;
  }

  try {
    return await sendDiscoveryRequest({
      discovery,
      path: routePath,
      method,
      clientDomain,
      body,
      timeoutMs,
      hook,
      signal: abortSignal,
    });
  } catch (error) {
    if ((abortSignal && abortSignal.aborted) || isBridgeAbortError(error)) {
      throw isBridgeAbortError(error) ? error : createBridgeAbortError();
    }
    const shouldRediscover = error?.status === 401 || isReconnectNetworkFailure(error);
    if (!shouldRediscover) throw error;

    if (abortSignal && abortSignal.aborted) throw createBridgeAbortError();
    const fresh = forceRediscover(discovery);
    if (abortSignal && abortSignal.aborted) throw createBridgeAbortError();
    if (!fresh.ok) throw error;
    if (!topologyChanged(discovery, fresh)) throw error;

    const info = {
      reconnected: true,
      previousBootId: discovery.bootId || '',
      currentBootId: fresh.bootId || '',
    };

    if (!idempotent) {
      throw buildUnsafeRetryError({ previous: discovery, current: fresh, routePath, original: error });
    }

    if (abortSignal && abortSignal.aborted) throw createBridgeAbortError();
    try {
      const retried = await sendDiscoveryRequest({
        discovery: fresh,
        path: routePath,
        method,
        clientDomain,
        body,
        timeoutMs,
        hook,
        signal: abortSignal,
      });
      return attachReconnectMetadata(retried, info);
    } catch (retryError) {
      if ((abortSignal && abortSignal.aborted) || isBridgeAbortError(retryError)) {
        throw isBridgeAbortError(retryError) ? retryError : createBridgeAbortError();
      }
      if (retryError && typeof retryError === 'object') {
        retryError.reconnected = true;
        retryError.previousBootId = info.previousBootId;
        retryError.currentBootId = info.currentBootId;
      }
      throw retryError;
    }
  }
}

export async function callBridge(path, { method = 'GET', body, timeoutMs = 15_000, hook = false, requestId, signal } = {}) {
  const abortSignal = usableAbortSignal(signal) ? signal : null;
  if (abortSignal && abortSignal.aborted) throw createBridgeAbortError();
  const normalizedMethod = String(method || 'GET').toUpperCase();
  const normalizedTimeoutMs = Number.isFinite(Number(timeoutMs))
    ? Math.max(1, Number(timeoutMs))
    : 15_000;
  const requestKeyId = requestIdFrom({ requestId }, body);
  const pathnameOnly = String(path).split('?')[0];
  const clientDomain = resolveClientDomainForPath(normalizedMethod, pathnameOnly);
  const idempotent = isIdempotentBridgeRequest({
    method: normalizedMethod,
    clientDomain,
    path,
    requestId: requestKeyId,
  });
  const file = resolveDiscoveryFile();
  const digest = bodyDigest(normalizedMethod, body);

  // A caller-owned cancellation domain must never join — or be joined by — a
  // shared inflight/completed entry: aborting it would disturb siblings.
  const skipDedupe = abortSignal !== null;
  let dedupeKey = '';
  if (!skipDedupe && requestKeyId !== '') {
    dedupeKey = `rid|${file}|${requestKeyId}|${normalizedMethod}|${path}|${digest}`;
  } else if (!skipDedupe && idempotent) {
    dedupeKey = `safe|${file}|${normalizedMethod}|${path}|${digest}`;
  }

  if (dedupeKey !== '') {
    const active = REQUEST_INFLIGHT.get(dedupeKey);
    if (active) return active;
    if (requestKeyId !== '') {
      const cached = REQUEST_COMPLETED.get(dedupeKey);
      if (cached) {
        if (Date.now() - cached.at <= RECONNECT_DEDUPE_TTL_MS) return cached.value;
        REQUEST_COMPLETED.delete(dedupeKey);
      }
    }
  }

  const task = performBridgeRequest({
    routePath: path,
    method: normalizedMethod,
    body,
    timeoutMs: normalizedTimeoutMs,
    hook,
    requestId: requestKeyId,
    signal: abortSignal,
  });

  if (dedupeKey !== '') {
    REQUEST_INFLIGHT.set(dedupeKey, task);
    const cleanup = () => {
      if (REQUEST_INFLIGHT.get(dedupeKey) === task) REQUEST_INFLIGHT.delete(dedupeKey);
    };
    task.then(cleanup, cleanup);
    if (requestKeyId !== '') {
      task.then(
        (value) => {
          REQUEST_COMPLETED.set(dedupeKey, { at: Date.now(), value });
          while (REQUEST_COMPLETED.size > RECONNECT_DEDUPE_MAX) {
            const oldest = REQUEST_COMPLETED.keys().next().value;
            if (oldest === undefined) break;
            REQUEST_COMPLETED.delete(oldest);
          }
        },
        () => {},
      );
    }
  }

  return task;
}
