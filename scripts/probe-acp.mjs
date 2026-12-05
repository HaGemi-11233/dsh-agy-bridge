#!/usr/bin/env node
/**
 * ACP 协议实测探针（开发期手动执行，Phase 1 交付物）。
 *
 * 用法：
 *   node scripts/probe-acp.mjs [--bin <agy.exe>] [--cwd <dir>] [--timeout-sec 60]
 *                              [--out docs/acp-protocol-notes.md] [--raw build/acp-probe-raw.jsonl]
 *                              [--skip-permission]
 *
 * 做什么：拉起 `agy.exe acp --process-per-session`，依次发送
 *   initialize → session/new → session/prompt（流式）→ session/cancel → session/close
 * 并（默认）触发一次写文件权限请求，记录 `session/request_permission` 载荷与选项。
 *
 * 产出：结构化 JSON（stdout）+ 原始帧（--raw）+ 协议笔记（--out）。
 * 只读探针：唯一副作用是权限测试时在临时目录写一个 probe.txt，随后删除。
 */
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { sanitizeAgySpawnEnv } from '../dsh-plugin/lib/permission-policy.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

function parseArgs(argv) {
  const out = {
    bin: process.env.AGY_BIN || join(homedir(), 'AppData', 'Local', 'agy', 'bin', 'agy.exe'),
    cwd: REPO_ROOT,
    timeoutSec: 90,
    out: join(REPO_ROOT, 'docs', 'acp-protocol-notes.md'),
    raw: join(REPO_ROOT, 'build', 'acp-probe-raw.jsonl'),
    skipPermission: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--bin') out.bin = argv[++i];
    else if (a === '--cwd') out.cwd = resolve(argv[++i]);
    else if (a === '--timeout-sec') out.timeoutSec = Number(argv[++i]) || out.timeoutSec;
    else if (a === '--out') out.out = resolve(argv[++i]);
    else if (a === '--raw') out.raw = resolve(argv[++i]);
    else if (a === '--skip-permission') out.skipPermission = true;
    else if (a === '--help' || a === '-h') {
      console.log('usage: node scripts/probe-acp.mjs [--bin X] [--cwd D] [--timeout-sec N] [--out F] [--raw F] [--skip-permission]');
      process.exit(0);
    }
  }
  return out;
}

const opts = parseArgs(process.argv.slice(2));
const startedAt = Date.now();
const frames = [];
const notes = { startedAt: new Date().toISOString(), bin: opts.bin, cwd: opts.cwd, steps: {} };

function logFrame(dir, obj) {
  frames.push({ t: Date.now() - startedAt, dir, ...obj });
}

class AcpProbe {
  constructor(bin, cwd) {
    this.bin = bin;
    this.cwd = cwd;
    this.nextId = 1;
    this.pending = new Map();
    this.notifications = [];
    this.requests = [];
    this.closed = false;
    this.exitInfo = null;
    this.stderr = [];
    this.rawFrames = [];
  }

  start() {
    this.child = spawn(this.bin, ['acp', '--process-per-session', '--add-dir', this.cwd], {
      cwd: this.cwd,
      env: sanitizeAgySpawnEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child.stderr.on('data', (d) => {
      const s = String(d);
      this.stderr.push(s);
      if (this.stderr.length > 50) this.stderr.shift();
    });
    this.child.on('exit', (code, signal) => {
      this.exitInfo = { code, signal };
      this.closed = true;
      for (const [, p] of this.pending) p.reject(new Error(`agy acp exited (code=${code} signal=${signal})`));
      this.pending.clear();
    });
    this.child.on('error', (err) => {
      this.exitInfo = { error: err.message };
      this.closed = true;
    });
    const rl = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    rl.on('line', (line) => this.onLine(line));
  }

  onLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      this.rawFrames.push({ kind: 'non-json', line: trimmed.slice(0, 500) });
      return;
    }
    this.rawFrames.push(msg);
    logFrame('in', msg);
    if (msg.id !== undefined && msg.method) {
      this.requests.push(msg);
      this.onAgentRequest(msg);
      return;
    }
    if (msg.id !== undefined) {
      const p = this.pending.get(msg.id);
      if (p) {
        this.pending.delete(msg.id);
        if (msg.error) p.reject(Object.assign(new Error(msg.error.message || 'rpc error'), { rpc: msg.error }));
        else p.resolve(msg.result);
      }
      return;
    }
    if (msg.method) this.notifications.push(msg);
  }

