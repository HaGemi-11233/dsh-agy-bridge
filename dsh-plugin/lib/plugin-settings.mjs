/**
 * Shared plugin settings protocol for the bilateral bridge.
 *
 * - Single writer: only an explicit user edit calls `patchSharedSettings`.
 * - Read-only startup: `readSharedSettings` never creates or rewrites files.
 * - Derived effective snapshot: `dsh-bridge-settings.snapshot.json` in the
 *   same directory so AGY hooks can read the saved value in under 5ms.
 * - Environment overrides (for example `DSH_BRIDGE_TOKEN_USAGE_MODE`) are never
 *   persisted into the shared JSON or the snapshot.
 *
 * Pure Node builtins only; synchronous I/O keeps the hook read cheap.
 */

import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  PILOT_DEFINITIONS,
  parsePilotEnvBoolean,
  resolvePilotsState,
} from './pilot-policy.mjs';

export * from './pilot-policy.mjs';

export const SETTINGS_SCHEMA_VERSION = 1;
export const DEFAULT_PRESET_VERSION = 1;
export const SETTINGS_FILE_NAME = 'dsh-bridge-settings.json';
export const LEGACY_SETTINGS_FILE_NAME = 'dsh-agy-bridge-settings.json';
export const SNAPSHOT_FILE_NAME = 'dsh-bridge-settings.snapshot.json';
export const SNAPSHOT_SCOPE = 'dsh-agy-bridge';
export const DEFAULT_TOKEN_USAGE_MODE = 'both';
export const TOKEN_USAGE_MODES = Object.freeze(['both', 'turn', 'step', 'off']);
const PILOT_DEFAULT_PRODUCT_SCOPE = SNAPSHOT_SCOPE;

const TOKEN_USAGE_MODE_SET = new Set(TOKEN_USAGE_MODES);
const TOKEN_USAGE_OFF_ALIASES = new Set(['0', 'false', 'no', 'disabled']);
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const RENAME_ATTEMPTS = 6;
const RENAME_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY', 'EEXIST']);

export function normalizeTokenUsageMode(raw) {
  if (raw === undefined || raw === null) return DEFAULT_TOKEN_USAGE_MODE;
  const text = String(raw).trim().toLowerCase();
  if (text === '') return DEFAULT_TOKEN_USAGE_MODE;
  if (TOKEN_USAGE_MODE_SET.has(text)) return text;
  if (TOKEN_USAGE_OFF_ALIASES.has(text)) return 'off';
  return DEFAULT_TOKEN_USAGE_MODE;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cloneJson(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(cloneJson);
  const result = {};
  for (const key of Object.keys(value)) {
    if (UNSAFE_KEYS.has(key)) continue;
    result[key] = cloneJson(value[key]);
  }
  return result;
}

function trimString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function envObject(opts) {
  return opts && isPlainObject(opts.env) ? opts.env : process.env;
}

/**
 * Resolve the settings, legacy and snapshot paths.
 *
 * Priority: explicit `settingsFile` option, then `$DSH_BRIDGE_SETTINGS_FILE`,
 * then `$DSH_BRIDGE_DSH_HOME/dsh-bridge-settings.json`, then
 * `~/.dsh/dsh-bridge-settings.json`. Tests can pass `env` / `homeDir` to stay
 * completely isolated from the real home directory.
 *
 * @param {object} [opts]
 * @returns {{ settingsFile: string, legacyFile: string, snapshotFile: string, dir: string, source: string }}
 */
export function resolveSettingsPaths(opts = {}) {
  const options = isPlainObject(opts) ? opts : {};
  const env = envObject(options);
  const explicitFile = trimString(options.settingsFile) || trimString(env.DSH_BRIDGE_SETTINGS_FILE);

  let settingsFile;
  let source;
  if (explicitFile !== '') {
    settingsFile = resolve(explicitFile);
    source = 'env';
  } else {
    const dshHome = trimString(env.DSH_BRIDGE_DSH_HOME);
    if (dshHome !== '') {
      settingsFile = join(resolve(dshHome), SETTINGS_FILE_NAME);
      source = 'dsh-home';
    } else {
      const home = trimString(options.homeDir) || homedir();
      settingsFile = join(resolve(home), '.dsh', SETTINGS_FILE_NAME);
      source = 'home';
    }
  }

  const dir = dirname(settingsFile);
  return {
    settingsFile,
    legacyFile: join(dir, LEGACY_SETTINGS_FILE_NAME),
    snapshotFile: join(dir, SNAPSHOT_FILE_NAME),
    dir,
    source,
  };
}

function readJsonObject(file) {
  let raw;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      return { ok: false, code: 'MISSING' };
    }
    return { ok: false, code: 'UNREADABLE', error };
  }
  try {
    const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
    const parsed = JSON.parse(text);
    if (!isPlainObject(parsed)) {
      return { ok: false, code: 'INVALID_JSON', error: new Error('settings root must be a JSON object') };
    }
    if (Object.hasOwn(parsed, 'schemaVersion') && parsed.schemaVersion !== SETTINGS_SCHEMA_VERSION) {
      return { ok: false, code: 'UNSUPPORTED_SCHEMA', error: new Error('unsupported settings schemaVersion') };
    }
    return { ok: true, value: parsed };
  } catch (error) {
    return { ok: false, code: 'INVALID_JSON', error };
  }
}

function defaultSettings() {
  return {
    schemaVersion: SETTINGS_SCHEMA_VERSION,
    revision: 0,
    presetVersion: DEFAULT_PRESET_VERSION,
  };
}

function normalizeLoadedSettings(parsed) {
  const settings = cloneJson(parsed);
  if (!Number.isInteger(settings.revision) || settings.revision < 0) settings.revision = 0;
  if (!Number.isInteger(settings.schemaVersion) || settings.schemaVersion <= 0) {
    settings.schemaVersion = SETTINGS_SCHEMA_VERSION;
  }
  if (settings.presetVersion === undefined || settings.presetVersion === null) {
    settings.presetVersion = DEFAULT_PRESET_VERSION;
  }
  return settings;
}

/**
 * Pure read-only settings loader. Never writes a file and never upgrades a
 * missing target with defaults.
 *
 * Legacy migration is read-through and only trusted when the target file is
 * missing and the legacy file sits in the same resolved directory (a single,
 * explicit source). The legacy file itself is never modified.
 *
 * @param {object} [opts]
 * @returns {{ settings: object, revision: number, source: 'file'|'legacy'|'default'|'invalid', migratedFrom?: string }}
 */
export function readSharedSettings(opts = {}) {
  const paths = resolveSettingsPaths(opts);
  const primary = readJsonObject(paths.settingsFile);

  if (primary.ok) {
    const settings = normalizeLoadedSettings(primary.value);
    return { settings, revision: settings.revision, source: 'file' };
  }

  if (primary.code === 'MISSING') {
    const legacy = readJsonObject(paths.legacyFile);
    if (legacy.ok && Object.keys(legacy.value).length > 0) {
      const settings = normalizeLoadedSettings(legacy.value);
      return {
        settings,
        revision: settings.revision,
        source: 'legacy',
        migratedFrom: paths.legacyFile,
      };
    }
    const settings = defaultSettings();
    if (!legacy.ok && legacy.code !== 'MISSING') {
      return { settings, revision: 0, source: 'invalid', code: legacy.code, error: legacy.error };
    }
    return { settings, revision: settings.revision, source: 'default' };
  }

  const settings = defaultSettings();
  return { settings, revision: settings.revision, source: 'invalid', code: primary.code, error: primary.error };
}

function mergeLeafFields(base, patch) {
  const result = isPlainObject(base) ? cloneJson(base) : {};
  for (const key of Object.keys(patch)) {
    if (UNSAFE_KEYS.has(key)) continue;
    const value = patch[key];
    if (value === undefined) continue;
    const existing = result[key];
    if (isPlainObject(value)) {
      result[key] = isPlainObject(existing) ? mergeLeafFields(existing, value) : mergeLeafFields({}, value);
    } else {
      result[key] = cloneJson(value);
    }
  }
  return result;
}

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      /* finite fallback */
    }
  }
}

function renameWithRetry(from, to) {
  let lastError;
  for (let attempt = 0; attempt < RENAME_ATTEMPTS; attempt += 1) {
    try {
      renameSync(from, to);
      return;
    } catch (error) {
      lastError = error;
      const retryable = error && RENAME_RETRY_CODES.has(error.code);
      if (!retryable || attempt === RENAME_ATTEMPTS - 1) break;
      sleepSync(Math.min(5 * 2 ** attempt, 100));
    }
  }
  throw lastError;
}

/**
 * Atomic same-directory replace: unique temp file -> fsync -> close -> rename
 * with bounded backoff. On failure the original file is left untouched and the
 * temp file is removed.
 */
function atomicWriteJson(file, value) {
  const dir = dirname(file);
  let tempFile = '';
  let fd = -1;
  try {
    mkdirSync(dir, { recursive: true });
    tempFile = join(
      dir,
      `.${basename(file)}.${process.pid}.${randomUUID()}.tmp`,
    );
    fd = openSync(tempFile, 'wx', 0o600);
    writeFileSync(fd, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = -1;
    renameWithRetry(tempFile, file);
    tempFile = '';
    return { ok: true };
  } catch (error) {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        /* best-effort cleanup */
      }
    }
    if (tempFile !== '') {
      try {
        unlinkSync(tempFile);
      } catch {
        /* best-effort cleanup */
      }
    }
    return { ok: false, error };
  }
}

// Serialize the revision check, document commit and derived snapshot across hosts.
function withSettingsLock(settingsPath, commit) {
  const lock = settingsPath + '.lock';
  const owner = { pid: process.pid, bootId: randomUUID() };
  const deadline = Date.now() + 5000;
  let openRetries = 0;
  try {
    mkdirSync(dirname(settingsPath), { recursive: true });
    while (true) {
      try {
        writeFileSync(lock, JSON.stringify(owner), { flag: 'wx', mode: 0o600 });
        break;
      } catch (error) {
        // On Windows an exclusive open can report EPERM while the previous
        // owner releases its file. Only retry before acquiring the lock.
        if (error.code !== 'EEXIST') {
          if (error.syscall !== 'open' || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code) ||
              openRetries >= 4 || Date.now() >= deadline) throw error;
          sleepSync(5 * 2 ** openRetries++);
          continue;
        }
        openRetries = 0;
        if (reapDeadWriter(lock)) continue;
        if (Date.now() >= deadline) {
          return { ok: false, code: 'LOCK_TIMEOUT', error: 'settings writer is busy' };
        }
        sleepSync(10);
      }
    }
  } catch (error) {
    return { ok: false, code: 'WRITE_FAILED', error: error.message, preserved: true };
  }
  try {
    return commit();
  } finally {
    try {
      if (JSON.parse(readFileSync(lock, 'utf8')).bootId === owner.bootId) unlinkSync(lock);
    } catch { /* Never remove another writer's lock. */ }
  }
}

// Multiple waiters may have observed the same dead PID. Only the elected
// reaper may unlink, after verifying the exact owner again under the claim.
function reapDeadWriter(lock) {
  const claim = lock + '.reap';
  try {
    const owner = JSON.parse(readFileSync(lock, 'utf8'));
    if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0 || !owner.bootId) return false;
    try {
      process.kill(owner.pid, 0);
      return false;
    } catch (error) {
      if (error.code !== 'ESRCH') return false;
    }
    writeFileSync(claim, '', { flag: 'wx', mode: 0o600 });
    try {
      if (JSON.parse(readFileSync(lock, 'utf8')).bootId !== owner.bootId) return false;
      unlinkSync(lock);
      return true;
    } finally {
      unlinkSync(claim);
    }
  } catch {
    // Another process may still be writing its lock or have just released it.
    return false;
  }
}

