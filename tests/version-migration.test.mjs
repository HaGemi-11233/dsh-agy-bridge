/**
 * v0.4.0 version migration and synthetic $HOME isolation regression.
 *
 * Pure node:test + node:assert/strict, no child_process. All environment
 * probing uses tests/helpers/isolated-home.mjs; the real host home directory is
 * never read or written by the production path resolvers under test.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createIsolatedHome } from './helpers/isolated-home.mjs';
import { agyHome, dshHome } from '../scripts/lib/bridge-install.mjs';
import { readProductVersion } from '../scripts/doctor.mjs';
import { resolveDshHome } from '../dsh-plugin/lib/providers/dsh-provider.mjs';
import { resolveAgyBrainRoot, resolveAgyHome } from '../dsh-plugin/lib/providers/agy-provider.mjs';
import {
  resolveBridgeStateDir,
  resolveLifecycleFilePath,
  resolveRunsDir,
} from '../dsh-plugin/lib/bridge-server.mjs';
import { resolveJobsRoot } from '../dsh-plugin/lib/job-runtime.mjs';
import { resolveReadonlyWorkspacesFile } from '../dsh-plugin/lib/readonly-roots.mjs';
import { resolveArchiveRoot } from '../dsh-plugin/lib/dialogue-exporter.mjs';
import { resolveIndexPaths } from '../dsh-plugin/lib/dialogue-index-store.mjs';
import {
  defaultAgyBrainRoot,
  defaultDshSessionsRoot,
} from '../dsh-plugin/lib/session-resolver.mjs';
import { BUILTIN_AGY_FAST_VERSION } from '../agy-plugin/bin/lib/external-agy-fast.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PRODUCT_VERSION = '0.4.0';
const BUILTIN_AGY_FAST_VERSION_EXPECTED = '0.3.4';

function realPathKey(value) {
  const resolved = path.resolve(String(value));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isWithin(root, target) {
  const rel = path.relative(realPathKey(root), realPathKey(target));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function readJson(relPath) {
  return JSON.parse(readFileSync(path.join(REPO_ROOT, relPath), 'utf8'));
}

test('versions: product manifests and lockfile all declare 0.4.0', () => {
  const rootPkg = readJson('package.json');
  const dshPkg = readJson('dsh-plugin/package.json');
  const agyPlugin = readJson('agy-plugin/plugin.json');
  const lock = readJson('package-lock.json');

  assert.equal(rootPkg.version, PRODUCT_VERSION);
  assert.equal(dshPkg.version, PRODUCT_VERSION);
  assert.equal(agyPlugin.version, PRODUCT_VERSION);
  assert.equal(lock.version, PRODUCT_VERSION);
  assert.equal(lock.packages[''].version, PRODUCT_VERSION);

  const dynamic = readProductVersion(REPO_ROOT);
  assert.equal(dynamic.ok, true);
  assert.equal(dynamic.version, PRODUCT_VERSION);
});

test('vendor: built-in agy-fast remains on 0.3.4', () => {
  assert.equal(BUILTIN_AGY_FAST_VERSION, BUILTIN_AGY_FAST_VERSION_EXPECTED);

  const vendorDir = path.join(REPO_ROOT, 'agy-plugin', 'bin', 'vendor', 'agy-fast');
  for (const file of ['mcp-server.mjs', 'session-start.mjs', 'LICENSE']) {
    assert.equal(existsSync(path.join(vendorDir, file)), true, `missing vendor file ${file}`);
  }
  const server = readFileSync(path.join(vendorDir, 'mcp-server.mjs'), 'utf8');
  assert.match(server, /SERVER_VERSION\s*=\s*["']0\.3\.4["']/);
});

test('scripts: doctor and pack-release contain no hardcoded product version', () => {
  const doctor = readFileSync(path.join(REPO_ROOT, 'scripts', 'doctor.mjs'), 'utf8');
  const pack = readFileSync(path.join(REPO_ROOT, 'scripts', 'pack-release.mjs'), 'utf8');

  for (const [label, text] of [
    ['scripts/doctor.mjs', doctor],
    ['scripts/pack-release.mjs', pack],
  ]) {
    assert.doesNotMatch(text, /(['"`])0\.[0-9]+\.[0-9]+\1/, `${label} must read versions dynamically`);
    assert.doesNotMatch(text, /0\.3\.[0-9]+/, `${label} must not hardcode the previous product version`);
  }
  assert.match(doctor, /package\.json/, 'doctor must read the root package.json');
  assert.match(doctor, /readProductVersion/, 'doctor must expose dynamic version resolution');
  assert.match(pack, /package\.json/, 'pack-release must include the root package.json');
  assert.match(pack, /readJsonSafe/, 'pack-release must parse declarations dynamically');
});

test('isolated home: product path resolvers stay inside the synthetic tree', (t) => {
  const realHome = os.homedir();
  const iso = createIsolatedHome(t, { prefix: 'version-migration-home-' });

  assert.equal(realPathKey(os.homedir()), realPathKey(iso.home), 'synthetic HOME must own os.homedir()');
  assert.equal(isWithin(iso.root, realHome), false, 'synthetic tree must be distinct from the real home');

  for (const [key, value] of Object.entries(iso.env)) {
    assert.equal(isWithin(iso.root, value), true, `${key} must point inside the synthetic tree`);
  }

  const resolved = {
    dshHome: dshHome(),
    agyHome: agyHome(),
    providerDshHome: resolveDshHome(),
    providerAgyHome: resolveAgyHome(),
    agyBrainRoot: resolveAgyBrainRoot(),
    defaultAgyBrainRoot: defaultAgyBrainRoot(),
    defaultDshSessionsRoot: defaultDshSessionsRoot(),
    bridgeStateDir: resolveBridgeStateDir(),
    runsDir: resolveRunsDir(),
    jobsRoot: resolveJobsRoot(),
    lifecycleFile: resolveLifecycleFilePath(),
    readonlyWorkspacesFile: resolveReadonlyWorkspacesFile(),
    archiveRoot: resolveArchiveRoot(),
  };
  for (const [label, value] of Object.entries(resolved)) {
    assert.equal(isWithin(iso.root, value), true, `${label} must resolve inside the synthetic tree: ${value}`);
  }

  const indexPaths = resolveIndexPaths(resolveArchiveRoot(), 'dual');
  assert.equal(isWithin(iso.root, indexPaths.indexPath), true);

  // Writes through resolved product paths must land in the throwaway tree.
  const probeDir = resolveBridgeStateDir();
  mkdirSync(probeDir, { recursive: true });
  const probeFile = path.join(probeDir, 'isolation-probe.txt');
  writeFileSync(probeFile, 'synthetic only\n', 'utf8');
  assert.equal(existsSync(probeFile), true);
  assert.equal(isWithin(iso.root, probeFile), true);

  const realDshRoots = [path.join(realHome, '.dsh'), path.join(realHome, '.gemini')];
  for (const value of [...Object.values(resolved), indexPaths.indexPath, probeFile]) {
    for (const realRoot of realDshRoots) {
      assert.equal(isWithin(realRoot, value), false, `${value} must never point at ${realRoot}`);
    }
  }
});
