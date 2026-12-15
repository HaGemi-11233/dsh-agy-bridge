/**
 * Wave C2 Chunk 4: shared core mirror guard (DSH host -> AGY thin client).
 *
 * - Library API: `checkCoreMirror()` / `syncCoreMirror()`
 * - CLI: `node scripts/sync-core-to-agy.mjs [--check] [--dry-run] [--json] [--help]`
 *
 * Only files declared in `AGY_MIRROR_FILES` are compared/copied. The AGY thin
 * client is deployed independently and must not import across directories, so the
 * shared core files are kept byte-identical copies.
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGY_MIRROR_FILES } from '../packages/bridge-core/index.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_REPO_ROOT = path.resolve(SCRIPT_DIR, '..');

function readFileIfExists(absPath) {
  try {
    if (!statSync(absPath).isFile()) return null;
    return readFileSync(absPath);
  } catch {
    return null;
  }
}

/**
 * Compare each mirror's source and destination bytes.
 *
 * @param {{ repoRoot?: string, mirrors?: Array<{ src: string, dest: string }> }} [options]
 * @returns {{ ok: boolean, drifted: Array<{ src: string, dest: string, reason: string }>, checked: number }}
 */
export function checkCoreMirror({ repoRoot = DEFAULT_REPO_ROOT, mirrors = AGY_MIRROR_FILES } = {}) {
  const root = path.resolve(repoRoot);
  const list = Array.isArray(mirrors) ? mirrors : [];
  const drifted = [];
  for (const mirror of list) {
    const src = String(mirror?.src ?? '');
    const dest = String(mirror?.dest ?? '');
    const srcBuf = src ? readFileIfExists(path.resolve(root, src)) : null;
    const destBuf = dest ? readFileIfExists(path.resolve(root, dest)) : null;
    if (!srcBuf) {
      drifted.push({ src, dest, reason: 'src-missing' });
      continue;
    }
    if (!destBuf) {
      drifted.push({ src, dest, reason: 'dest-missing' });
      continue;
    }
    if (!srcBuf.equals(destBuf)) {
      drifted.push({ src, dest, reason: 'content-drift' });
    }
  }
  return { ok: drifted.length === 0, drifted, checked: list.length };
}

/**
 * Copy each drifted mirror from src to dest. With `dryRun: true`, report what would
 * be copied without touching the destination file.
 *
 * @param {{ repoRoot?: string, mirrors?: Array<{ src: string, dest: string }>, dryRun?: boolean }} [options]
 * @returns {{ ok: true, copied: string[], unchanged: string[] }}
 */
export function syncCoreMirror({ repoRoot = DEFAULT_REPO_ROOT, mirrors = AGY_MIRROR_FILES, dryRun = false } = {}) {
  const root = path.resolve(repoRoot);
  const list = Array.isArray(mirrors) ? mirrors : [];
  const copied = [];
  const unchanged = [];
  for (const mirror of list) {
    const src = String(mirror?.src ?? '');
    const dest = String(mirror?.dest ?? '');
    if (!src || !dest) {
      throw new Error(`Invalid mirror entry: ${JSON.stringify(mirror)}`);
    }
    const srcPath = path.resolve(root, src);
    const destPath = path.resolve(root, dest);
    const srcBuf = readFileIfExists(srcPath);
    if (!srcBuf) {
      const error = new Error(`Mirror source missing: ${src}`);
      error.code = 'CORE_SOURCE_MISSING';
      throw error;
    }
    const destBuf = readFileIfExists(destPath);
    if (destBuf && srcBuf.equals(destBuf)) {
      unchanged.push(dest);
      continue;
    }
    if (!dryRun) {
      mkdirSync(path.dirname(destPath), { recursive: true });
      writeFileSync(destPath, srcBuf);
    }
    copied.push(dest);
  }
  return { ok: true, copied, unchanged };
}

const HELP_TEXT = `Usage: node scripts/sync-core-to-agy.mjs [options]

Synchronize shared core modules from dsh-plugin/lib to agy-plugin/bin/lib.

Options:
  --check      Verify mirrors are byte-identical; exit 1 when drift is found
  --dry-run    Report which mirrors would be copied without writing files
  --json       Print machine-readable JSON
  -h, --help   Show this help

Mirrors:
${AGY_MIRROR_FILES.map((mirror) => `  ${mirror.src} -> ${mirror.dest}`).join('\n')}
`;

function parseArgs(argv) {
  const options = { check: false, dryRun: false, json: false, help: false };
  for (const arg of argv) {
    if (arg === '--check') options.check = true;
    else if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--json') options.json = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
}

function runCli(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    console.error(String(error?.message ?? error));
    console.error('Run with --help for usage.');
    return 2;
  }
  if (options.help) {
    console.log(HELP_TEXT);
    return 0;
  }
  try {
    if (options.check) {
      const result = checkCoreMirror();
      if (options.json) {
        console.log(JSON.stringify(result, null, 2));
      } else if (result.ok) {
        console.log(`[core:check] OK — ${result.checked} mirror(s) byte-identical.`);
      } else {
        console.error(`[core:check] DRIFT — ${result.drifted.length} of ${result.checked} mirror(s) out of sync:`);
        for (const item of result.drifted) {
          console.error(`  - ${item.src} -> ${item.dest} (${item.reason})`);
        }
      }
      return result.ok ? 0 : 1;
    }
    const result = syncCoreMirror({ dryRun: options.dryRun });
    if (options.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      const prefix = options.dryRun ? '[core:sync:dry-run]' : '[core:sync]';
      console.log(`${prefix} copied=${result.copied.length} unchanged=${result.unchanged.length}`);
      for (const dest of result.copied) {
        console.log(`  ${options.dryRun ? 'would copy' : 'copied'}: ${dest}`);
      }
      for (const dest of result.unchanged) {
        console.log(`  unchanged: ${dest}`);
      }
    }
    return 0;
  } catch (error) {
    console.error(`[core] ${error?.message ?? error}`);
    return 1;
  }
}

/** True only when this module is the process entry script (CLI mode). */
export const isDirectRun = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    const fromArgv = realpathSync(path.resolve(entry));
    const fromModule = realpathSync(fileURLToPath(import.meta.url));
    return process.platform === 'win32'
      ? fromArgv.toLowerCase() === fromModule.toLowerCase()
      : fromArgv === fromModule;
  } catch {
    return false;
  }
})();

if (isDirectRun) {
  process.exitCode = runCli();
}