// Resolve only persisted inputs. Each hook applies its own process environment.
function resolveHookValues(document) {
  const preset = unifiedReadBasePreset(document);
  const saved = (key) => unifiedResolveSavedValue(document, key, preset).value;
  return {
    tokenUsageMode: normalizeTokenUsageMode(saved('tokenUsageMode')),
    softWarnTokens: saved('modeBudget.softWarnTokens'),
    hardStopTokens: saved('modeBudget.maxContextTokens'),
    readGuardDedup: saved('modeBudget.readDedupe') !== false,
  };
}

function buildSnapshot(settings, revision) {
  return {
    schemaVersion: SETTINGS_SCHEMA_VERSION,
    revision,
    presetVersion: settings.presetVersion ?? DEFAULT_PRESET_VERSION,
    scope: SNAPSHOT_SCOPE,
    updatedAt: new Date().toISOString(),
    values: resolveHookValues(settings),
  };
}

function writeSnapshotFor(settings, revision, paths) {
  const snapshot = buildSnapshot(settings, revision);
  const write = atomicWriteJson(paths.snapshotFile, snapshot);
  if (!write.ok) {
    return {
      ok: false,
      code: 'SNAPSHOT_WRITE_FAILED',
      error: write.error,
      path: paths.snapshotFile,
      snapshot,
    };
  }
  return {
    ok: true,
    path: paths.snapshotFile,
    snapshot,
    ...snapshot,
  };
}

function deepEqualJson(a, b) {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => deepEqualJson(item, b[index]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    if (aKeys.length !== bKeys.length) return false;
    return aKeys.every((key) => Object.prototype.hasOwnProperty.call(b, key) && deepEqualJson(a[key], b[key]));
  }
  return false;
}

const SETTINGS_META_KEYS = new Set(['revision', 'schemaVersion', 'presetVersion']);

function diffLeafFields(current, next, out = {}) {
  if (!isPlainObject(next)) return out;
  for (const key of Object.keys(next)) {
    if (UNSAFE_KEYS.has(key) || (SETTINGS_META_KEYS.has(key) && key !== 'presetVersion')) continue;
    const nextValue = next[key];
    if (nextValue === undefined) continue;
    const currentValue = isPlainObject(current) ? current[key] : undefined;
    if (isPlainObject(nextValue) && isPlainObject(currentValue)) {
      const child = diffLeafFields(currentValue, nextValue, {});
      if (Object.keys(child).length > 0) out[key] = child;
    } else if (!deepEqualJson(currentValue, nextValue)) {
      out[key] = cloneJson(nextValue);
    }
  }
  return out;
}

/**
 * Explicit user-edit entry: only changed leaf fields are submitted, so
 * unchanged and unknown fields are never overwritten. Uses the current
 * revision by default so a concurrent writer is detected.
 *
 * @param {object} desired Partial/full desired settings.
 * @param {object} [opts] Same options as `patchSharedSettings`.
 */
export function updateSharedSettings(desired, opts = {}) {
  if (!isPlainObject(desired)) {
    return { ok: false, code: 'INVALID_PATCH', error: new Error('patch must be a plain object') };
  }
  const options = isPlainObject(opts) ? opts : {};
  const { expectedRevision, ...ioOpts } = options;
  try {
    const current = readSharedSettings(ioOpts);
    if (current.source === 'invalid') return { ok: false, code: current.code, error: current.error };
    const diff = diffLeafFields(current.settings, desired);
    for (const field of ['overrides']) {
      if (!Object.prototype.hasOwnProperty.call(desired, field)) continue;
      if (!isPlainObject(desired[field])) continue;
      const before = isPlainObject(current.settings[field]) ? current.settings[field] : {};
      const after = desired[field];
      const overrideDiff = {};
      let changed = false;
      for (const key of Object.keys(before)) {
        if (Object.prototype.hasOwnProperty.call(after, key)) continue;
        overrideDiff[key] = null;
        changed = true;
      }
      for (const [key, value] of Object.entries(after)) {
        if (deepEqualJson(before[key], value)) continue;
        overrideDiff[key] = cloneJson(value);
        changed = true;
      }
      if (changed) diff[field] = overrideDiff;
      else delete diff[field];
    }
    if (Object.keys(diff).length === 0) {
      return {
        ok: true,
        code: 'NO_CHANGES',
        settings: current.settings,
        revision: current.revision,
        source: current.source,
      };
    }
    return patchSharedSettings(diff, {
      ...ioOpts,
      expectedRevision: expectedRevision !== undefined ? expectedRevision : current.revision,
    });
  } catch (error) {
    return { ok: false, code: 'UPDATE_FAILED', error };
  }
}

/**
 * Deep-merge only the supplied leaf fields into the shared settings file and
 * atomically replace it. Revision mismatches never overwrite the file.
 *
 * @param {object} patch
 * @param {object} [opts]
 * @returns {{ ok: true, settings: object, revision: number, snapshot: object, snapshotWrite: object, previousRevision: number, source: 'file', migratedFrom?: string } | { ok: false, code: 'REVISION_CONFLICT', currentRevision: number } | { ok: false, code: 'WRITE_FAILED'|'INVALID_PATCH', error: Error }}
 */
export function patchSharedSettings(patch, opts = {}) {
  if (!isPlainObject(patch)) {
    return { ok: false, code: 'INVALID_PATCH', error: new Error('patch must be a plain object') };
  }
  patch = normalizeOverridePatch(patch);
  const unifiedValidation = validateUnifiedSettingsPatch(patch);
  if (!unifiedValidation.ok) {
    return {
      ok: false,
      code: unifiedValidation.code,
      field: unifiedValidation.field,
      error: new Error(unifiedValidation.error),
    };
  }
  const options = isPlainObject(opts) ? opts : {};
  const paths = resolveSettingsPaths(options);
  return withSettingsLock(paths.settingsFile, () => commitPatch(patch, options, paths));
}

function commitPatch(patch, options, paths) {
  const { expectedRevision, replaceFields, ...ioOpts } = options;
  const current = readSharedSettings(ioOpts);
  if (current.source === 'invalid') return { ok: false, code: current.code, error: current.error };
  const currentRevision = current.revision;
  const patchExpected =
    patch.expectedRevision !== undefined && patch.expectedRevision !== null
      ? Number(patch.expectedRevision)
      : undefined;
  const effectiveExpected = expectedRevision !== undefined ? expectedRevision : patchExpected;

  if (effectiveExpected !== undefined && effectiveExpected !== currentRevision) {
    return {
      ok: false,
      code: 'REVISION_CONFLICT',
      currentRevision,
    };
  }

  let nextSettings;
  try {
    let next = cloneJson(current.settings);
    const actions = Array.isArray(patch.fieldActions) ? patch.fieldActions : [];
    const unsetKeys = Array.isArray(patch.unsetKeys) ? patch.unsetKeys : [];

    if (Object.prototype.hasOwnProperty.call(patch, 'pinnedKeys')) {
      unifiedWritePinnedKeys(next, unifiedNormalizePinnedKeys(patch.pinnedKeys));
    }
    for (const action of actions) {
      const type = unifiedFieldActionType(action);
      if (type === 'pin') unifiedAddPinnedKey(next, action.key);
      else if (type === 'unpin' || type === 'inherit') unifiedRemovePinnedKey(next, action.key);
    }

    const hasBasePreset =
      Object.prototype.hasOwnProperty.call(patch, 'basePreset')
      || Object.prototype.hasOwnProperty.call(patch, 'preset');
    const basePreset = Object.prototype.hasOwnProperty.call(patch, 'basePreset')
      ? patch.basePreset
      : patch.preset;
    if (hasBasePreset) {
      next = applyPresetSwitch(next, basePreset);
    }

    for (const action of actions) {
      const type = unifiedFieldActionType(action);
      const key = action.key;
      if (type === 'inherit') {
        unifiedRemoveInheritance(next, key);
      } else if (type === 'unpin') {
        unifiedRemovePinnedKey(next, key);
      } else if (type === 'pin') {
        let value = action.value;
        if (value === undefined || value === null) {
          const baseInfo = unifiedReadBasePreset(next);
          value = unifiedResolveSavedValue(next, key, baseInfo).value;
        }
        if (value !== undefined) unifiedSetOverrideValue(next, key, value);
        unifiedAddPinnedKey(next, key);
      } else if (action.value === undefined || action.value === null) {
        unifiedRemoveInheritance(next, key);
      } else {
        unifiedSetOverrideValue(next, key, action.value);
      }
    }

    if (isPlainObject(patch.overrides)) unifiedApplyOverrideEntries(next, patch.overrides);
    for (const key of unsetKeys) {
      if (typeof key === 'string' && key.trim() !== '') unifiedRemoveInheritance(next, key.trim());
    }

    const leafPatch = {};
    const handled = new Set([
      'basePreset',
      'preset',
      'overrides',
      'pinnedKeys',
      'unsetKeys',
      'fieldActions',
      'expectedRevision',
    ]);
    for (const [key, value] of Object.entries(patch)) {
      if (
        handled.has(key)
        || (SETTINGS_META_KEYS.has(key) && key !== 'presetVersion')
        || UNSAFE_KEYS.has(key)
      ) {
        continue;
      }
      if (value === undefined) continue;
      leafPatch[key] = cloneJson(value);
    }
    next = mergeLeafFields(next, leafPatch);

    const replacements = new Set();
    if (Array.isArray(replaceFields)) {
      for (const field of replaceFields) {
        if (typeof field === 'string' && field.trim() !== '') replacements.add(field.trim());
      }
    }
    for (const field of replacements) {
      if (field === 'overrides' || handled.has(field)) continue;
      if (!Object.prototype.hasOwnProperty.call(patch, field)) continue;
      if (SETTINGS_META_KEYS.has(field) && field !== 'presetVersion') continue;
      next[field] = cloneJson(patch[field]);
    }

    const nextRevision = currentRevision + 1;
    nextSettings = {
      ...next,
      schemaVersion:
        Number.isInteger(next.schemaVersion) && next.schemaVersion > 0
          ? next.schemaVersion
          : SETTINGS_SCHEMA_VERSION,
      presetVersion:
        next.presetVersion === undefined || next.presetVersion === null
          ? DEFAULT_PRESET_VERSION
          : next.presetVersion,
      revision: nextRevision,
    };
  } catch (error) {
    return { ok: false, code: 'WRITE_FAILED', error };
  }

  const write = atomicWriteJson(paths.settingsFile, nextSettings);
  if (!write.ok) {
    return { ok: false, code: 'WRITE_FAILED', error: write.error };
  }

  // Snapshot failure is a degraded fast path, never a failure of the source of truth.
  let snapshotWrite;
  try {
    snapshotWrite = writeSnapshotFor(nextSettings, nextSettings.revision, paths);
  } catch (error) {
    snapshotWrite = {
      ok: false,
      code: 'SNAPSHOT_WRITE_FAILED',
      error,
      path: paths.snapshotFile,
      snapshot: buildSnapshot(nextSettings, nextSettings.revision),
    };
  }

  return {
    ok: true,
    settings: nextSettings,
    revision: nextSettings.revision,
    previousRevision: currentRevision,
    source: 'file',
    snapshot: snapshotWrite.snapshot,
    snapshotWrite,
    ...(current.migratedFrom ? { migratedFrom: current.migratedFrom } : {}),
  };
}

/**
 * Rebuild the derived effective snapshot from the source of truth.
 *
 * @param {object} [opts]
 */
export function rebuildEffectiveSnapshot(opts = {}) {
  const options = isPlainObject(opts) ? opts : {};
  const paths = resolveSettingsPaths(options);
  try {
    const current = readSharedSettings(options);
    if (current.source === 'invalid') return { ok: false, code: current.code, error: current.error };
    const result = writeSnapshotFor(current.settings, current.revision, paths);
    return {
      ...result,
      source: current.source,
      ...(current.migratedFrom ? { migratedFrom: current.migratedFrom } : {}),
    };
  } catch (error) {
    return {
      ok: false,
      code: 'SNAPSHOT_WRITE_FAILED',
      error,
      path: paths.snapshotFile,
    };
  }
}

