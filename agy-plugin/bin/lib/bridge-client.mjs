import { readFileSync } from 'node:fs';
import http from 'node:http';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { resolveClientDomainForPath } from './capability-manifest.mjs';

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
    return {
      ok: true,
      file,
      host: host === '::1' ? '[::1]' : host,
      port: data.port,
      secret: data.secret,
      secrets: data.secrets && typeof data.secrets === 'object' ? data.secrets : null,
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

function httpRequestOnce({ host, port, path, method, headers, bodyText, timeoutMs }) {
  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    let timedOut = false;
    const reqHeaders = { ...headers, connection: 'close' };
    let bodyBuf = null;
    if (bodyText !== undefined) {
      bodyBuf = Buffer.from(bodyText, 'utf8');
      reqHeaders['content-length'] = String(bodyBuf.length);
    }

    const req = http.request(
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
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          const redirectErr = new Error(`unexpected redirect HTTP ${status}`);
          redirectErr.code = 'DSH_BRIDGE_REDIRECT';
          rejectPromise(redirectErr);
          return;
        }
        const chunks = [];
        res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on('end', () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolvePromise({
            ok: status >= 200 && status < 300,
            status,
            text: Buffer.concat(chunks).toString('utf8'),
          });
        });
        res.on('error', (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          rejectPromise(err);
        });
      },
    );

    req.setTimeout(0);

    const timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      const err = new Error(`request timed out after ${timeoutMs}ms`);
      err.name = 'TimeoutError';
      err.code = 'BRIDGE_TIMEOUT';
      req.destroy(err);
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (timedOut && err && !err.code) {
        err.name = 'TimeoutError';
        err.code = 'BRIDGE_TIMEOUT';
      }
      rejectPromise(err);
    });

    if (bodyBuf !== null) req.write(bodyBuf);
    req.end();
  });
}

export async function callBridge(path, { method = 'GET', body, timeoutMs = 15_000 } = {}) {
  const disc = readBridgeDiscovery();
  if (!disc.ok) {
    const err = new Error(disc.error);
    err.code = disc.code;
    throw err;
  }

  const url = `http://${disc.host}:${disc.port}${path}`;
  // 安全域只由「方法 + 路径」决定（同源查表），绝不从 body/用户参数读取密钥等级。
  const pathnameOnly = String(path).split('?')[0];
  const clientDomain = resolveClientDomainForPath(method, pathnameOnly);
  const scopedSecret =
    disc.secrets && typeof disc.secrets === 'object' && typeof disc.secrets[clientDomain] === 'string'
      ? disc.secrets[clientDomain]
      : '';
  const headers = {
    'x-bridge-secret': scopedSecret || disc.secret,
  };
  let bodyText;
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    bodyText = JSON.stringify(body);
  }

  let res;
  try {
    res = await httpRequestOnce({
      host: disc.host,
      port: disc.port,
      path,
      method,
      headers,
      bodyText,
      timeoutMs,
    });
  } catch (e) {
    const causeCode = e?.cause?.code;
    const isTimeout =
      e?.name === 'TimeoutError' ||
      e?.code === 'BRIDGE_TIMEOUT' ||
      causeCode === 'UND_ERR_HEADERS_TIMEOUT' ||
      causeCode === 'UND_ERR_BODY_TIMEOUT';
    const err = new Error(`DSH bridge request failed (${url}): ${e?.message || e}`);
    err.code = isTimeout ? 'BRIDGE_TIMEOUT' : 'DSH_BRIDGE_OFFLINE';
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
