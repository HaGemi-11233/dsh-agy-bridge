import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { EOL, homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import {
  discoverDefaultRoots,
  formatCliSessionMarkdown,
  getCliSessionDetail,
  isValidConversationId,
  listCliSessions,
  stripPromptEnvelope,
} from '../agy-plugin/bin/lib/cli-sessions.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const pluginBin = (...parts) => join(REPO_ROOT, 'agy-plugin', 'bin', ...parts);

class McpStdioClient {
  constructor(scriptPath, env = {}) {
    this.child = spawn(process.execPath, [scriptPath], {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.nextId = 1;
    this.pending = new Map();
    this.stderr = '';
    this.child.stderr.on('data', (c) => {
      this.stderr += c.toString('utf8');
    });
    const rl = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        p.resolve(msg);
      }
    });
  }

  request(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request ${method} timed out. stderr=${this.stderr}`));
      }, 15_000);
      timer.unref?.();
      this.pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolvePromise(msg);
        },
      });
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  notify(method, params = {}) {
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  }

  async close() {
    this.child.stdin.end();
    await new Promise((resolvePromise) => {
      const t = setTimeout(() => {
        try {
          this.child.kill();
        } catch {
          /* ignore */
        }
        resolvePromise();
      }, 1000);
      this.child.once('close', () => {
        clearTimeout(t);
        resolvePromise();
      });
    });
  }
}

test('cli-sessions reader parses transcript, strips envelopes, and blocks path traversal', async () => {
  assert.equal(isValidConversationId('ba23e9c0-876f-4c2d-89f8-a29c7c19fdff'), true);
  assert.equal(isValidConversationId('../secret'), false);
  assert.equal(isValidConversationId('abc/def'), false);

  assert.equal(
    stripPromptEnvelope('<USER_REQUEST>\nHello CLI\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nx\n</ADDITIONAL_METADATA>'),
    'Hello CLI',
  );

  // 系统信封必须彻底剥离：命中 USER_REQUEST 时内部夹带的 SYSTEM_MESSAGE 也要清掉。
  assert.equal(
    stripPromptEnvelope(
      '<USER_REQUEST>Fix the flaky test<SYSTEM_MESSAGE>be terse</SYSTEM_MESSAGE></USER_REQUEST>',
    ),
    'Fix the flaky test',
  );
  // 回退路径：没有 USER_REQUEST 时，引导句 + 孤立信封同样不得泄露到正文。
  assert.equal(
    stripPromptEnvelope(
      'The following is a <SYSTEM_MESSAGE>session context</SYSTEM_MESSAGE> please pay attention to.<EPHEMERAL_MESSAGE>tmp</EPHEMERAL_MESSAGE>Real ask: explain the retry logic',
    ),
    'Real ask: explain the retry logic',
  );

  const tmpHome = mkdtempSync(join(tmpdir(), 'agy-cli-home-'));
  const cid = 'conv-unit-0001';
  const logsDir = join(tmpHome, 'brain', cid, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  writeFileSync(
    join(logsDir, 'transcript.jsonl'),
    [
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        created_at: '2026-11-28T10:00:00Z',
        content: '<USER_REQUEST>\nCheck auth module\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nmeta\n</ADDITIONAL_METADATA>',
      }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-28T10:00:02Z',
        model: 'gemini-4-hydrogen-low',
        input_tokens: 100,
        output_tokens: 20,
        cache_read_tokens: 50,
        thinking: 'Checking dsh_notify schema',
        tool_calls: [
          {
            name: 'call_mcp_tool',
            args: {
              ServerName: '"dsh-bridge_dsh"',
              ToolName: '"dsh_notify"',
              Arguments: '{"title":"hi","message":"ok"}',
            },
          },
        ],
      }),
      JSON.stringify({
        step_index: 2,
        type: 'GENERIC',
        created_at: '2026-11-28T10:00:03Z',
        content: 'Created At: 2026-11-28\nCompleted At: 2026-11-28\n{"ok":true}',
      }),
      JSON.stringify({
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-28T10:00:04Z',
        model: 'gemini-4-hydrogen-low',
        input_tokens: 50,
        output_tokens: 15,
        content: 'Auth module looks solid.',
      }),
    ].join('\n') + '\n',
    'utf8',
  );

  try {
    const listRes = await listCliSessions({ cliHome: tmpHome, query: 'auth' });
    assert.equal(listRes.ok, true);
    assert.equal(listRes.sessions.length, 1);
    assert.equal(listRes.sessions[0].title, 'Check auth module');
    assert.equal(listRes.sessions[0].turnCount, 1);
    assert.equal(listRes.sessions[0].model, 'gemini-4-hydrogen-low');

    const detail = await getCliSessionDetail({ conversationId: cid, cliHome: tmpHome });
    assert.equal(detail.ok, true);
    assert.equal(detail.turns.length, 1);
    assert.equal(detail.turns[0].finalText, 'Auth module looks solid.');
    assert.deepEqual(detail.turns[0].toolNames, ['dsh-bridge_dsh/dsh_notify']);
    // P1：轮次级只读统计 = 该轮所有 PLANNER_RESPONSE 累加（100/20/50 + 50/15/0）。
    assert.equal(detail.turns[0].inputTokens, 150);
    assert.equal(detail.turns[0].outputTokens, 35);
    assert.equal(detail.turns[0].cacheReadTokens, 50);
    // 本轮只调了 dsh_notify，不属于 DSH 后台执行。
    assert.equal(detail.turns[0].hasDshOffload, false);
    assert.match(detail.quoteSummaryMarkdown, /@\[Quote\]/);

    const md = formatCliSessionMarkdown(detail);
    assert.match(md, /Check auth module/);
    assert.match(md, /Auth module looks solid\./);

    // 正例：轮内调用 dsh_exec 时必须标成 DSH 后台执行（折叠条徽章依赖此字段）。
    const offloadCid = 'conv-unit-0002';
    const offloadLogs = join(tmpHome, 'brain', offloadCid, '.system_generated', 'logs');
    mkdirSync(offloadLogs, { recursive: true });
    writeFileSync(
      join(offloadLogs, 'transcript.jsonl'),
      `${JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        created_at: '2026-11-28T11:00:00Z',
        content: '<USER_REQUEST>Run the migration</USER_REQUEST>',
      })}${EOL}${JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-28T11:00:02Z',
        model: 'gemini-4-hydrogen-low',
        input_tokens: 900,
        output_tokens: 40,
        cache_read_tokens: 0,
        tool_calls: [
          {
            name: 'call_mcp_tool',
            args: {
              ServerName: '"dsh-bridge_dsh"',
              ToolName: '"dsh_exec"',
              Arguments: '{"cmd":"node verify.mjs"}',
            },
          },
        ],
      })}${EOL}`,
      'utf8',
    );

    const offloadDetail = await getCliSessionDetail({ conversationId: offloadCid, cliHome: tmpHome });
    assert.equal(offloadDetail.turns[0].hasDshOffload, true);
    assert.equal(offloadDetail.turns[0].inputTokens, 900);
    assert.equal(offloadDetail.turns[0].outputTokens, 40);

    const bad = await getCliSessionDetail({ conversationId: '../bad', cliHome: tmpHome });
    assert.equal(bad.ok, false);
    assert.equal(bad.code, 'INVALID_CONVERSATION_ID');
  } finally {
    rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('dsh-bridge-mcp exposes MCP App resources, entrypoints, app-only tools, and reads real CLI sessions', async () => {
  const tmpHome = mkdtempSync(join(tmpdir(), 'agy-cli-mcp-'));
  const cid = 'conv-mcp-test-01';
  const logsDir = join(tmpHome, 'brain', cid, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  writeFileSync(
    join(logsDir, 'transcript.jsonl'),
    [
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        created_at: '2026-11-28T11:00:00Z',
        content: '<USER_REQUEST>\nSummarize build status\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-28T11:00:02Z',
        model: 'gemini-4-hydrogen-low',
        content: 'Build passed with 0 errors.',
      }),
    ].join('\n') + '\n',
    'utf8',
  );

  const client = new McpStdioClient(pluginBin('dsh-bridge-mcp.mjs'), {
    AGY_CLI_HOME: tmpHome,
    DSH_AGY_BRIDGE_FILE: join(tmpHome, 'missing-bridge.json'),
  });

  try {
    const initRes = await client.request('initialize', {
      protocolVersion: '2025-03-26',
      clientInfo: { name: 'mcp-app-test', version: '1.0' },
    });
    assert.ok(initRes.result.capabilities.resources, 'server must advertise resources capability');
    assert.ok(initRes.result.capabilities.tools, 'server must advertise tools capability');
    client.notify('notifications/initialized');

    const toolsRes = await client.request('tools/list');
    const toolMap = new Map(toolsRes.result.tools.map((t) => [t.name, t]));
    const mainTool = toolMap.get('dsh_cli_sessions');
    assert.ok(mainTool, 'dsh_cli_sessions must be listed');
    assert.equal(mainTool.title, 'Bridge 会话');
    assert.equal(mainTool._meta?.ui?.resourceUri, 'ui://dsh-agy-bridge/cli-sessions.html');
    const entrypoints = mainTool._meta?.['com.google.antigravity/ui']?.entrypoints || [];
    assert.deepEqual(
      entrypoints.map((e) => e.type),
      ['aux_pane', 'global'],
    );
    assert.deepEqual(
      entrypoints.map((e) => e.title),
      ['Bridge 会话', 'Bridge 会话'],
    );
    const settingsTool = toolMap.get('dsh_settings_panel');
    assert.ok(settingsTool, 'dsh_settings_panel must be listed');
    assert.equal(settingsTool.title, 'Bridge 设置');
    assert.equal(settingsTool._meta?.ui?.resourceUri, 'ui://dsh-bridge/settings.html');
    const settingsEntrypoints = settingsTool._meta?.['com.google.antigravity/ui']?.entrypoints || [];
    assert.deepEqual(
      settingsEntrypoints.map((e) => e.type),
      ['aux_pane', 'global'],
    );
    assert.deepEqual(
      settingsEntrypoints.map((e) => e.title),
      ['Bridge 设置', 'Bridge 设置'],
    );
    assert.deepEqual(toolMap.get('cli_app_list')?._meta?.ui?.visibility, ['app']);
    assert.deepEqual(toolMap.get('cli_app_get')?._meta?.ui?.visibility, ['app']);
    assert.deepEqual(toolMap.get('cli_app_continue')?._meta?.ui?.visibility, ['app']);

    const resList = await client.request('resources/list');
    const appRes = resList.result.resources.find((r) => r.uri === 'ui://dsh-agy-bridge/cli-sessions.html');
    assert.ok(appRes, 'UI resource must be listed');
    assert.equal(appRes.name, 'Bridge 会话');
    assert.equal(appRes.mimeType, 'text/html;profile=mcp-app');
    const settingsRes = resList.result.resources.find((r) => r.uri === 'ui://dsh-bridge/settings.html');
    assert.ok(settingsRes, 'Settings UI resource must be listed');
    assert.equal(settingsRes.name, 'Bridge 设置');
    assert.equal(settingsRes.mimeType, 'text/html;profile=mcp-app');
    assert.equal(resList.result.resources.some((r) => r.uri.startsWith('cli-session://')), false);
    const templates = await client.request('resources/templates/list');
    assert.ok(templates.result.resourceTemplates.some((item) =>
      item.uriTemplate === 'cli-session://{conversationId}' && item.mimeType === 'text/markdown'));

    const htmlRead = await client.request('resources/read', { uri: 'ui://dsh-agy-bridge/cli-sessions.html' });
    const htmlContent = htmlRead.result.contents[0];
    assert.equal(htmlContent.mimeType, 'text/html;profile=mcp-app');
    assert.ok(htmlContent.text.length > 5000 && htmlContent.text.length < 10 * 1024 * 1024);
    assert.match(htmlContent.text, /updateModelContext/);
    assert.doesNotMatch(htmlContent.text, /<script[^>]+src=["']https?:\/\//i);

    const settingsRead = await client.request('resources/read', { uri: 'ui://dsh-bridge/settings.html' });
    const settingsContent = settingsRead.result.contents[0];
    assert.equal(settingsContent.uri, 'ui://dsh-bridge/settings.html');
    assert.equal(settingsContent.mimeType, 'text/html;profile=mcp-app');
    assert.match(settingsContent.text, /<meta name="dsh-app" content="settings"/);
    assert.match(settingsContent.text, /data-settings-content/);
    assert.doesNotMatch(settingsContent.text, /cli_app_(?:list|usage|continue)|btn-send-cli/);
    assert.match(htmlContent.text, /<meta name="dsh-app" content="cli-sessions"/);

    const mdRead = await client.request('resources/read', { uri: `cli-session://${cid}` });
    assert.equal(mdRead.result.contents[0].mimeType, 'text/markdown');
    assert.match(mdRead.result.contents[0].text, /Build passed with 0 errors/);

    // Entrypoint launch passes {}
    const callRes = await client.request('tools/call', { name: 'dsh_cli_sessions', arguments: {} });
    assert.equal(callRes.result.isError, undefined);
    assert.equal(callRes.result.structuredContent.sessions.length, 1);
    assert.equal(callRes.result.structuredContent.selectedSession.conversationId, cid);
  } finally {
    await client.close();
    rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('smoke test against real ~/.gemini/antigravity-cli directory when present', async () => {
  const realHome = join(homedir(), '.gemini', 'antigravity-cli');
  if (!existsSync(join(realHome, 'brain'))) return;
  const res = await listCliSessions({ cliHome: realHome, limit: 10 });
  assert.equal(res.ok, true);
  assert.ok(res.sessions.length >= 1, 'should find at least one real CLI session');
});

/** 在指定根下写一份 transcript，并把 mtime 钉到给定时刻（用于验证多根选最新的规则）。 */
function writeTranscript(root, cid, events, mtime) {
  const logsDir = join(root, 'brain', cid, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  const file = join(logsDir, 'transcript.jsonl');
  writeFileSync(file, events.map((ev) => JSON.stringify(ev)).join(EOL) + EOL, 'utf8');
  if (mtime) utimesSync(file, mtime, mtime);
  return file;
}

test('multi-root list merges desktop/ide/cli and detail picks the newest transcript', async () => {
  const base = mkdtempSync(join(tmpdir(), 'agy-cli-roots-'));
  const desktopRoot = join(base, 'desktop-root');
  const ideRoot = join(base, 'ide-root');
  const cliRoot = join(base, 'cli-root');
  const sharedCid = 'conv-multi-root-shared';
  const cliOnlyCid = 'conv-multi-root-cli';
  const roots = [
    { path: desktopRoot, sourceApp: 'desktop' },
    { path: ideRoot, sourceApp: 'ide' },
    { path: cliRoot, sourceApp: 'cli' },
  ];
  // 测试接缝：不真的去探测桥端，避免单测网络等待。
  const warmProvider = async () => ({
    bridgeOnline: false,
    warmIds: new Set(),
    warmPool: null,
    channels: {},
  });

  try {
    writeTranscript(
      desktopRoot,
      sharedCid,
      [
        {
          step_index: 0,
          type: 'USER_INPUT',
          created_at: '2026-11-01T00:00:00Z',
          content: 'Desktop copy of shared session',
        },
        { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-01T00:00:01Z', content: 'Desktop reply.' },
      ],
      new Date('2026-11-01T00:00:00Z'),
    );
    writeTranscript(
      ideRoot,
      sharedCid,
      [
        {
          step_index: 0,
          type: 'USER_INPUT',
          created_at: '2026-11-05T00:00:00Z',
          content: 'IDE copy of shared session',
        },
        { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-05T00:00:01Z', content: 'IDE reply.' },
      ],
      new Date('2026-11-05T00:00:00Z'),
    );
    writeTranscript(
      cliRoot,
      cliOnlyCid,
      [
        { step_index: 0, type: 'USER_INPUT', created_at: '2026-11-06T00:00:00Z', content: 'CLI only session' },
        { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-06T00:00:01Z', content: 'CLI reply.' },
      ],
      new Date('2026-11-06T00:00:00Z'),
    );

    const listRes = await listCliSessions({ roots, warmProvider, limit: 10 });
    assert.equal(listRes.ok, true);
    assert.equal(listRes.totalCount, 2, 'the same cid across roots must merge into one session');
    const byId = new Map(listRes.sessions.map((s) => [s.conversationId, s]));
    const shared = byId.get(sharedCid);
    assert.ok(shared, 'shared cid must be listed');
    assert.equal(shared.sourceApp, 'ide', 'the newest transcript root wins the merge');
    assert.equal(shared.title, 'IDE copy of shared session');
    assert.equal(byId.get(cliOnlyCid).sourceApp, 'cli');

    const detail = await getCliSessionDetail({ conversationId: sharedCid, roots, warmProvider });
    assert.equal(detail.ok, true);
    assert.equal(detail.sourceApp, 'ide');
    assert.equal(detail.turns[0].userText, 'IDE copy of shared session');
    assert.ok(detail.updatedAt.startsWith('2026-11-05'), 'detail must read the newest root');

    const cliDetail = await getCliSessionDetail({ conversationId: cliOnlyCid, roots, warmProvider });
    assert.equal(cliDetail.ok, true);
    assert.equal(cliDetail.sourceApp, 'cli');
    assert.equal(cliDetail.turns[0].finalText, 'CLI reply.');

    const missing = await getCliSessionDetail({
      conversationId: 'conv-multi-root-missing',
      roots,
      warmProvider,
    });
    assert.equal(missing.ok, false);
    assert.equal(missing.code, 'NOT_FOUND');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('discoverDefaultRoots isolates a custom CLI home and otherwise returns the three default roots', () => {
  const savedEnv = process.env.AGY_CLI_HOME;
  try {
    const envHome = join(tmpdir(), 'agy-cli-env-home');
    process.env.AGY_CLI_HOME = envHome;
    assert.deepEqual(discoverDefaultRoots(), [{ path: envHome, sourceApp: 'cli' }]);

    const explicitHome = join(tmpdir(), 'agy-cli-explicit-home');
    process.env.AGY_CLI_HOME = join(tmpdir(), 'agy-cli-env-ignored');
    assert.deepEqual(discoverDefaultRoots(explicitHome), [{ path: explicitHome, sourceApp: 'cli' }]);

    delete process.env.AGY_CLI_HOME;
    assert.deepEqual(discoverDefaultRoots(), [
      { path: join(homedir(), '.gemini', 'antigravity'), sourceApp: 'desktop' },
      { path: join(homedir(), '.gemini', 'antigravity-ide'), sourceApp: 'ide' },
      { path: join(homedir(), '.gemini', 'antigravity-cli'), sourceApp: 'cli' },
    ]);
    assert.equal(discoverDefaultRoots('   ').length, 3, 'blank customHome must fall back to the defaults');
  } finally {
    if (savedEnv === undefined) delete process.env.AGY_CLI_HOME;
    else process.env.AGY_CLI_HOME = savedEnv;
  }
});