function readValidSnapshot(paths) {
  const parsed = readJsonObject(paths.snapshotFile);
  if (!parsed.ok) return null;
  const snapshot = parsed.value;
  if (snapshot.scope !== SNAPSHOT_SCOPE) return null;
  if (!Number.isInteger(snapshot.schemaVersion) || snapshot.schemaVersion <= 0) return null;
  if (!Number.isInteger(snapshot.revision) || snapshot.revision < 0) return null;
  if (!isPlainObject(snapshot.values)) return null;
  if (snapshot.values.tokenUsageMode === undefined) return null;
  return snapshot;
}

/**
 * Effective token usage mode for hook consumers.
 *
 * Priority: non-empty `DSH_BRIDGE_TOKEN_USAGE_MODE` environment override >
 * valid effective snapshot (matching the source revision) > saved shared
 * setting > `'both'`. A corrupt/stale snapshot is rebuilt from the source when
 * possible. Every failure fails open.
 *
 * @param {object} [opts]
 * @returns {'both'|'turn'|'step'|'off'}
 */
export function readEffectiveTokenUsageMode(opts = {}) {
  try {
    const options = isPlainObject(opts) ? opts : {};
    const env = envObject(options);
    const envRaw = env.DSH_BRIDGE_TOKEN_USAGE_MODE;
    if (envRaw !== undefined && envRaw !== null && String(envRaw).trim() !== '') {
      return normalizeTokenUsageMode(envRaw);
    }

    const paths = resolveSettingsPaths(options);
    const source = readSharedSettings(options);
    const snapshot = readValidSnapshot(paths);
    const savedMode = resolveHookValues(source.settings).tokenUsageMode;

    if (snapshot && snapshot.revision === source.revision) {
      return normalizeTokenUsageMode(snapshot.values.tokenUsageMode);
    }

    // Rebuild from the source of truth only when there is persisted user
    // settings to derive from; never create a snapshot for an empty default.
    if (source.source === 'file' || source.source === 'legacy') {
      try {
        rebuildEffectiveSnapshot(options);
      } catch {
        /* degraded snapshot must not affect fail-open reads */
      }
    }
    return savedMode;
  } catch {
    return DEFAULT_TOKEN_USAGE_MODE;
  }
}

/* ------------------------------------------------------------------ *
 * C1 unified settings model
 *
 * Self-contained (no extra imports) and kept byte-identical with the
 * plugin-settings module of the sibling bridge repository.
 *
 * Document shape additions (all optional, legacy documents keep working):
 *   basePreset   'economy' | 'balanced' | 'turbo'
 *   overrides    sparse leaf overrides keyed by field key (object form kept
 *                as-is so `progressRules` and unknown fields are not flattened)
 *   pinnedKeys   string[] of field keys that survive a preset switch even
 *                when their value equals the current preset value
 *
 * Resolution precedence for field views: env > override > preset > default.
 * `previewPresetSwitch` previews a switch without writing anything.
 * ------------------------------------------------------------------ */

const UNIFIED_PRESET_ORDER = Object.freeze(['economy', 'balanced', 'turbo']);
const UNIFIED_GROUP_ORDER = Object.freeze([
  'mode_budget',
  'collab_wait',
  'model_scene',
  'security_perms',
  'diagnostics',
]);
const UNIFIED_GROUP_META = Object.freeze({
  mode_budget: Object.freeze({
    id: 'mode_budget',
    label: '工作模式与预算',
    description: '行为预设、上下文预算、读去重/工具打包/思考轮次与端级预算。',
    advanced: false,
  }),
  collab_wait: Object.freeze({
    id: 'collab_wait',
    label: '协作与等待',
    description: '等待、轮询、提问防抖、互审超时与进度通报规则。',
    advanced: false,
  }),
  model_scene: Object.freeze({
    id: 'model_scene',
    label: '模型与场景',
    description: '默认模型、端级模型与场景路由。',
    advanced: false,
  }),
  security_perms: Object.freeze({
    id: 'security_perms',
    label: '安全与权限',
    description: '审批、沙箱、工作区边界与只读根策略；预设不会放宽这些字段。',
    advanced: false,
  }),
  diagnostics: Object.freeze({
    id: 'diagnostics',
    label: '连接与诊断',
    description: '端点安装/可用状态、双端文案与诊断开关。',
    advanced: true,
  }),
});
const UNIFIED_ENDPOINT_ORDER = Object.freeze(['dsh', 'agy']);
const UNIFIED_ENDPOINT_LABELS = Object.freeze({ dsh: 'DSH', agy: 'AGY' });
const UNIFIED_ENDPOINT_STATUSES = Object.freeze([
  'installed',
  'not_installed',
  'offline',
  'unauthorized',
  'unsupported',
]);
const UNIFIED_STATUS_LABELS = Object.freeze({
  installed: '已安装可用',
  not_installed: '未安装',
  offline: '离线',
  unauthorized: '未授权',
  unsupported: '不受支持',
});
const UNIFIED_STATUS_MESSAGES = Object.freeze({
  installed: '端点已安装并可正常调用。',
  not_installed: '未检测到该端点，相关设置已自适应隐藏或降级。',
  offline: '端点已安装但当前离线或不可达。',
  unauthorized: '端点已安装但尚未完成授权。',
  unsupported: '端点版本或能力暂不受支持。',
});
const UNIFIED_APPLIES_WHEN = Object.freeze(['immediate', 'next_turn', 'restart']);
const UNIFIED_TOKEN_USAGE_MODES = Object.freeze(['both', 'turn', 'step', 'off']);
const UNIFIED_SOURCE_VALUES = Object.freeze(['env', 'override', 'preset', 'default']);

const UNIFIED_PRESET_VALUES = Object.freeze({
  economy: Object.freeze({
    'modeBudget.maxRounds': 3,
    'modeBudget.maxToolCallsPerTurn': 8,
    'modeBudget.maxContextTokens': 80000,
    'modeBudget.softWarnTokens': 40000,
    'modeBudget.readDedupe': true,
    'modeBudget.toolPacking': true,
    'modeBudget.reduceThinkingRounds': true,
    'modeBudget.rateLimitNudgeAfterCalls': 4,
    'modeBudget.repoSwitchNudgeAfterTokens': 30000,
    'collabWait.maxWaitMs': 60000,
    'collabWait.pollIntervalMs': 1500,
    'collabWait.autoContinue': false,
    'collabWait.peerReviewTimeoutMs': 30000,
    'modelScene.defaultModel': 'auto',
    'modelScene.agyModel': 'auto',
    'modelScene.sceneRouting': 'economy',
    'modelScene.fallbackToOtherEndpoint': false,
    'securityPerms.approvalPolicy': 'never',
    'securityPerms.sandboxMode': 'read-only',
    'securityPerms.allowWriteOutsideWorkspace': false,
    'securityPerms.requireExplicitGrant': true,
    'securityPerms.allowedWorkspacesMode': 'registered_only',
    'securityPerms.readOnlyRootsMode': 'strict',
  }),
  balanced: Object.freeze({
    'modeBudget.maxRounds': 6,
    'modeBudget.maxToolCallsPerTurn': 16,
    'modeBudget.maxContextTokens': 120000,
    'modeBudget.softWarnTokens': 65000,
    'modeBudget.readDedupe': true,
    'modeBudget.toolPacking': true,
    'modeBudget.reduceThinkingRounds': true,
    'modeBudget.rateLimitNudgeAfterCalls': 8,
    'modeBudget.repoSwitchNudgeAfterTokens': 65000,
    'collabWait.maxWaitMs': 120000,
    'collabWait.pollIntervalMs': 2000,
    'collabWait.autoContinue': false,
    'collabWait.peerReviewTimeoutMs': 60000,
    'modelScene.defaultModel': 'auto',
    'modelScene.agyModel': 'auto',
    'modelScene.sceneRouting': 'balanced',
    'modelScene.fallbackToOtherEndpoint': false,
    'securityPerms.approvalPolicy': 'never',
    'securityPerms.sandboxMode': 'read-only',
    'securityPerms.allowWriteOutsideWorkspace': false,
    'securityPerms.requireExplicitGrant': true,
    'securityPerms.allowedWorkspacesMode': 'registered_only',
    'securityPerms.readOnlyRootsMode': 'strict',
  }),
  turbo: Object.freeze({
    'modeBudget.maxRounds': 10,
    'modeBudget.maxToolCallsPerTurn': 24,
    'modeBudget.maxContextTokens': 150000,
    'modeBudget.softWarnTokens': 80000,
    'modeBudget.readDedupe': true,
    'modeBudget.toolPacking': true,
    'modeBudget.reduceThinkingRounds': true,
    'modeBudget.rateLimitNudgeAfterCalls': 16,
    'modeBudget.repoSwitchNudgeAfterTokens': 120000,
    'collabWait.maxWaitMs': 300000,
    'collabWait.pollIntervalMs': 3000,
    'collabWait.autoContinue': false,
    'collabWait.peerReviewTimeoutMs': 120000,
    'modelScene.defaultModel': 'auto',
    'modelScene.agyModel': 'auto',
    'modelScene.sceneRouting': 'turbo',
    'modelScene.fallbackToOtherEndpoint': true,
    'securityPerms.approvalPolicy': 'never',
    'securityPerms.sandboxMode': 'read-only',
    'securityPerms.allowWriteOutsideWorkspace': false,
    'securityPerms.requireExplicitGrant': true,
    'securityPerms.allowedWorkspacesMode': 'registered_only',
    'securityPerms.readOnlyRootsMode': 'strict',
  }),
});

/**
 * Behavior presets. The high-speed preset relaxes rate-limit / repo-switch
 * nudges only; the cost-reduction basics (`readDedupe`, `toolPacking`,
 * `reduceThinkingRounds`) stay forced-on in every preset.
 *
 * @type {Record<'economy'|'balanced'|'turbo', { id: string, label: string, name: string, description: string, values: Readonly<Record<string, unknown>> }>}
 */
export const SETTINGS_PRESETS = Object.freeze({
  economy: Object.freeze({
    id: 'economy',
    label: '尽量省',
    name: '尽量省',
    description: '先读较短的历史回复，AGY 更早提醒交接。',
    values: UNIFIED_PRESET_VALUES.economy,
  }),
  balanced: Object.freeze({
    id: 'balanced',
    label: '正常用',
    name: '正常用',
    description: '保持常规阅读篇幅和提醒时间。',
    values: UNIFIED_PRESET_VALUES.balanced,
  }),
  turbo: Object.freeze({
    id: 'turbo',
    label: '少做限制',
    name: '少做限制',
    description: '少截短历史回复，AGY 更晚提醒交接，可能多用一些额度。',
    values: UNIFIED_PRESET_VALUES.turbo,
  }),
});

/**
 * Field catalog. Labels/types/options are display metadata; the public field
 * view objects keep exactly the seven required enumerable keys and expose this
 * metadata through non-enumerable properties and `resolveSettingsView().meta`.
 */
