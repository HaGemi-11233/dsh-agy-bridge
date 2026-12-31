import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { PILOT_DEFINITIONS, resolvePilotsState } from '../dsh-plugin/lib/pilot-policy.mjs';
import { resolveSettingsView } from '../dsh-plugin/lib/plugin-settings.mjs';
import { renderUnifiedSettingsView } from '../agy-plugin/ui/src/bridge-settings.mjs';
import { createSettingsPage } from '../agy-plugin/ui/src/settings-main.mjs';

const unsupported = /codex|三端/i;

function settingsPage(t, initial) {
  const slot = { innerHTML: '' };
  const root = { querySelector: (key) => key === '[data-settings-content]' ? slot : null };
  const page = createSettingsPage({ document: { body: root }, initial });
  t.after(() => page.dispose());
  return { slot, page, state: page.getState() };
}

test('dual settings omit unsupported pilots, endpoints and older host fields at runtime', (t) => {
  const env = { DSH_BRIDGE_PILOT_CODEX_LONG_WAIT: 'on' };
  const doc = { pilots: { codexLongWait: true }, overrides: { 'modelScene.codexModel': 'old' } };
  const view = resolveSettingsView(doc, env, { dsh: true, agy: true, codex: true });
  assert.doesNotMatch(JSON.stringify(PILOT_DEFINITIONS), unsupported);
  assert.doesNotMatch(JSON.stringify(resolvePilotsState({ settings: doc, env })), unsupported);
  assert.doesNotMatch(JSON.stringify(view), unsupported);
  assert.equal(Object.keys(view.pilots).length, 3);

  // Older hosts may still send endpoint rows, pilot entries, and preview keys.
  const fields = ['diagnostics.codexStatus', 'pilots.codexLongWait', 'modelScene.codexModel',
    'endpointQuota.codex.tokenBudget'].map((key) => ({ key, label: 'Codex', savedValue: true }));
  const old = {
    ...view,
    fields: [...view.fields, ...fields],
    groups: view.groups.map((group) => ({ ...group, fields: [...group.fields, ...fields] })),
    endpointStates: { ...view.endpointStates, codex: { status: 'installed', label: 'Codex' } },
    endpoints: { ...view.endpoints, codex: { status: 'installed', label: 'Codex' } },
    pilots: { ...view.pilots, codexLongWait: { enabled: true, label: 'Codex' } },
    presets: {
      ...view.presets,
      previews: { balanced: { willChange: fields.map((field) => field.key) } },
    },
  };
  const legacyPanel = renderUnifiedSettingsView(old);
  assert.doesNotMatch(legacyPanel, unsupported);
  assert.match(legacyPanel, /data-endpoint="agy"/);
  const { slot, page } = settingsPage(t, { view: old, pilots: old.pilots });
  page.render();
  assert.match(slot.innerHTML, /data-endpoint="agy"/);
  assert.doesNotMatch(slot.innerHTML, unsupported);
});

test('settings reload keeps the draft on failure, explains ambiguity and retries expired model lists', async (t) => {
  const view = resolveSettingsView({}, {}, { dsh: true, agy: true });
  const { slot, page, state } = settingsPage(t, { view });
  state.busy = null;
  state.draft.values.set('tokenUsageMode', 'off');
  let calls = 0;
  state.client = {
    reload: async () => { throw new Error('offline'); },
    fetchCdpStatus: async () => ({
      overall: 'ambiguous', cdp: { targetInstance: { status: 'ambiguous', message: 'Ambiguous' } },
    }),
    fetchDispatchModels: async () => ({
      models: [], ok: true, raw: { expiresAt: ++calls === 1 ? Date.now() - 1 : Date.now() + 60000 },
    }),
  };
  await page.reload();
  assert.equal(state.notice.kind, 'error');
  assert.equal(state.draft.values.get('tokenUsageMode'), 'off');
  await page.refreshCdpStatus();
  page.render();
  assert.match(slot.innerHTML, /多个 Antigravity 实例.*独立调试端口/);
  for (let i = 0; i < 3; i++) await page.loadDispatchModels('agy');
  assert.equal(calls, 2);
  await page.loadDispatchModels('agy', { refresh: true });
  assert.equal(calls, 3);
});

test('session receipt shows requested and confirmed model, avoiding false confirmation on fallback', () => {
  const source = readFileSync(new URL('../agy-plugin/ui/src/main.mjs', import.meta.url), 'utf8');
  const start = source.indexOf('function formatRouteReceipt');
  const end = source.indexOf('async function submitContinue', start);
  const ctx = {};
  runInNewContext(source.slice(start, end), ctx);
  assert.match(ctx.formatRouteReceipt({ requestedModel: 'old', confirmedModel: 'new' }), /请求模型 old.*实际模型 new/);
  const receipt = ctx.formatRouteReceipt({
    model: 'attempted', modelConfirmationStatus: 'unconfirmed', fallbackFrom: 'old',
  }, 'inherit');
  assert.match(receipt, /请求模型 inherit.*实际模型未确认.*回退自 old/);
  assert.doesNotMatch(receipt, /attempted/);
});

for (const file of ['cli-sessions.html', 'settings.html']) {
  test(`distributed ${file} excludes unsupported product controls`, () => {
    const html = readFileSync(new URL('../agy-plugin/ui/' + file, import.meta.url), 'utf8');
    assert.match(html, /<meta name="dsh-app"/);
    assert.equal(html.match(unsupported)?.[0], undefined);
  });
}
