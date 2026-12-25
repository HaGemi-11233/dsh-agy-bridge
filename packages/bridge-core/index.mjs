/**
 * @dsh-bridge/core — shared, dependency-free core skeleton for the DSH-AGY bridge.
 *
 * The DSH host plugin (`dsh-plugin/`) and the AGY thin client (`agy-plugin/`) share
 * the same pure Node 20+ core modules. This package is the single import surface:
 * it exposes each core module as a namespace plus named re-exports, and declares the
 * files that must stay byte-identical between the host and the thin client.
 */

/** Version of the shared core surface (keep in sync with package.json). */
export const CORE_VERSION = '0.1.0';

/** Canonical list of shared core module names. */
export const CORE_MODULES = Object.freeze([
  'capability-manifest',
  'protocol',
  'sparse-response',
  'workspace-lease',
  'verify-fsm',
  'worktree-gate',
  'verifiable-handoff',
]);

/**
 * Files mirrored byte-for-byte from the DSH host plugin to the AGY thin client.
 *
 * Latest dual-repo layout: the only byte-identical host → AGY copy is the
 * capability manifest. The fast-shell modules (`external-agy-fast.mjs`,
 * `fast-mcp-entry.mjs`, `fast-session-start.mjs`, `vendor/agy-fast/*`) and
 * `economy-core.mjs` are AGY-only files, so they are not host mirrors.
 *
 * NOTE: `dsh-plugin/lib/sparse-response.mjs` and
 * `agy-plugin/bin/lib/sparse-response.mjs` currently differ in comments/content
 * (the AGY copy is the pre-unification wording). Add sparse-response.mjs here only
 * after the three-end unification lands; otherwise `core:check` would report drift.
 */
export const AGY_MIRROR_FILES = Object.freeze([
  Object.freeze({
    src: 'dsh-plugin/lib/capability-manifest.mjs',
    dest: 'agy-plugin/bin/lib/capability-manifest.mjs',
  }),
]);

/** Namespace exports for all shared core modules. */
export * as capabilityManifest from '../../dsh-plugin/lib/capability-manifest.mjs';
export * as protocol from '../../dsh-plugin/lib/protocol.mjs';
export * as sparseResponse from '../../dsh-plugin/lib/sparse-response.mjs';
export * as workspaceLease from '../../dsh-plugin/lib/workspace-lease.mjs';
export * as verifyFsm from '../../dsh-plugin/lib/verify-fsm.mjs';
export * as worktreeGate from '../../dsh-plugin/lib/worktree-gate.mjs';
export * as verifiableHandoff from '../../dsh-plugin/lib/verifiable-handoff.mjs';

/**
 * Named re-exports so package subpath aliases (`./capability-manifest`, ...) expose
 * the underlying module functions when resolved through the package exports map.
 * (Node requires package `exports` targets to stay inside the package, so the
 * subpaths alias this entry module rather than pointing at `../../dsh-plugin/...`.)
 */
export * from '../../dsh-plugin/lib/capability-manifest.mjs';
export * from '../../dsh-plugin/lib/protocol.mjs';
export * from '../../dsh-plugin/lib/sparse-response.mjs';
export * from '../../dsh-plugin/lib/workspace-lease.mjs';
export * from '../../dsh-plugin/lib/verify-fsm.mjs';
export * from '../../dsh-plugin/lib/worktree-gate.mjs';
export * from '../../dsh-plugin/lib/verifiable-handoff.mjs';
