import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BridgeStore,
  normalizeCwdForCompare,
  pickAutoResumeConversation,
} from '../dsh-plugin/lib/bridge-store.mjs';
import { capOutputWithSpill } from '../dsh-plugin/lib/dsh-tools.mjs';

test('BridgeStore notifications ring buffer, unread count, and markRead', () => {
  const store = new BridgeStore();
  for (let i = 0; i < 5; i++) {
    store.addNotification({ title: `t${i}`, message: `m${i}`, kind: 'progress' });
  }
  assert.equal(store.unreadCount(), 5);
  const first = store.listNotifications({ unreadOnly: true, markRead: true, limit: 2 });
  assert.equal(first.length, 2);
  assert.equal(first[0].title, 't3');
  assert.equal(store.unreadCount(), 3);
});

test('BridgeStore blocking ask & approve resolve and timeout', async () => {
  const store = new BridgeStore();
  const ask = store.createAsk({ question: 'Proceed?', options: ['yes', 'no'], timeoutMs: 5000 });
  const replyRes = store.replyAsk(ask.id, { answer: 'yes', responder: 'dsh-s1' });
  assert.equal(replyRes.found, true);
  assert.equal(replyRes.alreadySettled, false);
  const settledAsk = await ask.promise;
  assert.equal(settledAsk.status, 'answered');
  assert.equal(settledAsk.answer, 'yes');
  assert.equal(settledAsk.timedOut, false);

  const apr = store.createApproval({ action: 'delete tmp', risk: 'high', timeoutMs: 5000 });
  const decRes = store.decideApproval(apr.id, { decision: 'allow', reason: 'safe' });
  assert.equal(decRes.found, true);
  const settledApr = await apr.promise;
  assert.equal(settledApr.status, 'allowed');
  assert.equal(settledApr.decision, 'allow');

  // Timeout check (clamped minimum 1000ms) enters expired_wait with late-reply window.
  // Node 20 的 node:test 在仅剩 unref() 定时器时会提前排空事件循环，这里保活等待超时落盘。
  const keep = setInterval(() => {}, 1000);
  let timedOut;
  try {
    const askTimeout = store.createAsk({ question: 'Quick?', timeoutMs: 1000 });
    timedOut = await askTimeout.promise;
    assert.equal(timedOut.status, 'expired_wait');
    assert.equal(timedOut.timedOut, true);
    assert.equal(timedOut.canLateReply, true);

    // Late reply within window succeeds and can be collected via waitForAsk
    const lateRes = store.replyAsk(askTimeout.id, { answer: 'Late answer', responder: 'dsh-late' });
    assert.equal(lateRes.found, true);
    assert.equal(lateRes.alreadySettled, false);
    assert.equal(lateRes.lateReply, true);

    const collected = await store.waitForAsk(askTimeout.id, { timeoutMs: 0 });
    assert.equal(collected.status, 'answered');
    assert.equal(collected.answer, 'Late answer');
    assert.equal(collected.lateReply, true);
  } finally {
    clearInterval(keep);
  }
});

test('BridgeStore steer queue drains atomically including wildcard', () => {
  const store = new BridgeStore();
  store.enqueueSteer({ conversationId: 'conv-1', message: 'focus A', mode: 'user' });
  store.enqueueSteer({ conversationId: '*', message: 'global rule', mode: 'system' });
  store.enqueueSteer({ conversationId: 'conv-2', message: 'focus B', mode: 'user' });

  const drained1 = store.pollSteer('conv-1');
  assert.equal(drained1.length, 2);
  assert.deepEqual(
    drained1.map((i) => i.message),
    ['focus A', 'global rule'],
  );
  assert.deepEqual(store.pollSteer('conv-1'), []);

  const drained2 = store.pollSteer('conv-2');
  assert.equal(drained2.length, 1);
  assert.equal(drained2[0].message, 'focus B');
});

