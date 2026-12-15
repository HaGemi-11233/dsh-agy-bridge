import { execFileSync } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_PORT = 47821;

export function resolveDiscoveryFile(config = {}) {
  const fromEnv = process.env.DSH_AGY_BRIDGE_FILE;
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') {
    return resolve(fromEnv.trim());
  }
  if (typeof config.discoveryFile === 'string' && config.discoveryFile.trim() !== '') {
    return resolve(config.discoveryFile.trim());
  }
  return join(homedir(), '.dsh', 'dsh-agy-bridge.json');
}

export function generateSecret() {
  return randomBytes(32).toString('hex');
}

/** 生成 master + read/exec 三个独立域密钥（旧 `secret` 继续作为 master 兼容）。 */
export function generateScopedSecrets() {
  return {
    secret: generateSecret(),
    readSecret: generateSecret(),
    execSecret: generateSecret(),
  };
}

/**
 * 按安全域校验密钥：
 * - master `secret`：完全兼容旧客户端，grantedDomain='master'；
 * - `execSecret`：覆盖 exec 与 read，grantedDomain='exec'；
 * - `readSecret`：仅 read 域放行，访问更高域返回 403 FORBIDDEN_CAPABILITY_DOMAIN；
 * - 其余：401 UNAUTHORIZED。
 */
export function verifyDomainSecret(secrets, requiredDomain, provided) {
  const source =
    typeof secrets === 'string'
      ? { secret: secrets }
      : secrets && typeof secrets === 'object'
        ? secrets
        : {};
  const required =
    typeof requiredDomain === 'string' && requiredDomain.trim()
      ? requiredDomain.trim()
      : 'exec';
  if (verifySecret(source.secret, provided)) {
    return { ok: true, grantedDomain: 'master' };
  }
  if (verifySecret(source.execSecret, provided)) {
    return { ok: true, grantedDomain: 'exec' };
  }
  if (verifySecret(source.readSecret, provided)) {
    if (required === 'read') {
      return { ok: true, grantedDomain: 'read' };
    }
    return {
      ok: false,
      status: 403,
      code: 'FORBIDDEN_CAPABILITY_DOMAIN',
      grantedDomain: 'read',
      requiredDomain: required,
    };
  }
  return {
    ok: false,
    status: 401,
    code: 'UNAUTHORIZED',
    grantedDomain: null,
    requiredDomain: required,
  };
}

export function extractSecretFromHeaders(headers = {}) {
  const direct = headers['x-bridge-secret'];
  if (typeof direct === 'string' && direct.trim() !== '') {
    return direct.trim();
  }
  const auth = headers['authorization'];
  if (typeof auth === 'string') {
    const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (match && match[1]) return match[1].trim();
  }
  return '';
}

export function verifySecret(expected, provided) {
  if (typeof expected !== 'string' || expected === '' || typeof provided !== 'string' || provided === '') {
    return false;
  }
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(provided, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function isLoopbackAddress(host) {
  if (typeof host !== 'string') return false;
  const h = host.trim().toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
}

export function isLoopbackHostHeader(hostHeader) {
  if (typeof hostHeader !== 'string' || hostHeader.trim() === '') return false;
  const raw = hostHeader.trim().toLowerCase();
  if (raw.startsWith('[')) {
    return raw.startsWith('[::1]');
  }
  const hostname = raw.split(':')[0];
  return hostname === '127.0.0.1' || hostname === 'localhost';
}

export function isAllowedOrigin(originHeader) {
  if (originHeader === undefined || originHeader === null || originHeader === '') {
    return true;
  }
  try {
    const url = new URL(String(originHeader));
    return isLoopbackAddress(url.hostname);
  } catch {
    return false;
  }
}

export function hardenFileAclWindows(filePath) {
  if (process.platform !== 'win32') return false;
  if (typeof filePath !== 'string' || filePath.trim() === '') return false;
  try {
    const principal = process.env.USERDOMAIN
      ? `${process.env.USERDOMAIN}\\${process.env.USERNAME}`
      : userInfo().username;
    execFileSync('icacls', [filePath, '/inheritance:r', '/grant:r', `${principal}:(F)`], {
      windowsHide: true,
      stdio: 'ignore',
      timeout: 3000,
    });
    return true;
  } catch {
    /* ACL tightening is best-effort and must never block startup */
    return false;
  }
}

export function writeDiscoveryAtomic(filePath, data) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const payload = JSON.stringify(data, null, 2) + '\n';
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
  try {
    renameSync(tmpPath, filePath);
  } catch {
    try {
      unlinkSync(tmpPath);
    } catch {
      /* ignore */
    }
    writeFileSync(filePath, payload, { encoding: 'utf8', mode: 0o600 });
  }
  hardenFileAclWindows(filePath);
}

export function readDiscovery(filePath) {
  try {
    const raw = readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function cleanupDiscoveryIfOwned(filePath, pid, instanceId) {
  const current = readDiscovery(filePath);
  if (!current) return false;
  if (current.pid === pid && current.instanceId === instanceId) {
    try {
      unlinkSync(filePath);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}