  async onAgentRequest(msg) {
    // 默认：所有 agent→client 请求都回 permission/cancel 的兜底响应，避免挂死。
    let result;
    if (msg.method === 'session/request_permission') {
      const options = msg.params?.options || [];
      const allow =
        options.find((o) => /allow|approve|yes|always/i.test(`${o.optionId} ${o.name} ${o.kind}`)) || options[0];
      result = allow
        ? { outcome: { outcome: 'selected', optionId: allow.optionId } }
        : { outcome: { outcome: 'cancelled' } };
      notes.steps.permission = { method: msg.method, params: msg.params, responded: result };
    } else if (msg.method === 'session/update') {
      result = {};
    } else if (msg.method === 'fs/read_text_file' || msg.method === 'fs/write_text_file') {
      result = { content: '' };
    } else {
      result = {};
      notes.steps.unknownAgentRequest = { method: msg.method, params: msg.params };
    }
    this.send({ jsonrpc: '2.0', id: msg.id, result });
  }

  send(obj) {
    logFrame('out', obj);
    this.child.stdin.write(`${JSON.stringify(obj)}\n`);
  }

  request(method, params, timeoutMs = opts.timeoutSec * 1000) {
    const id = this.nextId++;
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectPromise(new Error(`timeout waiting ${method} (id=${id})`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolvePromise(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          rejectPromise(e);
        },
      });
      this.send({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method, params) {
    this.send({ jsonrpc: '2.0', method, params });
  }

  async waitNotification(predicate, timeoutMs = opts.timeoutSec * 1000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const hit = this.notifications.find(predicate);
      if (hit) return hit;
      if (this.closed) throw new Error('agy acp closed while waiting notification');
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('timeout waiting notification');
  }

  async close() {
    try {
      this.child.stdin.end();
    } catch {
      /* ignore */
    }
    await new Promise((r) => setTimeout(r, 300));
    if (!this.closed) {
      try {
        this.child.kill();
      } catch {
        /* ignore */
      }
    }
  }
}

function summarizeUpdates(notifications) {
  const kinds = new Map();
  const samples = [];
  for (const n of notifications) {
    const u = n.params?.update || n.params || {};
    const kind = u.sessionUpdate || u.type || u.kind || 'unknown';
    kinds.set(kind, (kinds.get(kind) || 0) + 1);
    if (samples.length < 12) samples.push(n);
  }
  return { kinds: Object.fromEntries(kinds), samples };
}

async function main() {
  if (!existsSync(opts.bin)) throw new Error(`agy bin not found: ${opts.bin}`);
  const probe = new AcpProbe(opts.bin, opts.cwd);
  probe.start();

  // 1) initialize
  const init = await probe.request('initialize', {
    protocolVersion: 1,
    clientCapabilities: {
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
    },
  });
  notes.steps.initialize = init;

  // 2) session/new
  const session = await probe.request('session/new', {
    cwd: opts.cwd,
    mcpServers: [],
  });
  const sessionId = session?.sessionId || session?.session_id;
  notes.steps.sessionNew = session;
  if (!sessionId) throw new Error('session/new returned no sessionId');

  // 3) session/prompt (simple)
  const promptRes = await probe.request('session/prompt', {
    sessionId,
    prompt: [{ type: 'text', text: 'Reply with exactly: PROBE_OK' }],
  });
  const updates1 = probe.notifications.filter((n) => n.method === 'session/update');
  notes.steps.promptSimple = { result: promptRes, updateCount: updates1.length };

  // 4) permission probe（写文件，触发 request_permission）
  if (!opts.skipPermission) {
    const tmp = mkdtempSync(join(tmpdir(), 'acp-probe-'));
    const target = join(tmp, 'probe.txt');
    try {
      const permPrompt = await probe.request('session/prompt', {
        sessionId,
        prompt: [
          {
            type: 'text',
            text: `Create a file at ${target} containing exactly the text OK. Use your file writing tool, then reply DONE.`,
          },
        ],
      });
      notes.steps.promptPermission = { result: permPrompt, target, created: existsSync(target) };
    } catch (err) {
      notes.steps.promptPermission = { error: err.message };
    } finally {
      try {
        rmSync(tmp, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }

  // 5) cancel：先发一个长任务，再立刻取消（实测 session/cancel 是 notification，无响应）
  try {
    const longPrompt = probe.request('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: 'Count slowly from 1 to 1000, one number per line.' }],
    });
    await new Promise((r) => setTimeout(r, 800));
    probe.notify('session/cancel', { sessionId });
    notes.steps.cancel = {
      sentAs: 'notification',
      promptSettled: await Promise.race([
        longPrompt.then((v) => ({ ok: true, v })).catch((e) => ({ ok: false, error: e.message })),
        new Promise((r) => setTimeout(() => r({ pending: true }), 15000)),
      ]),
    };
  } catch (err) {
    notes.steps.cancel = { error: err.message };
  }

  // 6) session/close（确认方法名）
  try {
    notes.steps.sessionClose = await probe.request('session/close', { sessionId }, 10_000);
  } catch (err) {
    notes.steps.sessionClose = { error: err.message, note: 'session/close may be unsupported in this build' };
  }

  notes.steps.updates = summarizeUpdates(probe.notifications);
  notes.steps.agentRequests = probe.requests.map((r) => ({ method: r.method, params: r.params }));
  notes.steps.stderrTail = probe.stderr.join('').slice(-2000);
  notes.steps.exit = probe.exitInfo;

  await probe.close();

  // 写原始帧与笔记
  mkdirSync(dirname(opts.raw), { recursive: true });
  writeFileSync(opts.raw, frames.map((f) => JSON.stringify(f)).join('\n') + '\n', 'utf8');
  mkdirSync(dirname(opts.out), { recursive: true });
  writeFileSync(opts.out, renderNotes(notes), 'utf8');

  console.log(JSON.stringify({ ok: true, out: opts.out, raw: opts.raw, summary: {
    protocolVersion: init?.protocolVersion,
    sessionId,
    updates: notes.steps.updates.kinds,
    permissionRequested: Boolean(notes.steps.permission),
    cancel: notes.steps.cancel,
  } }, null, 2));
}

function renderNotes(n) {
  const s = n.steps;
  return `# ACP 协议实测笔记（自动生成）

- 生成时间：${n.startedAt}
- 二进制：\`${n.bin}\`
- cwd：\`${n.cwd}\`

## initialize

\`\`\`json
${JSON.stringify(s.initialize, null, 2)}
\`\`\`

## session/new

\`\`\`json
${JSON.stringify(s.sessionNew, null, 2)}
\`\`\`

## session/prompt（普通）

\`\`\`json
${JSON.stringify(s.promptSimple, null, 2)}
\`\`\`

## session/update 事件种类与样本

\`\`\`json
${JSON.stringify(s.updates, null, 2)}
\`\`\`

## 权限回调 session/request_permission

\`\`\`json
${JSON.stringify(s.permission || null, null, 2)}
\`\`\`

## 写文件权限任务结果

\`\`\`json
${JSON.stringify(s.promptPermission || null, null, 2)}
\`\`\`

## session/cancel

\`\`\`json
${JSON.stringify(s.cancel, null, 2)}
\`\`\`

## session/close

\`\`\`json
${JSON.stringify(s.sessionClose, null, 2)}
\`\`\`

## agent → client 请求清单

\`\`\`json
${JSON.stringify(s.agentRequests, null, 2)}
\`\`\`

## stderr 尾部

\`\`\`text
${s.stderrTail || '(empty)'}
\`\`\`

## 进程退出

\`\`\`json
${JSON.stringify(s.exit, null, 2)}
\`\`\`
`;
}

main().catch((err) => {
  console.error(`probe failed: ${err.stack || err.message}`);
  process.exit(1);
});