test('BridgeStore renderPromptContext protects Prefix Cache by skipping notifications and prompted asks by default', () => {
  const store = new BridgeStore();
  assert.equal(store.renderPromptContext('s1'), '');

  // Unread notifications do NOT mutate systemPrompt by default
  store.addNotification({ title: 'Alert {{var}}', message: 'Check {{broken}}', sessionId: 's1' });
  assert.equal(store.renderPromptContext('s1'), '');

  // Explicit opt-in still renders notifications safely with {{mustache}} preserved
  const withNotify = store.renderPromptContext('s1', { includeNotifications: true });
  assert.match(withNotify, /AGY Bilateral Bridge Inbox/);
  assert.match(withNotify, /\{\{var\}\}/);
  assert.match(withNotify, /\{\{broken\}\}/);

  // Unprompted ask renders; once marked prompted (sent via user message), it stops mutating systemPrompt
  const ask = store.createAsk({ question: 'Need confirm {{k}}?', sessionId: 's1', timeoutMs: 5000 });
  const digest = store.renderPromptContext('s1');
  assert.match(digest, /Need confirm \{\{k\}\}\?/);
  store.markAskPrompted(ask.id);
  assert.equal(store.renderPromptContext('s1'), '');

  store.dispose();
});

test('BridgeStore renderPromptContext isolates by sessionId and enforces notification soft TTL', () => {
  const store = new BridgeStore({ notificationTtlMs: 60_000 });
  store.addNotification({ title: 'For S1', message: 'only s1', sessionId: 's1' });
  store.addNotification({ title: 'Broadcast', message: 'all sessions', sessionId: '' });
  store.createAsk({ question: 'Ask S1?', sessionId: 's1', timeoutMs: 5000 });

  const s1Digest = store.renderPromptContext('s1', { includeNotifications: true });
  assert.match(s1Digest, /For S1/);
  assert.match(s1Digest, /Broadcast/);
  assert.match(s1Digest, /Ask S1\?/);

  const s2Digest = store.renderPromptContext('s2', { includeNotifications: true });
  assert.doesNotMatch(s2Digest, /For S1/);
  assert.doesNotMatch(s2Digest, /Ask S1\?/);
  assert.match(s2Digest, /Broadcast/);

  // After soft TTL expires, unread notifications stop polluting prompt context but remain in inbox
  const futureNow = Date.now() + 120_000;
  const expiredDigest = store.renderPromptContext('s2', { now: futureNow, includeNotifications: true });
  assert.equal(expiredDigest, '');
  assert.equal(store.listNotifications({ unreadOnly: true }).length, 2);

  // listNotifications also supports sessionId scoping
  assert.equal(store.listNotifications({ unreadOnly: true, sessionId: 's2' }).length, 1);

  store.dispose();
});

