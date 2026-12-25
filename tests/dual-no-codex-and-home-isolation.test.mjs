/**
 * Dual-repo forbidden-codex guard + synthetic $HOME isolation regression.
 *
 * Pure node:test + node:assert/strict with no subprocess use. Static scans are
 * restricted to the dual product roots (agy-plugin / dsh-plugin / scripts /
 * packages / contracts), and every filesystem mutation happens inside a
 * throwaway temp tree created by tests/helpers/isolated-home.mjs.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ISOLATED_HOME_ENV_KEYS,
  createIsolatedHome,
} from './helpers/isolated-home.mjs';
import * as dshManifest from '../dsh-plugin/lib/capability-manifest.mjs';
import * as agyManifest from '../agy-plugin/bin/lib/capability-manifest.mjs';
import { agyHome, dshHome } from '../scripts/lib/bridge-install.mjs';
import { probeCapabilities } from '../dsh-plugin/lib/capability-handshake.mjs';
import { resolveDshHome } from '../dsh-plugin/lib/providers/dsh-provider.mjs';
import { resolveAgyBrainRoot, resolveAgyHome } from '../dsh-plugin/lib/providers/agy-provider.mjs';
import {
  resolveArchiveRoot,
  resolveSessionPaths,
} from '../dsh-plugin/lib/dialogue-exporter.mjs';
import {
  resolveIndexPaths,
  writeIndex,
} from '../dsh-plugin/lib/dialogue-index-store.mjs';
import {
  defaultAgyBrainRoot,
  defaultDshSessionsRoot,
  resolveAgyBrainRoots,
} from '../dsh-plugin/lib/session-resolver.mjs';
import {
  resolveBridgeStateDir,
  resolveColabTarget,
  resolveLifecycleFilePath,
  resolveRunsDir,
} from '../dsh-plugin/lib/bridge-server.mjs';
import { resolveJobsRoot } from '../dsh-plugin/lib/job-runtime.mjs';
import { resolveReadonlyWorkspacesFile } from '../dsh-plugin/lib/readonly-roots.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');
const SCAN_ROOTS = Object.freeze([
  'agy-plugin',
  'dsh-plugin',
  'scripts',
  'packages',
  'contracts',
]);

const FORBIDDEN_PATTERNS = Object.freeze([
  {
    id: 'codex-tool-name',
    regex: /(?:['"]codex_[a-z][a-z0-9_]*['"]|\bname\s*:\s*['"]codex_[a-z][a-z0-9_]*['"])/,
  },
  {
    id: 'peer-codex-route',
    regex: /\/bridge\/peer\/codex/,
  },
  {
    id: 'codex-driver',
    regex: /drivers\/codex|codex-driver|codex-app-server|CodexDriver|createCodexDriver/,
  },
]);

function pathKey(value) {
  const resolved = path.resolve(String(value));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isWithin(root, target) {
  const rel = path.relative(pathKey(root), pathKey(target));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function collectFiles(dir, base, out = []) {
  let entries = [];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectFiles(abs, base, out);
    } else if (entry.isFile()) {
      out.push(path.relative(base, abs).split(path.sep).join('/'));
    }
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * 1. Static forbidden scan
 * ------------------------------------------------------------------ */

test('static: dual roots contain zero codex_* tools, /bridge/peer/codex routes, or Codex driver references', () => {
  const hits = [];
  for (const root of SCAN_ROOTS) {
    const absRoot = path.join(REPO_ROOT, root);
    if (!existsSync(absRoot)) continue;
    for (const rel of collectFiles(absRoot, REPO_ROOT)) {
      const text = readFileSync(path.join(REPO_ROOT, rel), 'utf8');
      const lines = text.split(/\r?\n/);
      for (let index = 0; index < lines.length; index += 1) {
        for (const pattern of FORBIDDEN_PATTERNS) {
          if (pattern.regex.test(lines[index])) {
            hits.push({
              id: pattern.id,
              file: rel,
              line: index + 1,
              snippet: lines[index].trim().slice(0, 180),
            });
          }
        }
      }
    }
  }
  assert.deepEqual(hits, [], `forbidden codex references found: ${JSON.stringify(hits, null, 2)}`);
});

/* ------------------------------------------------------------------ *
 * 2. Runtime capability manifest scan
 * ------------------------------------------------------------------ */

