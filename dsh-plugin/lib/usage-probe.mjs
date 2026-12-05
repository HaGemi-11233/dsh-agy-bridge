/**
 * AGY 配额探测与缓存（Phase 1）。
 *
 * 实测 `agy -p /usage --output-format text`（agy 1.5.21）输出为 TSV：
 *   Gemini Models\tWeekly Limit Remaining\t76%\t2026-12-08T09:57:51Z
 *   Gemini Models\tFive Hour Limit Remaining\t96%\t2026-12-02T07:55:38Z
 *   Claude and GPT models\tWeekly Limit Remaining\t0%\t2026-12-03T11:11:18Z
 *   Claude and GPT models\tFive Hour Limit Remaining\tdisabled\t
 *
 * 设计约束：
 * - 纯 Node 内置模块；探测失败绝不抛异常（返回 { ok:false, error }）。
 * - 异步 execFile + 超时强杀，避免阻塞 DSH 主事件循环。
 * - TTL 缓存 + 并发合并 + 失败短退避（15s），避免反复拉起失败进程。
 */
import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { sanitizeAgySpawnEnv } from './permission-policy.mjs';

export const DEFAULT_USAGE_TTL_MS = 60_000;
/** Five-hour 剩余配额低于该百分比时触发降档。 */
export const DEFAULT_FIVE_HOUR_QUOTA_THRESHOLD = 35;
/** Weekly（7d）剩余配额低于该百分比时触发降档。 */
export const DEFAULT_WEEKLY_QUOTA_THRESHOLD = 20;
/** 兼容旧调用点：原单一“最低剩余”阈值，等价于 weekly 阈值。 */
export const DEFAULT_LOW_QUOTA_THRESHOLD = DEFAULT_WEEKLY_QUOTA_THRESHOLD;
export const DEFAULT_USAGE_PROBE_TIMEOUT_MS = 15_000;
export const FAIL_BACKOFF_MS = 15_000;

const cache = new Map(); // key -> { at, snapshot, errorUntil }
const inflight = new Map(); // key -> Promise<snapshot>

export function defaultAgyBin() {
  if (process.platform === 'win32') {
    return join(homedir(), 'AppData', 'Local', 'agy', 'bin', 'agy.exe');
  }
  return join(homedir(), '.local', 'bin', 'agy');
}

function cacheKey(bin) {
  return String(bin || defaultAgyBin());
}

function familyKey(label) {
  const s = String(label || '').trim().toLowerCase();
  if (/gemini/.test(s)) return 'gemini';
  if (/claude|gpt/.test(s)) return 'claude';
  if (/argon/.test(s)) return 'argon';
  return s.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'other';
}

function parsePct(value) {
  const s = String(value || '').trim();
  if (!s || /^disabled$/i.test(s)) return null;
  const m = /^(\d+(?:\.\d+)?)\s*%$/.exec(s);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : null;
}

function parseBucket(metric) {
  const m = String(metric || '').toLowerCase();
  if (/five\s*hour|5\s*hour|5h/.test(m)) return 'fiveHour';
  if (/weekly|7\s*day|7d/.test(m)) return 'weekly';
  if (/argon/.test(m)) return 'argon';
  return null;
}

/**
 * 纯函数：解析 `agy -p /usage` 文本。
 * @returns {{
 *   ok: boolean,
 *   buckets: { fiveHour?: object, weekly?: object, argon?: object },
 *   families: Record<string, { fiveHour?: object, weekly?: object }>,
 *   lowestRemainingPct: number|null,
 *   rawSummary: string,
 *   error?: string,
 * }}
 */
