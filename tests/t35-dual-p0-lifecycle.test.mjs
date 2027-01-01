/**
 * t35 — 双端桥 P0-B / P0-C / P0-D / P0-F 端到端生命周期门禁（B6-dual-e2e-lifecycle）。
 *
 * 门禁覆盖：
 *   1. P0-B/C `POST /bridge/quote`：入参校验（`SESSION_ID_REQUIRED` /
 *      `UNKNOWN_PROVIDER`）、真实临时 AGY transcript 与 DSH 会话文件的
 *      `dialogue` 切片（`fromTurn/toTurn`）与 `evidence` 窗口（`turn`）、
 *      同 ID 双宿主 `AMBIGUOUS_SESSION_ID` + `candidates` 与显式 provider 消歧、
 *      工作区越界 `WORKSPACE_SCOPE_DENIED`。
 *   2. P0-D `POST /bridge/wait-turn` 与 `/bridge/wait-batch`：legacy 字段
 *      （`status` / `running` / `timedOut`）与统一字段（`waitStatus` /
 *      `taskStatus` / `requestedWaitMs` / `effectiveWaitMs` / `clamped` /
 *      `clampReason` / `isNormalTimeout`）并存；超额等待被 clamp 并如实透出；
 *      AGY 调用方上限 240s：210s 不夹紧、300s 才夹紧到 240s。
 *   3. P0-F `agy_run({async:true})` 生命周期：立即回 `jobId` + `taskStatus`、
 *      `requestId` 幂等复用、`agy_wait` 短超时（`timeout` + `running`，**不取消**）、
 *      `agy_status` 运行中/终态详情、`agy_cancel` 取消与重复取消幂等、
 *      正常任务进入 `completed` 并落 result、重启对账把遗留运行态标记 `orphaned`。
 *   4. 双端零 Codex 依赖守卫。
 *
 * 纪律：**不 spawn 任何真实子进程**（本文件不 import `node:child_process`）；
 *       桥在进程内 `startBridgeServer` 起来，只经 `fetch` 访问；AGY 的「后台回合」
 *       由注入的 `runAgy` 桩用可控 Promise 模拟；每个用例在 `fs.mkdtempSync` 的
 *       独立目录里跑，`after` 统一收口（关服务 + 删目录 + 复原 env）。
 */

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { BridgeStore } from '../dsh-plugin/lib/bridge-store.mjs';
import { startBridgeServer } from '../dsh-plugin/lib/bridge-server.mjs';
import { registerDshBridgeTools } from '../dsh-plugin/lib/dsh-tools.mjs';
import { createJobRuntime } from '../dsh-plugin/lib/job-runtime.mjs';
import {
  ACTIVE_TASK_STATUSES,
  CALLER_WAIT_CAPS,
  TASK_STATUSES,
  WAIT_STATUSES,
  computeEffectiveWaitBudget,
} from '../dsh-plugin/lib/wait-contract.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LIB = path.join(ROOT, 'dsh-plugin', 'lib');

/** 与 `/bridge/wait-turn`、`/bridge/wait-batch` 的 300s 单路上限保持一致。
 *  注意这是**端点显式上限**，与 `CALLER_WAIT_CAPS.agy.capMs`（240s 调用方上限）
 *  是两层：显式上限优先，两者的边界分别由下面第 6.5 节与 t33 守住。 */
const WAIT_TURN_MAX_MS = 300_000;
/** wait-contract 的最小等待地板（`min_wait_floor` 会把更小的预算抬到这里）。 */
const MIN_WAIT_MS = 1_000;

/* ------------------------------------------------------------------ *
 * 沙箱与公共工具
 * ------------------------------------------------------------------ */

/** @type {string[]} */
const sandboxes = [];
/** @type {{ close: () => Promise<void> }[]} */
const servers = [];
/** 本文件创建的 JobRuntime：`after` 里统一 shutdown，避免残留定时器把进程吊住。 */
/** @type {{ shutdownAll: () => any }[]} */
const runtimes = [];

function tempSandbox(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `t35-${label}-`));
  sandboxes.push(dir);
  return dir;
}

after(async () => {
  for (const runtime of runtimes.reverse()) {
    try {
      runtime.shutdownAll();
    } catch {
      /* 已收口 */
    }
  }
  runtimes.length = 0;
  for (const server of servers.reverse()) {
    try {
      server.server?.closeAllConnections?.();
      await server.close();
    } catch {
      /* 已关闭的桥不算失败 */
    }
  }
  servers.length = 0;
  for (const dir of sandboxes) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  sandboxes.length = 0;
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 有界轮询：等某个瞬时状态收敛（例如 Job 从 queued 走到 running）。 */
async function waitUntil(predicate, { timeoutMs = 4_000, stepMs = 20 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() >= deadline) return null;
    await sleep(stepMs);
  }
}

function jsonl(rows) {
  return `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`;
}

/** 在临时 env 根下运行一段异步逻辑；结束后**无条件**复原三个桥根。 */
async function withQuoteEnv(roots, fn) {
  const keys = ['DSH_BRIDGE_AGY_HOME', 'DSH_BRIDGE_DSH_HOME', 'DSH_BRIDGE_ARCHIVE_DIR'];
  const previous = keys.map((key) => process.env[key]);
  process.env.DSH_BRIDGE_AGY_HOME = roots.agyHome;
  process.env.DSH_BRIDGE_DSH_HOME = roots.dshHome;
  process.env.DSH_BRIDGE_ARCHIVE_DIR = roots.archiveRoot;
  try {
    return await fn();
  } finally {
    keys.forEach((key, index) => {
      const value = previous[index];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    });
  }
}

/* ------------------------------------------------------------------ *
 * 夹具：AGY transcript 与 DSH 会话文件
 * ------------------------------------------------------------------ */

const AGY_SESSION_ID = 'e2e-agy-alpha';
const DSH_SESSION_ID = 'e2e-dsh-beta';
const SHARED_SESSION_ID = 'e2e-shared-id';
const AGY_WORKSPACE = 'E:/repo/agy-alpha';
const DSH_WORKSPACE = 'E:/repo/dsh-beta';
const AGY_TITLE = 'AGY 登录重构';

/** 四轮人机对话，同时混入宿主噪声（thinking / tool_calls / SYSTEM_MESSAGE）。 */
const AGY_BODIES = ['重构登录模块', '先看现有鉴权入口。', '完成：新增 session.js。', '补测试'];

function agyTranscriptText() {
  return jsonl([
    {
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      content: `<USER_REQUEST>${AGY_BODIES[0]}</USER_REQUEST>\n<ADDITIONAL_METADATA>{"cwd":"${AGY_WORKSPACE}"}</ADDITIONAL_METADATA>`,
    },
    { step_index: 1, source: 'SYSTEM_MESSAGE', type: 'SYSTEM_MESSAGE', cwd: AGY_WORKSPACE, content: '你是 AGY 系统提示，不应导出' },
    {
      step_index: 2,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      thinking: '内部思考不应导出',
      content: AGY_BODIES[1],
    },
    { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', content: '', tool_calls: [{ name: 'read_file' }] },
    { step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', content: AGY_BODIES[2] },
    { step_index: 5, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: `<USER_REQUEST>${AGY_BODIES[3]}</USER_REQUEST>` },
  ]);
}

/** DSH 侧：`<sessionsRoot>/<id>.jsonl`，user 记录自带 cwd 供工作区探测。 */
function dshRecords() {
  return [
    { role: 'user', content: 'DSH 会话问题：为什么登录会重定向两次？', cwd: DSH_WORKSPACE },
    { role: 'assistant', content: 'DSH 会话回答：因为中间件重复调用。' },
  ];
}

/**
 * 建立一套桥根目录：AGY brain（`<agyHome>/antigravity/brain`）、
 * DSH sessions（`<dshHome>/sessions`）、归档根（`DSH_BRIDGE_ARCHIVE_DIR`）。
 */
function makeQuoteRoots(label) {
  const base = tempSandbox(label);
  const roots = {
    base,
    agyHome: path.join(base, 'agy-home'),
    dshHome: path.join(base, 'dsh-home'),
    archiveRoot: path.join(base, 'archive'),
  };
  roots.agyBrainRoot = path.join(roots.agyHome, 'antigravity', 'brain');
  roots.dshSessionsRoot = path.join(roots.dshHome, 'sessions');
  fs.mkdirSync(roots.agyBrainRoot, { recursive: true });
  fs.mkdirSync(roots.dshSessionsRoot, { recursive: true });
  fs.mkdirSync(roots.archiveRoot, { recursive: true });
  return roots;
}

function writeAgyTranscript(roots, sessionId, text = agyTranscriptText()) {
  const dir = path.join(roots.agyBrainRoot, sessionId, '.system_generated', 'logs');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'transcript_full.jsonl');
  fs.writeFileSync(file, text, 'utf8');
  return file;
}

function writeDshSession(roots, sessionId, records = dshRecords()) {
  fs.mkdirSync(roots.dshSessionsRoot, { recursive: true });
  const file = path.join(roots.dshSessionsRoot, `${sessionId}.jsonl`);
  fs.writeFileSync(file, jsonl(records), 'utf8');
  return file;
}

/* ------------------------------------------------------------------ *
 * 桥：进程内启动 + HTTP 访问
 * ------------------------------------------------------------------ */

/** 一条 assistant 事件（`summarizeSessionEvents` 认识的形状）。 */
function assistantEvent(seq, text) {
  return {
    seq,
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text }] } },
    time: 0,
  };
}