test('runtime: both dual capability manifests expose zero codex_* tools and no /bridge/peer/codex route', () => {
  const manifests = [
    ['dsh-plugin', dshManifest],
    ['agy-plugin', agyManifest],
  ];
  for (const [label, mod] of manifests) {
    assert.doesNotMatch(
      JSON.stringify(mod.CAPABILITY_MANIFEST),
      /codex/i,
      `${label} capability manifest must not contain any codex tool/route`,
    );
    for (const profile of ['dual', 'tri']) {
      const tools = mod.getResidentTools(profile);
      assert.ok(Array.isArray(tools) && tools.length >= 5, `${label} ${profile} resident tools must be present`);
      for (const tool of tools) {
        assert.doesNotMatch(String(tool.name), /^codex_/i, `${label} ${profile} tool ${tool.name}`);
      }
    }
    assert.equal(mod.resolveToolDomain('codex_consult'), null);
    assert.equal(mod.resolveToolDomain('codex_review'), null);
    assert.equal(
      (mod.CAPABILITY_MANIFEST.routeDomains || []).some((route) =>
        /\/bridge\/peer\/codex/.test(String(route.pathPrefix)),
      ),
      false,
      `${label} route table must not register /bridge/peer/codex`,
    );
    assert.equal(
      mod.resolveRequiredDomain('GET', '/bridge/peer/codex'),
      'exec',
      'unknown peer route must fail closed to exec',
    );
  }
  assert.deepEqual(
    readFileSync(path.join(REPO_ROOT, 'dsh-plugin/lib/capability-manifest.mjs')),
    readFileSync(path.join(REPO_ROOT, 'agy-plugin/bin/lib/capability-manifest.mjs')),
    'both capability manifests must stay byte-identical mirrors',
  );
});

/* ------------------------------------------------------------------ *
 * 3. Isolated synthetic $HOME fixture
 * ------------------------------------------------------------------ */

test('isolated-home: sets all required env vars, isolates files, and auto-cleans via test context', () => {
  const before = {};
  for (const key of ISOLATED_HOME_ENV_KEYS) before[key] = process.env[key];
  const realHome = os.homedir();
  let registeredAfter = null;
  const fakeContext = {
    after(fn) {
      registeredAfter = fn;
    },
  };
  const fixture = createIsolatedHome(fakeContext, { prefix: 'dsh-bridge-home-fixture-' });
  try {
    assert.equal(typeof registeredAfter, 'function', 'fixture must register a t.after cleanup hook');
    for (const key of ISOLATED_HOME_ENV_KEYS) {
      assert.equal(process.env[key], fixture.env[key], `${key} must point into the synthetic tree`);
    }
    assert.equal(os.homedir(), fixture.home, 'os.homedir() must resolve to the synthetic HOME');
    for (const dir of [fixture.home, fixture.dshHome, fixture.agyHome, fixture.codexHome]) {
      assert.equal(existsSync(dir), true, `fixture directory must exist: ${dir}`);
      assert.ok(isWithin(fixture.root, dir), `fixture directory escaped temp root: ${dir}`);
    }
    assert.equal(
      isWithin(realpathSync(os.tmpdir()), realpathSync(fixture.root)),
      true,
      'temp fixtures live under the OS temp directory',
    );

    writeFileSync(path.join(fixture.home, 'sentinel.txt'), 'isolated\n', 'utf8');
    assert.equal(existsSync(path.join(fixture.home, 'sentinel.txt')), true);

    registeredAfter();
    assert.equal(fixture.isRestored(), true);
    assert.equal(existsSync(fixture.root), false, 'auto cleanup must remove the synthetic tree');
    for (const key of ISOLATED_HOME_ENV_KEYS) {
      assert.equal(process.env[key], before[key], `${key} must be restored after cleanup`);
    }
  } finally {
    fixture.restore();
  }
  assert.equal(os.homedir(), realHome, 'real homedir must be restored after fixture cleanup');
});

/* ------------------------------------------------------------------ *
 * 4. Config / index path resolvers never target the host $HOME
 * ------------------------------------------------------------------ */