const UNIFIED_FIELD_DEFINITIONS = Object.freeze([
  Object.freeze({
    key: 'basePreset',
    group: 'mode_budget',
    label: '默认用量偏好',
    description: '调整读取 DSH 长回复时的篇幅和长会话交接提醒。保留单独设置的应用、模型和权限。',
    type: 'select',
    default: 'balanced',
    options: UNIFIED_PRESET_ORDER,
    env: Object.freeze(['DSH_BRIDGE_PRESET', 'DSH_BRIDGE_BASE_PRESET']),
    envKind: 'preset',
    appliesWhen: 'next_turn',
    storage: 'shared',
  }),
  Object.freeze({
    key: 'modeBudget.maxRounds',
    group: 'mode_budget',
    label: '最大思考轮次',
    description: '单轮任务允许的最大推理轮次。',
    type: 'number',
    default: 6,
    appliesWhen: 'next_turn',
    storage: 'shared',
  }),
  Object.freeze({
    key: 'modeBudget.maxToolCallsPerTurn',
    group: 'mode_budget',
    label: '每轮工具调用上限',
    description: 'Limit repeated tool calls in one turn to keep cost bounded.',
    type: 'number',
    default: 16,
    appliesWhen: 'next_turn',
    storage: 'shared',
  }),
  Object.freeze({
    key: 'modeBudget.maxContextTokens',
    group: 'mode_budget',
    label: '上下文硬上限 (tokens)',
    description: '上下文硬停止阈值。',
    type: 'number',
    default: 120000,
    env: Object.freeze([
      'DSH_BRIDGE_CONTEXT_HARD_TOKENS',
      'DSH_BRIDGE_CONTEXT_HARD_STOP_TOKENS',
      'DSH_BRIDGE_CONTEXT_HARD_THRESHOLD',
    ]),
    appliesWhen: 'immediate',
    storage: 'shared',
  }),
  Object.freeze({
    key: 'modeBudget.softWarnTokens',
    group: 'mode_budget',
    label: '上下文预警阈值 (tokens)',
    description: '上下文软预警阈值。',
    type: 'number',
    default: 65000,
    env: Object.freeze([
      'DSH_BRIDGE_CONTEXT_SOFT_TOKENS',
      'DSH_BRIDGE_CONTEXT_SOFT_WARN_TOKENS',
      'DSH_BRIDGE_CONTEXT_SOFT_THRESHOLD',
    ]),
    appliesWhen: 'immediate',
    storage: 'shared',
  }),
  Object.freeze({
    key: 'modeBudget.readDedupe',
    group: 'mode_budget',
    label: '读文件去重',
    description: '命中缓存的读文件请求不重复发给模型；所有预设默认开启。',
    env: Object.freeze(['DSH_BRIDGE_READ_GUARD_DEDUP']),
    type: 'boolean',
    default: true,
    appliesWhen: 'next_turn',
    storage: 'shared',
  }),
  Object.freeze({
    key: 'modeBudget.toolPacking',
    group: 'mode_budget',
    label: '工具结果打包',
    description: '相近工具结果合并投递；所有预设强制开启。',
    type: 'boolean',
    default: true,
    appliesWhen: 'next_turn',
    storage: 'shared',
  }),
  Object.freeze({
    key: 'modeBudget.reduceThinkingRounds',
    group: 'mode_budget',
    label: '减少思考轮次',
    description: '抑制无进展的重复思考轮次；所有预设强制开启。',
    type: 'boolean',
    default: true,
    appliesWhen: 'next_turn',
    storage: 'shared',
  }),
  Object.freeze({
    key: 'modeBudget.rateLimitNudgeAfterCalls',
    group: 'mode_budget',
    label: '限流提醒触发（调用次数）',
    description: '达到该调用次数后才提示限流；数值越大提醒越宽松。',
    type: 'number',
    default: 8,
    appliesWhen: 'next_turn',
    storage: 'shared',
  }),
  Object.freeze({
    key: 'modeBudget.repoSwitchNudgeAfterTokens',
    group: 'mode_budget',
    label: '换仓催促阈值 (tokens)',
    description: '达到该 token 量后提示换仓/新会话；高配预设放宽该阈值。',
    type: 'number',
    default: 65000,
    appliesWhen: 'next_turn',
    storage: 'shared',
  }),
  Object.freeze({
    key: 'endpointQuota.agy.mode',
    group: 'mode_budget',
    label: 'AGY 用量偏好',
    description: '调整读取长回复的篇幅和长会话交接提醒。',
    type: 'select',
    options: Object.freeze(['inherit', ...UNIFIED_PRESET_ORDER]),
    default: 'inherit',
    endpoint: 'agy',
    appliesWhen: 'next_turn',
    storage: 'shared',
  }),
  Object.freeze({
    key: 'endpointQuota.agy.tokenBudget',
    group: 'mode_budget',
    label: 'AGY 本机 token 预算',
    description: '旧版兼容值，仅保留记录，不执行扣费、限额或停用操作。',
    type: 'number',
    default: 0,
    endpoint: 'agy',
    appliesWhen: 'immediate',
    storage: 'shared',
  }),
  Object.freeze({
    key: 'endpointQuota.agy.requestSoftLimit',
    group: 'mode_budget',
    label: 'AGY 本机请求软上限',
    description: '旧版兼容值，仅保留记录，不执行扣费、限额或停用操作。',
    type: 'number',
    default: 0,
    endpoint: 'agy',
    appliesWhen: 'immediate',
    storage: 'shared',
  }),
  Object.freeze({
    key: 'metrics',
    group: 'mode_budget',
    label: '面板查询额度与用量',
    description: '面板本地偏好（localStorage）；与对话 Token 注入、后端账本互不联动。',
    type: 'boolean',
    default: true,
    env: Object.freeze(['DSH_BRIDGE_PANEL_METRICS']),
    appliesWhen: 'immediate',
    storage: 'localStorage',
  }),
  Object.freeze({
    key: 'tokenUsageMode',
    group: 'mode_budget',
    label: '对话内 Token 注入',
    description: '对话内 Token 注入开关：both / turn / step / off；与面板 metrics 和后端账本相互独立。',
    type: 'select',
    default: 'both',
    options: UNIFIED_TOKEN_USAGE_MODES,
    env: Object.freeze(['DSH_BRIDGE_TOKEN_USAGE_MODE']),
    envKind: 'tokenUsageMode',
    appliesWhen: 'next_turn',
    storage: 'shared',
  }),
  Object.freeze({
    key: 'ledgerEnabled',
    group: 'mode_budget',
    label: '后端用量账本',
    description: '后端用量账本开关；与面板 metrics、对话 Token 注入相互独立。',
    type: 'boolean',
    default: true,
    env: Object.freeze(['DSH_BRIDGE_LEDGER_ENABLED', 'DSH_BRIDGE_ENABLE_LEDGER']),
    appliesWhen: 'restart',
    storage: 'shared',
  }),
  Object.freeze({
    key: 'collabWait.maxWaitMs',
    group: 'collab_wait',
    label: '等待子任务上限 (ms)',
    description: '协作/等待调用的最长等待时间。',
    type: 'number',
    default: 120000,
    appliesWhen: 'immediate',
    storage: 'shared',
  }),
  Object.freeze({
    key: 'collabWait.pollIntervalMs',
    group: 'collab_wait',
    label: '协作轮询间隔 (ms)',
    description: '轮询进度的间隔。',
    type: 'number',
    default: 2000,
    appliesWhen: 'immediate',
    storage: 'shared',
  }),
  Object.freeze({
    key: 'collabWait.autoContinue',
    group: 'collab_wait',
    label: '等待超时后自动续跑',
    description: '默认关闭；所有预设均保持关闭。',
    type: 'boolean',
    default: false,
    appliesWhen: 'next_turn',
    storage: 'shared',
  }),
  Object.freeze({
    key: 'collabWait.userQuestionDebounceMs',
    group: 'collab_wait',
    label: '提问防抖 (ms)',
    description: '用户提问工具的防抖时间。',
    type: 'number',
    default: 250,
    env: Object.freeze(['DSH_BRIDGE_USER_QUESTION_DEBOUNCE_MS']),
    appliesWhen: 'restart',
    storage: 'shared',
  }),
  Object.freeze({
    key: 'collabWait.peerReviewTimeoutMs',
    group: 'collab_wait',
    label: '互审等待上限 (ms)',
    description: '对端评审/复核的最长等待时间。',
    type: 'number',
    default: 60000,
    appliesWhen: 'immediate',
    storage: 'shared',
  }),
  Object.freeze({
    key: 'progressRules',
    group: 'collab_wait',
    label: '进度通报规则',
    description: 'true / false 或对象；对象结构原样保留，不做扁平化。',
    type: 'json',
    default: true,
    appliesWhen: 'restart',
    storage: 'shared',
  }),
  Object.freeze({
    key: 'modelScene.defaultModel',
    group: 'model_scene',
    label: '默认模型',
    description: '未指定场景时的默认模型标识。',
    type: 'text',
    default: 'auto',
    appliesWhen: 'next_turn',
    storage: 'shared',
  }),
  Object.freeze({
    key: 'modelScene.agyModel',
    group: 'model_scene',
    label: 'AGY 模型',
    description: 'AGY 端模型标识。',
    type: 'text',
    default: 'auto',
    endpoint: 'agy',
    appliesWhen: 'next_turn',
    storage: 'shared',
  }),
  Object.freeze({
    key: 'modelScene.sceneRouting',
    group: 'model_scene',
    label: '场景路由',
    description: '预设驱动的场景路由档位。',
    type: 'select',
    default: 'balanced',
    options: UNIFIED_PRESET_ORDER,
    appliesWhen: 'next_turn',
    storage: 'shared',
  }),
  Object.freeze({
    key: 'modelScene.fallbackToOtherEndpoint',
    group: 'model_scene',
    label: '允许跨端回退',
    description: '首选端不可用时是否回退到另一可用端点。',
    type: 'boolean',
    default: false,
    appliesWhen: 'next_turn',
    storage: 'shared',
  }),
  Object.freeze({
    key: 'securityPerms.approvalPolicy',
    group: 'security_perms',
    label: '审批策略',
    description: '所有预设保持 never；不因预设切换放宽。',
    type: 'select',
    default: 'never',
    options: Object.freeze(['never', 'on-request', 'untrusted']),
    appliesWhen: 'next_turn',
    storage: 'shared',
  }),
  Object.freeze({
    key: 'securityPerms.sandboxMode',
    group: 'security_perms',
    label: '沙箱模式',
    description: '所有预设保持 read-only；不因预设切换放宽。',
    type: 'select',
    default: 'read-only',
    options: Object.freeze(['read-only', 'workspace-write', 'danger-full-access']),
    appliesWhen: 'next_turn',
    storage: 'shared',
  }),
  Object.freeze({
    key: 'securityPerms.allowWriteOutsideWorkspace',
    group: 'security_perms',
    label: '允许写工作区外',
    description: '默认禁止；不因预设切换放宽。',
    type: 'boolean',
    default: false,
    appliesWhen: 'restart',
    storage: 'shared',
  }),
  Object.freeze({
    key: 'securityPerms.requireExplicitGrant',
    group: 'security_perms',
    label: '需要显式授权',
    description: '敏感操作需要显式授权；默认开启。',
    type: 'boolean',
    default: true,
    appliesWhen: 'restart',
    storage: 'shared',
  }),
  Object.freeze({
    key: 'securityPerms.allowedWorkspacesMode',
    group: 'security_perms',
    label: '允许工作区',
    description: '工作区白名单策略。',
    type: 'select',
    default: 'registered_only',
    options: Object.freeze(['registered_only', 'all']),
    appliesWhen: 'restart',
    storage: 'shared',
  }),
  Object.freeze({
    key: 'securityPerms.readOnlyRootsMode',
    group: 'security_perms',
    label: '只读根目录策略',
    description: '只读根目录的严格程度。',
    type: 'select',
    default: 'strict',
    options: Object.freeze(['strict', 'allowlist']),
    appliesWhen: 'restart',
    storage: 'shared',
  }),
  Object.freeze({
    key: 'diagnostics.dshStatus',
    group: 'diagnostics',
    label: 'DSH 状态',
    description: 'DSH 端点实时状态。',
    type: 'select',
    default: 'not_installed',
    options: UNIFIED_ENDPOINT_STATUSES,
    runtime: 'endpointStatus',
    endpointKey: 'dsh',
    endpoint: 'dsh',
    appliesWhen: 'immediate',
    storage: 'runtime',
  }),
  Object.freeze({
    key: 'diagnostics.agyStatus',
    group: 'diagnostics',
    label: 'AGY 状态',
    description: 'AGY 端点实时状态。',
    type: 'select',
    default: 'not_installed',
    options: UNIFIED_ENDPOINT_STATUSES,
    runtime: 'endpointStatus',
    endpointKey: 'agy',
    endpoint: 'agy',
    appliesWhen: 'immediate',
    storage: 'runtime',
  }),
  Object.freeze({
    key: 'diagnostics.dualModeCopy',
    group: 'diagnostics',
    label: '双端自适应文案',
    description: '无 DSH 时为 true，文案切换为双端自适应。',
    type: 'boolean',
    default: true,
    runtime: 'dualModeCopy',
    appliesWhen: 'immediate',
    storage: 'runtime',
  }),
  Object.freeze({
    key: 'diagnostics.settingsRevision',
    group: 'diagnostics',
    label: '设置修订号',
    description: '共享设置文档当前 revision。',
    type: 'number',
    default: 0,
    runtime: 'documentRevision',
    appliesWhen: 'immediate',
    storage: 'runtime',
  }),
  Object.freeze({
    key: 'diagnostics.verboseResponse',
    group: 'diagnostics',
    label: '冗长响应 (调试)',
    description: '调试时返回未裁剪响应；也可用环境变量 DSH_BRIDGE_VERBOSE_RESPONSE=1。',
    type: 'boolean',
    default: false,
    env: Object.freeze(['DSH_BRIDGE_VERBOSE_RESPONSE']),
    appliesWhen: 'immediate',
    storage: 'shared',
  }),
  ...PILOT_DEFINITIONS.map((definition) =>
    Object.freeze({
      key: definition.key,
      group: 'diagnostics',
      label: definition.label,
      description: definition.description,
      type: 'boolean',
      default: definition.default === true,
      env: definition.env,
      envKind: 'pilotBoolean',
      appliesWhen: definition.appliesWhen || 'restart',
      storage: 'shared',
    }),
  ),
]);

