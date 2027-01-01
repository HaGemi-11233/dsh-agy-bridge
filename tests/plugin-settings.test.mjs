import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_TOKEN_USAGE_MODE,
  PLUGIN_SETTINGS_METADATA,
  buildConfigSchema,
  normalizeTokenUsageMode,
  resolveSettingsFilePath,
  syncSettingsToFile,
} from '../dsh-plugin/lib/plugin-settings.mjs';
import { processPostInvocation } from '../agy-plugin/bin/hook-post-invocation.mjs';

function makeTempDir(prefix = 'dsh-bridge-settings-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeMockSchemaBuilder() {
  const wrap = (kind, extra = {}) => {
    const node = { kind, ...extra };
    node.default = (value) => wrap(node.kind, { ...extra, defaultValue: value });
    node.description = (text) => wrap(node.kind, { ...extra, desc: text });
    return node;
  };
  return {
    object: (fields) => ({ kind: 'object', fields }),
    boolean: () => wrap('boolean'),
    string: () => wrap('string'),
    const: (value) => wrap('const', { value }),
    union: (members) => wrap('union', { members }),
  };
}

function makeTranscriptFile(dir) {
  const filePath = join(dir, 'transcript.jsonl');
  const line = JSON.stringify({
    type: 'PLANNER_RESPONSE',
    step_index: 1,
    cache_read_tokens: 1000,
    input_tokens: 200,
    output_tokens: 50,
    tool_calls: [],
  });
  writeFileSync(filePath, `${line}\n`, 'utf8');
  return filePath;
}

test('normalizeTokenUsageMode accepts valid values and defaults to both', () => {
  assert.equal(normalizeTokenUsageMode('both'), 'both');
  assert.equal(normalizeTokenUsageMode('TURN'), 'turn');
  assert.equal(normalizeTokenUsageMode(' step '), 'step');
  assert.equal(normalizeTokenUsageMode('off'), 'off');
  assert.equal(normalizeTokenUsageMode('invalid'), DEFAULT_TOKEN_USAGE_MODE);
  assert.equal(normalizeTokenUsageMode(undefined), DEFAULT_TOKEN_USAGE_MODE);
});

test('resolveSettingsFilePath honors explicit config, env, DSH_HOME, and false', () => {
  assert.equal(resolveSettingsFilePath({ config: { settingsFile: false } }), '');
  assert.equal(
    resolveSettingsFilePath({ config: { settingsFile: '/custom/settings.json' } }),
    '/custom/settings.json',
  );
  assert.equal(
    resolveSettingsFilePath({ env: { DSH_BRIDGE_SETTINGS_FILE: '/env/settings.json' } }),
    '/env/settings.json',
  );
  assert.equal(
    resolveSettingsFilePath({ env: { DSH_HOME: '/mock-dsh' } }),
    join('/mock-dsh', 'dsh-agy-bridge-settings.json'),
  );
});

test('syncSettingsToFile writes atomic JSON payload and skips when disabled', () => {
  const dir = makeTempDir();
  try {
    const skipped = syncSettingsToFile({ config: { settingsFile: false } });
    assert.equal(skipped.ok, true);
    assert.equal(skipped.skipped, true);

    const filePath = join(dir, 'nested', 'dsh-agy-bridge-settings.json');
    const result = syncSettingsToFile({
      config: { settingsFile: filePath, tokenUsageMode: 'turn' },
    });
    assert.equal(result.ok, true);
    const saved = JSON.parse(readFileSync(filePath, 'utf8'));
    assert.equal(saved.version, 1);
    assert.equal(saved.tokenUsageMode, 'turn');
    assert.equal(typeof saved.updatedAt, 'string');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('buildConfigSchema exposes all 11 plain-language settings with matching defaults', () => {
  const Schema = makeMockSchemaBuilder();
  const schema = buildConfigSchema(Schema);
  assert.equal(schema.kind, 'object');
  const keys = Object.keys(schema.fields);
  assert.equal(keys.length, PLUGIN_SETTINGS_METADATA.length);
  assert.equal(keys.length, 11);

  assert.equal(schema.fields.tokenUsageMode.defaultValue, 'both');
  assert.equal(schema.fields.tokenUsageMode.kind, 'union');
  assert.deepEqual(
    schema.fields.tokenUsageMode.members.map((m) => m.value),
    ['both', 'turn', 'step', 'off'],
  );
  assert.equal(schema.fields.defaultSessionPermissionMode.defaultValue, 'workspace-write');
  assert.equal(schema.fields.defaultSessionApprovalPolicy.defaultValue, 'ask');
  assert.equal(schema.fields.dialogueExport.defaultValue, true);
  assert.equal(schema.fields.injectPromptContext.defaultValue, true);
  assert.equal(schema.fields.progressRules.defaultValue, true);
  assert.equal(schema.fields.injectNotifications.defaultValue, false);
  assert.equal(schema.fields.injectPromptedAsks.defaultValue, false);
  assert.equal(schema.fields.defaultEngine.defaultValue, 'acp');
  assert.equal(schema.fields.routerLlm.defaultValue, false);
  assert.equal(schema.fields.portFallback.defaultValue, true);
  assert.ok(schema.fields.tokenUsageMode.desc.includes('AGY 对话里的 Token 统计条'));
});

test('PostInvocation respects precedence: explicit env > synced file > default', () => {
  const dir = makeTempDir();
  try {
    const transcriptPath = makeTranscriptFile(dir);
    const settingsPath = join(dir, 'dsh-agy-bridge-settings.json');
    const cursorDir = join(dir, 'cursors');

    // Synced file set to off suppresses injection.
    syncSettingsToFile({ config: { settingsFile: settingsPath, tokenUsageMode: 'off' } });
    const offRes = processPostInvocation(
      { transcriptPath, initialNumSteps: 0 },
      {
        DSH_BRIDGE_SETTINGS_FILE: settingsPath,
        DSH_BRIDGE_POST_INVOCATION_CURSOR_DIR: cursorDir,
      },
    );
    assert.deepEqual(offRes, {});

    // Explicit env overrides synced file.
    const envOverrideRes = processPostInvocation(
      { transcriptPath, initialNumSteps: 0 },
      {
        DSH_BRIDGE_SETTINGS_FILE: settingsPath,
        DSH_BRIDGE_TOKEN_USAGE_MODE: 'turn',
        DSH_BRIDGE_POST_INVOCATION_CURSOR: 'off',
      },
    );
    assert.ok(envOverrideRes.injectSteps?.length === 1);

    // Corrupt synced file fails open to default 'both'.
    writeFileSync(settingsPath, '{not valid json', 'utf8');
    const fallbackRes = processPostInvocation(
      { transcriptPath, initialNumSteps: 0 },
      {
        DSH_BRIDGE_SETTINGS_FILE: settingsPath,
        DSH_BRIDGE_POST_INVOCATION_CURSOR: 'off',
      },
    );
    assert.ok(fallbackRes.injectSteps?.length === 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
