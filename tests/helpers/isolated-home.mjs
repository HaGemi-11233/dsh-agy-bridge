/**
 * Isolated synthetic $HOME fixture for tests.
 *
 * Creates a throwaway directory tree with separate home / DSH / AGY / Codex
 * roots, points the environment at them, and restores the previous environment
 * and removes the tree when the test (or exit) finishes. Production path
 * resolvers therefore never read or write the real host $HOME.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** Environment variables that must point into the synthetic tree. */
export const ISOLATED_HOME_ENV_KEYS = Object.freeze([
  'HOME',
  'USERPROFILE',
  'DSH_BRIDGE_DSH_HOME',
  'DSH_BRIDGE_AGY_HOME',
  'CODEX_HOME',
]);

/** Bridge overrides that could otherwise leak a host path into a test. */
const CLEARED_OVERRIDE_ENV_KEYS = Object.freeze([
  'DSH_BRIDGE_HOME',
  'DSH_BRIDGE_ARCHIVE_DIR',
  'DSH_BRIDGE_JOBS_DIR',
  'DSH_BRIDGE_LIFECYCLE_FILE',
  'DSH_BRIDGE_READONLY_WORKSPACES_FILE',
  'DSH_AGY_BRIDGE_FILE',
]);

function snapshotEnv(keys) {
  const snapshot = new Map();
  for (const key of keys) {
    snapshot.set(key, Object.prototype.hasOwnProperty.call(process.env, key) ? process.env[key] : undefined);
  }
  return snapshot;
}

function restoreEnv(snapshot) {
  for (const [key, value] of snapshot) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

/**
 * Create an isolated synthetic $HOME fixture.
 *
 * @param {{after?: (fn: () => void) => void} | null} [testContext]
 *   node:test TestContext; its `after` hook receives the cleanup automatically.
 * @param {{prefix?: string}} [options]
 * @returns {{
 *   root: string,
 *   home: string,
 *   dshHome: string,
 *   agyHome: string,
 *   codexHome: string,
 *   env: Record<string, string>,
 *   restoredEnv: Record<string, string | undefined>,
 *   cleanup: () => void,
 *   restore: () => void,
 *   isRestored: () => boolean,
 * }}
 */
export function createIsolatedHome(testContext, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const prefix =
    typeof opts.prefix === 'string' && opts.prefix.trim() !== ''
      ? opts.prefix.trim()
      : 'dsh-bridge-isolated-home-';
  const root = mkdtempSync(join(tmpdir(), prefix));
  const home = join(root, 'home');
  const dshHome = join(root, 'dsh');
  const agyHome = join(root, 'agy');
  const codexHome = join(root, 'codex');
  for (const dir of [home, dshHome, agyHome, codexHome]) {
    mkdirSync(dir, { recursive: true });
  }

  const env = Object.freeze({
    HOME: home,
    USERPROFILE: home,
    DSH_BRIDGE_DSH_HOME: dshHome,
    DSH_BRIDGE_AGY_HOME: agyHome,
    CODEX_HOME: codexHome,
  });

  const touchedKeys = [...ISOLATED_HOME_ENV_KEYS, ...CLEARED_OVERRIDE_ENV_KEYS];
  const previous = snapshotEnv(touchedKeys);
  for (const key of CLEARED_OVERRIDE_ENV_KEYS) delete process.env[key];
  for (const key of ISOLATED_HOME_ENV_KEYS) process.env[key] = env[key];

  let restored = false;
  let onExit = null;
  const restore = () => {
    if (restored) return;
    restored = true;
    if (onExit) process.removeListener('exit', onExit);
    restoreEnv(previous);
    rmSync(root, { recursive: true, force: true });
  };

  const context = testContext && typeof testContext === 'object' ? testContext : null;
  if (context && typeof context.after === 'function') {
    context.after(restore);
  } else {
    onExit = () => restore();
    process.once('exit', onExit);
  }

  return {
    root,
    home,
    dshHome,
    agyHome,
    codexHome,
    env: { ...env },
    restoredEnv: Object.fromEntries(previous),
    cleanup: restore,
    restore,
    isRestored: () => restored,
  };
}

/**
 * Run `fn(fixture)` inside an isolated synthetic $HOME and always clean up.
 * Async functions are awaited before cleanup runs.
 *
 * @template T
 * @param {{after?: (fn: () => void) => void} | null} testContext
 * @param {(fixture: ReturnType<typeof createIsolatedHome>) => T | Promise<T>} fn
 * @returns {T | Promise<T>}
 */
export function withIsolatedHome(testContext, fn) {
  const fixture = createIsolatedHome(testContext);
  let result;
  try {
    result = fn(fixture);
  } catch (error) {
    fixture.restore();
    throw error;
  }
  if (result && typeof result.then === 'function') {
    return result.finally(() => fixture.restore());
  }
  fixture.restore();
  return result;
}