export function parseAgyUsageOutput(rawText) {
  const raw = String(rawText ?? '');
  const families = {};
  const buckets = {};
  let numericCount = 0;

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const fields = trimmed.split('\t').map((f) => f.trim());
    if (fields.length < 3) continue;

    const family = familyKey(fields[0]);
    const bucketName = parseBucket(fields[1]);
    if (!bucketName) continue;

    const pct = parsePct(fields[2]);
    const resetText = fields[3] || '';
    const entry = {
      remainingPct: pct,
      resetText,
      ...(pct === null ? { disabled: true } : {}),
    };

    if (!families[family]) families[family] = {};
    families[family][bucketName] = entry;
    if (pct !== null) numericCount += 1;

    // 顶层桶优先取 Gemini（路由目标族），没有 Gemini 时取首个出现的族。
    if (!buckets[bucketName] || family === 'gemini') {
      buckets[bucketName] = entry;
    }
  }

  const gemini = families.gemini;
  const candidate = [];
  const pool = gemini ? [gemini] : Object.values(families);
  for (const fam of pool) {
    for (const bucket of Object.values(fam)) {
      if (bucket && typeof bucket.remainingPct === 'number') candidate.push(bucket.remainingPct);
    }
  }
  const lowestRemainingPct = candidate.length ? Math.min(...candidate) : null;

  if (!numericCount) {
    return {
      ok: false,
      buckets,
      families,
      lowestRemainingPct: null,
      rawSummary: raw.trim().slice(0, 500),
      error: raw.trim() ? 'no quota buckets recognized' : 'empty usage output',
    };
  }

  return {
    ok: true,
    buckets,
    families,
    lowestRemainingPct,
    rawSummary: raw.trim().slice(0, 500),
  };
}

/**
 * 带 TTL 缓存与并发合并的异步探测；失败静默（返回 ok:false），绝不抛异常。
 */
export function probeAgyUsage(customBin, options = {}) {
  const bin = customBin || defaultAgyBin();
  const key = cacheKey(bin);
  const ttlMs = Number.isFinite(Number(options.ttlMs)) ? Number(options.ttlMs) : DEFAULT_USAGE_TTL_MS;
  const timeoutMs = Number.isFinite(Number(options.timeoutMs))
    ? Number(options.timeoutMs)
    : DEFAULT_USAGE_PROBE_TIMEOUT_MS;
  const force = options.force === true;
  const now = Date.now();

  const cached = cache.get(key);
  if (!force && cached) {
    if (cached.errorUntil && cached.errorUntil > now) {
      return Promise.resolve(cached.snapshot);
    }
    if (cached.snapshot && now - cached.at < ttlMs) {
      return Promise.resolve(cached.snapshot);
    }
  }

  const running = inflight.get(key);
  if (running && !force) return running;

  const task = new Promise((resolvePromise) => {
    const runner = typeof options.runner === 'function' ? options.runner : execFile;
    runner(
      bin,
      ['-p', '/usage', '--output-format', 'text'],
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024, encoding: 'utf8', env: sanitizeAgySpawnEnv() },
      (err, stdout, stderr) => {
        inflight.delete(key);
        if (err) {
          const snapshot = {
            ok: false,
            buckets: {},
            families: {},
            lowestRemainingPct: null,
            rawSummary: String(stderr || '').trim().slice(0, 300),
            error: err.killed ? 'usage probe timed out' : String(err.message || err),
            probedAt: new Date().toISOString(),
          };
          cache.set(key, { at: Date.now(), snapshot, errorUntil: Date.now() + FAIL_BACKOFF_MS });
          resolvePromise(snapshot);
          return;
        }
        const snapshot = { ...parseAgyUsageOutput(stdout), probedAt: new Date().toISOString() };
        cache.set(key, { at: Date.now(), snapshot, errorUntil: 0 });
        resolvePromise(snapshot);
      },
    );
  });

  inflight.set(key, task);
  return task;
}

/** 同步读取最近一次缓存快照（热路径零延迟，不阻塞）。 */
export function getCachedAgyUsage(customBin) {
  const key = cacheKey(customBin);
  const cached = cache.get(key);
  if (cached?.snapshot) return cached.snapshot;
  return { ok: false, buckets: {}, families: {}, lowestRemainingPct: null, rawSummary: '', error: 'no cached usage yet' };
}

/** 测试辅助：清空缓存与并发表。 */
export function clearUsageCache() {
  cache.clear();
  inflight.clear();
}
