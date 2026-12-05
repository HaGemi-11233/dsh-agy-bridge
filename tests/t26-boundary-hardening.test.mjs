/**
 * T26：边界护栏回归（计费环境变量剥离 + Windows UNC / 跨盘符 fail-closed）。
 *
 * 为什么单独立一个文件：这两条都是「静默失效型」安全属性——
 *   ① 一旦 `agy` 收到 GEMINI_API_KEY/GOOGLE_API_KEY，就会绕过订阅额度改走按量计费，
 *      界面上不会有任何提示，只有账单会变；
 *   ② 一旦 UNC 或跨盘符路径被归一化“吃掉”，本地边界检查会把异地文件当成同目录文件。
 * 二者都必须在 `npm test` 里被硬断言钉住，而不是靠 code review 记得。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  AGY_BILLING_ENV_KEYS,
  DEFAULT_AGY_OUTPUT_DIR,
  evaluateAcpPermission,
  isCrossDrivePath,
  isUncPath,
  sanitizeAgySpawnEnv,
  windowsDriveLetter,
} from '../dsh-plugin/lib/permission-policy.mjs';
import * as cliSessions from '../agy-plugin/bin/lib/cli-sessions.mjs';
import { validateExecInput } from '../dsh-plugin/lib/exec-delegate.mjs';
import { CHUNK_PLAN_CODES, planChunks } from '../dsh-plugin/lib/chunk-planner.mjs';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const WIN = process.platform === 'win32';

const UNC_FILE = String.raw`\\server\share\payload.ps1`;
const UNC_DIR = String.raw`\\server\share\workdir`;
const UNC_EXTENDED = String.raw`\\?\UNC\server\share\payload.ps1`;
const UNC_FORWARD = '//server/share/payload.ps1';
const UNC_FORWARD_EXTENDED = '//?/UNC/server/share/payload.ps1';

function readText(rel) {
  return readFileSync(join(REPO, rel), 'utf8');
}

// ------------------------------------------------------- 1. 计费环境变量剥离

test('t26-1 sanitizeAgySpawnEnv: 大小写混合的计费变量全部剥离', () => {
  const env = {
    PATH: '/usr/bin',
    GEMINI_API_KEY: 'a',
    Gemini_Api_Key: 'b',
    gemini_api_key: 'c',
    GOOGLE_API_KEY: 'd',
    google_api_key: 'e',
    AGY_ADC_AUTH: 'f',
    agy_adc_auth: 'g',
    DSH_AGY_LOCAL_KEY: 'h',
    dsh_agy_local_key: 'i',
  };
  const clean = sanitizeAgySpawnEnv(env);
  assert.deepEqual(Object.keys(clean), ['PATH'], '剩余键必须只有非计费变量');
  assert.equal(clean.GEMINI_API_KEY, undefined);
  assert.equal(clean.Gemini_Api_Key, undefined);
  assert.equal(clean.dsh_agy_local_key, undefined);
  assert.deepEqual(AGY_BILLING_ENV_KEYS, [
    'GEMINI_API_KEY',
    'GOOGLE_API_KEY',
    'AGY_ADC_AUTH',
    'DSH_AGY_LOCAL_KEY',
  ]);
});

test('t26-2 sanitizeAgySpawnEnv: 保留正常变量、不改原对象、对异常入参不抛', () => {
  const env = { PATH: '/bin', NODE_ENV: 'test', MOCK_ACP_MODE: 'normal', AGY_BIN: 'agy', gemini_api_key: 'x' };
  const clean = sanitizeAgySpawnEnv(env);
  assert.equal(clean.PATH, '/bin');
  assert.equal(clean.NODE_ENV, 'test');
  assert.equal(clean.MOCK_ACP_MODE, 'normal', '测试注入变量必须保留，否则 ACP 单测全挂');
  assert.equal(clean.AGY_BIN, 'agy');
  assert.equal('gemini_api_key' in env, true, '不得原地删除调用方对象上的键');
  assert.deepEqual(sanitizeAgySpawnEnv(null), {});
  assert.deepEqual(sanitizeAgySpawnEnv(undefined), sanitizeAgySpawnEnv(process.env));
});

test('t26-3 agy-plugin 与 dsh-plugin 的剥离集合一致（独立部署副本不得漂移）', () => {
  assert.deepEqual([...cliSessions.AGY_BILLING_ENV_KEYS], [...AGY_BILLING_ENV_KEYS]);
  const sample = { PATH: 'p', GEMINI_API_KEY: '1', Api_Key_Google: 'keep' };
  assert.deepEqual(cliSessions.sanitizeAgySpawnEnv(sample), sanitizeAgySpawnEnv(sample));
});

test('t26-4 所有拉起 agy 的位置都必须走 sanitizeAgySpawnEnv（静态扫描）', () => {
  const sources = [
    'dsh-plugin/lib/acp-driver.mjs',
    'dsh-plugin/lib/cli-driver.mjs',
    'dsh-plugin/lib/model-router.mjs',
    'dsh-plugin/lib/usage-probe.mjs',
    'agy-plugin/bin/lib/cli-sessions.mjs',
    'scripts/probe-acp.mjs',
  ];
  const rawPassthrough = /env:\s*\{\s*\.\.\.process\.env/;
  for (const rel of sources) {
    const text = readText(rel);
    assert.ok(text.includes('sanitizeAgySpawnEnv('), `${rel} 必须使用 sanitizeAgySpawnEnv`);
    assert.equal(rawPassthrough.test(text), false, `${rel} 不得再把 process.env 原样透传给 agy`);
  }
});

// ------------------------------------------------------- 2. UNC / 跨盘符判定

test('t26-5 isUncPath: 反斜杠/正斜杠/扩展 UNC 全命中，本地路径不误伤', () => {
  for (const sample of [UNC_FILE, UNC_DIR, UNC_EXTENDED, UNC_FORWARD, UNC_FORWARD_EXTENDED]) {
    assert.equal(isUncPath(sample), true, `必须识别为 UNC: ${sample}`);
  }
  for (const sample of [
    String.raw`C:\repo\src\a.js`,
    'C:/repo/src/a.js',
    '/usr/local/bin',
    String.raw`\\?\C:\repo\src\a.js`,
    'docs/a.md',
    '',
    null,
  ]) {
    assert.equal(isUncPath(sample), false, `不得误判为 UNC: ${String(sample)}`);
  }
});

test('t26-6 盘符比较：同盘不算跨盘、异盘算跨盘、无盘符交给前缀比较', () => {
  assert.equal(windowsDriveLetter(String.raw`c:\repo\a.js`), 'C');
  assert.equal(windowsDriveLetter('/usr/local'), '');
  assert.equal(windowsDriveLetter('docs/a.md'), '');
  assert.equal(isCrossDrivePath(String.raw`E:\repo\a.js`, String.raw`e:\repo`), false);
  assert.equal(isCrossDrivePath(String.raw`C:\repo\a.js`, String.raw`E:\repo`), true);
  assert.equal(isCrossDrivePath('docs/a.md', String.raw`E:\repo`), false);
  assert.equal(isCrossDrivePath(UNC_FILE, String.raw`E:\repo`), false, 'UNC 由 isUncPath 单独拦截');
});

test('t26-7 权限裁决：UNC 目标在任何档位都 deny（读/写/命令一视同仁）', () => {
  const base = { home: WIN ? 'C:\\Users\\t26' : '/home/t26', cwd: WIN ? 'E:\\repo' : '/repo', outputDir: DEFAULT_AGY_OUTPUT_DIR };
  for (const profile of ['collab', 'full', 'workspace', 'bridge-only']) {
    for (const toolName of ['read_file', 'write_file', 'run_command']) {
      const verdict = evaluateAcpPermission({ ...base, toolName, targetPaths: [UNC_FILE], permissionProfile: profile });
      assert.equal(verdict.decision, 'deny', `${profile}/${toolName} 的 UNC 目标必须 deny`);
      assert.match(verdict.reason, /UNC 路径 fail-closed/);
    }
  }
});

test('t26-8 工作区边界：跨盘符写入不得被判成「在范围内」（Windows 专项）', (t) => {
  if (!WIN) {
    t.diagnostic('非 Windows：resolve() 会把 Windows 盘符路径当相对路径，跳过裁决断言（纯函数已在上一条覆盖）');
    return;
  }
  const base = { home: 'C:\\Users\\t26', cwd: 'E:\\repo', outputDir: DEFAULT_AGY_OUTPUT_DIR };
  // 同一相对形态、不同盘符：归一化会剥掉盘符，必须靠盘符前置比较挡住。
  const crossDriveWrite = evaluateAcpPermission({
    ...base,
    toolName: 'write_file',
    targetPaths: ['C:\\repo\\src\\a.js'],
    permissionProfile: 'workspace',
  });
  assert.equal(crossDriveWrite.decision, 'ask', '跨盘符写入必须转人工，不得静默 allow');

  const sameDriveWrite = evaluateAcpPermission({
    ...base,
    toolName: 'write_file',
    targetPaths: ['E:\\repo\\src\\a.js'],
    permissionProfile: 'workspace',
  });
  assert.equal(sameDriveWrite.decision, 'allow', '同盘同目录写入仍应放行');
});

// ------------------------------------------------------- 3. 执行委派 fail-closed

test('t26-9 validateExecInput: UNC 工作目录/脚本路径直接 EXEC_DENIED', () => {
  for (const input of [{ file: UNC_FILE }, { command: 'echo hi', cwd: UNC_DIR }, { file: UNC_EXTENDED }]) {
    const checked = validateExecInput(input);
    assert.equal(checked.ok, false);
    assert.equal(checked.code, 'EXEC_DENIED');
    assert.match(checked.error, /UNC 路径 fail-closed/);
  }
  // 反向：普通命令不受影响。
  assert.equal(validateExecInput({ command: 'echo hi' }).ok, true);
});

test('t26-10 validateExecInput: 脚本与工作目录跨盘符 fail-closed（Windows 专项）', (t) => {
  if (!WIN) {
    t.diagnostic('非 Windows：盘符在 POSIX 上不成立，跳过（纯函数 isCrossDrivePath 已覆盖）');
    return;
  }
  const checked = validateExecInput({ file: 'C:\\scripts\\task.mjs', cwd: 'E:\\repo' });
  assert.equal(checked.ok, false);
  assert.equal(checked.code, 'EXEC_DENIED');
  assert.match(checked.error, /跨盘符 fail-closed/);
});

// ------------------------------------------------------- 4. 分块契约 fail-closed

test('t26-11 planChunks: UNC 与跨盘符 ownedFiles 都是硬错误', () => {
  const uncContract = {
    chunks: [{ chunkId: 'a', ownedFiles: [UNC_FILE], verifyCmd: 'node --test a' }],
  };
  const uncPlan = planChunks(uncContract);
  assert.equal(uncPlan.ok, false);
  assert.ok(
    uncPlan.errors.some((e) => e.code === CHUNK_PLAN_CODES.UNC_OWNED_FILE),
    'UNC ownedFiles 必须报 UNC_OWNED_FILE',
  );

  const crossContract = {
    chunks: [{ chunkId: 'b', ownedFiles: ['C:\\repo\\a.mjs', 'E:\\repo\\b.mjs'], verifyCmd: 'node --test b' }],
  };
  const crossPlan = planChunks(crossContract);
  assert.equal(crossPlan.ok, false);
  assert.ok(
    crossPlan.errors.some((e) => e.code === CHUNK_PLAN_CODES.CROSS_DRIVE_OWNED_FILES),
    '跨盘符 ownedFiles 必须报 CROSS_DRIVE_OWNED_FILES',
  );

  const normal = planChunks({
    chunks: [
      { chunkId: 'c', ownedFiles: ['dsh-plugin/lib/a.mjs'], verifyCmd: 'node --test c' },
      { chunkId: 'd', ownedFiles: ['dsh-plugin/lib/b.mjs'], verifyCmd: 'node --test d' },
    ],
  });
  assert.equal(normal.ok, true, '普通相对路径契约必须仍然通过');
});