export const UNIFIED_PRESET_CONTROLLED_KEYS = Object.freeze([
  ...new Set(
    UNIFIED_PRESET_ORDER.flatMap((presetId) => Object.keys(UNIFIED_PRESET_VALUES[presetId])),
  ),
]);
const UNIFIED_PRESET_CONTROLLED_SET = new Set(UNIFIED_PRESET_CONTROLLED_KEYS);

// Changing a usage preference must not erase model selections or access policy.
function keepOnPresetSwitch(document, key) {
  if (key.startsWith('modelScene.') || key.startsWith('securityPerms.')) return true;
  return isAgyThreshold(key) && endpointMode(document, 'agy') !== 'inherit';
}

function isAgyThreshold(key) {
  return key === 'modeBudget.softWarnTokens' || key === 'modeBudget.maxContextTokens';
}

function endpointMode(document, endpoint) {
  const value = unifiedLookupOverride(document, `endpointQuota.${endpoint}.mode`).value;
  return UNIFIED_PRESET_ORDER.includes(value) ? value : 'inherit';
}

// A preview shortens only the returned assistant message. It never edits history.
export function historyPreviewLimit(document, endpoint, fallback = 0) {
  const mode = endpointMode(document, endpoint);
  const active = mode === 'inherit' ? unifiedReadBasePreset(document).value : mode;
  if (active === 'economy') return 1200;
  if (active === 'turbo') return 0;
  return fallback;
}

/** @param {unknown} value */
function unifiedIsPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** @param {unknown} value */
function unifiedAsObject(value) {
  return unifiedIsPlainObject(value) ? value : {};
}

/** @param {object} target @param {string} key */
function unifiedHasOwn(target, key) {
  return Object.prototype.hasOwnProperty.call(target, key);
}

/** @param {unknown} value */
function unifiedClone(value) {
  if (Array.isArray(value)) return value.map(unifiedClone);
  if (unifiedIsPlainObject(value)) {
    const copy = {};
    for (const key of Object.keys(value)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      copy[key] = unifiedClone(value[key]);
    }
    return copy;
  }
  return value;
}

/** @param {unknown} a @param {unknown} b */
function unifiedDeepEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => unifiedDeepEqual(item, b[index]));
  }
  if (unifiedIsPlainObject(a) && unifiedIsPlainObject(b)) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    return keysA.every(
      (key) => unifiedHasOwn(b, key) && unifiedDeepEqual(a[key], b[key]),
    );
  }
  return false;
}

/**
 * @param {Record<string, unknown>|undefined|null} env
 * @param {readonly string[]} names
 */
function unifiedReadEnvRaw(env, names) {
  if (!env || typeof env !== 'object') return '';
  for (const name of names) {
    if (!unifiedHasOwn(env, name)) continue;
    const value = env[name];
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  }
  const wanted = new Set(names.map((name) => name.toLowerCase()));
  for (const key of Object.keys(env)) {
    if (!wanted.has(key.toLowerCase())) continue;
    const value = env[key];
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  }
  return '';
}

/** @param {unknown} raw */
function unifiedParseBoolean(raw) {
  const text = String(raw).trim().toLowerCase();
  if (['1', 'true', 'on', 'yes', 'enabled'].includes(text)) return true;
  if (['0', 'false', 'off', 'no', 'disabled'].includes(text)) return false;
  return null;
}

/** @param {unknown} raw */
function unifiedParseNumber(raw) {
  const numeric = Number(String(raw).trim());
  return Number.isFinite(numeric) ? numeric : null;
}

/** @param {unknown} raw */
function unifiedTokenUsageModeFromEnv(raw) {
  const text = String(raw).trim().toLowerCase();
  if (UNIFIED_TOKEN_USAGE_MODES.includes(text)) return text;
  if (['0', 'false', 'no', 'disabled'].includes(text)) return 'off';
  return 'both';
}

/** @param {unknown} env @param {object} definition */
function unifiedReadEnvHit(env, definition) {
  if (!definition || !Array.isArray(definition.env) || definition.env.length === 0) {
    return { active: false, value: undefined };
  }
  const raw = unifiedReadEnvRaw(env, definition.env);
  if (raw === '') return { active: false, value: undefined };
  const kind = definition.envKind || definition.type || 'text';
  if (kind === 'preset') {
    const id = raw.trim().toLowerCase();
    if (!UNIFIED_PRESET_ORDER.includes(id)) return { active: false, value: undefined };
    return { active: true, value: id };
  }
  if (kind === 'tokenUsageMode') {
    return { active: true, value: unifiedTokenUsageModeFromEnv(raw) };
  }
  if (kind === 'pilotBoolean') {
    const parsed = parsePilotEnvBoolean(raw);
    if (parsed.invalidEnv) return { active: true, value: false };
    if (!parsed.valid) return { active: false, value: undefined };
    return { active: true, value: parsed.value };
  }
  if (kind === 'boolean') {
    const parsed = unifiedParseBoolean(raw);
    return parsed === null ? { active: false, value: undefined } : { active: true, value: parsed };
  }
  if (kind === 'number') {
    const parsed = unifiedParseNumber(raw);
    return parsed === null ? { active: false, value: undefined } : { active: true, value: parsed };
  }
  if (kind === 'select') {
    if (Array.isArray(definition.options) && !definition.options.includes(raw)) {
      return { active: false, value: undefined };
    }
    return { active: true, value: raw };
  }
  return { active: true, value: raw };
}

/** @param {unknown} value @param {string} [fallback] */
function unifiedNormalizePresetId(value, fallback = 'balanced') {
  if (typeof value === 'string') {
    const id = value.trim().toLowerCase();
    if (UNIFIED_PRESET_ORDER.includes(id)) return id;
  }
  return fallback;
}

/** @param {unknown} document */
function unifiedReadBasePreset(document) {
  const doc = unifiedAsObject(document);
  if (typeof doc.basePreset === 'string') {
    const id = doc.basePreset.trim().toLowerCase();
    if (UNIFIED_PRESET_ORDER.includes(id)) return { value: id, explicit: true };
  }
  if (typeof doc.preset === 'string') {
    const id = doc.preset.trim().toLowerCase();
    if (UNIFIED_PRESET_ORDER.includes(id)) return { value: id, explicit: true };
  }
  if (unifiedIsPlainObject(doc.presets) && typeof doc.presets.basePreset === 'string') {
    const id = doc.presets.basePreset.trim().toLowerCase();
    if (UNIFIED_PRESET_ORDER.includes(id)) return { value: id, explicit: true };
  }
  return { value: 'balanced', explicit: false };
}

/** @param {unknown} document */
function unifiedReadPinnedKeys(document) {
  const doc = unifiedAsObject(document);
  const raw = Array.isArray(doc.pinnedKeys)
    ? doc.pinnedKeys
    : Array.isArray(doc.pins)
      ? doc.pins
      : [];
  const keys = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const key = item.trim();
    if (key === '' || keys.includes(key)) continue;
    keys.push(key);
  }
  return keys;
}

/** @param {unknown} document */
function unifiedReadOverrides(document) {
  const doc = unifiedAsObject(document);
  if (unifiedIsPlainObject(doc.overrides)) return doc.overrides;
  if (unifiedIsPlainObject(doc.presetOverrides)) return doc.presetOverrides;
  return null;
}

/**
 * @param {Record<string, unknown>} target
 * @param {string} key
 */
function unifiedReadNested(target, key) {
  if (!unifiedIsPlainObject(target)) return { found: false, value: undefined };
  if (unifiedHasOwn(target, key)) return { found: true, value: target[key] };
  const parts = key.split('.');
  let cursor = target;
  for (const part of parts) {
    if (!unifiedIsPlainObject(cursor) || !unifiedHasOwn(cursor, part)) {
      return { found: false, value: undefined };
    }
    cursor = cursor[part];
  }
  return { found: true, value: cursor };
}

// Leave an absent value undefined so the host can apply its own progress rules.
export function resolveSharedProgressRules(document) {
  return unifiedLookupOverride(document, 'progressRules').value;
}

/** @param {unknown} document @param {string} key */
function unifiedLookupOverride(document, key) {
  const doc = unifiedAsObject(document);
  const overrides = unifiedReadOverrides(doc);
  if (overrides) {
    const found = unifiedReadNested(overrides, key);
    if (found.found) return found;
  }
  if (unifiedHasOwn(doc, key)) return { found: true, value: doc[key] };
  return unifiedReadNested(doc, key);
}

/**
 * @param {Record<string, unknown>} target
 * @param {string[]} parts
 * @param {number} index
 */
function unifiedDeleteNested(target, parts, index) {
  if (!unifiedIsPlainObject(target)) return false;
  const part = parts[index];
  if (!unifiedHasOwn(target, part)) return false;
  if (index === parts.length - 1) {
    delete target[part];
    return true;
  }
  const child = target[part];
  if (!unifiedDeleteNested(child, parts, index + 1)) return false;
  if (unifiedIsPlainObject(child) && Object.keys(child).length === 0) delete target[part];
  return true;
}

/** @param {Record<string, unknown>} document @param {string} key */
function unifiedDeleteOverride(document, key) {
  for (const containerKey of ['overrides', 'presetOverrides']) {
    const overrides = document[containerKey];
    if (!unifiedIsPlainObject(overrides)) continue;
    if (unifiedHasOwn(overrides, key)) {
      delete overrides[key];
      continue;
    }
    if (key.includes('.')) unifiedDeleteNested(overrides, key.split('.'), 0);
  }
}

/** @param {Record<string, unknown>} document @param {string} key */
function unifiedDeleteDocumentPath(document, key) {
  if (unifiedHasOwn(document, key)) {
    delete document[key];
    return;
  }
  if (key.includes('.')) unifiedDeleteNested(document, key.split('.'), 0);
}

/** @param {string} key */
function unifiedFindFieldDefinition(key) {
  return UNIFIED_FIELD_DEFINITIONS.find((definition) => definition.key === key) || null;
}

