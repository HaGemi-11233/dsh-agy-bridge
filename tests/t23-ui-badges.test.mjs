/**
 * T23：P-02 低额度提醒 + P-07 通道来源徽章 + 「热进程池」残留清零。
 *
 * 覆盖三层：① `cli-sessions` 的通道映射透传（注入 warmProvider，0 网络）；
 * ② UI 源码与构建产物不得误报自动降档、不含过期热池文案；③ 构建产物缺失时只验源码（不误报）。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  channelLabelOf,
  getCliSessionDetail,
  listCliSessions,
} from '../agy-plugin/bin/lib/cli-sessions.mjs';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const UI_SRC = join(REPO, 'agy-plugin', 'ui', 'src');
const UI_BUNDLE = join(REPO, 'agy-plugin', 'ui', 'cli-sessions.html');
const STALE_WARM_POOL_RE = /热.{0,4}池/;
const DOWNGRADE_TEXT = '配额保护降档已启用';

function readText(path) {
  return readFileSync(path, 'utf8');
}

/** 造一个最小可读的 CLI home：brain/<cid>/.system_generated/logs/transcript.jsonl */
function makeCliHome() {
  const cliHome = mkdtempSync(join(tmpdir(), 't23-cli-home-'));
  const cid = 'conv-t23-probe';
  const txPath = join(cliHome, 'brain', cid, '.system_generated', 'logs', 'transcript.jsonl');
  mkdirSync(dirname(txPath), { recursive: true });
  const lines = [
    {
      type: 'USER_INPUT',
      content: 't23 通道徽章探针',
      created_at: '2026-12-04T00:00:00.000Z',
      step_index: 0,
    },
    {
      type: 'PLANNER_RESPONSE',
      content: '记录完成。',
      created_at: '2026-12-04T00:00:01.000Z',
      step_index: 1,
      model: 'gemini-4-hydrogen-low',
    },
  ];
  writeFileSync(txPath, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`, 'utf8');
  return { cliHome, cid };
}

function warmProviderWith(meta) {
  return async () => ({
    bridgeOnline: true,
    warmIds: new Set(),
    warmPool: { warmCount: 0, sessions: [] },
    channels: meta ? { [meta.cid]: meta.meta } : {},
  });
}

test('t23-1 channelLabelOf: 三类来源映射且未知来源不猜', () => {
  assert.equal(channelLabelOf({ engine: 'acp', source: 'dsh' }), 'acp');
  assert.equal(channelLabelOf({ engine: 'cli', source: 'dsh' }), 'cli-bridge');
  assert.equal(channelLabelOf({ engine: 'cli', source: 'cli_sessions_app' }), 'cli');
  assert.equal(channelLabelOf({ source: 'cli_sessions_app' }), 'cli');
  assert.equal(channelLabelOf({ engine: 'hub', source: 'dsh' }), '');
  assert.equal(channelLabelOf(null), '');
});

test('t23-2 listCliSessions: 透传 channel 与 quotaDowngraded', async () => {
  const { cliHome, cid } = makeCliHome();
  try {
    const res = await listCliSessions({
      cliHome,
      warmProvider: warmProviderWith({
        cid,
        meta: { engine: 'acp', source: 'dsh', quotaDowngraded: true, updatedAt: Date.now() },
      }),
    });
    assert.equal(res.ok, true);
    assert.equal(res.sessions.length, 1);
    const session = res.sessions[0];
    assert.equal(session.conversationId, cid);
    assert.equal(session.channel, 'acp');
    assert.equal(session.quotaDowngraded, true);
  } finally {
    rmSync(cliHome, { recursive: true, force: true });
  }
});

test('t23-3 getCliSessionDetail: 详情页同样带通道与降档标记', async () => {
  const { cliHome, cid } = makeCliHome();
  try {
    const res = await getCliSessionDetail({
      conversationId: cid,
      cliHome,
      warmProvider: warmProviderWith({
        cid,
        meta: { engine: 'cli', source: 'cli_sessions_app', quotaDowngraded: false },
      }),
    });
    assert.equal(res.ok, true);
    assert.equal(res.channel, 'cli');
    assert.equal(res.quotaDowngraded, false);
  } finally {
    rmSync(cliHome, { recursive: true, force: true });
  }
});

test('t23-4 UI 源码：热池残留清零，低额度提示与琥珀告警类必须在位', () => {
  const main = readText(join(UI_SRC, 'main.mjs'));
  const css = readText(join(UI_SRC, 'styles.css'));

  assert.equal(STALE_WARM_POOL_RE.test(main), false, 'main.mjs 不得残留「热进程池」类过期文案');
  assert.equal(STALE_WARM_POOL_RE.test(css), false, 'styles.css 不得残留「热进程池」类过期文案');
  assert.ok(main.includes('剩余额度偏低') && main.includes('!q.ignoreQuota'));
  assert.equal(main.includes(DOWNGRADE_TEXT), false, '低额度不能被误报为已启用自动降档');
  assert.ok(main.includes('channelBadgeHtml'), '会话卡/详情必须渲染通道徽章');
  assert.match(css, /\.badge\.warn\s*\{/, 'styles.css 必须定义琥珀告警类 .badge.warn');
});

/**
 * esbuild 默认 `charset: 'ascii'`，构建产物里的中文会变成 `\uXXXX`。
 * 直接对原始 HTML 做 `includes`/正则会被转义骗过去（旧的「热池」检查因此漏判），所以先解码再断言。
 */
function decodeUnicodeEscapes(text) {
  return String(text)
    .replace(/\\u([0-9a-fA-F]{4})/g, (_m, hex) => String.fromCharCode(Number.parseInt(hex, 16)))
    .replace(/\\x([0-9a-fA-F]{2})/g, (_m, hex) => String.fromCharCode(Number.parseInt(hex, 16)));
}

test('t23-5 构建产物：存在即校验（低额度提示在位、无热池残留）', (t) => {
  if (!existsSync(UI_BUNDLE)) {
    t.diagnostic('cli-sessions.html 尚未构建，跳过产物断言（先跑 npm run build:ui）');
    return;
  }
  const readable = decodeUnicodeEscapes(readText(UI_BUNDLE));
  assert.equal(STALE_WARM_POOL_RE.test(readable), false, '构建产物不得残留「热进程池」类过期文案');
  assert.ok(readable.includes('剩余额度偏低'));
  assert.equal(readable.includes(DOWNGRADE_TEXT), false, '构建产物不得把低额度误报为已降档');
  assert.ok(readable.includes('CLI·桥'), '构建产物必须含通道徽章文案');
});