test('isolated-home: config/index path resolvers stay inside the synthetic roots and never target host config', async (t) => {
  const realHome = os.homedir();
  const realConfigRoots = [
    path.join(realHome, '.dsh'),
    path.join(realHome, '.gemini'),
    path.join(realHome, '.codex'),
  ];
  const fixture = createIsolatedHome(t);
  const checkPath = (value, label) => {
    assert.equal(typeof value, 'string', `${label} must return a path string`);
    assert.ok(path.isAbsolute(value), `${label} must return an absolute path: ${value}`);
    assert.ok(isWithin(fixture.root, value), `${label} escaped the synthetic root: ${value}`);
    for (const realRoot of realConfigRoots) {
      assert.equal(isWithin(realRoot, value), false, `${label} points into the host config root: ${value}`);
    }
  };

  const resolvedDshRoot = dshHome();
  const resolvedAgyRoot = agyHome();
  assert.equal(resolvedDshRoot, path.resolve(fixture.dshHome));
  assert.equal(resolvedAgyRoot, path.resolve(fixture.agyHome));
  checkPath(resolvedDshRoot, 'bridge-install dshHome()');
  checkPath(resolvedAgyRoot, 'bridge-install agyHome()');

  const caps = probeCapabilities({ env: fixture.env, checkGit: false });
  assert.deepEqual(caps.endpoints, { dsh: true, agy: true, codex: true });
  assert.equal(caps.tier, 'tri');

  assert.equal(resolveDshHome(), path.resolve(fixture.dshHome));
  assert.equal(resolveAgyHome(), path.resolve(fixture.agyHome));
  checkPath(resolveDshHome(), 'dsh-provider resolveDshHome()');
  checkPath(resolveAgyHome(), 'agy-provider resolveAgyHome()');
  checkPath(resolveAgyHome({ agyHome: fixture.agyHome }), 'agy-provider explicit agyHome');
  checkPath(resolveDshHome({ dshHome: fixture.dshHome }), 'dsh-provider explicit dshHome');
  checkPath(resolveAgyBrainRoot(), 'agy-provider resolveAgyBrainRoot()');

  checkPath(defaultDshSessionsRoot(), 'session-resolver defaultDshSessionsRoot()');
  checkPath(defaultAgyBrainRoot(), 'session-resolver defaultAgyBrainRoot()');
  for (const root of resolveAgyBrainRoots()) {
    checkPath(root, 'session-resolver resolveAgyBrainRoots()');
  }

  const archiveRoot = resolveArchiveRoot();
  checkPath(archiveRoot, 'dialogue-exporter resolveArchiveRoot()');
  const sessionPaths = resolveSessionPaths({ provider: 'dsh', sessionId: 'isolation-session' });
  for (const [label, value] of [
    ['archiveRoot', sessionPaths.archiveRoot],
    ['dir', sessionPaths.dir],
    ['dialoguePath', sessionPaths.dialoguePath],
    ['manifestPath', sessionPaths.manifestPath],
  ]) {
    checkPath(value, `dialogue-exporter resolveSessionPaths(${label})`);
  }

  const indexPaths = resolveIndexPaths(archiveRoot, 'dual');
  checkPath(indexPaths.archiveRoot, 'dialogue-index-store archiveRoot');
  checkPath(indexPaths.dir, 'dialogue-index-store dir');
  checkPath(indexPaths.indexPath, 'dialogue-index-store indexPath');
  checkPath(indexPaths.backupPath, 'dialogue-index-store backupPath');
  checkPath(indexPaths.lockPath, 'dialogue-index-store lockPath');

  checkPath(resolveBridgeStateDir(), 'bridge-server resolveBridgeStateDir()');
  checkPath(resolveRunsDir(), 'bridge-server resolveRunsDir()');
  checkPath(resolveLifecycleFilePath(), 'bridge-server resolveLifecycleFilePath()');
  checkPath(resolveColabTarget().path, 'bridge-server resolveColabTarget()');
  checkPath(resolveJobsRoot(), 'job-runtime resolveJobsRoot()');
  checkPath(resolveReadonlyWorkspacesFile(), 'readonly-roots resolveReadonlyWorkspacesFile()');

  // A real index write lands inside the synthetic root, never in the host home.
  const written = await writeIndex({ archiveRoot, product: 'dual', entries: {} });
  assert.equal(written.indexPath, indexPaths.indexPath);
  assert.equal(existsSync(written.indexPath), true, 'writeIndex must persist inside the synthetic root');
  checkPath(written.indexPath, 'dialogue-index-store writeIndex indexPath');
});
