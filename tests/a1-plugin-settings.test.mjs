/**
 * Batch A-1 acceptance: shared plugin settings single-writer protocol,
 * Issue #5 four-mode token usage switch, and derived effective snapshot.
 *
 * Every test uses an isolated temp dir (DSH_BRIDGE_DSH_HOME / homeDir) and
 * never reads or writes the real user home.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import {
  normalizeTokenUsageMode,
  patchSharedSettings,
  readEffectiveTokenUsageMode,
  readSharedSettings,
  rebuildEffectiveSnapshot,
  resolveSettingsPaths,
  updateSharedSettings,
} from '../dsh-plugin/lib/plugin-settings.mjs';
import { processPostInvocation } from '../agy-plugin/bin/hook-post-invocation.mjs';

function isolate(t) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-a1-settings-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { DSH_BRIDGE_DSH_HOME: join(root, 'dsh-home') };
  const homeDir = join(root, 'home');
  const opts = { env, homeDir };
  const paths = resolveSettingsPaths(opts);
  return { root, env, homeDir, opts, paths };
}

function writeJson(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

test('A1 normalizeTokenUsageMode accepts four modes and off aliases', () => {
  for (const mode of ['both', 'turn', 'step', 'off']) {
    assert.equal(normalizeTokenUsageMode(mode), mode);
  }
  for (const alias of ['0', 'false', 'no', 'disabled', 'FALSE']) {
    assert.equal(normalizeTokenUsageMode(alias), 'off');
  }
  assert.equal(normalizeTokenUsageMode(undefined), 'both');
  assert.equal(normalizeTokenUsageMode('unknown'), 'both');
});

test('A1 readSharedSettings is pure read-only and never persists defaults', (t) => {
  const { root, opts, paths } = isolate(t);
  const before = readdirSync(root);
  const result = readSharedSettings(opts);

  assert.equal(result.source, 'default');
  assert.equal(result.revision, 0);
  assert.equal(result.settings.tokenUsageMode, undefined);
  assert.equal(existsSync(paths.settingsFile), false);
  assert.equal(existsSync(paths.snapshotFile), false);
  assert.deepEqual(readdirSync(root), before);
});

test('A2 four modes persist, restart is read-only, unknown fields and progressRules stay intact', (t) => {
  const { opts, paths } = isolate(t);
  const seeded = {
    schemaVersion: 1,
    revision: 4,
    presetVersion: 7,
    tokenUsageMode: 'both',
    progressRules: {
      text: 'old text',
      enforce: true,
      hardGate: { enabled: true, maxPerTurn: 2 },
      unknownRule: 'keep',
    },
    deviceA: { endpoint: 'http://127.0.0.1:1', retentionDays: 9 },
    unknownTop: { nested: ['x', 'y'] },
  };
  writeJson(paths.settingsFile, seeded);
  const beforeBytes = readFileSync(paths.settingsFile, 'utf8');

  // Startup/read-only path: no rewrite, no snapshot, no revision bump.
  const firstRead = readSharedSettings(opts);
  assert.equal(firstRead.source, 'file');
  assert.equal(firstRead.revision, 4);
  assert.deepEqual(firstRead.settings.progressRules, seeded.progressRules);
  assert.deepEqual(firstRead.settings.deviceA, seeded.deviceA);
  assert.deepEqual(firstRead.settings.unknownTop, seeded.unknownTop);
  assert.equal(readSharedSettings(opts).revision, 4);
  assert.equal(readFileSync(paths.settingsFile, 'utf8'), beforeBytes);
  assert.equal(existsSync(paths.snapshotFile), false);

  let revision = 4;
  for (const [index, mode] of ['turn', 'step', 'off', 'both'].entries()) {
    const result = patchSharedSettings(
      { tokenUsageMode: mode },
      { ...opts, expectedRevision: revision },
    );
    assert.equal(result.ok, true, JSON.stringify(result));
    revision = result.revision;
    assert.equal(revision, 5 + index);

    const current = readSharedSettings(opts);
    assert.equal(current.settings.tokenUsageMode, mode);
    assert.equal(current.revision, revision);
    assert.deepEqual(current.settings.progressRules, seeded.progressRules);
    assert.deepEqual(current.settings.deviceA, seeded.deviceA);
    assert.deepEqual(current.settings.unknownTop, seeded.unknownTop);
    assert.equal(current.settings.presetVersion, 7);
  }

  // Deep merge a nested leaf in progressRules and an unknown endpoint field.
  const merged = patchSharedSettings(
    {
      progressRules: { hardGate: { maxPerTurn: 5 } },
      unknownTop: { extra: true },
    },
    { ...opts, expectedRevision: revision },
  );
  assert.equal(merged.ok, true, JSON.stringify(merged));
  revision = merged.revision;
  const after = readSharedSettings(opts).settings;
  assert.equal(after.progressRules.text, 'old text');
  assert.equal(after.progressRules.enforce, true);
  assert.equal(after.progressRules.hardGate.enabled, true);
  assert.equal(after.progressRules.hardGate.maxPerTurn, 5);
  assert.equal(after.progressRules.unknownRule, 'keep');
  assert.deepEqual(after.unknownTop, { nested: ['x', 'y'], extra: true });
  assert.deepEqual(after.deviceA, seeded.deviceA);
  assert.equal(after.schemaVersion, 1);
  assert.equal(after.presetVersion, 7);
});

test('A2 legacy path migrates read-only once from a single trusted source', (t) => {
  const { root, env, homeDir, opts, paths } = isolate(t);
  const legacy = {
    tokenUsageMode: 'off',
    progressRules: { text: 'legacy rules' },
    revision: 6,
    presetVersion: 3,
    custom: 'old-device',
  };
  writeJson(paths.legacyFile, legacy);
  const legacyBytes = readFileSync(paths.legacyFile, 'utf8');

  // Explicit settingsFile resolves its own sibling legacy path and must not
  // reach into the env-home legacy source.
  const explicitFile = join(root, 'other', 'dsh-bridge-settings.json');
  const explicitRead = readSharedSettings({ ...opts, settingsFile: explicitFile });
  assert.equal(explicitRead.source, 'default');
  assert.equal(explicitRead.settings.tokenUsageMode, undefined);
  assert.equal(existsSync(explicitFile), false);

  const migrated = readSharedSettings(opts);
  assert.equal(migrated.source, 'legacy');
  assert.equal(migrated.migratedFrom, paths.legacyFile);
  assert.equal(migrated.revision, 6);
  assert.equal(migrated.settings.tokenUsageMode, 'off');
  assert.equal(migrated.settings.custom, 'old-device');
  assert.equal(existsSync(paths.settingsFile), false);
  assert.equal(existsSync(paths.snapshotFile), false);
  assert.equal(readFileSync(paths.legacyFile, 'utf8'), legacyBytes);

  // First explicit edit writes the new target and never touches the old file.
  const patched = patchSharedSettings(
    { tokenUsageMode: 'turn' },
    { ...opts, expectedRevision: 6 },
  );
  assert.equal(patched.ok, true, JSON.stringify(patched));
  assert.equal(patched.migratedFrom, paths.legacyFile);
  const after = readSharedSettings(opts);
  assert.equal(after.source, 'file');
  assert.equal(after.migratedFrom, undefined);
  assert.equal(after.revision, 7);
  assert.equal(after.settings.tokenUsageMode, 'turn');
  assert.equal(after.settings.custom, 'old-device');
  assert.deepEqual(after.settings.progressRules, legacy.progressRules);
  assert.equal(readFileSync(paths.legacyFile, 'utf8'), legacyBytes);
});

test('A2 concurrent writers are rejected by expectedRevision conflict', (t) => {
  const { opts, paths } = isolate(t);
  const first = patchSharedSettings(
    { tokenUsageMode: 'step' },
    { ...opts, expectedRevision: 0 },
  );
  assert.equal(first.ok, true);
  assert.equal(first.revision, 1);

  const stale = patchSharedSettings(
    { tokenUsageMode: 'off' },
    { ...opts, expectedRevision: 0 },
  );
  assert.deepEqual(stale, {
    ok: false,
    code: 'REVISION_CONFLICT',
    currentRevision: 1,
  });
  assert.equal(readSharedSettings(opts).settings.tokenUsageMode, 'step');
  assert.equal(readJson(paths.settingsFile).revision, 1);

  // Explicit edit entry only submits changed leaves; unchanged fields stay.
  const full = {
    ...readSharedSettings(opts).settings,
    tokenUsageMode: 'turn',
    unknownEndpoint: { keep: true },
  };
  const updated = updateSharedSettings(full, { ...opts });
  assert.equal(updated.ok, true);
  assert.equal(updated.revision, 2);
  const current = readSharedSettings(opts);
  assert.equal(current.settings.tokenUsageMode, 'turn');
  assert.deepEqual(current.settings.unknownEndpoint, { keep: true });

  const noChange = updateSharedSettings({ tokenUsageMode: 'turn' }, { ...opts });
  assert.equal(noChange.ok, true);
  assert.equal(noChange.code, 'NO_CHANGES');
  assert.equal(readSharedSettings(opts).revision, 2);
});

test('A2 write failure keeps the original file and returns WRITE_FAILED', (t) => {
  const { opts, paths } = isolate(t);
  const seeded = patchSharedSettings(
    { tokenUsageMode: 'both', progressRules: { text: 'keep me' } },
    { ...opts, expectedRevision: 0 },
  );
  assert.equal(seeded.ok, true);
  const settingsBefore = readFileSync(paths.settingsFile, 'utf8');
  const snapshotBefore = readFileSync(paths.snapshotFile, 'utf8');

  // A BigInt cannot be serialized, forcing the atomic write path to fail after
  // the temp file was opened.
  const failed = patchSharedSettings(
    { tokenUsageMode: 'step', unserializable: 1n },
    { ...opts, expectedRevision: seeded.revision },
  );
  assert.equal(failed.ok, false);
  assert.equal(failed.code, 'WRITE_FAILED');
  assert.ok(failed.error);
  assert.equal(readFileSync(paths.settingsFile, 'utf8'), settingsBefore);
  assert.equal(readFileSync(paths.snapshotFile, 'utf8'), snapshotBefore);
  assert.deepEqual(
    readdirSync(paths.dir).filter((name) => name.includes('.tmp')),
    [],
  );
  const current = readSharedSettings(opts);
  assert.equal(current.revision, seeded.revision);
  assert.equal(current.settings.tokenUsageMode, 'both');
});

test('A2 effective snapshot carries metadata, is rebuildable, and never persists env overrides', (t) => {
  const { env, homeDir, opts, paths } = isolate(t);
  const envOverride = { ...env, DSH_BRIDGE_TOKEN_USAGE_MODE: 'turn' };
  const patched = patchSharedSettings(
    { tokenUsageMode: 'step', presetVersion: 9 },
    { env: envOverride, homeDir, expectedRevision: 0 },
  );
  assert.equal(patched.ok, true, JSON.stringify(patched));

  const snapshot = readJson(paths.snapshotFile);
  assert.equal(snapshot.schemaVersion, 1);
  assert.equal(snapshot.revision, patched.revision);
  assert.equal(snapshot.presetVersion, 9);
  assert.equal(snapshot.scope, 'dsh-agy-bridge');
  assert.equal(typeof snapshot.updatedAt, 'string');
  assert.equal(Number.isNaN(Date.parse(snapshot.updatedAt)), false);
  assert.deepEqual(snapshot.values, { tokenUsageMode: 'step', softWarnTokens: 65000, hardStopTokens: 120000, roundLimit: 20, advisoryHeavyIoStreak: 4, readGuardDedup: true });

  const rawSettings = readFileSync(paths.settingsFile, 'utf8');
  const rawSnapshot = readFileSync(paths.snapshotFile, 'utf8');
  assert.equal(rawSettings.includes('DSH_BRIDGE_TOKEN_USAGE_MODE'), false);
  assert.equal(rawSnapshot.includes('DSH_BRIDGE_TOKEN_USAGE_MODE'), false);
  assert.equal(rawSnapshot.includes('"turn"'), false);
  assert.equal(readJson(paths.settingsFile).tokenUsageMode, 'step');

  // Environment override wins, and removing it immediately restores the saved value.
  assert.equal(
    readEffectiveTokenUsageMode({ env: envOverride, homeDir }),
    'turn',
  );
  assert.equal(
    readEffectiveTokenUsageMode({
      env: { ...env, DSH_BRIDGE_TOKEN_USAGE_MODE: 'false' },
      homeDir,
    }),
    'off',
  );
  assert.equal(readEffectiveTokenUsageMode({ env, homeDir }), 'step');

  // Corrupt snapshot -> rebuild from the source of truth.
  writeFileSync(paths.snapshotFile, '{ broken', 'utf8');
  const rebuilt = rebuildEffectiveSnapshot({ env, homeDir });
  assert.equal(rebuilt.ok, true);
  assert.equal(rebuilt.revision, patched.revision);
  assert.equal(rebuilt.snapshot.revision, patched.revision);
  assert.equal(rebuilt.values.tokenUsageMode, 'step');
  assert.equal(readJson(paths.snapshotFile).revision, patched.revision);

  // Revision mismatch -> readEffective re-derives and rewrites the snapshot.
  const settings = readJson(paths.settingsFile);
  settings.tokenUsageMode = 'off';
  settings.revision = patched.revision + 4;
  writeJson(paths.settingsFile, settings);
  assert.equal(readEffectiveTokenUsageMode({ env, homeDir }), 'off');
  const repaired = readJson(paths.snapshotFile);
  assert.equal(repaired.revision, settings.revision);
  assert.equal(repaired.values.tokenUsageMode, 'off');

  // Corrupt snapshot is fail-open and self-heals on the next read.
  writeFileSync(paths.snapshotFile, 'not-json', 'utf8');
  assert.equal(readEffectiveTokenUsageMode({ env, homeDir }), 'off');
  assert.equal(readJson(paths.snapshotFile).revision, settings.revision);
});

test('A1 index.js loads without schemastery and exposes schema + explicit edit entry', async (t) => {
  const mod = await import('../dsh-plugin/index.js');
  assert.equal(typeof mod.apply, 'function');
  assert.ok(
    mod.Config === undefined ||
      typeof mod.Config === 'function' ||
      typeof mod.Config === 'object',
  );
  assert.equal(typeof mod.updateSharedSettings, 'function');
  assert.equal(typeof mod.createPluginConfigSchema, 'function');
  assert.equal(mod.createPluginConfigSchema(null), undefined);
  assert.equal(mod.createPluginConfigSchema({}), undefined);

  // A minimal Schema stub proves the declared fields/enum without requiring
  // the optional @deepseek-ai/schemastery package in this test workspace.
  const unions = [];
  const stub = {
    union(list) {
      unions.push(list);
      return {
        default() {
          return this;
        },
        description() {
          return this;
        },
      };
    },
    boolean() {
      return { default(value) { this.defaultValue = value; return this; } };
    },
    object(dict) {
      return { dict };
    },
  };
  const schema = mod.createPluginConfigSchema(stub);
  assert.deepEqual(Object.keys(schema.dict).sort(), ['autoArchiveBridgeSessions', 'progressRules', 'tokenUsageMode']);
  assert.equal(schema.dict.autoArchiveBridgeSessions.defaultValue, false);
  assert.deepEqual(unions[0], ['both', 'turn', 'step', 'off']);

  const { opts } = isolate(t);
  const updated = mod.updateSharedSettings(
    {
      tokenUsageMode: 'turn',
      progressRules: { text: 'via index', hardGate: { enabled: true } },
    },
    { ...opts, expectedRevision: 0 },
  );
  assert.equal(updated.ok, true, JSON.stringify(updated));
  const stored = readSharedSettings(opts).settings;
  assert.equal(stored.tokenUsageMode, 'turn');
  assert.deepEqual(stored.progressRules, {
    text: 'via index',
    hardGate: { enabled: true },
  });
});

function planner(overrides = {}) {
  return {
    type: 'PLANNER_RESPONSE',
    step_index: 1,
    cache_read_tokens: 0,
    input_tokens: 0,
    output_tokens: 0,
    tool_calls: [],
    ...overrides,
  };
}

const P1 = planner({
  step_index: 1,
  cache_read_tokens: 1000,
  input_tokens: 100,
  output_tokens: 20,
  content: 'Reading the file.',
  tool_calls: [{ name: 'read_file' }],
});
const P2 = planner({
  step_index: 2,
  cache_read_tokens: 3000,
  input_tokens: 200,
  output_tokens: 80,
  content: 'All done.',
});
const MULTI_STEP_TRANSCRIPT = [
  { type: 'USER_INPUT', content: 'hi' },
  P1,
  { type: 'TOOL_RESULT', result: 'ok' },
  P2,
].map((event) => JSON.stringify(event)).join('\n');
const P2_STEP_LINE = '🟢 模型调用 · 缓存 `3.0k` · 新输入 `200` · 输出 `80` · 命中 `93.8%`';
const MULTI_TURN_LINE = '🟢 本轮汇总（2步） · 缓存 `4.0k` · 新输入 `300` · 输出 `100` · 命中 `93.0%`';

test('A2 hook reads all four saved modes, env override wins, and removal restores user value', (t) => {
  const { root, env, opts, paths } = isolate(t);
  const transcriptPath = join(root, 'transcript.jsonl');
  writeFileSync(transcriptPath, MULTI_STEP_TRANSCRIPT, 'utf8');
  const hookEnv = {
    DSH_BRIDGE_DSH_HOME: env.DSH_BRIDGE_DSH_HOME,
    DSH_BRIDGE_POST_INVOCATION_CURSOR: 'off',
  };
  const expectedMarkdown = {
    both: `---\n${P2_STEP_LINE}\n${MULTI_TURN_LINE}`,
    step: `---\n${P2_STEP_LINE}`,
    turn: `---\n${MULTI_TURN_LINE}`,
    off: null,
  };

  let revision = 0;
  for (const mode of ['both', 'turn', 'step', 'off']) {
    const saved = patchSharedSettings(
      { tokenUsageMode: mode },
      { ...opts, expectedRevision: revision },
    );
    assert.equal(saved.ok, true, JSON.stringify(saved));
    revision = saved.revision;
    const result = processPostInvocation(
      { transcriptPath, initialNumSteps: 2 },
      hookEnv,
    );
    if (mode === 'off') {
      assert.deepEqual(result, {});
    } else {
      assert.equal(
        result.injectSteps?.[0]?.systemMessage?.metadata?.user_markdown,
        expectedMarkdown[mode],
      );
    }
  }

  // Saved mode is off; an env override must win, and removing it must restore off.
  const overridden = processPostInvocation(
    { transcriptPath, initialNumSteps: 2 },
    { ...hookEnv, DSH_BRIDGE_TOKEN_USAGE_MODE: 'step' },
  );
  assert.equal(
    overridden.injectSteps?.[0]?.systemMessage?.metadata?.user_markdown,
    expectedMarkdown.step,
  );
  assert.deepEqual(
    processPostInvocation({ transcriptPath, initialNumSteps: 2 }, hookEnv),
    {},
  );

  // Save step; env off/false override wins, removal restores step.
  const savedStep = patchSharedSettings(
    { tokenUsageMode: 'step' },
    { ...opts, expectedRevision: revision },
  );
  assert.equal(savedStep.ok, true);
  for (const offValue of ['off', 'false', '0', 'disabled']) {
    assert.deepEqual(
      processPostInvocation(
        { transcriptPath, initialNumSteps: 2 },
        { ...hookEnv, DSH_BRIDGE_TOKEN_USAGE_MODE: offValue },
      ),
      {},
    );
  }
  assert.equal(
    processPostInvocation({ transcriptPath, initialNumSteps: 2 }, hookEnv)
      .injectSteps[0].systemMessage.metadata.user_markdown,
    expectedMarkdown.step,
  );

  // Corrupt settings + snapshot files stay fail-open and fall back to 'both'.
  writeFileSync(paths.settingsFile, '{ corrupt', 'utf8');
  writeFileSync(paths.snapshotFile, 'not-json', 'utf8');
  const fallback = processPostInvocation(
    { transcriptPath, initialNumSteps: 2 },
    hookEnv,
  );
  assert.equal(
    fallback.injectSteps?.[0]?.systemMessage?.metadata?.user_markdown,
    expectedMarkdown.both,
  );
});