/**
 * @param {Record<string, unknown>} document
 * @param {string} key
 * @param {{ value: string, explicit: boolean }} baseInfo
 */
function unifiedResolveSavedValue(document, key, baseInfo) {
  const definition = unifiedFindFieldDefinition(key);
  if (key === 'basePreset') {
    return { value: baseInfo.value, source: baseInfo.explicit ? 'override' : 'default' };
  }
  const override = unifiedLookupOverride(document, key);
  if (override.found) return { value: override.value, source: 'override' };
  const appMode = isAgyThreshold(key) ? endpointMode(document, 'agy') : 'inherit';
  const presetValues = SETTINGS_PRESETS[appMode === 'inherit' ? baseInfo.value : appMode].values;
  if (unifiedHasOwn(presetValues, key)) {
    return { value: presetValues[key], source: 'preset' };
  }
  return { value: definition ? definition.default : undefined, source: 'default' };
}

/** @param {unknown} raw */
function unifiedNormalizeEndpointStatus(raw) {
  if (raw === true) return 'installed';
  if (raw === false || raw === undefined || raw === null) return 'not_installed';
  if (typeof raw === 'string') {
    return unifiedNormalizeStatusText(raw) || 'not_installed';
  }
  if (typeof raw !== 'object') return 'not_installed';
  const value = raw;
  const direct =
    unifiedNormalizeStatusText(value.status) ||
    unifiedNormalizeStatusText(value.state) ||
    (unifiedIsPlainObject(value.state) ? unifiedNormalizeStatusText(value.state.status) : null) ||
    unifiedNormalizeStatusText(value.health);
  if (direct) return direct;
  if (typeof value.status === 'boolean') return value.status ? 'installed' : 'not_installed';
  if (typeof value.state === 'boolean') return value.state ? 'installed' : 'not_installed';

  const installed =
    typeof value.installed === 'boolean'
      ? value.installed
      : typeof value.exists === 'boolean'
        ? value.exists
        : undefined;
  const evidenceText = [value.code, value.errorCode, value.error, value.reason, value.message]
    .filter((item) => typeof item === 'string')
    .join(' ')
    .toLowerCase();
  if (evidenceText !== '') {
    if (installed === false || /enoent|not[\s._-]*(?:found|installed)/.test(evidenceText)) {
      return 'not_installed';
    }
    if (/unsupported|incompatible|version/.test(evidenceText)) return 'unsupported';
    if (/unauthor|forbidden|401|not[\s._-]*logged|login|auth/.test(evidenceText)) return 'unauthorized';
    if (/offline|econnrefused|econnreset|timeout|unreachable|disconnect/.test(evidenceText)) {
      return 'offline';
    }
  }
  if (installed === false) return 'not_installed';
  if (value.supported === false || value.compatible === false || value.unsupported === true) {
    return 'unsupported';
  }
  if (
    value.authorized === false ||
    value.authenticated === false ||
    value.authorized === 'false' ||
    value.authenticated === 'false' ||
    value.unauthorized === true ||
    value.authRequired === true ||
    value.requiresAuth === true ||
    value.loggedIn === false
  ) {
    return 'unauthorized';
  }
  const explicitlyOffline =
    value.offline === true ||
    value.online === false ||
    value.reachable === false ||
    value.connected === false ||
    (installed === true &&
      (value.available === false || value.running === false || value.ready === false));
  if (explicitlyOffline) return 'offline';
  if (installed === true) return 'installed';
  if (
    value.available === true ||
    value.online === true ||
    value.running === true ||
    value.reachable === true ||
    value.connected === true ||
    value.ready === true
  ) {
    return 'installed';
  }
  return 'not_installed';
}

/** @param {unknown} raw */
function unifiedNormalizeStatusText(raw) {
  if (typeof raw !== 'string') return null;
  const text = raw.trim().toLowerCase().replace(/-/g, '_');
  if (UNIFIED_ENDPOINT_STATUSES.includes(text)) return text;
  if (['ready', 'ok', 'installed', 'available', 'online', 'connected', 'running', 'up'].includes(text)) {
    return 'installed';
  }
  if (['missing', 'not_installed', 'notinstalled', 'absent', 'none', 'uninstalled'].includes(text)) {
    return 'not_installed';
  }
  if (['offline', 'disconnected', 'stopped', 'not_running', 'unreachable', 'down'].includes(text)) {
    return 'offline';
  }
  if (
    ['unauthorized', 'unauthenticated', 'forbidden', 'auth_required', 'login_required', 'expired', 'no_auth'].includes(text)
  ) {
    return 'unauthorized';
  }
  if (['unsupported', 'incompatible', 'version_unsupported', 'not_supported'].includes(text)) {
    return 'unsupported';
  }
  return null;
}

/**
 * Normalize endpoint probe data into the five strict states
 * `installed` / `not_installed` / `offline` / `unauthorized` / `unsupported`.
 *
 * Accepts booleans, status strings, objects (`{ status }`, `{ installed,
 * available, authorized, supported, ... }`), arrays of `{ id, ... }`, or a
 * wrapper with an `endpoints` / `states` map. The returned object exposes the
 * endpoints directly (`result.agy.status`) and under non-enumerable
 * `endpoints` / `states` maps. `dualModeCopy` is true whenever DSH is not
 * installed. The product only supports its two declared endpoints.
 *
 * @param {unknown} raw
 * @returns {Record<string, any>}
 */
export function normalizeEndpointStates(raw) {
  let source = raw;
  if (Array.isArray(source)) {
    const mapped = {};
    for (const item of source) {
      if (!unifiedIsPlainObject(item)) continue;
      const id =
        typeof item.id === 'string'
          ? item.id
          : typeof item.key === 'string'
            ? item.key
            : typeof item.endpoint === 'string'
              ? item.endpoint
              : '';
      if (id !== '') mapped[id.toLowerCase()] = item;
    }
    source = mapped;
  }
  if (!unifiedIsPlainObject(source)) source = {};
  if (unifiedIsPlainObject(source.endpoints)) source = { ...source, ...source.endpoints };
  else if (unifiedIsPlainObject(source.states)) source = { ...source.states };

  const endpointIds = UNIFIED_ENDPOINT_ORDER;
  const result = {};
  const statuses = {};
  for (const id of endpointIds) {
    const rawState = source[id];
    const status = unifiedNormalizeEndpointStatus(rawState);
    const label =
      UNIFIED_ENDPOINT_LABELS[id] ||
      (unifiedIsPlainObject(rawState) && typeof rawState.label === 'string' && rawState.label.trim() !== ''
        ? rawState.label.trim()
        : id);
    const message =
      unifiedIsPlainObject(rawState) &&
      typeof rawState.message === 'string' &&
      rawState.message.trim() !== ''
        ? rawState.message.trim()
        : UNIFIED_STATUS_MESSAGES[status];
    result[id] = {
      id,
      label,
      status,
      statusLabel: UNIFIED_STATUS_LABELS[status],
      message,
    };
    statuses[id] = status;
  }
  const dualModeCopy = statuses.dsh !== 'installed';
  result.dualModeCopy = dualModeCopy;
  result.mode = 'dual';
  result.copy = {
    mode: 'dual',
    title: '双端设置',
    description: dualModeCopy ? '双端桥暂未连接 DSH。' : '双端桥已连接 DSH。',
  };
  const endpointMap = {};
  for (const id of endpointIds) endpointMap[id] = result[id];
  try {
    Object.defineProperties(result, {
      endpoints: { value: endpointMap, enumerable: false, configurable: true },
      states: { value: endpointMap, enumerable: false, configurable: true },
      list: {
        value: endpointIds.map((id) => result[id]),
        enumerable: false,
        configurable: true,
      },
    });
  } catch {
    /* metadata is only a convenience */
  }
  return result;
}

/**
 * @param {object} definition
 * @param {Record<string, any>} context
 */
function unifiedBuildFieldView(definition, context) {
  const {
    document,
    environment,
    baseInfo,
    endpointStates,
    panelSettings,
    pinnedSet,
  } = context;
  let savedValue;
  let savedSource;
  if (definition.key === 'metrics') {
    if (unifiedIsPlainObject(panelSettings) && typeof panelSettings.metrics === 'boolean') {
      savedValue = panelSettings.metrics;
      savedSource = 'override';
    } else {
      savedValue = definition.default;
      savedSource = 'default';
    }
  } else if (definition.runtime === 'endpointStatus') {
    const endpointKey = definition.endpointKey || definition.endpoint || '';
    const state = endpointStates[endpointKey];
    savedValue = state ? state.status : 'not_installed';
    savedSource = 'default';
  } else if (definition.runtime === 'dualModeCopy') {
    savedValue = endpointStates.dualModeCopy === true;
    savedSource = 'default';
  } else if (definition.runtime === 'documentRevision') {
    savedValue =
      Number.isInteger(document.revision) && document.revision >= 0 ? document.revision : 0;
    savedSource = 'default';
  } else {
    const resolved = unifiedResolveSavedValue(document, definition.key, baseInfo);
    savedValue = resolved.value;
    savedSource = resolved.source;
  }
  const envHit = unifiedReadEnvHit(environment, definition);
  const pilotField = definition.key.startsWith('pilots.');
  if (pilotField && typeof savedValue !== 'boolean') savedValue = false;
  const resolvedEffective = envHit.active ? envHit.value : savedValue;
  const effectiveValue =
    pilotField && typeof resolvedEffective !== 'boolean' ? false : resolvedEffective;
  const source = envHit.active ? 'env' : savedSource;
  const field = {
    key: definition.key,
    group: definition.group,
    savedValue: unifiedClone(savedValue),
    effectiveValue: unifiedClone(effectiveValue),
    source,
    pinned: pinnedSet.has(definition.key),
    appliesWhen: definition.appliesWhen,
  };
  const metadata = {
    label: definition.label,
    description: definition.description,
    type: definition.type,
    options: definition.options ? [...definition.options] : undefined,
    storage: definition.storage || 'shared',
    endpoint: definition.endpoint || null,
    runtime: definition.runtime || null,
    env: definition.env ? [...definition.env] : [],
  };
  for (const [name, value] of Object.entries(metadata)) {
    try {
      Object.defineProperty(field, name, {
        value,
        enumerable: false,
        configurable: true,
        writable: false,
      });
    } catch {
      /* display metadata only */
    }
  }
  return field;
}

/**
 * Build the unified settings field view.
 *
 * Returns an object with `groups` (4 daily groups in fixed order followed by
 * the collapsible `diagnostics` area), `fields` (flat list), `endpoints`
 * (normalized endpoint states), `dualModeCopy`, and `presets` (current preset,
 * options and per-preset `previews`). Every field carries exactly
 * `{ key, group, savedValue, effectiveValue, source, pinned, appliesWhen }`;
 * labels/options are exposed non-enumerably on fields and in `meta`.
 *
 * `panelSettings` is an optional fourth argument for the panel-local
 * `metrics` switch (localStorage), keeping it independent from shared fields.
 *
 * @param {Record<string, any>} doc
 * @param {Record<string, string|undefined>} [env]
 * @param {unknown} [endpointStates]
 * @param {{ metrics?: boolean }|null} [panelSettings]
 */