/**
 * 极简 mock 宿主：会话的 running 与事件流完全由用例给定。
 * `readSession` 不推进任何状态，因此「仍在跑且没有增量」是稳定可观测的。
 */
function makeDshHost(specs = {}) {
  const sessions = new Map();
  for (const [sessionId, spec] of Object.entries(specs)) {
    sessions.set(sessionId, {
      running: spec.running === true,
      events: Array.isArray(spec.events) ? spec.events.map((event) => ({ ...event })) : [],
    });
  }
  const sessionController = {
    async list() {
      return {
        items: [...sessions.entries()].map(([sessionId, spec]) => ({
          sessionId,
          running: spec.running === true,
          origin: 'user',
        })),
      };
    },
    async prompt() {
      return { ok: true };
    },
  };
  const sessionQuery = {
    async readSession(sessionId) {
      const spec = sessions.get(sessionId);
      return { events: spec ? spec.events : [] };
    },
  };
  return { ctx: { sessionController, sessionQuery }, sessions };
}

/** 起一个隔离的桥：独立 discoveryFile / runsDir / jobsRoot。 */
async function startHarness({ ctx, label = 'bridge', config = {} } = {}) {
  const dir = tempSandbox(label);
  const store = new BridgeStore();
  const server = await startBridgeServer(ctx, store, {
    host: '127.0.0.1',
    port: 0,
    discoveryFile: path.join(dir, 'bridge.json'),
    runsDir: path.join(dir, 'runs'),
    jobsRoot: path.join(dir, 'jobs'),
    allowedWorkspaces: [AGY_WORKSPACE, DSH_WORKSPACE],
    // 毫秒级单测口径：轮询与 stall 探针全部压到 10ms 量级。
    waitPollMs: 10,
    stallSeqPollMs: 10,
    minStallTimeoutMs: 20,
    ...config,
  });
  servers.push(server);

  const base = `http://127.0.0.1:${server.port}`;
  const headers = { 'x-bridge-secret': server.secret, 'content-type': 'application/json' };
  const post = async (route, body) => {
    const response = await fetch(`${base}${route}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body ?? {}),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await response.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: response.status, json, text };
  };
  return { dir, store, server, base, headers, post };
}

/* ------------------------------------------------------------------ *
 * 1. P0-B/C：/bridge/quote 入参校验
 * ------------------------------------------------------------------ */

test('quote: 缺参 400 SESSION_ID_REQUIRED；provider 非 dsh/agy/auto 400 UNKNOWN_PROVIDER', async () => {
  const h = await startHarness({ ctx: {}, label: 'quote-args' });

  const missing = await h.post('/bridge/quote', {});
  assert.equal(missing.status, 400, missing.text);
  assert.equal(missing.json.ok, false);
  assert.equal(missing.json.code, 'SESSION_ID_REQUIRED');

  const blank = await h.post('/bridge/quote', { sessionId: '   ', view: 'dialogue' });
  assert.equal(blank.status, 400);
  assert.equal(blank.json.code, 'SESSION_ID_REQUIRED');

  // codex 端已经从双端桥移除：显式点名它必须是 400，而不是「找不到会话」404。
  const codex = await h.post('/bridge/quote', { sessionId: AGY_SESSION_ID, provider: 'codex' });
  assert.equal(codex.status, 400, codex.text);
  assert.equal(codex.json.ok, false);
  assert.equal(codex.json.code, 'UNKNOWN_PROVIDER');
  assert.equal(codex.json.provider, 'codex');

  const caseFolded = await h.post('/bridge/quote', { sessionId: AGY_SESSION_ID, provider: 'CoDeX' });
  assert.equal(caseFolded.status, 400, 'provider 大小写不敏感');
  assert.equal(caseFolded.json.code, 'UNKNOWN_PROVIDER');

  // 鉴权仍在最前面：无 secret 一律 401，不落任何解析分支。
  const anonymous = await fetch(`${h.base}/bridge/quote`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: AGY_SESSION_ID }),
  });
  assert.equal(anonymous.status, 401);
});

/* ------------------------------------------------------------------ *
 * 2. P0-B/C：AGY dialogue 切片
 * ------------------------------------------------------------------ */

test('quote: AGY transcript 的 dialogue 视图按 fromTurn/toTurn 切片并透出区间', async () => {
  const roots = makeQuoteRoots('quote-agy-dialogue');
  writeAgyTranscript(roots, AGY_SESSION_ID);
  const h = await startHarness({ ctx: {}, label: 'quote-agy' });

  await withQuoteEnv(roots, async () => {
    const sliced = await h.post('/bridge/quote', {
      sessionId: AGY_SESSION_ID,
      provider: 'auto',
      view: 'dialogue',
      fromTurn: 2,
      toTurn: 3,
    });
    assert.equal(sliced.status, 200, sliced.text);
    assert.equal(sliced.json.ok, true);
    assert.equal(sliced.json.provider, 'agy');
    assert.equal(sliced.json.sessionId, AGY_SESSION_ID);
    assert.equal(sliced.json.view, 'dialogue');
    assert.equal(sliced.json.totalTurns, 4);
    assert.deepEqual(sliced.json.returnedRange, { fromTurn: 2, toTurn: 3 });
    assert.equal(sliced.json.turns.length, 2);
    assert.match(sliced.json.text, /## AGY · 2\n先看现有鉴权入口。/);
    assert.match(sliced.json.text, /## AGY · 3\n完成：新增 session\.js。/);
    // 区间外的一轮不得出现在切片里。
    assert.doesNotMatch(sliced.json.text, /补测试/);
    // 宿主噪声永不出现在人机对话里。
    for (const noise of ['内部思考', 'read_file', 'SYSTEM_MESSAGE', 'PLANNER_RESPONSE']) {
      assert.ok(!sliced.json.text.includes(noise), `dialogue 不应包含 ${noise}`);
    }
    assert.equal(fs.existsSync(sliced.json.dialoguePath), true, 'dialogue.md 必须落盘');

    // 同一会话第二次调用复用归档（缓存命中），切片内容一致。
    const again = await h.post('/bridge/quote', {
      sessionId: AGY_SESSION_ID,
      provider: 'agy',
      view: 'dialogue',
      fromTurn: 2,
      toTurn: 3,
    });
    assert.equal(again.status, 200, again.text);
    assert.equal(again.json.reused, true);
    assert.equal(again.json.text, sliced.json.text);

    // 整段视图：不传区间即全量四轮。
    const whole = await h.post('/bridge/quote', { sessionId: AGY_SESSION_ID, provider: 'auto' });
    assert.equal(whole.status, 200, whole.text);
    assert.deepEqual(whole.json.returnedRange, { fromTurn: 1, toTurn: 4 });
    assert.equal(whole.json.turns.length, 4);
  });
});

/* ------------------------------------------------------------------ *
 * 2b. P1：截断精确续读 nextLine / nextTurn（经 HTTP 原样透传）
 * ------------------------------------------------------------------ */

/** 11 轮长会话（正文 ~14KB）：默认 12_000 预算必然截断，用来验证续读坐标。 */
function longAgyTranscriptText() {
  const records = [{ source: 'SYSTEM_MESSAGE', type: 'SYSTEM_MESSAGE', cwd: AGY_WORKSPACE }];
  let step = 0;
  for (let turn = 1; turn <= 11; turn += 1) {
    const body = `续读#${turn} ` + `轮次内容${turn}。`.repeat(200);
    if (turn % 2 === 1) {
      records.push({
        step_index: step++,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        // 首轮带上 cwd 元数据：工作区鉴权需要它（与既有夹具同口径）。
        content:
          turn === 1
            ? `<USER_REQUEST>${body}</USER_REQUEST>\n<ADDITIONAL_METADATA>{"cwd":"${AGY_WORKSPACE}"}</ADDITIONAL_METADATA>`
            : `<USER_REQUEST>${body}</USER_REQUEST>`,
      });
    } else {
      records.push({ step_index: step++, source: 'MODEL', type: 'PLANNER_RESPONSE', content: body });
    }
  }
  return jsonl(records);
}

test('quote: dialogue 截断透出 nextLine/nextTurn（行/轮可重读，不是 toTurn+1）', async () => {
  const roots = makeQuoteRoots('quote-continuation');
  writeAgyTranscript(roots, AGY_SESSION_ID, longAgyTranscriptText());
  const h = await startHarness({ ctx: {}, label: 'quote-continuation' });

  await withQuoteEnv(roots, async () => {
    /* ── 默认预算 12_000：11 轮 ~14KB 必然截断 ── */
    const truncated = await h.post('/bridge/quote', {
      sessionId: AGY_SESSION_ID,
      provider: 'agy',
      view: 'dialogue',
    });
    assert.equal(truncated.status, 200, truncated.text);
    const json = truncated.json;
    assert.equal(json.ok, true);
    assert.equal(json.truncated, true, '默认 12_000 预算必须真的截断');
    assert.equal(json.totalTurns, 11);
    assert.deepEqual(json.returnedRange, { fromTurn: 1, toTurn: 11 }, 'returnedRange 仍是请求区间');
    assert.equal(json.text.length, 12_000);
    assert.ok(Number.isInteger(json.nextLine) && json.nextLine >= 2, `nextLine 必须是 1-based 行号: ${json.nextLine}`);
    assert.ok(Number.isInteger(json.nextTurn) && json.nextTurn >= 1, `nextTurn 必须是 1-based 轮次: ${json.nextTurn}`);
    assert.notEqual(json.nextTurn, json.returnedRange.toTurn + 1, '严禁用 toTurn + 1 当续读轮次');

    /* ── 逐行前缀：nextLine 之前的行已完整返回，该行只返回了一部分 ── */
    const manifest = JSON.parse(fs.readFileSync(json.manifestPath, 'utf8'));
    const dialogueText = fs.readFileSync(json.dialoguePath, 'utf8');
    const lines = dialogueText.split('\n');
    // 切片从第 1 轮起始行开始（标题两行不属于任何轮），前缀也从那一行起算。
    const firstStart = manifest.turnOffsets[0].startLine;
    const completePrefix = `${lines.slice(firstStart - 1, json.nextLine - 1).join('\n')}\n`;
    assert.ok(json.text.startsWith(completePrefix), 'nextLine 之前的物理行必须已完整返回');
    assert.ok(json.text.length > completePrefix.length, 'nextLine 对应的行必须是行中截断');
    assert.ok(
      lines.slice(json.nextLine - 1).join('\n').startsWith(json.text.slice(completePrefix.length)),
      '从 nextLine 重读可无缝接续',
    );

    /* ── nextTurn 的切片区间必须覆盖 nextLine（该轮确实可重读）── */
    const owner = manifest.turnOffsets.find((offset) => offset.turn === json.nextTurn);
    assert.ok(owner, `nextTurn=${json.nextTurn} 必须存在于 turnOffsets`);
    assert.ok(
      owner.startLine <= json.nextLine && json.nextLine <= owner.endLine,
      `nextLine=${json.nextLine} 必须落在 nextTurn=${json.nextTurn} 的区间 [${owner.startLine}, ${owner.endLine}] 内`,
    );

    /* ── 显式大预算：不截断，且绝不出现续读字段 ── */
    const whole = await h.post('/bridge/quote', {
      sessionId: AGY_SESSION_ID,
      provider: 'agy',
      view: 'dialogue',
      maxChars: 60_000,
    });
    assert.equal(whole.status, 200, whole.text);
    assert.equal(whole.json.truncated, false);
    assert.equal('nextLine' in whole.json, false);
    assert.equal('nextTurn' in whole.json, false);
    assert.equal(whole.json.text, lines.slice(firstStart - 1).join('\n'), '整段正文必须与 dialogue.md 逐字符一致');

    const page = (charOffset) => h.post('/bridge/quote', {
      sessionId: AGY_SESSION_ID, provider: 'agy', view: 'dialogue', ...json.returnedRange, charOffset,
    });
    assert.equal(json.nextCharOffset, json.text.length);
    const next = await page(json.nextCharOffset);
    assert.equal(next.status, 200, next.text);
    assert.equal(next.json.charOffset, json.text.length);
    assert.equal(next.json.nextCharOffset, undefined);
    assert.equal(json.text + next.json.text, whole.json.text);
    const invalid = await page(-1);
    assert.equal(invalid.status, 400);
    assert.equal(invalid.json.code, 'INVALID_CHAR_OFFSET');
  });
});

/* ------------------------------------------------------------------ *
 * 3. P0-B/C：AGY evidence 视图
 * ------------------------------------------------------------------ */

test('quote: evidence 视图按 turn 取窗口，且 DSH 会话文件同样可引用', async () => {
  const roots = makeQuoteRoots('quote-evidence');
  writeAgyTranscript(roots, AGY_SESSION_ID);
  writeDshSession(roots, DSH_SESSION_ID);
  const h = await startHarness({ ctx: {}, label: 'quote-evidence' });

  await withQuoteEnv(roots, async () => {
    const evidence = await h.post('/bridge/quote', {
      sessionId: AGY_SESSION_ID,
      provider: 'agy',
      view: 'evidence',
      turn: 2,
    });
    assert.equal(evidence.status, 200, evidence.text);
    assert.equal(evidence.json.ok, true);
    assert.equal(evidence.json.view, 'evidence');
    assert.equal(evidence.json.provider, 'agy');
    assert.equal(evidence.json.turn, 2, 'turn 必须回显请求值');
    assert.equal(evidence.json.totalTurns, 4);
    assert.deepEqual(evidence.json.returnedRange, { fromTurn: 2, toTurn: 2 });
    // evidence 是「原文行窗口」语义（window 用物理行号定位，text 是窗口内的原文摘录，
    // 某些轮次被过滤后可以是空串），所以这里断结构而不是断具体文案。
    assert.ok(evidence.json.window, 'evidence 必须透出 window 结构');
    assert.equal(Number.isInteger(evidence.json.window.fromLine), true);
    assert.equal(Number.isInteger(evidence.json.window.toLine), true);
    assert.ok(evidence.json.window.toLine >= evidence.json.window.fromLine);
    assert.ok(Array.isArray(evidence.json.evidence), 'evidence 必须是数组');
    assert.equal(typeof evidence.json.text, 'string');

    // 窗口必须跟着 turn 走：逐轮请求的行首严格递增。
    const windows = [];
    for (const turn of [1, 2, 3, 4]) {
      const each = await h.post('/bridge/quote', {
        sessionId: AGY_SESSION_ID,
        provider: 'agy',
        view: 'evidence',
        turn,
      });
      assert.equal(each.status, 200, each.text);
      assert.equal(each.json.turn, turn);
      assert.deepEqual(each.json.returnedRange, { fromTurn: turn, toTurn: turn });
      windows.push(each.json.window.fromLine);
    }
    for (let index = 1; index < windows.length; index += 1) {
      assert.ok(windows[index] > windows[index - 1], `evidence 窗口未随 turn 前进: ${windows.join(',')}`);
    }

    // 越界 turn 是结构化 404，不能伪造空白证据。
    const notFound = await h.post('/bridge/quote', {
      sessionId: AGY_SESSION_ID,
      provider: 'agy',
      view: 'evidence',
      turn: 99,
    });
    assert.equal(notFound.status, 404, notFound.text);
    assert.equal(notFound.json.ok, false);
    assert.equal(notFound.json.code, 'TURN_NOT_FOUND');

    // DSH 侧：live session 文件走同一套 dialogue 契约。
    const dsh = await h.post('/bridge/quote', {
      sessionId: DSH_SESSION_ID,
      provider: 'dsh',
      view: 'dialogue',
    });
    assert.equal(dsh.status, 200, dsh.text);
    assert.equal(dsh.json.ok, true);
    assert.equal(dsh.json.provider, 'dsh');
    assert.equal(dsh.json.workspaceRoot.toLowerCase(), DSH_WORKSPACE.toLowerCase());
    assert.match(dsh.json.text, /## User · 1\n/);
    assert.match(dsh.json.text, /## DSH · 2\n/);
    assert.match(dsh.json.text, /为什么登录会重定向两次/);

    // DSH 也能按轮取证据窗口：同样是行窗口语义，结构与 AGY 侧一致。
    const dshEvidence = await h.post('/bridge/quote', {
      sessionId: DSH_SESSION_ID,
      view: 'evidence',
      turn: 2,
    });
    assert.equal(dshEvidence.status, 200, dshEvidence.text);
    assert.equal(dshEvidence.json.view, 'evidence');
    assert.equal(dshEvidence.json.provider, 'dsh');
    assert.equal(dshEvidence.json.turn, 2);
    assert.equal(dshEvidence.json.totalTurns, 2);
    assert.deepEqual(dshEvidence.json.returnedRange, { fromTurn: 2, toTurn: 2 });
    assert.equal(Number.isInteger(dshEvidence.json.window.fromLine), true);
    assert.ok(Array.isArray(dshEvidence.json.evidence));

    const dshOverflow = await h.post('/bridge/quote', {
      sessionId: DSH_SESSION_ID,
      provider: 'dsh',
      view: 'evidence',
      turn: 9,
    });
    assert.equal(dshOverflow.status, 404, dshOverflow.text);
    assert.equal(dshOverflow.json.code, 'TURN_NOT_FOUND');
  });
});

/* ------------------------------------------------------------------ *
 * 4. P0-C：同 ID 双宿主冲突与显式消歧
 * ------------------------------------------------------------------ */

test('quote: 同 ID 双宿主 409 AMBIGUOUS_SESSION_ID + candidates；显式 provider 可消歧', async () => {
  const roots = makeQuoteRoots('quote-ambiguous');
  writeAgyTranscript(roots, SHARED_SESSION_ID);
  writeDshSession(roots, SHARED_SESSION_ID);
  const h = await startHarness({ ctx: {}, label: 'quote-ambiguous' });

  await withQuoteEnv(roots, async () => {
    const ambiguous = await h.post('/bridge/quote', {
      sessionId: SHARED_SESSION_ID,
      provider: 'auto',
      view: 'dialogue',
    });
    assert.equal(ambiguous.status, 409, ambiguous.text);
    assert.equal(ambiguous.json.ok, false);
    assert.equal(ambiguous.json.code, 'AMBIGUOUS_SESSION_ID');
    assert.ok(Array.isArray(ambiguous.json.candidates), 'candidates 必须齐备');
    assert.equal(ambiguous.json.candidates.length, 2);
    assert.deepEqual(
      ambiguous.json.candidates.map((candidate) => candidate.provider).sort(),
      ['agy', 'dsh'],
    );
    for (const candidate of ambiguous.json.candidates) {
      assert.equal(candidate.sessionId, SHARED_SESSION_ID);
      assert.ok(['live', 'store', 'archive'].includes(candidate.source), `unexpected source ${candidate.source}`);
      assert.equal(candidate.workspaceRoot, undefined);
    }

    // 显式点名各自宿主：都能成功，且 provider 与内容都指向正确的端。
    const agy = await h.post('/bridge/quote', {
      sessionId: SHARED_SESSION_ID,
      provider: 'agy',
      view: 'dialogue',
    });
    assert.equal(agy.status, 200, agy.text);
    assert.equal(agy.json.provider, 'agy');
    assert.match(agy.json.text, /先看现有鉴权入口。/);

    const dsh = await h.post('/bridge/quote', {
      sessionId: SHARED_SESSION_ID,
      provider: 'dsh',
      view: 'dialogue',
    });
    assert.equal(dsh.status, 200, dsh.text);
    assert.equal(dsh.json.provider, 'dsh');
    assert.match(dsh.json.text, /为什么登录会重定向两次/);
    assert.notEqual(agy.json.text, dsh.json.text, '两端必须各自返回自己的对话');
  });
});

/* ------------------------------------------------------------------ *
 * 5. P0-C：工作区越界
 * ------------------------------------------------------------------ */

test('cold dialogue reads consult only the host registry and keep every session root scoped', async () => {
  const roots = makeQuoteRoots('cold-registry');
  const first = path.join(roots.base, 'first');
  const other = path.join(roots.base, 'other');
  for (const dir of [first, other]) fs.mkdirSync(dir);
  const trusted = fs.realpathSync.native(first);
  const second = fs.realpathSync.native(other);
  const system = cwd => ({ type: 'SYSTEM_MESSAGE', source: 'SYSTEM_MESSAGE', cwd });
  const user = { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>hello</USER_REQUEST>' };
  writeAgyTranscript(roots, 'one', jsonl([system(trusted), user]));
  writeAgyTranscript(roots, 'multi', jsonl([system(trusted), user, system(second)]));
  let mode = 'lookup';
  let writes = 0;
  const registry = {
    async list() { return mode === 'list' ? [{ id: 'one', path: trusted }] : []; },
    async resolveByPath(dir) {
      return mode === 'lookup' && dir === trusted ? { id: 'one', path: trusted } : null;
    },
    create() { writes++; },
  };
  await withQuoteEnv(roots, async () => {
    const h = await startHarness({
      ctx: { workspaceRegistry: registry },
      config: { allowedWorkspaces: [], dialogueArchiveRoot: roots.archiveRoot },
    });
    const lookup = async (action, cwd) => {
      const query = new URLSearchParams({ currentWorkspace: cwd, query: 'hello', verbose: 'true' });
      const response = await fetch(`${h.base}/bridge/dialogue-library/${action}?${query}`, { headers: h.headers });
      assert.equal(response.status, 200);
      return (await response.json()).policy;
    };
    for (const action of ['list', 'search', 'status']) {
      assert.equal((await lookup(action, trusted)).denied, false, action);
      assert.equal((await lookup(action, second)).denied, true, action);
    }
    const quote = (sessionId, extra) => h.post('/bridge/quote', { provider: 'agy', sessionId, ...extra });
    assert.equal((await quote('one')).status, 200);
    assert.equal((await quote('multi', { allowedWorkspaces: [trusted, second] })).status, 403);
    assert.equal((await quote('one', { allowedWorkspaces: [second] })).status, 403);
    const blocked = await quote('one', { callerSessionId: 'no-intent-grant' });
    assert.equal(blocked.status, 403);
    assert.equal(blocked.json.code, 'USER_INTENT_GRANT_REQUIRED');
    assert.match(blocked.json.hint, /用户.*完整 sessionId/);
    mode = 'list';
    assert.equal((await lookup('list', trusted)).denied, false);
    assert.equal((await quote('one')).status, 200);
    mode = 'removed';
    assert.equal((await lookup('list', trusted)).denied, true);
    assert.equal((await quote('one', { allowedWorkspaces: [trusted] })).status, 403);
    assert.equal(writes, 0);
  });
});

test('quote: 会话工作区不在 allowedWorkspaces 内时 403 WORKSPACE_SCOPE_DENIED', async () => {
  const roots = makeQuoteRoots('quote-scope');
  writeAgyTranscript(roots, AGY_SESSION_ID);
  writeDshSession(roots, DSH_SESSION_ID);
  const h = await startHarness({ ctx: {}, label: 'quote-scope' });

  await withQuoteEnv(roots, async () => {
    const denied = await h.post('/bridge/quote', {
      sessionId: AGY_SESSION_ID,
      provider: 'agy',
      view: 'dialogue',
      allowedWorkspaces: ['E:/repo/some-other-project'],
    });
    assert.equal(denied.status, 403, denied.text);
    assert.equal(denied.json.ok, false);
    assert.equal(denied.json.code, 'WORKSPACE_SCOPE_DENIED');
    assert.equal(denied.json.reason, 'NOT_IN_ALLOWED');
    assert.equal(denied.json.sessionWorkspaceRoot, undefined);
    assert.equal(denied.json.allowedWorkspaces, undefined);
    assert.doesNotMatch(denied.text, /repo\/agy-alpha|some-other-project/i);

    // 同一个 id 显式声明 `workspaceRoot` 但不匹配 → CLAIMED_MISMATCH。
    const claimed = await h.post('/bridge/quote', {
      sessionId: AGY_SESSION_ID,
      provider: 'agy',
      workspaceRoot: 'E:/repo/claimed-elsewhere',
    });
    assert.equal(claimed.status, 403, claimed.text);
    assert.equal(claimed.json.code, 'WORKSPACE_SCOPE_DENIED');
    assert.equal(claimed.json.reason, 'CLAIMED_MISMATCH');

    // 收窄到本会话真实工作区 → 放行。
    const allowed = await h.post('/bridge/quote', {
      sessionId: AGY_SESSION_ID,
      provider: 'agy',
      allowedWorkspaces: [AGY_WORKSPACE],
    });
    assert.equal(allowed.status, 200, allowed.text);
    assert.equal(allowed.json.workspaceRoot.toLowerCase(), AGY_WORKSPACE.toLowerCase());

    // DSH 侧同构：越界同样 403，而不是悄悄回落到别的会话。
    const dshDenied = await h.post('/bridge/quote', {
      sessionId: DSH_SESSION_ID,
      provider: 'dsh',
      allowedWorkspaces: [AGY_WORKSPACE],
    });
    assert.equal(dshDenied.status, 403, dshDenied.text);
    assert.equal(dshDenied.json.code, 'WORKSPACE_SCOPE_DENIED');
    assert.equal(dshDenied.json.sessionWorkspaceRoot, undefined);
    assert.equal(dshDenied.text.toLowerCase().includes(DSH_WORKSPACE.toLowerCase()), false);
  });
});

/* ------------------------------------------------------------------ *
 * 6. P0-D：/bridge/wait-turn
 * ------------------------------------------------------------------ */

test('wait-turn: legacy 字段与统一字段并存；短等待不取消、deadline 超额被 clamp', async () => {
  const host = makeDshHost({
    // 仍在跑、没有增量：等待必然超时，但会话本身不受影响。
    's-running': { running: true, events: [] },
    // 已经停下且已有回复：立即收口 completed。
    's-done': { running: false, events: [assistantEvent(1, '已经完成的回复')] },
  });
  const h = await startHarness({ ctx: host.ctx, label: 'wait-turn' });

  const startedAt = Date.now();
  const timedOut = await h.post('/bridge/wait-turn', { sessionId: 's-running', timeoutSec: 1 });
  assert.equal(timedOut.status, 200, timedOut.text);
  const wait = timedOut.json;

  // legacy 字段一个不少。
  for (const field of ['status', 'running', 'timedOut']) {
    assert.ok(Object.prototype.hasOwnProperty.call(wait, field), `legacy 字段 ${field} 必须保留`);
  }
  // P0-D 统一字段一个不少。
  for (const field of [
    'waitStatus',
    'taskStatus',
    'requestedWaitMs',
    'effectiveWaitMs',
    'clamped',
    'clampReason',
    'isNormalTimeout',
  ]) {
    assert.ok(Object.prototype.hasOwnProperty.call(wait, field), `统一字段 ${field} 必须透出`);
  }
  assert.ok(WAIT_STATUSES.includes(wait.waitStatus), `未知 waitStatus: ${wait.waitStatus}`);
  assert.ok(TASK_STATUSES.includes(wait.taskStatus), `未知 taskStatus: ${wait.taskStatus}`);
  assert.ok(['still_running', 'timeout'].includes(wait.status), `legacy status 异常: ${wait.status}`);
  assert.equal(wait.running, true, 'legacy running 必须如实反映会话仍在跑');
  assert.equal(wait.timedOut, true);
  assert.equal(wait.waitStatus, 'timeout');
  assert.equal(wait.taskStatus, 'running', '超时但仍在跑');
  assert.equal(wait.isNormalTimeout, true, '预算用尽属于正常超时');
  assert.equal(wait.requestedWaitMs, 1_000);
  assert.equal(wait.effectiveWaitMs, 1_000);
  assert.equal(wait.clamped, false);
  assert.equal(wait.clampReason, '');
  assert.ok(Date.now() - startedAt >= 900, '必须真的等到预算耗尽才收口');
  // 等待不取消后台回合：mock 宿主的 running 意图没有被改动。
  assert.equal(host.sessions.get('s-running').running, true);

  // 显式零等待：立即快照，不套 1s 地板，预算字段如实为 0。
  const snapshot = await h.post('/bridge/wait-turn', { sessionId: 's-running', timeoutSec: 0 });
  assert.equal(snapshot.status, 200, snapshot.text);
  assert.equal(snapshot.json.requestedWaitMs, 0);
  assert.equal(snapshot.json.effectiveWaitMs, 0);
  assert.equal(snapshot.json.clamped, false);
  assert.equal(snapshot.json.status, 'still_running');

  // 共享 deadline 超额：请求 900s 必须被 300s 上限收敛，并如实透出 clamped。
  const clamped = await h.post('/bridge/wait-turn', {
    sessionId: 's-done',
    sinceSeq: 0,
    deadlineAt: Date.now() + 900_000,
  });
  assert.equal(clamped.status, 200, clamped.text);
  assert.equal(clamped.json.status, 'completed');
  assert.equal(clamped.json.waitStatus, 'completed');
  assert.equal(clamped.json.taskStatus, 'completed');
  assert.equal(clamped.json.timedOut, false);
  assert.equal(clamped.json.running, false);
  assert.ok(clamped.json.requestedWaitMs > WAIT_TURN_MAX_MS, '请求值必须是原始超额预算');
  assert.equal(clamped.json.effectiveWaitMs, WAIT_TURN_MAX_MS);
  assert.equal(clamped.json.clamped, true);
  assert.equal(clamped.json.clampReason, 'caller_wait_cap');
  assert.ok(clamped.json.messages.some((message) => /已经完成的回复/.test(message.text)));
});

/* ------------------------------------------------------------------ *
 * 6.5 等待契约：AGY 调用方上限（240s）与端点单路上限（300s）分层
 * ------------------------------------------------------------------ */

test('wait contract: AGY 调用方上限 240s，210s 不被夹紧、300s 才夹到 240s', () => {
  assert.equal(CALLER_WAIT_CAPS.agy.defaultMs, 120_000);
  assert.equal(CALLER_WAIT_CAPS.agy.capMs, 240_000);
  assert.equal(CALLER_WAIT_CAPS.agy.hostDeadlineMs, 360_000);
  assert.equal(CALLER_WAIT_CAPS.agy.capMs < WAIT_TURN_MAX_MS, true,
    'AGY 调用方上限必须落在端点单路硬上限之内');

  // 210s 在 240s 之内：原始预算必须原样生效，不得虚报 clamped。
  const underCap = computeEffectiveWaitBudget({ caller: 'agy', requestedWaitMs: 210_000 });
  assert.equal(underCap.requestedWaitMs, 210_000);
  assert.equal(underCap.effectiveWaitMs, 210_000);
  assert.equal(underCap.clamped, false);
  assert.equal(underCap.clampReason, '');

  // 300s 超出调用方上限：收敛到 240s，且原因必须如实是 caller_wait_cap。
  const overCap = computeEffectiveWaitBudget({ caller: 'agy', requestedWaitMs: 300_000 });
  assert.equal(overCap.requestedWaitMs, 300_000);
  assert.equal(overCap.effectiveWaitMs, 240_000);
  assert.equal(overCap.clamped, true);
  assert.equal(overCap.clampReason, 'caller_wait_cap');
});

/* ------------------------------------------------------------------ *
 * 7. P0-D：/bridge/wait-batch
 * ------------------------------------------------------------------ */

test('wait-batch: 顶层与逐路同时透出 legacy + 统一字段，超额等待被 clamp', async () => {
  const host = makeDshHost({
    'b-done-1': { running: false, events: [assistantEvent(1, '批量回复一')] },
    'b-done-2': { running: false, events: [assistantEvent(2, '批量回复二')] },
  });
  const h = await startHarness({ ctx: host.ctx, label: 'wait-batch' });

  // 请求 900s：单路上限 300s 必须把整批预算收敛下来；目标都已就绪，
  // 因此收口是立即的，不会真的占满预算。
  const batch = await h.post('/bridge/wait-batch', {
    mode: 'all',
    timeoutSec: 900,
    stallTimeoutSec: 0,
    targets: [
      { chunkId: 'E2E-1', sessionId: 'b-done-1', sinceSeq: 0 },
      { chunkId: 'E2E-2', sessionId: 'b-done-2', sinceSeq: 0 },
    ],
  });
  assert.equal(batch.status, 200, batch.text);
  const out = batch.json;
  assert.equal(out.ok, true);
  assert.equal(out.mode, 'all');
  assert.equal(out.total, 2);

  // 顶层：legacy 只有 status（HTTP 语义的数字），统一预算四件套必须齐全。
  assert.equal(out.status, 200, '批量顶层 status 仍是 HTTP 状态码');
  for (const field of ['requestedWaitMs', 'effectiveWaitMs', 'clamped', 'clampReason']) {
    assert.ok(Object.prototype.hasOwnProperty.call(out, field), `顶层统一字段 ${field} 必须透出`);
  }
  assert.equal(out.requestedWaitMs, 900_000);
  assert.equal(out.effectiveWaitMs, WAIT_TURN_MAX_MS);
  assert.equal(out.clamped, true);
  assert.equal(out.clampReason, 'caller_wait_cap');

  assert.deepEqual(
    out.results.map((item) => item.chunkId),
    ['E2E-1', 'E2E-2'],
    '逐路顺序必须等于输入顺序',
  );

  // 逐路：legacy(status/running/timedOut) 与统一字段同时存在。
  for (const item of out.results) {
    for (const field of ['status', 'running', 'timedOut']) {
      assert.ok(Object.prototype.hasOwnProperty.call(item, field), `逐路 legacy ${field} 必须保留`);
    }
    for (const field of [
      'waitStatus',
      'taskStatus',
      'isNormalTimeout',
      'requestedWaitMs',
      'effectiveWaitMs',
      'clamped',
      'clampReason',
    ]) {
      assert.ok(Object.prototype.hasOwnProperty.call(item, field), `逐路统一字段 ${field} 必须透出`);
    }
    assert.ok(WAIT_STATUSES.includes(item.waitStatus), `未知逐路 waitStatus: ${item.waitStatus}`);
    assert.ok(TASK_STATUSES.includes(item.taskStatus), `未知逐路 taskStatus: ${item.taskStatus}`);
    assert.equal(item.status, 'completed');
    assert.equal(item.running, false);
    assert.equal(item.timedOut, false);
    assert.equal(item.waitStatus, 'completed');
    assert.equal(item.taskStatus, 'completed');
    assert.equal(item.clamped, true, '逐路必须共享同一份被收敛的预算');
    assert.equal(item.effectiveWaitMs, WAIT_TURN_MAX_MS);
    assert.equal(item.hasTargetReply, true);
  }
  assert.match(out.results[0].messages[0].text, /批量回复一/);
  assert.match(out.results[1].messages[0].text, /批量回复二/);

  // summary 里逐状态计数与逐目标一致。
  assert.equal(out.summary.total, 2);
  assert.equal(out.summary.replyReceived, 2);
  assert.equal(out.summary.waitStatusCounts.completed, 2);
  assert.equal(out.summary.taskStatusCounts.completed, 2);

  // 未超额时不得虚报 clamped。
  const quiet = await h.post('/bridge/wait-batch', {
    mode: 'all',
    timeoutSec: 5,
    stallTimeoutSec: 0,
    targets: [{ chunkId: 'E2E-Q', sessionId: 'b-done-1', sinceSeq: 0 }],
  });
  assert.equal(quiet.status, 200, quiet.text);
  assert.equal(quiet.json.requestedWaitMs, 5_000);
  assert.equal(quiet.json.effectiveWaitMs, 5_000);
  assert.equal(quiet.json.clamped, false);
  assert.equal(quiet.json.clampReason, '');
});

/* ------------------------------------------------------------------ *
 * 8. P0-F：agy_run(async) 生命周期
 * ------------------------------------------------------------------ */

/**
 * 可控的 AGY 执行桩：每次调用挂起一个 Promise，由用例**按任务正文**决定放行哪一次。
 * 这样「仍在后台跑」与「已收口」都是稳定可观测的，且不启动任何子进程。
 */
function makeAgyStub() {
  const calls = [];
  /** @type {{ args: Record<string, any>, resolve: (value: any) => void }[]} */
  const waiting = [];
  const settle = (entry, text) =>
    entry.resolve({
      ok: true,
      code: 'OK',
      engine: 'acp',
      visible: false,
      text,
      conversationId: 'conv-e2e-0001',
      model: 'gemini-4-hydrogen-low',
      elapsedMs: 20,
    });
  const runAgy = (args) => {
    calls.push(args);
    return new Promise((resolve) => {
      waiting.push({ args: args && typeof args === 'object' ? args : {}, resolve });
    });
  };
  /** 放行「任务正文包含 `match`」的那一次调用（默认最近一次）。 */
  const releaseFor = (match, text) => {
    const index = waiting.map((entry) => String(entry.args.task || '')).findIndex((task) => task.includes(match));
    if (index < 0) throw new Error(`没有待放行的 runAgy 调用（match=${match}）`);
    const [entry] = waiting.splice(index, 1);
    settle(entry, text);
    return entry.args;
  };
  /** 兜底：把所有还挂着的调用一次性放行，避免用例失败后留下悬挂 Promise。 */
  const releaseAll = (text = '(放弃等待)') => {
    for (const entry of waiting.splice(0)) settle(entry, text);
  };
  return { calls, waiting, runAgy, releaseFor, releaseAll };
}

/** 注册 dsh 工具表；store 用最小桩，避免碰真实磁盘上的桥存储。 */
function registerTools({ sandbox, runAgy, jobRuntime, retryBackoffMs = 0 }) {
  const tools = new Map();
  const ctx = {
    tools: {
      register(tool) {
        tools.set(tool.name, tool);
        return () => tools.delete(tool.name);
      },
    },
  };
  const audits = [];
  const store = {
    audits,
    noteSessionActivity() {},
    bindConversation() {},
    getBoundConversation() {
      return '';
    },
    pickAutoResumeConversation() {
      return null;
    },
    getLastAgyRun() {
      return null;
    },
    noteAgySuccess() {},
    noteAgyRun() {
      return 1;
    },
    recordAudit(entry) {
      audits.push(entry);
    },
  };
  const dispose = registerDshBridgeTools(ctx, {
    store,
    serverInfo: () => ({ host: '127.0.0.1', port: 1, discoveryFile: 'mock' }),
    config: {
      routerLlm: false,
      retryBackoffMs,
      outputDir: path.join(sandbox, 'out'),
    },
    deps: { runAgy, jobRuntime },
  });
  const exec = { agent: { session: { id: 'sess-t35', cwd: sandbox } } };
  return { tools, store, dispose, exec };
}

test('agy_run propagates driver errors and rejects changed inputs on retry', async (t) => {
  const sandbox = tempSandbox('async-failure');
  const jobRuntime = createJobRuntime({ jobsRoot: path.join(sandbox, 'jobs') });
  runtimes.push(jobRuntime);
  let calls = 0;
  const { tools, dispose, exec } = registerTools({
    sandbox, jobRuntime, runAgy: async () => {
      calls++;
      return { ok: false, engine: 'mock', code: 'DRIVER_REJECTED', error: 'rejected' };
    },
  });
  t.after(dispose);
  const args = { async: true, cwd: sandbox, requestId: 'same', task: 'try', conversationId: 'initial' };
  const run = async (extra) => (await tools.get('agy_run').execute({ ...args, ...extra }, exec)).data;
  const first = await run();
  const result = await jobRuntime.waitJob(first.jobId, { timeoutMs: 2000 });
  assert.equal(result.taskStatus, 'failed');
  assert.equal(result.error.code, 'DRIVER_REJECTED');
  assert.match(fs.readFileSync(result.resultPath, 'utf8'), /DRIVER_REJECTED/);
  assert.equal((await run()).jobId, first.jobId);
  for (const extra of [{ conversationId: 'other' }, { files: ['other'] }, { model: 'other' }]) {
    assert.equal((await run(extra)).code, 'IDEMPOTENCY_CONFLICT');
  }
  assert.equal(calls, 1);
});

test('agy_run uses the calling session workspace for execution, receipts and replay', async (t) => {
  const sandbox = tempSandbox('async-caller');
  const jobRuntime = createJobRuntime({ jobsRoot: path.join(sandbox, 'jobs') });
  runtimes.push(jobRuntime);
  const calls = [];
  const { tools, dispose, exec } = registerTools({
    sandbox, jobRuntime, runAgy: async ({ cwd }) => {
      calls.push(cwd);
      return { ok: true, engine: 'mock', code: 'OK', text: 'done' };
    },
  });
  t.after(dispose);
  const run = async (extra) => (await tools.get('agy_run').execute({
    task: 'same task', async: true, requestId: 'implicit-workspace', ...extra,
  }, exec)).data;
  const first = await run();
  const result = await jobRuntime.waitJob(first.jobId, { timeoutMs: 2000 });
  assert.equal(result.taskStatus, 'completed');
  assert.equal(result.job.workspaceRoot, sandbox);
  assert.deepEqual(calls, [sandbox]);
  exec.agent.session.cwd = path.join(sandbox, 'other');
  assert.equal((await run()).code, 'IDEMPOTENCY_CONFLICT');
  assert.equal((await run({ cwd: sandbox })).jobId, first.jobId);
  assert.equal(calls.length, 1);
});

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

test('agy_run isolates replay by caller and locks the conversation selected by auto-resume', async (t) => {
  const sandbox = tempSandbox('auto-resume');
  const jobRuntime = createJobRuntime({ jobsRoot: path.join(sandbox, 'jobs') });
  runtimes.push(jobRuntime);
  const calls = [];
  const start = deferred();
  const finish = deferred();
  const { tools, store, dispose } = registerTools({
    sandbox, jobRuntime, runAgy: async ({ task, conversationId }) => {
      calls.push([task, conversationId]);
      if (task === 'hold') {
        start.resolve();
        await finish.promise;
      }
      return { ok: true, engine: 'acp', text: 'done', conversationId };
    },
  });
  t.after(() => { finish.resolve(); dispose(); });
  store.getLastAgyRun = (id) => ({
    conversationId: 'peer-' + id, cwd: sandbox, lastCompletedAt: Date.now(), turnCount: 1,
  });
  const run = async (id, requestId, extra) => (await tools.get('agy_run').execute(
    { async: true, task: 'continue', requestId, ...extra }, { agent: { session: { id, cwd: sandbox } } },
  )).data;
  const wait = (job) => jobRuntime.waitJob(job.jobId, { timeoutMs: 2000 });
  const held = await run('a', 'first', { task: 'hold' });
  await start.promise;
  assert.equal((await run('a', 'first', { task: 'hold' })).jobId, held.jobId);
  assert.equal((await run('b', 'first', { task: 'hold' })).code, 'IDEMPOTENCY_CONFLICT');
  const other = await run('b', 'second');
  assert.equal((await wait(other)).taskStatus, 'completed');
  const busy = await run('a', 'explicit', { conversationId: 'peer-a' });
  assert.equal(busy.code, 'THREAD_BUSY');
  assert.equal(busy.busyJobId, held.jobId);
  const implicit = await run('a', 'implicit');
  assert.equal((await wait(implicit)).error.code, 'THREAD_BUSY');
  assert.deepEqual(calls, [['hold', 'peer-a'], ['continue', 'peer-b']]);
  finish.resolve();
  assert.equal((await wait(held)).taskStatus, 'completed');
  assert.equal((await wait(await run('a', 'retry'))).taskStatus, 'completed');
  assert.equal((await run('b', 'retry')).code, 'IDEMPOTENCY_CONFLICT');
});

test('agy_cancel during retry backoff prevents another driver call', async (t) => {
  const sandbox = tempSandbox('async-backoff');
  const killed = [];
  const jobRuntime = createJobRuntime({ jobsRoot: path.join(sandbox, 'jobs'), killPid: (pid) => killed.push(pid) });
  runtimes.push(jobRuntime);
  const calls = [];
  const { tools, dispose, exec } = registerTools({
    sandbox, jobRuntime, retryBackoffMs: 100, runAgy: async (opts) => {
      calls.push(opts);
      opts.registerPid(12345);
      return { ok: false, engine: 'mock', code: 'UPSTREAM_ERROR', error: 'transient' };
    },
  });
  t.after(dispose);
  const { data } = await tools.get('agy_run').execute({ async: true, cwd: sandbox, task: 'retry' }, exec);
  await new Promise(setImmediate);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].signal.aborted, false);
  await tools.get('agy_cancel').execute({ jobId: data.jobId }, exec);
  assert.equal(calls[0].signal.aborted, true);
  assert.deepEqual(killed, [12345]);
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(calls.length, 1);
  assert.equal(jobRuntime.getJob(data.jobId).status, 'cancelled');
});

test('agy_run(async): 立即回 jobId、requestId 幂等复用、短 wait 不取消、status/wait/cancel 全链路', async () => {
  const sandbox = tempSandbox('job-lifecycle');
  const workspace = path.join(sandbox, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(path.join(sandbox, 'out'), { recursive: true });

  const stub = makeAgyStub();
  const jobRuntime = createJobRuntime({ jobsRoot: path.join(sandbox, 'jobs') });
  runtimes.push(jobRuntime);
  const { tools, dispose, exec } = registerTools({ sandbox, runAgy: stub.runAgy, jobRuntime });

  try {
    const runTool = tools.get('agy_run');
    const statusTool = tools.get('agy_status');
    const waitTool = tools.get('agy_wait');
    const cancelTool = tools.get('agy_cancel');
    for (const [name, tool] of Object.entries({
      agy_run: runTool,
      agy_status: statusTool,
      agy_wait: waitTool,
      agy_cancel: cancelTool,
    })) {
      assert.ok(tool, `${name} 必须注册`);
    }

    /* ── 8.1 异步提交立即返回 handle ── */
    const submitted = await runTool.execute(
      { async: true, requestId: 'e2e-req-1', task: '后台跑一轮登录重构', cwd: workspace, timeoutSec: 30 },
      exec,
    );
    const handle = submitted.data;
    assert.equal(handle.ok, true, submitted.text);
    assert.equal(typeof handle.jobId, 'string');
    assert.ok(handle.jobId.length > 0);
    assert.equal(handle.requestId, 'e2e-req-1');
    assert.equal(handle.reused, false);
    assert.ok(
      ACTIVE_TASK_STATUSES.includes(handle.taskStatus),
      `刚提交的 Job 必须在运行态，实际 ${handle.taskStatus}`,
    );
    assert.match(submitted.text, /已提交后台 Job/);

    /* ── 8.2 同 requestId 同内容幂等复用 ── */
    const reusedHandle = await runTool.execute(
      { async: true, requestId: 'e2e-req-1', task: '后台跑一轮登录重构', cwd: workspace, timeoutSec: 30 },
      exec,
    );
    assert.equal(reusedHandle.data.ok, true, reusedHandle.text);
    assert.equal(reusedHandle.data.reused, true, '同一 requestId 必须复用');
    assert.equal(reusedHandle.data.jobId, handle.jobId);

    /* ── 8.3 agy_status 查运行中 ── */
    const running = await waitUntil(async () => {
      const status = await statusTool.execute({ jobId: handle.jobId }, exec);
      return status.data.taskStatus === 'running' ? status : null;
    });
    assert.ok(running, 'Job 必须进入 running');
    assert.equal(running.data.ok, true);
    assert.equal(running.data.jobId, handle.jobId);
    assert.equal(running.data.taskStatus, 'running');
    assert.equal(running.data.job.status, 'running');

    /* ── 8.4 agy_wait 短超时：timeout + running，且绝不取消后台任务 ── */
    const shortWait = await waitTool.execute({ jobId: handle.jobId, timeoutSec: 0.05 }, exec);
    assert.equal(shortWait.data.ok, true, shortWait.text);
    assert.equal(shortWait.data.waitStatus, 'timeout');
    assert.equal(shortWait.data.taskStatus, 'running');
    assert.equal(shortWait.data.isNormalTimeout, true);
    assert.equal(shortWait.data.requestedWaitMs, 50);
    assert.equal(shortWait.data.effectiveWaitMs, MIN_WAIT_MS, '50ms 被最小等待地板抬起');
    assert.equal(shortWait.data.clamped, true);
    assert.equal(shortWait.data.clampReason, 'min_wait_floor');
    assert.match(shortWait.text, /未被取消/);

    // 等过一轮之后任务仍在跑 —— 等待绝不等于取消。
    const afterWait = await statusTool.execute({ jobId: handle.jobId }, exec);
    assert.equal(afterWait.data.taskStatus, 'running', '短超时不得取消 Job');

    /* ── 8.5 agy_cancel 收敛为 cancelled，重复取消幂等 ── */
    const cancelled = await cancelTool.execute({ jobId: handle.jobId, reason: 'e2e cancel' }, exec);
    assert.equal(cancelled.data.ok, true, cancelled.text);
    assert.equal(cancelled.data.taskStatus, 'cancelled');
    assert.equal(cancelled.data.alreadyTerminal, false);

    const cancelledStatus = await statusTool.execute({ jobId: handle.jobId }, exec);
    assert.equal(cancelledStatus.data.taskStatus, 'cancelled');

    const cancelAgain = await cancelTool.execute({ jobId: handle.jobId }, exec);
    assert.equal(cancelAgain.data.ok, true);
    assert.equal(cancelAgain.data.alreadyTerminal, true, '重复取消必须幂等');
    assert.equal(cancelAgain.data.taskStatus, 'cancelled');

    const waitAfterCancel = await waitTool.execute({ jobId: handle.jobId, timeoutSec: 2 }, exec);
    assert.equal(waitAfterCancel.data.waitStatus, 'cancelled');
    assert.equal(waitAfterCancel.data.taskStatus, 'cancelled');
    assert.equal(waitAfterCancel.data.clamped, false);

    /* ── 8.6 另一条正常任务最终 completed 并落结果 ── */
    const normal = await runTool.execute(
      { async: true, requestId: 'e2e-req-2', task: '正常跑完一版', cwd: workspace, timeoutSec: 30 },
      exec,
    );
    assert.equal(normal.data.ok, true, normal.text);
    assert.notEqual(normal.data.jobId, handle.jobId);
    assert.equal(normal.data.reused, false);

    // 放行 provider 回合 → Job 收口 completed。
    const finished = await (async () => {
      const waited = waitTool.execute({ jobId: normal.data.jobId, timeoutSec: 5 }, exec);
      const pending = await waitUntil(
        () => (stub.waiting.some((entry) => String(entry.args.task || '').includes('正常跑完一版')) ? true : null),
        { timeoutMs: 3_000 },
      );
      assert.ok(pending, '正常任务的 provider 回合必须已被拉起');
      // 只放行「正常任务」：被取消的那次调用其 Promise 永不放行（取消不等 provider）。
      stub.releaseFor('正常跑完一版', '正常任务的产出');
      return waited;
    })();
    assert.equal(finished.data.ok, true, finished.text);
    assert.equal(finished.data.waitStatus, 'completed');
    assert.equal(finished.data.taskStatus, 'completed');
    assert.equal(finished.data.isNormalTimeout, false);

    const completedStatus = await statusTool.execute({ jobId: normal.data.jobId }, exec);
    assert.equal(completedStatus.data.taskStatus, 'completed');
    const resultPath = completedStatus.data.job.resultPath;
    assert.equal(typeof resultPath, 'string');
    assert.ok(fs.existsSync(resultPath), `result 必须落盘: ${resultPath}`);

    /* ── 8.7 重启对账：新 JobRuntime 把遗留运行态收口为 orphaned ── */
    const leftover = await runTool.execute(
      { async: true, requestId: 'e2e-req-3', task: '重启前遗留的运行态任务', cwd: workspace, timeoutSec: 30 },
      exec,
    );
    assert.equal(leftover.data.ok, true, leftover.text);
    await waitUntil(async () => {
      const status = await statusTool.execute({ jobId: leftover.data.jobId }, exec);
      return status.data.taskStatus === 'running' ? status : null;
    });

    const activePeerRuntime = createJobRuntime({ jobsRoot: path.join(sandbox, 'jobs') });
    const aliveReconcile = activePeerRuntime.reconcileOrphanedJobs();
    assert.equal(aliveReconcile.ok, true);
    assert.equal(
      aliveReconcile.orphanedIds.includes(leftover.data.jobId),
      false,
      '原宿主仍在运行且租约存活时，另一实例不得把活任务误判为孤儿',
    );
    activePeerRuntime.shutdownAll();

    // 模拟原宿主真实崩溃退出（PID 不存活且租约已过期），新运行时重启对账才会把遗留运行态收口为 orphaned。
    const ownersDir = path.join(sandbox, 'jobs', '.owners');
    if (fs.existsSync(ownersDir)) {
      for (const file of fs.readdirSync(ownersDir)) {
        const full = path.join(ownersDir, file);
        const lease = JSON.parse(fs.readFileSync(full, 'utf8'));
        lease.heartbeatAt = Date.now() - 600_000;
        lease.released = true;
        fs.writeFileSync(full, JSON.stringify(lease), 'utf8');
      }
    }
    const restartedRuntime = createJobRuntime({
      jobsRoot: path.join(sandbox, 'jobs'),
      isPidAlive: () => false,
    });
    const reconcile = restartedRuntime.reconcileOrphanedJobs();
    assert.equal(reconcile.ok, true);
    assert.ok(
      reconcile.orphanedIds.includes(leftover.data.jobId),
      `遗留运行态 Job 必须被判孤儿: ${JSON.stringify(reconcile.orphanedIds)}`,
    );
    // 已终态的 Job 不得被重启对账改写。
    assert.equal(reconcile.orphanedIds.includes(normal.data.jobId), false);
    assert.equal(reconcile.orphanedIds.includes(handle.jobId), false);
    assert.equal(restartedRuntime.getJob(leftover.data.jobId).job.status, 'orphaned');
  } finally {
    // 兜底收口：放行所有仍悬挂的 provider 调用，再关掉本用例的 Job 运行时定时器。
    try {
      stub.releaseAll();
    } catch {
      /* ignore */
    }
    try {
      jobRuntime.shutdownAll();
    } catch {
      /* ignore */
    }
    try {
      dispose();
    } catch {
      /* 工具表已释放 */
    }
  }
});

/* ------------------------------------------------------------------ *
 * 9. 双端零 Codex 依赖守卫
 * ------------------------------------------------------------------ */

test('零 Codex 守卫：双端六个核心文件不含 codex，且工具表不注册 codex_* 工具', async () => {
  // 严格零命中：这六份文件（含 job-runtime.mjs）必须 100% 文本级零 codex 痕迹。
  const strictFiles = [
    path.join(LIB, 'dialogue-exporter.mjs'),
    path.join(LIB, 'session-resolver.mjs'),
    path.join(LIB, 'wait-contract.mjs'),
    path.join(LIB, 'job-runtime.mjs'),
    path.join(ROOT, 'agy-plugin', 'bin', 'dsh-bridge-mcp.mjs'),
    path.join(ROOT, 'agy-plugin', 'rules', 'AGENTS.md'),
  ];
  for (const file of strictFiles) {
    assert.equal(fs.existsSync(file), true, `守卫文件必须存在: ${file}`);
    const source = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(source, /codex/i, `${path.relative(ROOT, file)} 不应出现 codex`);
    assert.ok(!source.includes('codex_'), `${path.relative(ROOT, file)} 不应出现 codex_ 工具名`);
  }

  // 运行时守卫：双端工具表里不得出现任何 codex_* 工具。
  const sandbox = tempSandbox('no-codex');
  const jobRuntime = createJobRuntime({ jobsRoot: path.join(sandbox, 'jobs') });
  runtimes.push(jobRuntime);
  const { tools, dispose } = registerTools({
    sandbox,
    runAgy: async () => ({ ok: true, code: 'OK', engine: 'acp', text: 'noop', elapsedMs: 1 }),
    jobRuntime,
  });
  try {
    const names = [...tools.keys()];
    assert.ok(names.includes('agy_run'), '双端必须注册 agy_run');
    assert.ok(names.includes('agy_status') && names.includes('agy_wait') && names.includes('agy_cancel'));
    for (const name of names) {
      assert.doesNotMatch(name, /codex/i, `工具表不得注册 ${name}`);
    }
    // 端到端正向验证：显式点名 codex 的 quote 已被 400 拒绝（见第 1 个用例）。
    assert.equal(names.filter((name) => /^agy_/.test(name)).length >= 4, true);
  } finally {
    dispose();
  }
});
