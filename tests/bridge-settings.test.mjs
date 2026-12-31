import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { loadSettings, saveSettings, normalizeSettings, openBridgeSettings } from '../agy-plugin/ui/src/bridge-settings.mjs';

const defaults = { automatic: true, metrics: true, groupBy: 'time' };
const custom = { automatic: false, metrics: false, groupBy: 'workspace' };

test('panel defaults survive invalid storage and reject unknown fields', () => {
  assert.deepEqual(loadSettings({ localStorage: { getItem: () => '{' } }), defaults);
  assert.deepEqual(normalizeSettings({ automatic: 'false', groupBy: 'other', allow: true }), defaults);
});

test('settings persist under a plugin key without storing permission grants', () => {
  const items = new Map();
  const host = { localStorage: { getItem: k => items.get(k), setItem: (k,v) => items.set(k,v) } };
  assert.equal(saveSettings(host, { ...custom, allow: true }), true);
  assert.deepEqual(loadSettings(host), custom);
  assert.deepEqual(JSON.parse(items.get('dsh-agy-bridge.panel.v1')), custom);
});

test('denied browser storage leaves the panel usable', () => {
  const host = { get localStorage() { throw new Error('blocked'); } };
  assert.deepEqual(loadSettings(host), defaults);
  assert.equal(saveSettings(host, custom), false);
});

function fixture() {
  const form = { elements: { automatic: {}, metrics: {}, groupBy: {} } };
  const controls = { form, '[data-defaults]': {}, '[data-cancel]': {} };
  const dialog = {
    setAttribute() {}, querySelector: s => controls[s],
    showModal() { this.open = true; }, close() { this.onclose(); },
    remove() { this.open = false; },
  };
  const changes = [];
  openBridgeSettings({ createElement: () => dialog, body: { append() {} } }, custom, v => changes.push(v));
  return { dialog, controls, changes, submit: () => form.onsubmit({ preventDefault() {} }) };
}

test('reset followed by cancel changes nothing', () => {
  const { dialog, controls, changes } = fixture();
  assert.equal(dialog.open, true);
  controls['[data-defaults]'].onclick();
  controls['[data-cancel]'].onclick();
  assert.equal(dialog.open, false);
  assert.deepEqual(changes, []);
});

test('save applies both switches and grouping, reset restores defaults', () => {
  const a = fixture();
  a.submit();
  assert.deepEqual(a.changes, [custom]);
  const b = fixture();
  b.controls['[data-defaults]'].onclick();
  b.submit();
  assert.deepEqual(b.changes, [defaults]);
});

test('distributed MCP panel includes the dedicated settings entry', () => {
  const html = readFileSync(new URL('../agy-plugin/ui/cli-sessions.html', import.meta.url), 'utf8');
  for (const marker of ['btn-bridge-settings','bridge-settings-title','dsh-agy-bridge.panel.v1']) assert.ok(html.includes(marker));
});
import { runInNewContext } from 'node:vm';

// Run the actual panel functions with controlled MCP promises, without installing UI dependencies.
function panel() {
  const src = readFileSync(new URL('../agy-plugin/ui/src/main.mjs', import.meta.url), 'utf8');
  const calls = [];
  const noop = () => {};
  const ctx = {
    settings: { ...defaults }, document: { hidden: false },
    state: { caps: { serverTools: true }, sessions: [], selectedId: 'a' },
    render: noop, renderTopbar: noop, adoptModelOptions: noop, showToast: noop,
    setInterval: () => 1, clearInterval: noop, setTimeout: noop,
    app: { callServerTool({ name, arguments: args }) {
      return new Promise((resolve, reject) => calls.push({ name, args, reject,
        send: structuredContent => resolve({ structuredContent }) }));
    } },
  };
  runInNewContext(src.slice(src.indexOf('let pollTimer'), src.indexOf('function modelOptionsSignature')) +
    src.slice(src.indexOf('let listRequest'), src.indexOf('async function submitContinue')), ctx);
  ctx.calls = name => calls.filter(c => c.name === 'cli_app_' + name);
  return ctx;
}
const settle = () => new Promise(resolve => setImmediate(resolve));

test('1000 overlapping ticks share calls and pending quota never blocks the next list', async () => {
  const p = panel();
  const ticks = Array.from({length:1000}, () => p.pollTick());
  await settle();
  assert.equal(p.calls('list').length, 1);
  p.calls('list')[0].send({ sessions: [] });
  await settle();
  const next = p.pollTick();
  await settle();
  assert.equal(p.calls('list').length, 2);
  assert.equal(p.calls('usage').length, 1);
  assert.equal(p.calls('stats').length, 1);
  p.calls('list')[1].send({});
  await Promise.all([...ticks, next]);
});

test('statistics retry after failure and cache only a successful response', async () => {
  const p = panel();
  p.refreshQuota();
  p.calls('stats')[0].reject(new Error('offline'));
  await settle();
  p.refreshQuota();
  p.calls('stats')[1].send({ ok: true });
  await settle();
  p.refreshQuota();
  assert.equal(p.calls('stats').length, 2);
  assert.equal(p.calls('usage').length, 1, 'pending usage stays shared while statistics retry');
});

test('metrics off then on isolates stale responses and their cleanup', async () => {
  const p = panel();
  p.refreshQuota();
  p.settings.metrics = false;
  p.clearMetrics();
  p.refreshQuota();
  p.settings.metrics = true;
  p.refreshQuota();
  for (const name of ['stats','usage']) p.calls(name)[0].send({ old:true });
  await settle();
  assert.equal(p.state.stats, null);
  assert.equal(p.state.quota, null);
  p.refreshQuota();
  for (const name of ['stats','usage']) {
    assert.equal(p.calls(name).length, 2);
    p.calls(name)[1].send({ fresh:true });
  }
  await settle();
  assert.ok(p.state.quota.fresh && p.state.stats.fresh);
});

test('pausing, hiding or changing sessions during a poll suppresses detail refresh', async () => {
  for (const change of [p => p.settings.automatic = false, p => p.document.hidden = true,
    p => p.state.selectedId = 'b', p => p.state.creatingNew = true]) {
    const p = panel();
    p.state.sessions = [{ running:true }];
    const done = p.pollTick();
    change(p);
    await settle();
    p.calls('list')[0].send({ sessions:[{ running:true }] });
    await done;
    assert.equal(p.calls('get').length, 0);
  }
});

test('late list and detail responses cannot replace newer results', async () => {
  const p = panel();
  p.state.query = '  alpha ';
  const first = p.refreshList();
  p.state.query = 'alpha';
  assert.equal(p.refreshList(), first);
  p.state.query = 'beta';
  const work = [first, p.refreshList(), p.openSession('a'), p.openSession('b')];
  await settle();
  assert.deepEqual(p.calls('list').map((call) => call.args.query), ['alpha', 'beta']);
  for (const i of [1,0]) {
    const conversationId = i ? 'b' : 'a';
    p.calls('list')[i].send({ sessions:[{ conversationId }] });
    p.calls('get')[i].send({ selectedSession:{ conversationId } });
  }
  await Promise.all(work);
  assert.equal(p.state.sessions[0].conversationId, 'b');
  assert.equal(p.state.selectedSession.conversationId, 'b');
});