export function resolveSettingsView(doc, env, endpointStates, panelSettings = null, pilotOptions = {}) {
  const document = unifiedAsObject(doc);
  const environment = env && typeof env === 'object' ? env : process.env;
  const states = normalizeEndpointStates(endpointStates);
  const baseInfo = unifiedReadBasePreset(document);
  const pinnedKeys = unifiedReadPinnedKeys(document).filter(unifiedFindFieldDefinition);
  const pinnedSet = new Set(pinnedKeys);
  const panel = unifiedIsPlainObject(panelSettings) ? panelSettings : {};
  const pilotInput = unifiedIsPlainObject(pilotOptions) ? pilotOptions : {};
  const pilotConfig = {
    productScope: unifiedHasOwn(pilotInput, 'productScope')
      ? pilotInput.productScope
      : panel.productScope,
    runtimeDir: unifiedHasOwn(pilotInput, 'runtimeDir') ? pilotInput.runtimeDir : panel.runtimeDir,
    currentContext: unifiedHasOwn(pilotInput, 'currentContext')
      ? pilotInput.currentContext
      : panel.currentContext,
    circuitStates: unifiedHasOwn(pilotInput, 'circuitStates')
      ? pilotInput.circuitStates
      : panel.circuitStates,
    capabilityOverrides: unifiedHasOwn(pilotInput, 'capabilityOverrides')
      ? pilotInput.capabilityOverrides
      : panel.capabilityOverrides,
    now: unifiedHasOwn(pilotInput, 'now') ? pilotInput.now : panel.now,
  };
  const pilots = resolvePilotsState({
    settingsSnapshot: document,
    overrides: unifiedReadOverrides(document) || undefined,
    env: environment,
    productScope: pilotConfig.productScope || PILOT_DEFAULT_PRODUCT_SCOPE,
    runtimeDir: pilotConfig.runtimeDir,
    currentContext: pilotConfig.currentContext,
    circuitStates: pilotConfig.circuitStates,
    capabilityOverrides: pilotConfig.capabilityOverrides,
    now: pilotConfig.now,
  });
  const context = {
    document,
    environment,
    baseInfo,
    endpointStates: states,
    panelSettings,
    pinnedSet,
  };
  const allFields = UNIFIED_FIELD_DEFINITIONS.map((definition) =>
    unifiedBuildFieldView(definition, context),
  );
  const fieldsByGroup = new Map();
  for (const field of allFields) {
    if (!fieldsByGroup.has(field.group)) fieldsByGroup.set(field.group, []);
    fieldsByGroup.get(field.group).push(field);
  }
  const groups = UNIFIED_GROUP_ORDER.map((groupId) => {
    const meta = UNIFIED_GROUP_META[groupId];
    return {
      id: groupId,
      label: meta.label,
      description: meta.description,
      advanced: meta.advanced,
      fields: fieldsByGroup.get(groupId) || [],
    };
  });
  const previews = {};
  for (const presetId of UNIFIED_PRESET_ORDER) {
    previews[presetId] = previewPresetSwitch(document, presetId, environment);
  }
  const definitions = {};
  for (const definition of UNIFIED_FIELD_DEFINITIONS) {
    definitions[definition.key] = {
      key: definition.key,
      group: definition.group,
      label: definition.label,
      description: definition.description,
      type: definition.type,
      options: definition.options ? [...definition.options] : undefined,
      default: unifiedClone(definition.default),
      env: definition.env ? [...definition.env] : [],
      appliesWhen: definition.appliesWhen,
      storage: definition.storage || 'shared',
      endpoint: definition.endpoint || null,
    };
  }
  return {
    groups,
    fields: allFields,
    meta: definitions,
    definitions,
    endpoints: states,
    endpointStates: states,
    dualModeCopy: states.dualModeCopy,
    currentPreset: baseInfo.value,
    pinnedKeys: pinnedKeys.slice(),
    pilots,
    presets: {
      current: baseInfo.value,
      options: UNIFIED_PRESET_ORDER.map((id) => ({
        id,
        label: SETTINGS_PRESETS[id].label,
        description: SETTINGS_PRESETS[id].description,
        current: id === baseInfo.value,
      })),
      previews,
    },
  };
}

/**
 * Preview a preset switch without mutating or writing anything.
 *
 * - `willChange`: field keys whose effective value changes when the switch is
 *   applied (unpinned preset-controlled overrides are dropped during a switch).
 * - `envControlled`: field keys currently governed by a process env override
 *   (these keep the env value and are never overwritten by the preset).
 * - `pinnedKept`: field keys pinned in `pinnedKeys` (preserved by the switch).
 *
 * @param {Record<string, any>} doc
 * @param {'economy'|'balanced'|'turbo'} nextPreset
 * @param {Record<string, string|undefined>} [env]
 * @returns {{ fromPreset: string, toPreset: string, willChange: string[], envControlled: string[], pinnedKept: string[] }}
 */
export function previewPresetSwitch(doc, nextPreset, env = process.env) {
  const document = unifiedAsObject(doc);
  const environment = env && typeof env === 'object' ? env : {};
  const baseInfo = unifiedReadBasePreset(document);
  const fromPreset = baseInfo.value;
  const toPreset = unifiedNormalizePresetId(nextPreset, fromPreset);
  const pinnedKeys = unifiedReadPinnedKeys(document);
  const pinnedSet = new Set(pinnedKeys);
  const willChange = [];
  const envControlled = [];
  const pinnedKept = [];
  const fromValues = SETTINGS_PRESETS[fromPreset].values;
  const toValues = SETTINGS_PRESETS[toPreset].values;
  for (const definition of UNIFIED_FIELD_DEFINITIONS) {
    if (definition.runtime) continue;
    if (unifiedReadEnvHit(environment, definition).active) {
      envControlled.push(definition.key);
      continue;
    }
    if (definition.key === 'basePreset') continue;
    if (pinnedSet.has(definition.key)) {
      pinnedKept.push(definition.key);
      continue;
    }
    if (definition.key === 'metrics' || keepOnPresetSwitch(document, definition.key)) continue;
    if (fromPreset === toPreset) continue;
    const fromControlled = unifiedHasOwn(fromValues, definition.key);
    const toControlled = unifiedHasOwn(toValues, definition.key);
    if (!fromControlled && !toControlled) continue;
    const override = unifiedLookupOverride(document, definition.key);
    let currentValue;
    if (override.found) currentValue = override.value;
    else if (fromControlled) currentValue = fromValues[definition.key];
    else currentValue = definition.default;
    let nextValue;
    if (toControlled) nextValue = toValues[definition.key];
    else nextValue = definition.default;
    if (!unifiedDeepEqual(currentValue, nextValue)) willChange.push(definition.key);
  }
  return { fromPreset, toPreset, willChange, envControlled, pinnedKept };
}

/**
 * Pure preset switch: update `basePreset`, drop unpinned overrides for
 * preset-controlled keys, keep pinned overrides and every non-preset field
 * (including unknown end fields and the object shape of `progressRules`).
 * The input document is never mutated and metadata (revision, updatedAt) is
 * left to the single-writer patch layer.
 *
 * @param {Record<string, any>} doc
 * @param {'economy'|'balanced'|'turbo'} nextPreset
 * @returns {Record<string, any>}
 */
export function applyPresetSwitch(doc, nextPreset) {
  const document = unifiedClone(unifiedAsObject(doc));
  const baseInfo = unifiedReadBasePreset(document);
  const toPreset = unifiedNormalizePresetId(nextPreset, baseInfo.value);
  document.basePreset = toPreset;
  const pinnedSet = new Set(unifiedReadPinnedKeys(document));
  for (const key of UNIFIED_PRESET_CONTROLLED_KEYS) {
    if (pinnedSet.has(key) || keepOnPresetSwitch(document, key)) continue;
    unifiedDeleteOverride(document, key);
    unifiedDeleteDocumentPath(document, key);
  }
  return document;
}

/**
 * Pin the current saved value of a field: always writes it to `overrides` and
 * `pinnedKeys`, even when it already equals the current preset value, so a
 * later preset switch keeps it. Environment overrides are not persisted.
 *
 * @param {Record<string, any>} doc
 * @param {string} key
 * @param {unknown} [value] explicit value (defaults to the saved value)
 * @returns {Record<string, any>}
 */
export function pinSettingValue(doc, key, value) {
  const source = unifiedAsObject(doc);
  const document = unifiedClone(source);
  const definition = unifiedFindFieldDefinition(key);
  if (!definition || definition.runtime === 'endpointStatus') return document;
  if (!unifiedIsPlainObject(document.overrides)) document.overrides = {};
  let nextValue = value;
  if (nextValue === undefined) {
    if (key === 'metrics') {
      nextValue = definition.default;
    } else if (key === 'basePreset') {
      nextValue = unifiedReadBasePreset(document).value;
    } else {
      const baseInfo = unifiedReadBasePreset(document);
      nextValue = unifiedResolveSavedValue(document, key, baseInfo).value;
    }
  }
  document.overrides[key] = unifiedClone(nextValue);
  const pinned = unifiedReadPinnedKeys(document);
  if (!pinned.includes(key)) pinned.push(key);
  document.pinnedKeys = pinned;
  return document;
}

/**
 * Restore inheritance for one field: delete its override (flat or nested) and
 * remove its pin. Unknown end fields and other object members stay intact.
 *
 * @param {Record<string, any>} doc
 * @param {string} key
 * @returns {Record<string, any>}
 */
export function restoreSettingsInheritance(doc, key) {
  const document = unifiedClone(unifiedAsObject(doc));
  if (typeof key !== 'string' || key.trim() === '') return document;
  const cleanKey = key.trim();
  unifiedDeleteOverride(document, cleanKey);
  if (cleanKey !== 'basePreset') unifiedDeleteDocumentPath(document, cleanKey);
  const pinned = unifiedReadPinnedKeys(document).filter((item) => item !== cleanKey);
  if (Array.isArray(document.pinnedKeys)) {
    document.pinnedKeys = pinned;
  } else if (Array.isArray(document.pins)) {
    document.pins = pinned;
  } else if (pinned.length > 0) {
    document.pinnedKeys = pinned;
  }
  return document;
}

const UNIFIED_FIELD_ACTION_TYPES = new Set(['override', 'pin', 'unpin', 'inherit', 'restore']);
const UNIFIED_FIELD_NUMBER_RANGES = Object.freeze({
  'modeBudget.maxRounds': { min: 1, max: 1000 },
  'modeBudget.maxToolCallsPerTurn': { min: 1, max: 100000 },
  'modeBudget.maxContextTokens': { min: 1000, max: 2000000 },
  'modeBudget.softWarnTokens': { min: 1, max: 2000000 },
  'modeBudget.rateLimitNudgeAfterCalls': { min: 1, max: 100000 },
  'modeBudget.repoSwitchNudgeAfterTokens': { min: 1, max: 2000000 },
  'endpointQuota.agy.tokenBudget': { min: 0, max: 1000000000000 },
  'endpointQuota.agy.requestSoftLimit': { min: 0, max: 1000000000 },
  'collabWait.maxWaitMs': { min: 1, max: 86400000 },
  'collabWait.pollIntervalMs': { min: 1, max: 3600000 },
  'collabWait.userQuestionDebounceMs': { min: 0, max: 600000 },
  'collabWait.peerReviewTimeoutMs': { min: 1, max: 86400000 },
});

/** @param {unknown} action */
function unifiedFieldActionType(action) {
  const raw = action && typeof action === 'object' && typeof action.type === 'string'
    ? action.type.trim().toLowerCase()
    : '';
  return raw === 'restore' ? 'inherit' : raw;
}

/** @param {unknown} values */
function unifiedNormalizePinnedKeys(values) {
  const keys = [];
  if (!Array.isArray(values)) return keys;
  for (const item of values) {
    if (typeof item !== 'string') continue;
    const key = item.trim();
    if (key === '' || keys.includes(key)) continue;
    keys.push(key);
  }
  return keys;
}

/** @param {Record<string, any>} document @param {string[]} keys */
function unifiedWritePinnedKeys(document, keys) {
  document.pinnedKeys = keys.slice();
  if (Array.isArray(document.pins)) document.pins = keys.slice();
}

/** @param {Record<string, any>} document @param {string} key */
function unifiedAddPinnedKey(document, key) {
  if (typeof key !== 'string' || key.trim() === '') return;
  const keys = unifiedReadPinnedKeys(document);
  const clean = key.trim();
  if (!keys.includes(clean)) keys.push(clean);
  unifiedWritePinnedKeys(document, keys);
}

