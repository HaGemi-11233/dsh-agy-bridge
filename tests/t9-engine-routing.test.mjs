import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveDispatchEngine } from '../dsh-plugin/lib/agy-driver.mjs';

test('resolveDispatchEngine: visible 强制 hub/cli', () => {
  assert.equal(resolveDispatchEngine({ visible: true }).engine, 'hub');
  assert.equal(resolveDispatchEngine({ visible: false, engine: 'acp' }).engine, 'cli');
});

test('resolveDispatchEngine: auto 默认 acp（Phase 3），可被 defaultEngine 改回 cli', () => {
  assert.equal(resolveDispatchEngine({ engine: 'auto' }).engine, 'acp');
  assert.equal(resolveDispatchEngine({ engine: 'auto', defaultEngine: 'cli' }).engine, 'cli');
  assert.equal(resolveDispatchEngine({}).engine, 'acp');
});

test('resolveDispatchEngine: 显式 acp/cli/hub 原样返回', () => {
  assert.equal(resolveDispatchEngine({ engine: 'acp' }).engine, 'acp');
  assert.equal(resolveDispatchEngine({ engine: 'cli' }).engine, 'cli');
  assert.equal(resolveDispatchEngine({ engine: 'hub' }).engine, 'hub');
});

test('resolveDispatchEngine: acp 不兼容参数回退 cli', () => {
  const withSchema = resolveDispatchEngine({ engine: 'acp', jsonSchema: '{"type":"object"}' });
  assert.equal(withSchema.engine, 'cli');
  assert.equal(withSchema.reason, 'acp-incompatible-flags');

  const withSettings = resolveDispatchEngine({ engine: 'acp', extraArgs: ['--settings', '{}'] });
  assert.equal(withSettings.engine, 'cli');

  const autoAcpWithSettings = resolveDispatchEngine({
    engine: 'auto',
    extraArgs: ['--settings', '{}'],
  });
  assert.equal(autoAcpWithSettings.engine, 'cli');
});
