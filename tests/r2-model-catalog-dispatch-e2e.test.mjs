import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProductionModelAdapters, probeDispatchModelCatalog, resolveSavedDispatchModel } from '../dsh-plugin/lib/model-catalog.mjs';
import { patchSharedSettings } from '../dsh-plugin/lib/plugin-settings.mjs';
import { runAgy } from '../dsh-plugin/lib/agy-driver.mjs';
import { selectModelForTask } from '../dsh-plugin/lib/model-router.mjs';

const helium = 'gemini-4-helium-medium';

async function saveDiscoveredModel(t) {
  const root = mkdtempSync(join(tmpdir(), 'dispatch-catalog-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const adapters = createProductionModelAdapters({
    agyDriver: { listModels: async () => [{ id: helium }] },
  });
  const catalog = await probeDispatchModelCatalog({ adapters, cache: new Map() });
  assert.deepEqual(catalog.models.slice(0, 3), ['inherit', 'auto', helium]);
  const file = join(root, 'settings.json');
  const save = (model, revision) => {
    const result = patchSharedSettings(
      { overrides: { 'modelScene.agyModel': model } },
      { settingsFile: file, expectedRevision: revision },
    );
    assert.equal(result.ok, true, String(result.error || result.code));
  };
  save(catalog.models[2], 0);
  return { root, file, save };
}

test('catalog deduplicates reads, isolates instances and ignores out-of-order refreshes', async () => {
  const waiting = [];
  const adapter = () => new Promise((resolve) => waiting.push(resolve));
  const options = { adapter, cache: new Map() };
  const first = probeDispatchModelCatalog(options);
  const shared = probeDispatchModelCatalog(options);
  const fresh = probeDispatchModelCatalog({ ...options, refresh: true });
  const other = probeDispatchModelCatalog({ ...options, cache: new Map() });
  await Promise.resolve();
  assert.equal(waiting.length, 3);
  waiting[1]([helium]);
  waiting[2](['other']);
  assert.deepEqual((await fresh).dynamicModels, [helium]);
  assert.deepEqual((await other).dynamicModels, ['other']);
  waiting[0](['retired']);
  assert.deepEqual((await shared).models, (await first).models);
  const cached = await probeDispatchModelCatalog(options);
  assert.equal(cached.status, 'cache-hit');
  assert.deepEqual(cached.dynamicModels, [helium]);
});

test('production adapters report actionable failures and keep a bounded offline list', async () => {
  for (const [code, reason] of [['NOT_LOGGED_IN', 'not-logged-in'], ['ETIMEDOUT', 'timeout'], ['ENOENT', 'unsupported']]) {
    const adapters = createProductionModelAdapters({
      agyDriver: { listModels() { throw Object.assign(new Error('private detail'), { code }); } },
    });
    const result = await probeDispatchModelCatalog({ cache: new Map(), adapters });
    assert.equal(result.fallbackReason, reason);
    assert.ok(result.staticModels.length > 0 && result.staticModels.length < 10);
    assert.doesNotMatch(JSON.stringify(result), /private detail/);
  }
  const settings = { overrides: { modelScene: { defaultModel: helium, agyModel: 'inherit' } } };
  assert.equal(resolveSavedDispatchModel({ settings }).passModel, false);
  assert.equal(resolveSavedDispatchModel({ settings, model: 'override' }).model, 'override');
  delete settings.overrides.modelScene.agyModel;
  assert.equal(resolveSavedDispatchModel({ settings }).model, helium);
});

test('persisted model reaches real CLI argv and inherited calls bypass complexity and pins', async (t) => {
  const { root, file, save } = await saveDiscoveredModel(t);
  const previous = process.env.DSH_BRIDGE_SETTINGS_FILE;
  process.env.DSH_BRIDGE_SETTINGS_FILE = file;
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_BRIDGE_SETTINGS_FILE;
    else process.env.DSH_BRIDGE_SETTINGS_FILE = previous;
  });
  const fixture = join(root, 'cli-fixture.cjs');
  writeFileSync(fixture, `
    const argv = process.argv.slice(2);
    const model = argv.includes('--model') ? argv[argv.indexOf('--model') + 1] : 'target-default';
    console.log(JSON.stringify({ event: 'init', init: { model } }));
    console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: JSON.stringify(argv) } }));
  `);
  const run = (model) => runAgy({
    model, cwd: root, task: 'test', complexity: 'audit', engine: 'cli',
    agyBin: process.execPath, extraArgs: [fixture], timeoutSec: 5,
  });
  const selected = await run();
  assert.equal(selected.ok, true, selected.error);
  const argv = JSON.parse(selected.text);
  assert.equal(argv[argv.indexOf('--model') + 1], helium);
  assert.equal(selected.requestedModel, helium);
  assert.equal(selected.model, helium);
  const explicit = await run('INHERIT');
  assert.equal(explicit.ok, true, explicit.error);
  assert.ok(!JSON.parse(explicit.text).includes('--model'));
  save('inherit', 1);
  const decision = selectModelForTask({ complexity: 'audit', conversationId: 'known', pinnedModel: { model: 'old' } });
  assert.equal(decision.inherit, true);
  assert.equal(decision.model, '');
  const inherited = await run();
  assert.equal(inherited.ok, true, inherited.error);
  assert.ok(!JSON.parse(inherited.text).includes('--model'));
  assert.equal(inherited.model, 'target-default');
});
