import test from 'node:test';
import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import { join } from 'node:path';

import {
  buildCliPermissionArgs,
  toAgyPermissionPath,
} from '../dsh-plugin/lib/agy-driver.mjs';
import { CLI_MODEL_OPTIONS } from '../agy-plugin/bin/lib/cli-sessions.mjs';

function parseSettings(args) {
  assert.equal(args[0], '--settings', 'first arg must be --settings');
  assert.equal(typeof args[1], 'string');
  return JSON.parse(args[1]);
}

const BRIDGE_CONFIG_DENY = `read_file(${toAgyPermissionPath(
  join(homedir(), '.dsh', 'dsh-agy-bridge.json'),
)})`;

const WIN = process.platform === 'win32';
const SAMPLE_CWD = WIN ? 'D:/workspace/demo/x' : '/workspace/demo/x';
const SAMPLE_ADD_DIR = WIN ? 'E:/other' : '/other';

test('collab: 跨区只读 + 受控写入，且不含 write_file(*) / unsandboxed(*)', () => {
  const settings = parseSettings(
    buildCliPermissionArgs([], true, 'collab', {
      cwd: SAMPLE_CWD,
      addDirs: [SAMPLE_ADD_DIR],
    }),
  );

  assert.equal(settings.toolPermission, 'always-proceed');
  assert.equal(settings.allowNonWorkspaceAccess, true);
  assert.equal(settings.artifactReviewPolicy, 'always-proceed');

  const allow = settings.permissions.allow;
  assert.ok(allow.includes('read_file(*)'), 'collab must allow read_file(*)');
  assert.ok(allow.includes('command(*)'));
  assert.ok(allow.includes('read_url(*)'));
  assert.ok(allow.includes('mcp(dsh-agy-bridge_dsh/*)'), 'new bridge prefix must be allowed');
  assert.ok(allow.includes('mcp(dsh-bridge_dsh/*)'), 'legacy bridge prefix must stay allowed during migration');
  assert.ok(allow.includes('mcp(dsh-agy-bridge_fast/*)'), 'fast bridge prefix must be allowed');
  assert.ok(allow.includes('mcp(dsh-bridge_fast/*)'), 'legacy fast bridge prefix must stay allowed during migration');
  assert.ok(allow.includes('mcp(agy-fast_fast/*)'));
  assert.ok(allow.includes('write_file(/workspace/demo/x)'), 'cwd must be a scoped write target');
  assert.ok(allow.includes('write_file(/other)'), 'addDirs must be scoped write targets');
  assert.ok(
    allow.some((rule) => rule.startsWith('write_file(/')),
    'scoped write rules must strip the drive letter',
  );
  assert.ok(!allow.includes('write_file(*)'), 'collab must NOT allow write_file(*)');
  assert.ok(!allow.includes('unsandboxed(*)'), 'collab must NOT allow unsandboxed(*)');

  const deny = settings.permissions.deny;
  assert.ok(deny.includes(BRIDGE_CONFIG_DENY), 'bridge discovery secret must be denied');
  assert.ok(
    deny.includes(`write_file(${toAgyPermissionPath(join(homedir(), '.ssh'))})`),
    '.ssh must be write-denied',
  );
});

test('full: 在 collab 基础上放行 write_file(*)，deny 仍保留', () => {
  const settings = parseSettings(
    buildCliPermissionArgs([], true, 'full', { cwd: SAMPLE_CWD }),
  );

  assert.equal(settings.allowNonWorkspaceAccess, true);
  assert.ok(settings.permissions.allow.includes('write_file(*)'));
  assert.ok(settings.permissions.allow.includes('read_file(*)'));
  assert.ok(settings.permissions.deny.includes(BRIDGE_CONFIG_DENY));
});

test('workspace: allowNonWorkspaceAccess === false，不放行全盘读写', () => {
  const settings = parseSettings(
    buildCliPermissionArgs([], true, 'workspace', { cwd: SAMPLE_CWD }),
  );

  assert.equal(settings.allowNonWorkspaceAccess, false);
  assert.ok(!settings.permissions.allow.includes('read_file(*)'));
  assert.ok(!settings.permissions.allow.includes('write_file(*)'));
  assert.ok(settings.permissions.deny.includes(BRIDGE_CONFIG_DENY));
});

test('CLI_MODEL_OPTIONS: 6 项且 value 顺序正确', () => {
  assert.equal(CLI_MODEL_OPTIONS.length, 6);
  assert.deepEqual(
    CLI_MODEL_OPTIONS.map((o) => o.value),
    ['', 'cheap', 'light', 'daily', 'audit', 'flagship'],
  );
  for (const opt of CLI_MODEL_OPTIONS) {
    assert.equal(typeof opt.label, 'string');
    assert.ok(opt.label.length > 0);
  }
});
