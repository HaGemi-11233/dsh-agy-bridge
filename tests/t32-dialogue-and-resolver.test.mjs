/**
 * T32 -- dual-end dialogue exporter + session resolver.
 *
 * Contracts under test:
 *   1. Zero third-provider surface: neither module mentions or scans for it, and
 *      the default provider set is exactly `['dsh', 'agy']`.
 *   2. AGY / DSH exports keep the human<->model dialogue only: no `thinking`,
 *      no `tool_calls`, no `SYSTEM_MESSAGE`, no system/tool roles.
 *   3. `turnOffsets` slices a turn byte-exactly, even when a body literally
 *      contains `## User · 2`.
 *   4. The resolver: `provider: 'auto'` detection, `AMBIGUOUS_SESSION_ID` with
 *      `candidates` for a multi-host id, workspace authentication, and reuse of
 *      the `dialogue.md` + `manifest.json` cache.
 *
 * Everything runs in `os.tmpdir()`; no child process, no network, no model call.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_EXPORTER_PROVIDERS,
  DEFAULT_SLICE_MAX_CHARS,
  DIALOGUE_FILE,
  MANIFEST_FILE,
  SCHEMA_VERSION,
  createDialogueExporter,
  exportDialogue,
  extractAgyDialogue,
  extractDshDialogue,
  readDialogueSlice,
  resolveArchiveRoot,
  resolveSessionPaths,
  safeSessionId,
} from '../dsh-plugin/lib/dialogue-exporter.mjs';

import {
  RESOLVER_PROVIDERS,
  createSessionResolver,
  isSameWorkspace,
  normalizeWorkspacePath,
  resolveSession,
} from '../dsh-plugin/lib/session-resolver.mjs';

const LIB_DIR = fileURLToPath(new URL('../dsh-plugin/lib/', import.meta.url));
const sandboxRoot = fs.mkdtempSync(path.join(os.tmpdir(), 't32-dual-'));
let caseSeq = 0;

after(() => {
  fs.rmSync(sandboxRoot, { recursive: true, force: true });
});

/** Fresh, isolated directory for one test case. */
function newCaseDir() {
  caseSeq += 1;
  const dir = path.join(sandboxRoot, `case-${caseSeq}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function dshV4Events() {
  const user = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '公开问题' }] };
  const answer = {
    role: 'assistant', source: { kind: 'model' },
    content: [
      { type: 'reasoning', text: 'private' },
      { type: 'tool-call', text: 'internal command' },
      { type: 'text', text: '公开回答' },
    ],
  };
  return [
    { type: 'session', version: 4 },
    { type: 'agent/inbox/spliced', data: { inserted: [user] } },
    { type: 'user/message', seq: 7, time: 1700000000000, data: user },
    { type: 'user/message', seq: 8, data: { ...user, source: { kind: 'runtime-context' } } },
    { type: 'user/message', seq: 9, data: { ...user, source: { kind: 'unknown' } } },
    { type: 'tool/result', seq: 10, data: { message: answer } },
    { type: 'assistant/message', seq: 11, data: { message: { ...answer, content: answer.content.slice(0, 2) } } },
    { type: 'assistant/message', seq: 12, time: 1700000001000, data: { message: answer } },
  ];
}

test('DSH v4 events only expose public text and preserve the envelope sequence', () => {
  const { turns } = extractDshDialogue(jsonl(dshV4Events()));
  assert.deepEqual(turns.map(({ role, content, sourceSeq }) => [role, content, sourceSeq]), [
    ['user', '公开问题', 7], ['assistant', '公开回答', 12],
  ]);
});

test('DSH v4 refreshes a v1 empty archive with an unchanged source once', async () => {
  const archiveRoot = newCaseDir();
  const sourcePath = path.join(archiveRoot, 'session.v4.jsonl');
  fs.writeFileSync(sourcePath, jsonl(dshV4Events()));
  const request = { provider: 'dsh', sessionId: 'v4-refresh', archiveRoot, sourcePath };
  const first = await exportDialogue(request);
  const old = { ...first.manifest, exporterVersion: 1, turnCount: 0, turnOffsets: [] };
  fs.writeFileSync(first.manifestPath, JSON.stringify(old));
  fs.writeFileSync(first.dialoguePath, '');
  const refreshed = await exportDialogue(request);
  assert.equal(refreshed.turnCount, 2);
  assert.equal(refreshed.manifest.firstTurnAt, '2023-11-14T22:13:20.000Z');
  assert.equal(refreshed.manifest.lastTurnAt, '2023-11-14T22:13:21.000Z');
  assert.equal((await exportDialogue(request)).reused, true);
});

/** Join JSON records into a JSONL transcript. */
function jsonl(records) {
  return `${records.map((record) => JSON.stringify(record)).join('\n')}\n`;
}

function isFileOk(target) {
  try {
    return fs.statSync(target).isFile();
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const AGY_SESSION_ID = 'agy-session-alpha';
const DSH_SESSION_ID = 'dsh-session-beta';
const AGY_WORKSPACE = 'E:/repo/agy-alpha';
const DSH_WORKSPACE = 'E:/repo/dsh-beta';
const AGY_TITLE = 'AGY 登录重构';

/** Bodies of the four exported AGY turns, in order. */
const AGY_BODIES = ['重构登录模块', '先看现有鉴权入口。', '完成：新增 session.js。', '补测试'];

/**
 * AGY transcript mixing human turns, model text and every kind of host noise.
 */
function agyTranscript() {
  return jsonl([
    {
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      content:
        '<USER_REQUEST>重构登录模块</USER_REQUEST>\n<ADDITIONAL_METADATA>{"cwd":"E:/repo/agy-alpha"}</ADDITIONAL_METADATA><USER_SETTINGS_CHANGE>{}</USER_SETTINGS_CHANGE>',
    },
    { step_index: 1, source: 'SYSTEM_MESSAGE', type: 'SYSTEM_MESSAGE', cwd: AGY_WORKSPACE, content: '你是 AGY 系统提示，不应导出' },
    {
      step_index: 2,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      thinking: '内部思考不应导出',
      content: '先看现有鉴权入口。',
    },
    { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', content: '', tool_calls: [{ name: 'read_file' }] },
    { step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', content: '完成：新增 session.js。' },
    { step_index: 5, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>补测试</USER_REQUEST>' },
  ]);
}

/** DSH messages: a body that literally contains a turn heading. */
function dshMessages() {
  return [
    { role: 'system', content: 'SYSTEM_MESSAGE 内部指令不应导出' },
    { role: 'user', content: '请原样保留这一行：\n## User · 2\n不要重排。', seq: 1 },
    { role: 'assistant', content: '好的，已保留。', seq: 2, meta: { final: true } },
    { role: 'tool', content: 'tool_call read_file' },
    { role: 'assistant', content: '已补 tests/t32。', seq: 3 },
  ];
}

// ---------------------------------------------------------------------------
// 1. Zero third-provider surface
// ---------------------------------------------------------------------------

test('双端模块源码不含任何 codex 依赖，默认 provider 仅 dsh + agy', () => {
  for (const name of ['dialogue-exporter.mjs', 'session-resolver.mjs']) {
    const source = fs.readFileSync(path.join(LIB_DIR, name), 'utf8');
    assert.doesNotMatch(source, /codex/i, `${name} 不应出现 codex`);
    assert.ok(!source.includes('.codex'), `${name} 不应出现 .codex 目录`);
    assert.ok(!source.includes('CODEX'), `${name} 不应出现 CODEX_* 常量`);
    // The dual-end bridge must not link a driver or provider home scan module.
    assert.doesNotMatch(source, /from\s+['"][^'"]*drivers?[^'"]*['"]/, `${name} 不应 import drivers`);
  }

  assert.deepEqual([...DEFAULT_EXPORTER_PROVIDERS], ['dsh', 'agy']);
  assert.deepEqual([...RESOLVER_PROVIDERS], ['dsh', 'agy']);

  const exporter = createDialogueExporter();
  assert.deepEqual(exporter.providers, ['dsh', 'agy']);
  assert.equal(exporter.hasProvider('codex'), false);
  assert.equal(exporter.hasProvider('agy'), true);
  assert.throws(() => createDialogueExporter({ providers: ['codex'] }), /UNKNOWN_PROVIDER/);

  const resolver = createSessionResolver({ archiveRoot: newCaseDir() });
  assert.deepEqual(resolver.providers, ['dsh', 'agy']);
  assert.equal(resolver.hasProvider('codex'), false);
  assert.equal(resolver.hasProvider('dsh'), true);

  // Archive root is a bridge-owned directory, never a provider home.
  assert.match(resolveArchiveRoot(), /\.dsh[\\/]bridge-sessions$/);
});

// ---------------------------------------------------------------------------
// 2. AGY export: pure human <-> model dialogue
// ---------------------------------------------------------------------------

test('AGY 导出只保留人机对话：thinking/tool_calls/SYSTEM_MESSAGE 全部丢弃', async () => {
  const root = newCaseDir();
  const raw = agyTranscript();

  // Every noise token really is present in the source transcript.
  for (const noise of ['SYSTEM_MESSAGE', 'read_file', '内部思考', 'tool_calls', 'PLANNER_RESPONSE']) {
    assert.ok(raw.includes(noise), `fixture 应包含噪声 ${noise}`);
  }

  const exported = await exportDialogue({
    provider: 'agy',
    sessionId: AGY_SESSION_ID,
    rawText: raw,
    archiveRoot: root,
    title: AGY_TITLE,
    workspaceRoot: AGY_WORKSPACE,
  });

  assert.equal(exported.ok, true);
  assert.equal(exported.reused, false);
  assert.equal(exported.provider, 'agy');
  assert.equal(exported.turnCount, 4);
  assert.equal(exported.messageCount, 4);

  const markdown = fs.readFileSync(exported.dialoguePath, 'utf8');
  assert.ok(markdown.startsWith(`# ${AGY_TITLE}\n`), 'title heading');
  assert.match(markdown, /## User · 1\n重构登录模块\n/);
  assert.match(markdown, /## AGY · 2\n先看现有鉴权入口。\n/);
  assert.match(markdown, /## AGY · 3\n完成：新增 session\.js。\n/);
  assert.match(markdown, /## User · 4\n补测试\n/);

  for (const noise of ['内部思考', 'read_file', 'SYSTEM_MESSAGE', '系统提示', 'tool_calls', 'PLANNER_RESPONSE']) {
    assert.ok(!markdown.includes(noise), `dialogue.md 不应包含 ${noise}`);
  }

  const manifest = JSON.parse(fs.readFileSync(exported.manifestPath, 'utf8'));
  assert.equal(manifest.schemaVersion, SCHEMA_VERSION);
  assert.equal(manifest.provider, 'agy');
  assert.equal(manifest.providerLabel, 'AGY');
  assert.equal(manifest.sessionId, AGY_SESSION_ID);
  assert.equal(manifest.title, AGY_TITLE);
  assert.equal(manifest.workspaceRoot, AGY_WORKSPACE);
  assert.equal(manifest.complete, true);
  assert.equal(manifest.turnCount, 4);
  assert.equal(manifest.messageCount, 4);
  assert.deepEqual(
    manifest.turnOffsets.map((offset) => offset.role),
    ['user', 'assistant', 'assistant', 'user'],
  );
  assert.deepEqual(
    manifest.turnOffsets.map((offset) => offset.turn),
    [1, 2, 3, 4],
  );

  // Archive layout: <root>/<provider>/<safeSessionId>/{dialogue.md,manifest.json}
  const paths = resolveSessionPaths({ archiveRoot: root, provider: 'agy', sessionId: AGY_SESSION_ID });
  assert.equal(safeSessionId(AGY_SESSION_ID), AGY_SESSION_ID);
  assert.equal(exported.dialoguePath, path.join(root, 'agy', AGY_SESSION_ID, DIALOGUE_FILE));
  assert.equal(exported.manifestPath, path.join(root, 'agy', AGY_SESSION_ID, MANIFEST_FILE));
  assert.equal(paths.dialoguePath, exported.dialoguePath);
});

test('AGY 适配器统计可解释，DSH 导出丢弃 system/tool 角色', async () => {
  const agy = extractAgyDialogue(agyTranscript());
  assert.equal(agy.provider, 'agy');
  assert.deepEqual(
    agy.turns.map((turn) => turn.role),
    ['user', 'assistant', 'assistant', 'user'],
  );
  assert.equal(agy.stats.skipped, 2, 'SYSTEM_MESSAGE + 空 tool_calls 轮');

  const dsh = extractDshDialogue(dshMessages());
  assert.equal(dsh.provider, 'dsh');
  assert.deepEqual(
    dsh.turns.map((turn) => turn.role),
    ['user', 'assistant', 'assistant'],
  );
  assert.equal(dsh.stats.skipped, 2, 'system + tool 角色');

  const root = newCaseDir();
  const exported = await exportDialogue({
    provider: 'dsh',
    sessionId: DSH_SESSION_ID,
    messages: dshMessages(),
    archiveRoot: root,
    title: 'DSH 双端',
    workspaceRoot: DSH_WORKSPACE,
  });
  assert.equal(exported.ok, true);
  assert.equal(exported.turnCount, 3);

  const markdown = fs.readFileSync(exported.dialoguePath, 'utf8');
  assert.match(markdown, /## DSH · 2\n好的，已保留。\n/);
  assert.match(markdown, /## DSH · 3\n已补 tests\/t32。\n/);
  assert.ok(!markdown.includes('内部指令'), 'system 内容不得导出');
  assert.ok(!markdown.includes('tool_call'), 'tool 内容不得导出');
  assert.ok(markdown.includes('## User · 2'), '正文里的字面标题必须原样保留');
});

// ---------------------------------------------------------------------------
// 3. turnOffsets: byte-exact slices
// ---------------------------------------------------------------------------

test('turnOffsets 按轮字节级精确切片，正文里的字面标题不干扰', async () => {
  const root = newCaseDir();
  const exported = await exportDialogue({
    provider: 'agy',
    sessionId: AGY_SESSION_ID,
    rawText: agyTranscript(),
    archiveRoot: root,
    title: AGY_TITLE,
  });
  assert.equal(exported.ok, true);

  const bytes = fs.readFileSync(exported.dialoguePath);
  const offsets = exported.manifest.turnOffsets;
  assert.equal(offsets.length, 4);
  assert.equal(offsets[0].startLine, 3, '第一个标题紧跟标题行与空行');

  for (const offset of offsets) {
    const chunk = bytes.subarray(offset.startByte, offset.endByte).toString('utf8');
    assert.ok(chunk.startsWith(`## ${offset.heading} · ${offset.turn}\n`), `turn ${offset.turn} 标题`);
    assert.ok(chunk.endsWith('\n'), `turn ${offset.turn} 结尾换行`);
    assert.equal(chunk, `## ${offset.heading} · ${offset.turn}\n${AGY_BODIES[offset.turn - 1]}\n`);
  }
  for (let index = 1; index < offsets.length; index += 1) {
    assert.ok(offsets[index].startByte > offsets[index - 1].endByte, '区间不重叠');
  }

  const single = readDialogueSlice({
    provider: 'agy',
    sessionId: AGY_SESSION_ID,
    archiveRoot: root,
    turn: 2,
  });
  assert.equal(single.ok, true);
  assert.equal(single.text, '## AGY · 2\n先看现有鉴权入口。\n');
  assert.deepEqual(single.returnedRange, { fromTurn: 2, toTurn: 2 });
  assert.equal(single.totalTurns, 4);
  assert.equal(single.truncated, false);

  const range = readDialogueSlice({
    provider: 'agy',
    sessionId: AGY_SESSION_ID,
    archiveRoot: root,
    fromTurn: 1,
    toTurn: 2,
  });
  assert.equal(range.ok, true);
  assert.equal(range.text, '## User · 1\n重构登录模块\n\n## AGY · 2\n先看现有鉴权入口。\n');
  assert.deepEqual(range.returnedRange, { fromTurn: 1, toTurn: 2 });
  assert.deepEqual(
    range.turns.map((turn) => turn.turn),
    [1, 2],
  );

  // 字面标题：第 1 轮正文含 `## User · 2`，但第 2 轮切片必须从真实标题开始。
  const dshRoot = newCaseDir();
  const dshExport = await exportDialogue({
    provider: 'dsh',
    sessionId: DSH_SESSION_ID,
    messages: dshMessages(),
    archiveRoot: dshRoot,
  });
  const literalTurn = readDialogueSlice({
    provider: 'dsh',
    sessionId: DSH_SESSION_ID,
    archiveRoot: dshRoot,
    turn: 1,
  });
  assert.equal(literalTurn.ok, true);
  assert.ok(literalTurn.text.includes('## User · 2'), '正文里的字面标题应保留在切片内');

  const realTurn = readDialogueSlice({
    provider: 'dsh',
    sessionId: DSH_SESSION_ID,
    archiveRoot: dshRoot,
    turn: 2,
  });
  assert.equal(realTurn.ok, true);
  assert.equal(realTurn.text, '## DSH · 2\n好的，已保留。\n');
  assert.equal(realTurn.turns.length, 1);
  assert.equal(realTurn.turns[0].heading, 'DSH');
  assert.ok(realTurn.text.startsWith(`## ${realTurn.turns[0].heading} · 2\n`), '不得被正文标题误导');

  const outOfRange = readDialogueSlice({
    provider: 'dsh',
    sessionId: DSH_SESSION_ID,
    archiveRoot: dshRoot,
    turn: 9,
  });
  assert.equal(outOfRange.ok, false);
  assert.equal(outOfRange.error, 'TURN_NOT_FOUND');
  assert.equal(dshExport.turnCount, 3);
});

// ---------------------------------------------------------------------------
// 3b. 截断精确续读：nextLine / nextTurn
// ---------------------------------------------------------------------------

/**
 * 手工构造一份可逐行推演的归档：第 2 轮是多行正文，且含中文与 emoji。
 *
 * dialogue.md 行号（1-based）：
 *   1 `# 续读夹具`   2 空行
 *   3 `## User · 1`  4 正文（单行）
 *   5 空行
 *   6 `## AGY · 2`   7 `好的。`  8 空行  9 `第一步：…😀…`  10 `第二步：补测试。`
 */
function writeContinuationArchive() {
  const dir = newCaseDir();
  const dialoguePath = path.join(dir, 'dialogue.md');
  const lines = [
    '# 续读夹具',
    '',
    '## User · 1',
    '第一轮：请把登录模块拆成 3 个文件。',
    '',
    '## AGY · 2',
    '好的。',
    '',
    '第一步：抽出 session.js（含 😀 emoji 边界）。',
    '第二步：补测试。',
  ];
  fs.writeFileSync(dialoguePath, `${lines.join('\n')}\n`, 'utf8');

  const lineStarts = [];
  let byteLength = 0;
  for (const line of lines) {
    lineStarts.push(byteLength);
    byteLength += Buffer.byteLength(line, 'utf8') + 1;
  }
  lineStarts.push(byteLength);

  const turnOffsets = [
    { turn: 1, role: 'user', heading: 'User', startLine: 3, endLine: 4 },
    { turn: 2, role: 'assistant', heading: 'AGY', startLine: 6, endLine: 10 },
  ].map((entry) => ({
    ...entry,
    startByte: lineStarts[entry.startLine - 1],
    endByte: lineStarts[entry.endLine],
  }));

  const manifest = {
    version: 1,
    provider: 'agy',
    sessionId: 'slice-continuation',
    title: '续读夹具',
    lineCount: lines.length,
    byteLength,
    turnCount: turnOffsets.length,
    turnOffsets,
  };
  return { dialoguePath, manifest, lines };
}

function sliceContinuation(archive, options = {}) {
  return readDialogueSlice({ dialoguePath: archive.dialoguePath, manifest: archive.manifest, ...options });
}

test('截断切片给出精确续读坐标 nextLine/nextTurn（轮间、轮内、行中、emoji 边界）', () => {
  assert.equal(DEFAULT_SLICE_MAX_CHARS, 12_000, '默认切片预算不得漂移');
  const archive = writeContinuationArchive();

  /* ── 未截断：绝不出现续读字段，returnedRange 语义不变 ── */
  const whole = sliceContinuation(archive);
  assert.equal(whole.ok, true);
  assert.equal(whole.truncated, false);
  assert.deepEqual(whole.returnedRange, { fromTurn: 1, toTurn: 2 });
  assert.equal('nextLine' in whole, false, '未截断时不得出现 nextLine');
  assert.equal('nextTurn' in whole, false, '未截断时不得出现 nextTurn');
  const full = whole.text;
  const page = (charOffset, maxChars = 5) => sliceContinuation(archive, { charOffset, maxChars });
  let joined = '';
  while (joined.length < whole.text.length) {
    const next = page(joined.length);
    assert.equal(next.ok, true);
    assert.ok(next.text.length > 0 && next.text.length <= 5);
    assert.equal(next.text.isWellFormed(), true);
    joined += next.text;
    assert.equal(next.nextCharOffset, next.truncated ? joined.length : undefined);
  }
  assert.equal(joined, whole.text);
  const emojiOffset = whole.text.indexOf('😀');
  assert.ok(emojiOffset > 0);
  assert.equal(page(emojiOffset, 1).error, 'CHAR_BUDGET_TOO_SMALL');
  for (const bad of [-1, 1.5, '5', emojiOffset + 1, joined.length + 1]) {
    assert.equal(page(bad).error, 'INVALID_CHAR_OFFSET');
  }

  assert.equal(
    full,
    '## User · 1\n第一轮：请把登录模块拆成 3 个文件。\n\n## AGY · 2\n好的。\n\n第一步：抽出 session.js（含 😀 emoji 边界）。\n第二步：补测试。\n',
  );

  /* ── ① 轮间截断：正好停在下一轮标题之前 ── */
  const turnBoundary = sliceContinuation(archive, { maxChars: full.indexOf('## AGY · 2') });
  assert.equal(turnBoundary.truncated, true);
  assert.deepEqual(turnBoundary.returnedRange, { fromTurn: 1, toTurn: 2 }, 'returnedRange 仍是请求区间');
  assert.equal(turnBoundary.nextTurn, 2, '首个未完整返回的轮次就是该轮本身');
  assert.equal(turnBoundary.nextLine, 6, '该轮标题行未被返回');
  assert.notEqual(turnBoundary.nextTurn, turnBoundary.returnedRange.toTurn + 1, '严禁用 toTurn + 1 猜续读轮次');

  /* ── ② 轮内截断（第 2 轮正文第二行中段）── */
  const midLine = sliceContinuation(archive, { maxChars: full.indexOf('第一步') + 4 });
  assert.equal(midLine.truncated, true);
  assert.equal(midLine.nextTurn, 2, '轮内截断允许重读该轮');
  assert.equal(midLine.nextLine, 9, '首个未完整返回的物理行');
  assert.ok(full.startsWith(midLine.text), '截断必须只是原正文的前缀');
  assert.notEqual(midLine.nextTurn, midLine.returnedRange.toTurn + 1);

  /* ── ③ 在 emoji 之前收尾，下一页从完整字符开始 ── */
  const midEmoji = sliceContinuation(archive, { maxChars: full.indexOf('😀') + 1 });
  assert.equal(midEmoji.truncated, true);
  assert.equal(midEmoji.nextLine, 9, 'emoji 所在行未被完整返回');
  assert.equal(midEmoji.nextTurn, 2);
  assert.equal(midEmoji.nextCharOffset, full.indexOf('😀'));
  assert.equal(midEmoji.text.isWellFormed(), true);
  assert.equal(page(midEmoji.nextCharOffset, 2).text, '😀');
  const reReadLines = fs.readFileSync(archive.dialoguePath, 'utf8').split('\n');
  assert.ok(reReadLines[8].includes('😀'), '从 nextLine 重读能拿到完整 emoji 行');

  /* ── ④ 单轮切片（returnedRange 为 {2,2}）：仍按真实截断点给坐标 ── */
  const single = sliceContinuation(archive, { turn: 2, maxChars: 40 });
  assert.equal(single.ok, true);
  assert.deepEqual(single.returnedRange, { fromTurn: 2, toTurn: 2 });
  assert.equal(single.truncated, true);
  assert.equal(single.nextTurn, 2);
  assert.equal(single.nextLine, 9);
  // 从 nextLine 重读该行，能无缝接上切片末尾（切片本身停在行中）。
  assert.ok(reReadLines.slice(8).join('\n').startsWith(single.text.slice('## AGY · 2\n好的。\n\n'.length)));

  /* ── ⑤ 预算充足 → 不截断、无续读字段 ── */
  const roomy = sliceContinuation(archive, { turn: 2, maxChars: 10_000 });
  assert.equal(roomy.truncated, false);
  assert.equal('nextLine' in roomy, false);
  assert.equal('nextTurn' in roomy, false);
});

test('resolver 完整透传 nextLine/nextTurn，并与切片层逐字段一致', async () => {
  const roots = makeRoots();
  writeAgyTranscript(roots.agyBrainRoot, 'slice-resolver', agyTranscript());
  const resolver = createSessionResolver({
    archiveRoot: roots.archiveRoot,
    agyBrainRoot: roots.agyBrainRoot,
    dshSessionsRoot: roots.dshSessionsRoot,
  });
  const recent = await resolver.quoteSessionDialogue({ sessionId:'slice-resolver', lastTurns:2 });
  assert.deepEqual(recent.returnedRange, { fromTurn:3, toTurn:4 });
  const explicit = await resolver.quoteSessionDialogue({ sessionId:'slice-resolver', lastTurns:2, fromTurn:1, toTurn:1 });
  assert.deepEqual(explicit.returnedRange, { fromTurn:1, toTurn:1 });

  const truncated = await resolver.quoteSessionDialogue({ sessionId: 'slice-resolver', maxChars: 35 });
  assert.equal(truncated.ok, true);
  assert.equal(truncated.view, 'dialogue');
  assert.equal(truncated.truncated, true);
  assert.equal(truncated.text.length, 35);
  assert.deepEqual(truncated.returnedRange, { fromTurn: 1, toTurn: 4 }, 'returnedRange 仍是请求区间');
  assert.equal(truncated.nextTurn, 2, '首个未完整返回的轮次');
  assert.equal(truncated.nextLine, 7);

  const paths = resolveSessionPaths({ archiveRoot: roots.archiveRoot, provider: 'agy', sessionId: 'slice-resolver' });
  const manifest = JSON.parse(fs.readFileSync(paths.manifestPath, 'utf8'));
  const direct = readDialogueSlice({ dialoguePath: paths.dialoguePath, manifest, maxChars: 35 });
  assert.equal(direct.nextLine, truncated.nextLine, 'resolver 必须完整透传 nextLine');
  assert.equal(direct.nextTurn, truncated.nextTurn, 'resolver 必须完整透传 nextTurn');

  // 切片从第 1 轮起始行开始（标题两行不属于任何轮），所以前缀也从那一行起算。
  const dialogueLines = fs.readFileSync(paths.dialoguePath, 'utf8').split('\n');
  const firstStart = manifest.turnOffsets[0].startLine;
  const prefix = `${dialogueLines.slice(firstStart - 1, truncated.nextLine - 1).join('\n')}\n`;
  assert.ok(truncated.text.startsWith(prefix), 'nextLine 之前的行都已完整返回');
  assert.ok(truncated.text.length > prefix.length, 'nextLine 那一行确实只返回了一部分');

  const complete = await resolver.quoteSessionDialogue({ sessionId: 'slice-resolver' });
  assert.equal(complete.ok, true);
  assert.equal(complete.truncated, false);
  assert.equal('nextLine' in complete, false);
  assert.equal('nextTurn' in complete, false);
});

test('同源重复导出命中 dialogue.md + manifest.json 缓存，force 才重写', async () => {
  const root = newCaseDir();
  const raw = agyTranscript();
  const base = {
    provider: 'agy',
    sessionId: AGY_SESSION_ID,
    rawText: raw,
    archiveRoot: root,
    title: AGY_TITLE,
  };

  const first = await exportDialogue(base);
  assert.equal(first.reused, false);
  const firstMarkdown = fs.readFileSync(first.dialoguePath, 'utf8');
  const firstManifest = JSON.parse(fs.readFileSync(first.manifestPath, 'utf8'));

  const second = await exportDialogue(base);
  assert.equal(second.reused, true, '同源同样本应复用缓存');
  assert.equal(second.manifest.updatedAt, firstManifest.updatedAt);
  assert.equal(fs.readFileSync(second.dialoguePath, 'utf8'), firstMarkdown);

  const forced = await exportDialogue({ ...base, force: true });
  assert.equal(forced.reused, false, 'force 必须重写');
  assert.equal(forced.manifest.turnCount, 4);

  // A changed source invalidates the cache.
  const changed = await exportDialogue({ ...base, rawText: `${raw}${JSON.stringify({ step_index: 6, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>再来一轮</USER_REQUEST>' })}\n` });
  assert.equal(changed.reused, false);
  assert.equal(changed.turnCount, 5);
});

// ---------------------------------------------------------------------------
// 4. Session resolver
// ---------------------------------------------------------------------------

function makeRoots() {
  const base = newCaseDir();
  const roots = {
    archiveRoot: path.join(base, 'archive'),
    agyBrainRoot: path.join(base, 'agy-brain'),
    dshSessionsRoot: path.join(base, 'dsh-sessions'),
  };
  fs.mkdirSync(roots.archiveRoot, { recursive: true });
  fs.mkdirSync(roots.agyBrainRoot, { recursive: true });
  fs.mkdirSync(roots.dshSessionsRoot, { recursive: true });
  return roots;
}

function writeAgyTranscript(brainRoot, sessionId, text) {
  const dir = path.join(brainRoot, sessionId, '.system_generated', 'logs');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'transcript_full.jsonl');
  fs.writeFileSync(file, text, 'utf8');
  return file;
}

function writeDshSession(sessionsRoot, sessionId, records) {
  fs.mkdirSync(sessionsRoot, { recursive: true });
  const file = path.join(sessionsRoot, `${sessionId}.jsonl`);
  fs.writeFileSync(file, jsonl(records), 'utf8');
  return file;
}

test('resolver: provider 省略即 auto，单宿主可识别且透出工作区', async () => {
  const roots = makeRoots();
  const livePath = writeAgyTranscript(roots.agyBrainRoot, 'auto-agy-only', agyTranscript());

  const resolved = await resolveSession({
    sessionId: 'auto-agy-only',
    archiveRoot: roots.archiveRoot,
    agyBrainRoot: roots.agyBrainRoot,
    dshSessionsRoot: roots.dshSessionsRoot,
  });

  assert.equal(resolved.ok, true);
  assert.equal(resolved.provider, 'agy');
  assert.equal(resolved.source, 'live');
  assert.equal(resolved.sourcePath, livePath);
  assert.equal(resolved.workspaceRoot.toLowerCase(), AGY_WORKSPACE.toLowerCase());
  assert.equal(resolved.archived, false);

  // Explicit single-provider mode behaves the same here.
  const explicit = await resolveSession({
    sessionId: 'auto-agy-only',
    provider: 'agy',
    archiveRoot: roots.archiveRoot,
    agyBrainRoot: roots.agyBrainRoot,
    dshSessionsRoot: roots.dshSessionsRoot,
  });
  assert.equal(explicit.ok, true);
  assert.equal(explicit.provider, 'agy');

  // DSH-only id is found through its own root.
  writeDshSession(roots.dshSessionsRoot, 'auto-dsh-only', [
    { role: 'user', content: 'DSH 会话问题', cwd: DSH_WORKSPACE },
    { role: 'assistant', content: 'DSH 会话回答' },
  ]);
  const dshResolved = await resolveSession({
    sessionId: 'auto-dsh-only',
    archiveRoot: roots.archiveRoot,
    agyBrainRoot: roots.agyBrainRoot,
    dshSessionsRoot: roots.dshSessionsRoot,
  });
  assert.equal(dshResolved.ok, true);
  assert.equal(dshResolved.provider, 'dsh');
  assert.equal(dshResolved.workspaceRoot.toLowerCase(), DSH_WORKSPACE.toLowerCase());

  const missing = await resolveSession({
    sessionId: 'nobody-owns-this',
    archiveRoot: roots.archiveRoot,
    agyBrainRoot: roots.agyBrainRoot,
    dshSessionsRoot: roots.dshSessionsRoot,
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'SESSION_NOT_FOUND');
});

test('resolver: 多宿主同 ID 返回 AMBIGUOUS_SESSION_ID 且 candidates 齐备', async () => {
  const roots = makeRoots();
  writeAgyTranscript(roots.agyBrainRoot, 'shared-id', agyTranscript());
  writeDshSession(roots.dshSessionsRoot, 'shared-id', [
    { role: 'user', content: '同 ID 的 DSH 会话', cwd: DSH_WORKSPACE },
    { role: 'assistant', content: '收到。' },
  ]);

  const resolver = createSessionResolver({
    archiveRoot: roots.archiveRoot,
    agyBrainRoot: roots.agyBrainRoot,
    dshSessionsRoot: roots.dshSessionsRoot,
  });

  const ambiguous = await resolver.resolveSession({ sessionId: 'shared-id' });
  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.code, 'AMBIGUOUS_SESSION_ID');
  assert.equal(ambiguous.sessionId, 'shared-id');
  assert.equal(ambiguous.candidates.length, 2);
  assert.deepEqual(
    ambiguous.candidates.map((candidate) => candidate.provider).sort(),
    ['agy', 'dsh'],
  );
  for (const candidate of ambiguous.candidates) {
    assert.equal(candidate.sessionId, 'shared-id');
    assert.equal(typeof candidate.dialoguePath, 'string');
    assert.equal(typeof candidate.manifestPath, 'string');
  }

  assert.equal((await resolver.resolveSession({ sessionId: 'shared-id', provider: 'agy' })).provider, 'agy');
  assert.equal((await resolver.resolveSession({ sessionId: 'shared-id', provider: 'dsh' })).provider, 'dsh');

  const disabled = await resolver.resolveSession({ sessionId: 'shared-id', provider: 'codex' });
  assert.equal(disabled.ok, false);
  assert.equal(disabled.code, 'UNKNOWN_PROVIDER');

  const trimmed = createSessionResolver({
    providers: ['agy'],
    archiveRoot: roots.archiveRoot,
    agyBrainRoot: roots.agyBrainRoot,
  });
  assert.deepEqual(trimmed.providers, ['agy']);
  assert.equal((await trimmed.resolveSession({ sessionId: 'shared-id', provider: 'dsh' })).code, 'PROVIDER_DISABLED');
  assert.equal((await trimmed.resolveSession({ sessionId: 'shared-id' })).provider, 'agy');
});

test('resolver: 工作区鉴权归一化后边界精确，越界与伪造都被拒绝', async () => {
  const roots = makeRoots();
  writeAgyTranscript(roots.agyBrainRoot, 'ws-session', agyTranscript());

  const resolver = createSessionResolver({
    archiveRoot: roots.archiveRoot,
    agyBrainRoot: roots.agyBrainRoot,
    dshSessionsRoot: roots.dshSessionsRoot,
  });

  // Case / separator differences are the same workspace.
  const allowed = await resolver.resolveSession({
    sessionId: 'ws-session',
    allowedWorkspaces: ['E:\\Repo\\Agy-Alpha'],
  });
  assert.equal(allowed.ok, true);
  assert.equal(allowed.workspaceRoot.toLowerCase(), AGY_WORKSPACE.toLowerCase());

  // A sibling that only shares a prefix is a different workspace.
  const prefixOnly = await resolver.resolveSession({
    sessionId: 'ws-session',
    allowedWorkspaces: ['E:/repo/agy-alpha-2'],
  });
  assert.equal(prefixOnly.ok, false);
  assert.equal(prefixOnly.code, 'WORKSPACE_SCOPE_DENIED');
  assert.equal(prefixOnly.reason, 'NOT_IN_ALLOWED');
  assert.equal(prefixOnly.sessionWorkspaceRoot.toLowerCase(), AGY_WORKSPACE.toLowerCase());

  // A caller claiming the wrong workspace is refused.
  const claimed = await resolver.resolveSession({ sessionId: 'ws-session', workspaceRoot: 'E:/repo/other' });
  assert.equal(claimed.ok, false);
  assert.equal(claimed.code, 'WORKSPACE_SCOPE_DENIED');
  assert.equal(claimed.reason, 'CLAIMED_MISMATCH');

  assert.equal(normalizeWorkspacePath('E:\\Repo\\Agy-Alpha\\'), 'e:/repo/agy-alpha');
  assert.equal(isSameWorkspace('E:\\Repo\\Agy-Alpha', 'e:/repo/agy-alpha'), true);
  assert.equal(isSameWorkspace('E:/repo/agy-alpha', 'E:/repo/agy-alpha-2'), false);
  assert.equal(isSameWorkspace('', ''), false);
});

test('resolver: 归档 dialogue.md + manifest.json 落盘、按轮切片、二次调用复用', async () => {
  const roots = makeRoots();
  writeAgyTranscript(roots.agyBrainRoot, 'quote-session', agyTranscript());

  const resolver = createSessionResolver({
    archiveRoot: roots.archiveRoot,
    agyBrainRoot: roots.agyBrainRoot,
    dshSessionsRoot: roots.dshSessionsRoot,
  });

  const first = await resolver.quoteSessionDialogue({ sessionId: 'quote-session', turn: 2 });
  assert.equal(first.ok, true);
  assert.equal(first.provider, 'agy');
  assert.equal(first.view, 'dialogue');
  assert.equal(first.reused, false);
  assert.equal(first.totalTurns, 4);
  assert.equal(first.text, '## AGY · 2\n先看现有鉴权入口。\n');
  assert.deepEqual(first.returnedRange, { fromTurn: 2, toTurn: 2 });

  const paths = resolveSessionPaths({ archiveRoot: roots.archiveRoot, provider: 'agy', sessionId: 'quote-session' });
  assert.equal(isFileOk(paths.dialoguePath), true);
  assert.equal(isFileOk(paths.manifestPath), true);
  assert.equal(first.dialoguePath, paths.dialoguePath);

  const manifest = JSON.parse(fs.readFileSync(paths.manifestPath, 'utf8'));
  assert.equal(manifest.provider, 'agy');
  assert.equal(manifest.turnCount, 4);
  assert.equal(manifest.workspaceRoot.toLowerCase(), AGY_WORKSPACE.toLowerCase());

  const bytes = fs.readFileSync(paths.dialoguePath);
  for (const offset of manifest.turnOffsets) {
    const chunk = bytes.subarray(offset.startByte, offset.endByte).toString('utf8');
    assert.equal(chunk, `## ${offset.heading} · ${offset.turn}\n${AGY_BODIES[offset.turn - 1]}\n`);
  }

  const second = await resolver.quoteSessionDialogue({ sessionId: 'quote-session', turn: 2 });
  assert.equal(second.ok, true);
  assert.equal(second.reused, true, '第二次调用必须复用缓存');
  assert.equal(second.text, first.text);

  // Whole-dialogue view slices every turn in order.
  const whole = await resolver.quoteSessionDialogue({ sessionId: 'quote-session' });
  assert.equal(whole.ok, true);
  assert.deepEqual(whole.returnedRange, { fromTurn: 1, toTurn: 4 });
  assert.equal(whole.turns.length, 4);
});

test('resolver: 内存 bridge store 会话按需归档并可复用', async () => {
  const roots = makeRoots();
  const store = {
    sessions: new Map([
      [
        'store-gamma',
        {
          workspaceRoot: 'E:/repo/store-gamma',
          title: 'store 会话',
          messages: [
            { role: 'user', content: 'store 问题', seq: 1 },
            { role: 'assistant', content: 'store 回答', seq: 2, meta: { final: true } },
          ],
        },
      ],
    ]),
  };

  const resolver = createSessionResolver({
    archiveRoot: roots.archiveRoot,
    agyBrainRoot: roots.agyBrainRoot,
    dshSessionsRoot: roots.dshSessionsRoot,
    bridgeStore: store,
  });

  const resolved = await resolver.resolveSession({ sessionId: 'store-gamma' });
  assert.equal(resolved.ok, true);
  assert.equal(resolved.provider, 'dsh');
  assert.equal(resolved.source, 'store');
  assert.equal(resolved.workspaceRoot, 'E:/repo/store-gamma');
  assert.equal(resolved.title, 'store 会话');

  const quoted = await resolver.quoteSessionDialogue({ sessionId: 'store-gamma' });
  assert.equal(quoted.ok, true);
  assert.equal(quoted.text, '## User · 1\nstore 问题\n\n## DSH · 2\nstore 回答\n');

  const again = await resolver.quoteSessionDialogue({ sessionId: 'store-gamma' });
  assert.equal(again.ok, true);
  assert.equal(again.reused, true);

  const paths = resolveSessionPaths({ archiveRoot: roots.archiveRoot, provider: 'dsh', sessionId: 'store-gamma' });
  assert.equal(isFileOk(paths.dialoguePath), true);
  assert.equal(isFileOk(paths.manifestPath), true);
});