/** @param {Record<string, any>} document @param {string} key */
function unifiedRemovePinnedKey(document, key) {
  if (typeof key !== 'string' || key.trim() === '') return;
  const clean = key.trim();
  const pinned = unifiedReadPinnedKeys(document).filter((item) => item !== clean);
  if (Array.isArray(document.pinnedKeys)) document.pinnedKeys = pinned;
  else if (Array.isArray(document.pins)) document.pins = pinned;
}

/** @param {Record<string, any>} document @param {string} key @param {unknown} value */
function unifiedSetOverrideValue(document, key, value) {
  if (!unifiedIsPlainObject(document.overrides)) document.overrides = {};
  unifiedDeleteOverride(document, key);
  document.overrides[key] = unifiedClone(value);
}

/** @param {Record<string, any>} document @param {string} key */
function unifiedRemoveInheritance(document, key) {
  if (typeof key !== 'string' || key.trim() === '') return;
  const clean = key.trim();
  unifiedDeleteOverride(document, clean);
  if (clean !== 'basePreset') unifiedDeleteDocumentPath(document, clean);
  unifiedRemovePinnedKey(document, clean);
}

// Preserve unknown objects as opaque values. Expand known field groups
// before validation so the checked keys are exactly the keys we write.
function normalizeOverridePatch(patch) {
  if (!unifiedIsPlainObject(patch?.overrides)) return patch;
  const overrides = Object.create(null);
  function visit(entries, prefix) {
    for (const [name, value] of Object.entries(entries)) {
      const key = prefix + name;
      if (unifiedIsPlainObject(value) && !unifiedFindFieldDefinition(key)
        && UNIFIED_FIELD_DEFINITIONS.some((field) => field.key.startsWith(key + '.'))) {
        visit(value, key + '.');
      } else {
        overrides[key] = value;
      }
    }
  }
  visit(patch.overrides, '');
  return { ...patch, overrides };
}

/** @param {Record<string, any>} document @param {Record<string, any>} entries */
function unifiedApplyOverrideEntries(document, entries) {
  if (!unifiedIsPlainObject(entries)) return;
  for (const [key, value] of Object.entries(entries)) {
    if (value === undefined) continue;
    if (value === null) {
      unifiedRemoveInheritance(document, key);
      continue;
    }
    unifiedSetOverrideValue(document, key, value);
  }
}

// Keep existing opaque settings on disk, but accept new endpoint and pilot
// preferences only for fields this product actually exposes.
function unsupportedProductField(key) {
  return /^(?:pilots|modelScene|endpointQuota)\./.test(key) && !unifiedFindFieldDefinition(key);
}

function unsupportedFieldError() {
  return { ok: false, code: 'INVALID_VALUE', field: 'overrides', error: 'Unsupported product setting' };
}

/** @param {string} key @param {unknown} value */
function unifiedFieldValueError(key, value) {
  if (['groupBy', 'automatic', 'metrics'].includes(key)) {
    return {
      ok: false, code: 'INVALID_VALUE', field: key,
      error: `${key} is a local panel preference. Change it in the panel settings.`,
    };
  }
  if (unsupportedProductField(key)) return unsupportedFieldError();
  const definition = unifiedFindFieldDefinition(key);
  if (!definition) return null;
  if (definition.key === 'tokenUsageMode') {
    const text = typeof value === 'string' ? value.trim().toLowerCase() : '';
    if (!TOKEN_USAGE_MODE_SET.has(text) && !TOKEN_USAGE_OFF_ALIASES.has(text)) {
      return {
        ok: false,
        code: 'INVALID_VALUE',
        field: key,
        error: `tokenUsageMode must be one of ${TOKEN_USAGE_MODES.join(' / ')}`,
      };
    }
    return null;
  }
  if (definition.type === 'boolean') {
    if (typeof value !== 'boolean') {
      return { ok: false, code: 'INVALID_VALUE', field: key, error: `${key} must be a boolean` };
    }
    return null;
  }
  if (definition.type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) {
      return { ok: false, code: 'INVALID_VALUE', field: key, error: `${key} must be an integer` };
    }
    const range = UNIFIED_FIELD_NUMBER_RANGES[key];
    const min = range ? range.min : 0;
    const max = range ? range.max : Number.MAX_SAFE_INTEGER;
    if (value < min || value > max) {
      return {
        ok: false,
        code: 'INVALID_VALUE',
        field: key,
        error: `${key} must be an integer between ${min} and ${max}`,
      };
    }
    return null;
  }
  if (definition.type === 'select') {
    if (typeof value !== 'string') {
      return { ok: false, code: 'INVALID_VALUE', field: key, error: `${key} must be a string option` };
    }
    if (Array.isArray(definition.options) && !definition.options.includes(value)) {
      return {
        ok: false,
        code: 'INVALID_VALUE',
        field: key,
        error: `${key} must be one of ${definition.options.join(' / ')}`,
      };
    }
    return null;
  }
  if (definition.type === 'text') {
    if (typeof value !== 'string') {
      return { ok: false, code: 'INVALID_VALUE', field: key, error: `${key} must be a string` };
    }
    return null;
  }
  if (definition.type === 'json') {
    if (!(value === null || typeof value === 'boolean' || Array.isArray(value) || unifiedIsPlainObject(value))) {
      return {
        ok: false,
        code: 'INVALID_VALUE',
        field: key,
        error: `${key} must be a JSON value (boolean, null, array, or object)`,
      };
    }
    return null;
  }
  return null;
}

/** @param {Record<string, any>} entries @param {string} [prefix] */
function unifiedValidateOverrideEntries(entries, prefix = '') {
  if (!unifiedIsPlainObject(entries)) return null;
  for (const [rawKey, value] of Object.entries(entries)) {
    if (value === undefined || value === null) continue;
    const key = prefix === '' ? rawKey : `${prefix}.${rawKey}`;
    if (unifiedIsPlainObject(value)) {
      const hasNestedFields = UNIFIED_FIELD_DEFINITIONS.some((definition) =>
        definition.key.startsWith(`${key}.`),
      );
      if (hasNestedFields) {
        const nested = unifiedValidateOverrideEntries(value, key);
        if (nested) return nested;
        continue;
      }
    }
    const error = unifiedFieldValueError(key, value);
    if (error) return error;
  }
  return null;
}

/**
 * Validate the batch fields inside a patch. Unknown leaf fields stay permitted
 * (for other ends / future fields) and are never flattened. Known fields are
 * validated by type and range, including values inside `overrides` and
 * `fieldActions`.
 *
 * @param {unknown} patch
 */
function validateUnifiedSettingsPatch(patch) {
  if (!unifiedIsPlainObject(patch)) return { ok: true };
  const hasBasePreset = unifiedHasOwn(patch, 'basePreset');
  const hasPreset = unifiedHasOwn(patch, 'preset');
  if (hasBasePreset) {
    const value = patch.basePreset;
    if (typeof value !== 'string' || !UNIFIED_PRESET_ORDER.includes(value)) {
      return {
        ok: false,
        code: 'INVALID_VALUE',
        field: 'basePreset',
        error: `basePreset must be one of ${UNIFIED_PRESET_ORDER.join(' / ')}`,
      };
    }
  }
  if (hasPreset) {
    const value = patch.preset;
    if (typeof value !== 'string' || !UNIFIED_PRESET_ORDER.includes(value)) {
      return {
        ok: false,
        code: 'INVALID_VALUE',
        field: 'preset',
        error: `preset must be one of ${UNIFIED_PRESET_ORDER.join(' / ')}`,
      };
    }
    if (hasBasePreset && patch.basePreset !== value) {
      return {
        ok: false,
        code: 'INVALID_VALUE',
        field: 'basePreset',
        error: 'basePreset and preset must not disagree',
      };
    }
  }
  if (unifiedHasOwn(patch, 'overrides')) {
    if (!unifiedIsPlainObject(patch.overrides)) {
      return {
        ok: false,
        code: 'INVALID_VALUE',
        field: 'overrides',
        error: 'overrides must be a JSON object (sparse override map)',
      };
    }
    const overrideError = unifiedValidateOverrideEntries(patch.overrides);
    if (overrideError) return overrideError;
  }
  if (unifiedHasOwn(patch, 'pinnedKeys')) {
    const keys = patch.pinnedKeys;
    if (!Array.isArray(keys) || keys.some((item) => typeof item !== 'string')) {
      return {
        ok: false,
        code: 'INVALID_VALUE',
        field: 'pinnedKeys',
        error: 'pinnedKeys must be an array of field key strings',
      };
    }
    if (keys.some((key) => unsupportedProductField(key.trim()))) return unsupportedFieldError();
  }
  if (unifiedHasOwn(patch, 'unsetKeys')) {
    const keys = patch.unsetKeys;
    if (!Array.isArray(keys) || keys.some((item) => typeof item !== 'string' || item.trim() === '')) {
      return {
        ok: false,
        code: 'INVALID_VALUE',
        field: 'unsetKeys',
        error: 'unsetKeys must be an array of non-empty field key strings',
      };
    }
  }
  if (unifiedHasOwn(patch, 'fieldActions')) {
    const actions = patch.fieldActions;
    if (!Array.isArray(actions)) {
      return {
        ok: false,
        code: 'INVALID_VALUE',
        field: 'fieldActions',
        error: 'fieldActions must be an array of { type, key, value? } objects',
      };
    }
    for (const action of actions) {
      if (!unifiedIsPlainObject(action)) {
        return {
          ok: false,
          code: 'INVALID_VALUE',
          field: 'fieldActions',
          error: 'fieldActions entries must be objects',
        };
      }
      const rawType = typeof action.type === 'string' ? action.type.trim().toLowerCase() : '';
      if (!UNIFIED_FIELD_ACTION_TYPES.has(rawType)) {
        return {
          ok: false,
          code: 'INVALID_VALUE',
          field: 'fieldActions',
          error: `fieldActions type must be one of ${[...UNIFIED_FIELD_ACTION_TYPES].join(' / ')}`,
        };
      }
      if (typeof action.key !== 'string' || action.key.trim() === '') {
        return {
          ok: false,
          code: 'INVALID_VALUE',
          field: 'fieldActions',
          error: 'fieldActions key must be a non-empty field key string',
        };
      }
      if (unsupportedProductField(action.key.trim())) return unsupportedFieldError();
      if (action.value !== undefined && action.value !== null) {
        const valueError = unifiedFieldValueError(action.key.trim(), action.value);
        if (valueError) return valueError;
      }
    }
  }
  if (unifiedHasOwn(patch, 'expectedRevision')) {
    const expected = Number(patch.expectedRevision);
    if (!Number.isInteger(expected) || expected < 0) {
      return {
        ok: false,
        code: 'INVALID_REVISION',
        field: 'expectedRevision',
        error: 'expectedRevision must be a non-negative integer',
      };
    }
  }
  if (unifiedHasOwn(patch, 'presetVersion')) {
    const presetVersion = patch.presetVersion;
    if (!Number.isInteger(presetVersion) || presetVersion < 0) {
      return {
        ok: false,
        code: 'INVALID_VALUE',
        field: 'presetVersion',
        error: 'presetVersion must be a non-negative integer',
      };
    }
  }

  const skipped = new Set([
    'basePreset',
    'preset',
    'overrides',
    'pinnedKeys',
    'unsetKeys',
    'fieldActions',
    'expectedRevision',
    'tokenUsageMode',
    'progressRules',
  ]);
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined || skipped.has(key) || SETTINGS_META_KEYS.has(key)) continue;
    if (unifiedIsPlainObject(value)) {
      const nestedError = unifiedValidateOverrideEntries(value, key);
      if (nestedError) return nestedError;
      continue;
    }
    const valueError = unifiedFieldValueError(key, value);
    if (valueError) return valueError;
  }
  return { ok: true };
}
