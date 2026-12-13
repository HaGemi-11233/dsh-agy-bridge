import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export function resolveDiscoveryFile() {
  const fromEnv = process.env.DSH_AGY_BRIDGE_FILE;
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') {
    return resolve(fromEnv.trim());
  }
  return join(homedir(), '.dsh', 'dsh-agy-bridge.json');
}

export function readBridgeDiscovery() {
  const file = resolveDiscoveryFile();
  try {
    const raw = readFileSync(file, 'utf8');
    const data = JSON.parse(raw);
    if (!data || typeof data.port !== 'number' || !data.secret) {
      return { ok: false, code: 'INVALID_DISCOVERY', file, error: 'Bridge discovery file is malformed' };
    }
    const host = typeof data.host === 'string' && data.host ? data.host : '127.0.0.1';
    if (!['127.0.0.1','localhost','::1','[::1]'].includes(host)) {
      return {ok:false, code:'NON_LOOPBACK_DISCOVERY', error:'Bridge must be local'};
    }
    return { ok: true, file, host:host === '::1' ? '[::1]' : host, port: data.port, secret: data.secret, data };
  } catch (e) {
    return {
      ok: false,
      code: 'DSH_BRIDGE_OFFLINE',
      file,
      error: `Cannot read DSH bridge discovery file (${file}): ${e?.message || e}`,
    };
  }
}

export async function callBridge(path, { method = 'GET', body, timeoutMs = 15_000 } = {}) {
  const disc = readBridgeDiscovery();
  if (!disc.ok) {
    const err = new Error(disc.error);
    err.code = disc.code;
    throw err;
  }

  const url = `http://${disc.host}:${disc.port}${path}`;
  const headers = {
    'x-bridge-secret': disc.secret,
  };
  const init = {
    method,
    headers,
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
  };
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }

  let res;
  try {
    res = await fetch(url, init);
  } catch (e) {
    const err = new Error(`DSH bridge request failed (${url}): ${e?.message || e}`);
    err.code = e?.name === 'TimeoutError' ? 'BRIDGE_TIMEOUT' : 'DSH_BRIDGE_OFFLINE';
    throw err;
  }

  const text = await res.text();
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
