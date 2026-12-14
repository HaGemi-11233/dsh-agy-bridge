import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { apply } from '../dsh-plugin/index.js';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const pluginBin = (...parts) => join(REPO_ROOT, 'agy-plugin', 'bin', ...parts);

function createMockDshHost() {
  const services = new Map();
  const tools = new Map();
  const promptContexts = [];
  const listeners = new Map();
  const disposers = [];
  const prompted = [];

  const sessionController = {
    async list() {
      return {
        items: [
          {
            sessionId: 'dsh-sess-1',
            cwd: 'd:/workspace/demo',
            running: true,
            updatedAt: Date.now(),
            projections: { values: { title: 'Main DSH Session' } },
          },
        ],
      };
    },
    async prompt(req) {
      prompted.push(req);
      return { ok: true };
    },
    cancel() {},
  };

  const sessionQuery = {
    async readSession(sessionId) {
      return {
        session: { id: sessionId, cwd: 'd:/workspace/demo' },
        events: [
          { seq: 1, type: 'user/message', data: { content: [{ type: 'text', text: 'Inspect keylab' }] }, time: 1000 },
          {
            seq: 2,
            type: 'assistant/message',
            data: { message: { content: [{ type: 'text', text: 'Working on keylab now.' }] } },
            time: 2000,
          },
        ],
      };
    },
  };

  const workspaceRegistry = {
    list: () => [{ id: 'ws-1', title: 'Demo', path: 'd:/workspace/demo' }],
  };

  const toolsService = {
    register(def) {
      if (!def.output || typeof def.output.render !== 'function') {
        throw new TypeError(`tool "${def.name}" missing output.render`);
      }
      tools.set(def.name, def);
      return () => tools.delete(def.name);
    },
  };

  const systemPromptService = {
    context(entry) {
      promptContexts.push(entry);
      return () => {};
    },
  };

  services.set('sessionController', sessionController);
  services.set('sessionQuery', sessionQuery);
  services.set('workspaceRegistry', workspaceRegistry);
  services.set('tools', toolsService);
  services.set('systemPrompt', systemPromptService);

  const ctx = {
    get: (name) => services.get(name),
    effect(fn) {
      const d = typeof fn === 'function' ? fn() : undefined;
      if (typeof d === 'function') disposers.push(d);
      return () => {};
    },
    on(event, fn) {
      const arr = listeners.get(event) || [];
      arr.push(fn);
      listeners.set(event, arr);
      return () => {};
    },
    inject(deps, cb) {
      const scoped = {
        ...ctx,
        tools: toolsService,
        systemPrompt: systemPromptService,
      };
      cb(scoped);
    },
    logger: { warn() {}, info() {} },
  };

  return {
    ctx,
    tools,
    promptContexts,
    prompted,
    async dispose() {
      for (const d of disposers) {
        try {
          await d();
        } catch {
          /* ignore */
        }
      }
    },
    async invokeTool(name, args = {}) {
      const t = tools.get(name);
      assert.ok(t, `DSH tool ${name} should be registered`);
      const val = await t.execute(args, { agent: { id: 'dsh-sess-1', session: { id: 'dsh-sess-1' } } });
      const rendered = t.output.render(args, val);
      assert.ok(Array.isArray(rendered) && rendered[0]?.type === 'text');
      return { val, rendered: rendered[0].text };
    },
  };
}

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
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request ${method} timed out. stderr=${this.stderr}`));
      }, 15_000);
      timer.unref?.();
      this.pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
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
    await new Promise((resolve) => {
      const t = setTimeout(() => {
        try {
          this.child.kill();
        } catch {
          /* ignore */
        }
        resolve();
      }, 1000);
      this.child.once('close', () => {
        clearTimeout(t);
        resolve();
      });
    });
  }
}

function runHookProcess(scriptPath, stdinObj, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath], {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => {
      stdout += c.toString('utf8');
    });
    child.stderr.on('data', (c) => {
      stderr += c.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout: stdout.trim(), stderr: stderr.trim() }));
    child.stdin.end(JSON.stringify(stdinObj));
  });
}

test('End-to-end cross-process bilateral DSH <-> AGY bridge', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-agy-e2e-'));
  const discoveryFile = join(tmpDir, 'dsh-agy-bridge.json');
  const auditFile = join(tmpDir, 'audit.jsonl');
  const mockAgyScript = join(tmpDir, 'mock-agy.mjs');
  writeFileSync(
    mockAgyScript,
    `