test('capOutputWithSpill truncates oversized AGY output and spills full text to disk', () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-agy-spill-'));
  try {
    const shortRes = capOutputWithSpill('hello', { maxChars: 500, outputDir: tmpDir });
    assert.equal(shortRes.truncated, false);
    assert.equal(shortRes.text, 'hello');
    assert.equal(shortRes.outputFile, '');

    const longText = 'A'.repeat(1500) + 'END_MARKER';
    const bigRes = capOutputWithSpill(longText, { maxChars: 600, conversationId: 'conv-big', outputDir: tmpDir });
    assert.equal(bigRes.truncated, true);
    assert.equal(bigRes.totalChars, longText.length);
    assert.ok(bigRes.outputFile && existsSync(bigRes.outputFile));
    assert.equal(readFileSync(bigRes.outputFile, 'utf8'), longText);
    assert.match(bigRes.text, /已截断/);
    assert.match(bigRes.text, /END_MARKER/);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('renderPromptContext: 可信工具说明在 untrusted 块外，块内只保留数据', () => {
  const store = new BridgeStore();
  try {
    const apr = store.createApproval({ sessionId: 's1', action: 'write_file', detail: 'D:\\workspace\\demo\\a.md', risk: 'high', timeoutMs: 5000 });
    const digest = store.renderPromptContext('s1');
    const open = '<untrusted_agy_payload>';
    const close = '</untrusted_agy_payload>';
    const start = digest.lastIndexOf(open);   // 说明句里也含字面标签，必须取真正的包裹起点
    const end = digest.indexOf(close);
    assert.ok(start >= 0 && end > start, '必须包含 untrusted 包装');
    const outside = digest.slice(0, start) + digest.slice(end);
    const inside = digest.slice(start + open.length, end);
    assert.match(outside, /agy_bridge_reply/, '调用说明必须在可信区');
    assert.match(outside, /no proxy approval/, '必须带禁代审批护栏');
    assert.ok(!inside.includes('agy_bridge_reply'), '块内不得出现工具调用指令');
    assert.ok(!inside.includes('agy_bridge_inbox'), '块内不得出现工具调用指令');
    assert.ok(!/call\s+`/i.test(inside), '块内不得出现 call ... 祈使句');
    assert.ok(inside.includes(apr.id), '块内仍应包含待办数据本身');
  } finally {
    store.dispose();
  }
});


test('pickAutoResumeConversation: 热缓存窗口与 5 条护栏', () => {
  const last = {
    conversationId: 'conv-a',
    cwd: 'D:\\workspace\\demo\\repo',
    model: 'gemini-4-neon-medium',
    complexity: 'complex',
    lastCompletedAt: 1_000_000,
    turnCount: 1,
  };
  const at = (delta) => 1_000_000 + delta;
  const ok = pickAutoResumeConversation({
    last, now: at(299_000), cwd: last.cwd, expectedModel: last.model,
  });
  assert.equal(ok.conversationId, 'conv-a', '299s 应命中自动续接（5 分钟窗口）');
  assert.equal(ok.reason, 'auto');
  assert.equal(
    pickAutoResumeConversation({ last, now: at(301_000), cwd: last.cwd }).reason,
    'idle-window',
    '301s 超出 5 分钟窗口',
  );
  assert.equal(
    pickAutoResumeConversation({ last, now: at(1000), cwd: 'd:/workspace/demo/repo/' }).conversationId,
    'conv-a',
    '盘符/斜杠/大小写归一后应视作同一工作区',
  );
  assert.equal(pickAutoResumeConversation({ last, now: at(1000), cwd: 'D:\\other' }).reason, 'cwd-mismatch');
  assert.equal(
    pickAutoResumeConversation({ last, now: at(1000), cwd: last.cwd, model: 'gemini-4-hydrogen-low' }).reason,
    'model-mismatch',
  );
  assert.equal(
    pickAutoResumeConversation({ last, now: at(1000), cwd: last.cwd, expectedModel: 'gemini-4-carbon-medium' }).reason,
    'complexity-model-mismatch',
  );
  assert.equal(
    pickAutoResumeConversation({ last: { ...last, turnCount: 4 }, now: at(1000), cwd: last.cwd }).reason,
    'turn-cap',
  );
  assert.equal(
    pickAutoResumeConversation({ last, now: at(1000), cwd: last.cwd, resume: false }).reason,
    'resume-disabled',
  );
  assert.equal(pickAutoResumeConversation({ last: null }).reason, 'no-snapshot');
  assert.equal(normalizeCwdForCompare('D:\\workspace\\demo\\Repo\\'), '/workspace/demo/repo');
});

test('noteAgySuccess: 只记成功快照，同会话累计轮次', () => {
  const store = new BridgeStore();
  try {
    store.noteAgySuccess({
      sessionId: 's1', conversationId: 'c1', cwd: 'E:\\r', model: 'm', complexity: 'complex', completedAt: 5000,
    });
    assert.deepEqual(store.getLastAgyRun('s1'), {
      conversationId: 'c1', cwd: 'E:\\r', model: 'm', complexity: 'complex', lastCompletedAt: 5000, turnCount: 1,
      // T16：换仓桥接快照字段（未传时为空值，供 pickAutoResumeConversation 当轮桥接）
      outputFile: '', lastTextExcerpt: '', touchedFiles: [],
    });
    store.noteAgySuccess({ sessionId: 's1', conversationId: 'c1', cwd: 'E:\\r', model: 'm', completedAt: 6000 });
    assert.equal(store.getLastAgyRun('s1').turnCount, 2, '同一会话应累计轮次');
    store.noteAgySuccess({ sessionId: 's1', conversationId: 'c2', cwd: 'E:\\r', model: 'm', completedAt: 7000 });
    assert.equal(store.getLastAgyRun('s1').turnCount, 1, '换会话后轮次重置');
    store.noteAgySuccess({ sessionId: 's2', conversationId: '' });
    assert.equal(store.getLastAgyRun('s2'), null, '空 conversationId 不写入快照');
  } finally {
    store.dispose();
  }
});
