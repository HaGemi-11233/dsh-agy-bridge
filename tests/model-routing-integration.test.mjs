import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { registerDshBridgeTools } from '../dsh-plugin/lib/dsh-tools.mjs';
import { buildAcpRunOptions } from '../dsh-plugin/lib/agy-driver.mjs';
import { selectModelForTask } from '../dsh-plugin/lib/model-router.mjs';

test('saved model selection reaches agy_run and inherit bypasses classification and ACP model switching', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dispatch-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const settingsFile = join(root, 'settings.json');
  const save = (model) => writeFileSync(settingsFile, JSON.stringify({
    schemaVersion: 1, revision: 1, overrides: { 'modelScene.agyModel': model },
  }));
  const tools = new Map();
  const runs = [];
  let classified = 0;
  const dispose = registerDshBridgeTools({
    tools: { register(tool) { tools.set(tool.name, tool); return () => tools.delete(tool.name); } },
  }, {
    store: { getLastAgyRun() {}, recordAudit() {}, noteSessionActivity() {} },
    config: { settingsFile, routerLlm: true, routerLlmMode: 'always', llmClassifier() { classified++; } },
    deps: { async runAgy(opts) {
      runs.push(opts);
      return { ok: true, engine: 'cli', text: 'done', model: opts.model || 'session-default', modelConfirmed: true };
    } },
  });
  t.after(dispose);
  const run = (args) => tools.get('agy_run').execute({ task: 'inspect', cwd: root, ...args });
  save('inherit');
  const inherited = await run({ complexity: 'audit' });
  assert.equal(classified, 0);
  assert.equal(inherited.data.routing.rule, 'inherit');
  assert.equal(inherited.data.model, 'session-default');
  assert.equal(runs[0].model, '');
  assert.equal(runs[0].inheritModel, true);
  assert.equal(runs[0].complexity, undefined);
  const resolved = selectModelForTask({ model: 'inherit', complexity: 'audit' });
  const acp = buildAcpRunOptions({ opts: { model: 'inherit' }, resolved });
  assert.equal(acp.model, '');
  assert.equal(acp.preserveSessionModel, true);
  save('Helium');
  const saved = await run({});
  assert.equal(runs[1].model, 'Helium');
  assert.equal(saved.data.requestedModel, 'Helium');
  assert.equal(saved.data.model, 'Helium');
  await run({ model: 'inherit' });
  assert.equal(runs[2].model, '');
  assert.equal(runs[2].inheritModel, true);
});