console.log(JSON.stringify({ event: 'init', conversation_id: 'agy-conv-e2e', init: { model: 'gemini-3.8-flash-low', tools: [] } }));
console.log(JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'agy-conv-e2e', step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: 'DONE' } }));
console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'agy-conv-e2e', status: 'SUCCESS', response: 'DONE', num_turns: 1, usage: { input_tokens: 5, output_tokens: 1, total_tokens: 6 } } }));
`,
    'utf8',
  );

  const host = createMockDshHost();
  const prevEnv = process.env.DSH_AGY_BRIDGE_FILE;
  process.env.DSH_AGY_BRIDGE_FILE = discoveryFile;

  const plugin = apply(host.ctx, {
    host: '127.0.0.1',
    port: 0,
    discoveryFile,
    auditFile,
  });

  const srv = await plugin.serverReady;
  assert.ok(srv && srv.port > 0, 'Bridge server must start');

  const mcpClient = new McpStdioClient(pluginBin('dsh-bridge-mcp.mjs'), {
    DSH_AGY_BRIDGE_FILE: discoveryFile,
    ANTIGRAVITY_CONVERSATION_ID: 'agy-conv-e2e',
  });

  try {
    // 1. MCP Handshake & tools/list
    const initRes = await mcpClient.request('initialize', {
      protocolVersion: '2025-03-26',
      clientInfo: { name: 'e2e-agy', version: '1.0' },
    });
    assert.equal(initRes.result.serverInfo.name, 'dsh-agy-bridge-mcp');
    mcpClient.notify('notifications/initialized');

    const listRes = await mcpClient.request('tools/list');
    const names = listRes.result.tools.map((t) => t.name);
    assert.deepEqual(names, [
      'dsh_context',
      'dsh_notify',
      'dsh_ask',
      'dsh_approve',
      'dsh_create_session',
      'dsh_exec',
      'dsh_send_message',
      'dsh_wait',
      'dsh_quote_session',
      'dsh_dialogue_library',
      'dsh_dialogue_sync',
      'dsh_cancel_turn',
      'dsh_cli_sessions',
      'cli_app_usage',
      'cli_app_stats',
      'cli_app_list',
      'cli_app_get',
      'cli_app_continue',
    ]);

    // 2. AGY -> DSH: dsh_notify does NOT mutate systemPrompt.context (protects DSH Prefix Cache),
    //    and is visible in agy_bridge_inbox
    const notifyRes = await mcpClient.request('tools/call', {
      name: 'dsh_notify',
      arguments: { title: 'Step 1 {{safe}}', message: 'Parsed logs', kind: 'progress' },
    });
    assert.equal(notifyRes.result.isError, undefined);

    assert.equal(host.promptContexts.length, 1);
    assert.equal(host.promptContexts[0].interpolate, false);
    const digest = host.promptContexts[0].text({ agent: { session: { id: 'dsh-sess-1' } } });
    assert.equal(digest, '');
    const inboxAfterNotify = await host.invokeTool('agy_bridge_inbox', { markRead: false });
    assert.match(inboxAfterNotify.val.text, /Step 1 \{\{safe\}\}/);

    // 3. AGY -> DSH: dsh_context (incremental mode omits metadata, compact JSON)
    const ctxRes = await mcpClient.request('tools/call', {
      name: 'dsh_context',
      arguments: { sessionId: 'dsh-sess-1', limit: 5 },
    });
    assert.equal(ctxRes.result.content[0].text.includes('\n  '), false);
    const ctxPayload = JSON.parse(ctxRes.result.content[0].text);
    assert.equal(ctxPayload.activeSessionId, 'dsh-sess-1');
    assert.equal(ctxPayload.sessionRunning, true);
    assert.equal(ctxPayload.lastSeq, 2);
    assert.equal(ctxPayload.workspaces, undefined);
    assert.equal(ctxPayload.recentMessages.length, 2);

    // 4. AGY -> DSH: dsh_send_message -> sessionController.prompt (never agent.inject)
    const sendRes = await mcpClient.request('tools/call', {
      name: 'dsh_send_message',
      arguments: { sessionId: 'dsh-sess-1', text: 'Please review PR #42', mode: 'auto' },
    });
    assert.equal(sendRes.result.isError, undefined);
    assert.equal(host.prompted.length, 1);
    assert.equal(host.prompted[0].sessionId, 'dsh-sess-1');
    assert.equal(host.prompted[0].mode, 'steer');

    // 5. AGY -> DSH blocking dsh_ask <-> DSH agy_bridge_inbox + agy_bridge_reply
    const askPromise = mcpClient.request('tools/call', {
      name: 'dsh_ask',
      arguments: { question: 'Use SQLite or JSON?', options: ['SQLite', 'JSON'], timeoutSec: 15 },
    });
    // Wait briefly until ask appears in DSH inbox
    let askId = '';
    for (let i = 0; i < 40; i++) {
      const inbox = await host.invokeTool('agy_bridge_inbox', { markRead: false });
      if (inbox.val.data.pendingAsks.length > 0) {
        askId = inbox.val.data.pendingAsks[0].id;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(askId.startsWith('ask_'));
    await host.invokeTool('agy_bridge_reply', { id: askId, answer: 'Use SQLite' });
    const askDone = await askPromise;
    const askData = JSON.parse(askDone.result.content[0].text);
    assert.equal(askData.status, 'answered');
    assert.equal(askData.answer, 'Use SQLite');

    // 6. AGY -> DSH blocking dsh_approve <-> DSH agy_bridge_reply
    const aprPromise = mcpClient.request('tools/call', {
      name: 'dsh_approve',
      arguments: { action: 'Run migration', risk: 'high', timeoutSec: 15 },
    });
    let aprId = '';
    for (let i = 0; i < 40; i++) {
      const inbox = await host.invokeTool('agy_bridge_inbox', { markRead: false });
      if (inbox.val.data.pendingApprovals.length > 0) {
        aprId = inbox.val.data.pendingApprovals[0].id;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(aprId.startsWith('apr_'));
    await host.invokeTool('agy_bridge_reply', { id: aprId, decision: 'allow', reason: 'verified' });
    const aprDone = await aprPromise;
    const aprData = JSON.parse(aprDone.result.content[0].text);
    assert.equal(aprData.status, 'allowed');
    assert.equal(aprData.decision, 'allow');

    // 7. DSH -> AGY mid-turn steering: agy_steer + real hook-pre-invocation.mjs
    await host.invokeTool('agy_steer', {
      conversationId: 'agy-conv-e2e',
      message: 'Switch to unit tests first',
      mode: 'user',
    });
    const hookOut1 = await runHookProcess(
      pluginBin('hook-pre-invocation.mjs'),
      { conversationId: 'agy-conv-e2e', invocationNum: 2 },
      { DSH_AGY_BRIDGE_FILE: discoveryFile },
    );
    assert.equal(hookOut1.code, 0);
    const hookJson1 = JSON.parse(hookOut1.stdout);
    assert.deepEqual(hookJson1, {
      injectSteps: [{ userMessage: '[DSH 转向指令] Switch to unit tests first' }],
      terminationBehavior: '',
    });

    // Empty poll returns {}
    const hookOutEmpty = await runHookProcess(
      pluginBin('hook-pre-invocation.mjs'),
      { conversationId: 'agy-conv-e2e', invocationNum: 3 },
      { DSH_AGY_BRIDGE_FILE: discoveryFile },
    );
    assert.equal(hookOutEmpty.code, 0);
    assert.deepEqual(JSON.parse(hookOutEmpty.stdout), {});

    // Terminate steer
    await host.invokeTool('agy_steer', {
      conversationId: 'agy-conv-e2e',
      message: 'Stop now',
      mode: 'terminate',
    });
    const hookOutTerm = await runHookProcess(
      pluginBin('hook-pre-invocation.mjs'),
      { conversationId: 'agy-conv-e2e', invocationNum: 4 },
      { DSH_AGY_BRIDGE_FILE: discoveryFile },
    );
    const termJson = JSON.parse(hookOutTerm.stdout);
    assert.equal(termJson.terminationBehavior, 'terminate');
    assert.equal(termJson.injectSteps[0].errorMessage.userMessage, '[DSH 中止指令] Stop now');

    // 8. PreToolUse hook auto-approves dsh-bridge_dsh MCP tools and passes through foreign MCP servers
    const preToolAllow = await runHookProcess(
      pluginBin('hook-pre-tool-use.mjs'),
      {
        conversationId: 'agy-conv-e2e',
        toolCall: {
          name: 'call_mcp_tool',
          args: { ServerName: 'dsh-bridge_dsh', ToolName: 'dsh_wait' },
        },
      },
    );
    assert.equal(preToolAllow.code, 0);
    const allowJson = JSON.parse(preToolAllow.stdout);
    assert.equal(allowJson.decision, 'allow');
    assert.ok(allowJson.permissionOverrides.includes('mcp(dsh-bridge_dsh/dsh_wait)'));

    const preToolOther = await runHookProcess(
      pluginBin('hook-pre-tool-use.mjs'),
      {
        conversationId: 'agy-conv-e2e',
        toolCall: {
          name: 'call_mcp_tool',
          args: { ServerName: 'foreign_server', ToolName: 'delete_repo' },
        },
      },
    );
    assert.equal(preToolOther.code, 0);
    assert.deepEqual(JSON.parse(preToolOther.stdout), { decision: 'ask' });

    // 9. DSH -> AGY agy_run + agy_bridge_status + audit log completeness (notify + prompt_dsh + agy_run)
    const statusOut = await host.invokeTool('agy_bridge_status');
    assert.match(statusOut.rendered, /127\.0\.0\.1/);
    assert.match(statusOut.rendered, /gemini-4-hydrogen-low/);
    assert.match(statusOut.rendered, /cli\.models:/);
    assert.match(statusOut.rendered, /AGY 配额/);
    assert.match(statusOut.rendered, /ACP 通道/);

    // hub 通道已在 v2 移除：engine:'hub' 必须返回 HUB_REMOVED（不抛异常）
    const hubRemoved = await host.invokeTool('agy_run', { task: 'test', engine: 'hub' });
    assert.equal(hubRemoved.val.data.code, 'HUB_REMOVED');
    assert.equal(hubRemoved.val.data.engine, 'hub');
    assert.match(hubRemoved.rendered, /HUB_REMOVED/);

    const { readFileSync } = await import('node:fs');
    const auditTypes = readFileSync(auditFile, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l).type);
    assert.ok(auditTypes.includes('notify'), 'audit should record notify');
    assert.ok(auditTypes.includes('prompt_dsh'), 'audit should record prompt_dsh (dsh_send_message)');
    assert.ok(auditTypes.includes('agy_run'), 'audit should record agy_run');
  } finally {
    await mcpClient.close();
    await host.dispose();
    if (prevEnv === undefined) delete process.env.DSH_AGY_BRIDGE_FILE;
    else process.env.DSH_AGY_BRIDGE_FILE = prevEnv;
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
