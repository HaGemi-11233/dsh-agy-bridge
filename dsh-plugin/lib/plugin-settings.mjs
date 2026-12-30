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

export const SETTINGS_SCHEMA_VERSION = 1;
export const DEFAULT_PRESET_VERSION = 1;
export const SETTINGS_FILE_NAME = 'dsh-bridge-settings.json';
export const LEGACY_SETTINGS_FILE_NAME = 'dsh-agy-bridge-settings.json';
export const SNAPSHOT_FILE_NAME = 'dsh-bridge-settings.snapshot.json';
export const SNAPSHOT_SCOPE = 'dsh-agy-bridge';
export const DEFAULT_TOKEN_USAGE_MODE = 'both';
export const TOKEN_USAGE_MODES = Object.freeze(['both', 'turn', 'step', 'off']);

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
    return { ok: false, code: 'READ_FAILED', error };
  }
  try {
    const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
    const parsed = JSON.parse(text);
    if (!isPlainObject(parsed)) {
      return { ok: false, code: 'INVALID_SETTINGS', error: new Error('settings root must be a JSON object') };
    }
    return { ok: true, value: parsed };
  } catch (error) {
    return { ok: false, code: 'INVALID_SETTINGS', error };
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
    return { settings, revision: settings.revision, source: 'default' };
  }

  const settings = defaultSettings();
  return { settings, revision: settings.revision, source: 'invalid' };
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

function buildSnapshot(settings, revision) {
  const tokenUsageMode = normalizeTokenUsageMode(settings.tokenUsageMode);
  return {
    schemaVersion: SETTINGS_SCHEMA_VERSION,
    revision,
    presetVersion: settings.presetVersion ?? DEFAULT_PRESET_VERSION,
    scope: SNAPSHOT_SCOPE,
    updatedAt: new Date().toISOString(),
    values: { tokenUsageMode },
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
    if (UNSAFE_KEYS.has(key) || SETTINGS_META_KEYS.has(key)) continue;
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
    const diff = diffLeafFields(current.settings, desired);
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
  const options = isPlainObject(opts) ? opts : {};
  const { expectedRevision, ...ioOpts } = options;
  const paths = resolveSettingsPaths(ioOpts);
  const current = readSharedSettings(ioOpts);
  const currentRevision = current.revision;

  if (expectedRevision !== undefined && expectedRevision !== currentRevision) {
    return { ok: false, code: 'REVISION_CONFLICT', currentRevision };
  }

  let nextSettings;
  try {
    const merged = mergeLeafFields(current.settings, patch);
    const nextRevision = currentRevision + 1;
    nextSettings = {
      ...merged,
      schemaVersion:
        Number.isInteger(merged.schemaVersion) && merged.schemaVersion > 0
          ? merged.schemaVersion
          : SETTINGS_SCHEMA_VERSION,
      presetVersion:
        merged.presetVersion === undefined || merged.presetVersion === null
          ? DEFAULT_PRESET_VERSION
          : merged.presetVersion,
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
    const savedMode = normalizeTokenUsageMode(source.settings.tokenUsageMode);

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
