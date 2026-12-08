/**
 * T29：结构化门禁汇总器回归（Chunk P0-B）。
 *
 * 为什么单独立一个文件：这四条都是「静默失效型」属性——出了问题只会在
 * 主控侧表现为「门禁说失败了，但不知道为什么」：
 *   ① 进程压根没起来（ENOENT / EACCES / 跨盘符拒绝）却被报成「运行出错」；
 *   ② 超时被强杀（exitCode === null、stderr 为空）却被报成模糊错误；
 *   ③ 断言失败只打在 stdout（`node --test` 与 `doctor.mjs` 都是如此），
 *      只看 stderr 就永远抽不到首个失败；
 *   ④ 单行 100KB 的超长输出原样进摘要，一次性打穿主控上下文。
 *
 * 纪律：本文件只注入 **假 runner**，不 import `child_process`，
 * 因此可以直接 `node --test --test-isolation=none tests/t29-gate-summary.test.mjs`。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_BYTE_BUDGET,
  EXIT_CATEGORY,
  buildCandidateSnapshot,
  classifyStage,
  extractFirstFailure,
  runGateStages,
  truncateOutput,
} from '../scripts/lib/gate-summary.mjs';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const TMP_ROOT = mkdtempSync(join(REPO, '.t29-'));
const REPLACEMENT_CHAR = String.fromCharCode(0xfffd);

after(() => {
  rmSync(TMP_ROOT, { recursive: true, force: true });
});

/** 拿到一份已经校准过的候选快照，避免单测依赖真实 git 状态。 */
const SNAPSHOT = buildCandidateSnapshot({
  gitHead: 'de0f4c7',
  dirtyFiles: [' M scripts/lib/gate-summary.mjs', '?? tests/t29-gate-summary.test.mjs'],
});

function bytes(text) {
  return Buffer.byteLength(String(text), 'utf8');
}

/** 跑单阶段，返回 `{ result, stage }`；runner 永远返回同一份假 outcome。 */
async function runOne(outcome, { name = 'unit-tests', logDir = TMP_ROOT, snapshot = SNAPSHOT, stopOnFailure = true } = {}) {
  const result = await runGateStages({
    stages: [{ name, cmd: 'node', args: ['--test'] }],
    cwd: REPO,
    logDir,
    snapshot,
    stopOnFailure,
    runner: async () => outcome,
  });
  return { result, stage: result.stages[0] };
}

// ------------------------------------------------ 1. 未启动：not_started

test('t29-1 未启动分类：ENOENT / EACCES / 跨盘符拒绝都落 not_started', async () => {
  const enoent = await runOne({
    started: false,
    error: Object.assign(new Error('spawn node ENOENT'), { code: 'ENOENT' }),
    exitCode: null,
    signal: null,
    stdout: '',
    stderr: '',
  });
  assert.equal(enoent.stage.exitCategory, EXIT_CATEGORY.NOT_STARTED);
  assert.equal(enoent.stage.exitCode, null);
  assert.equal(enoent.result.overallPassed, false);
  assert.ok(
    String(enoent.stage.firstFailure.assertion).includes('ENOENT'),
    '未启动时首个失败应带上错误码，便于一眼定位',
  );

  const denied = await runOne({
    started: false,
    error: Object.assign(new Error('spawn EACCES'), { code: 'EACCES' }),
    exitCode: null,
    signal: null,
    stdout: '',
    stderr: '',
  });
  assert.equal(denied.stage.exitCategory, EXIT_CATEGORY.NOT_STARTED);

  // Windows 跨盘符 / UNC 被系统拒绝时，Node 只给一句 UNKNOWN，不能当成「跑起来后崩了」。
  const crossDrive = await runOne({
    started: false,
    error: Object.assign(new Error('拒绝跨盘符执行：D:\\tools\\node.exe'), { code: 'UNKNOWN' }),
    exitCode: null,
    signal: null,
    stdout: '',
    stderr: '',
  });
  assert.equal(crossDrive.stage.exitCategory, EXIT_CATEGORY.NOT_STARTED);
  assert.equal(crossDrive.stage.exitCode, null);
});

// ------------------------------------------------ 2. 无输出超时：timeout

test('t29-2 无输出超时分类：exitCode === null 且 stderr 为空必须落 timeout', async () => {
  const killed = await runOne({
    started: true,
    timedOut: true,
    exitCode: null,
    signal: 'SIGTERM',
    stdout: '',
    stderr: '',
  });
  assert.equal(killed.stage.exitCategory, EXIT_CATEGORY.TIMEOUT);
  assert.equal(killed.stage.exitCode, null);
  assert.equal(killed.stage.signal, 'SIGTERM');
  assert.equal(killed.stage.firstFailure.assertion, null, '无输出超时不应编造首个失败');
  assert.equal(killed.stage.firstFailure.sourceAnchor, null);

  // 即便 runner 没给 timedOut，只凭 exitCode === null + 空 stderr 也要能判出超时。
  const derived = await runOne({
    started: true,
    exitCode: null,
    signal: 'SIGKILL',
    stdout: '',
    stderr: '',
  });
  assert.equal(derived.stage.exitCategory, EXIT_CATEGORY.TIMEOUT);

  // 负例：有 stderr 的 null 退出码不能被误判成超时。
  const crashed = await runOne({
    started: true,
    exitCode: null,
    signal: null,
    stdout: '',
    stderr: 'FATAL ERROR: Reached heap limit',
  });
  assert.equal(crashed.stage.exitCategory, EXIT_CATEGORY.RUNTIME_ERROR);
});

// ------------------------------------ 3. stdout-only 失败：firstFailure 可捕获

test('t29-3 stdout-only 断言失败：首个失败与代码锚点都能从 stdout 抽出', async () => {
  const tap = [
    'TAP version 13',
    'ok 1 - t4 1-a: 正常路径',
    'not ok 7 - t4 6-b: readSecret should receive 403',
    '  ---',
    '  error: |',
    '    Expected values to be strictly equal',
    "  location: 'tests/t4-bridge-server-security.test.mjs:782:12'",
    '  ...',
  ].join('\n');

  const failed = await runOne({
    started: true,
    exitCode: 1,
    signal: null,
    stdout: tap,
    stderr: '',
  });

  assert.equal(failed.stage.exitCategory, EXIT_CATEGORY.ASSERTION_FAILED);
  assert.equal(failed.stage.exitCode, 1);
  assert.equal(failed.stage.firstFailure.assertion, 't4 6-b: readSecret should receive 403');
  assert.equal(failed.stage.firstFailure.sourceAnchor, 'tests/t4-bridge-server-security.test.mjs:782');
  assert.equal(failed.stage.firstFailure.stream, 'stdout', '必须明确首个失败来自 stdout');
  assert.equal(failed.stage.truncated.stderrBytes, 0);

  // spec 报告器风格（`✖ 名称 (2.3ms)`）也要能被识别并去掉耗时。
  const spec = await runOne({
    started: true,
    exitCode: 1,
    signal: null,
    stdout: ['▶ 门禁', '  ✖ readSecret 应返回 403 (2.3ms)', '    at Object.<anonymous> (tests/t4-bridge-server-security.test.mjs:782:12)'].join('\n'),
    stderr: '',
  });
  assert.equal(spec.stage.exitCategory, EXIT_CATEGORY.ASSERTION_FAILED);
  assert.equal(spec.stage.firstFailure.assertion, 'readSecret 应返回 403');
  assert.equal(spec.stage.firstFailure.sourceAnchor, 'tests/t4-bridge-server-security.test.mjs:782');

  // doctor.mjs 的失败只打在 stdout：不属断言，但首个失败仍必须抽出来。
  const doctor = await runOne({
    name: 'doctor',
    stopOnFailure: false,
    started: true,
    exitCode: 1,
    signal: null,
    stdout: ['[doctor] DSH ⇄ AGY bridge 自检', '  ✓ [Env] 环境正常', '  ✗ [Bridge] bridge 未响应（connection refused）', '汇总: 3 通过 / 0 警告 / 1 失败'].join('\n'),
    stderr: '',
  });
  assert.equal(doctor.stage.exitCategory, EXIT_CATEGORY.RUNTIME_ERROR);
  assert.ok(
    String(doctor.stage.firstFailure.assertion).includes('[Bridge]'),
    'doctor 的 stdout 失败行必须被 firstFailure 捕获',
  );
  assert.equal(doctor.stage.firstFailure.stream, 'stdout');
});

// ------------------------------ 4. 单行 100KB：字节预算 + 全量日志可读

test('t29-4 单行 100KB 截断：摘要总字节受控、stdout/stderr 独立预算、全量日志可读', async () => {
  const payload = 'x'.repeat(100_000);
  const { result, stage } = await runOne({
    started: true,
    exitCode: 1,
    signal: null,
    stdout: payload,
    stderr: 'stderr-keep',
  });

  assert.equal(stage.truncated.stdoutBytes, 100_000, 'truncated 要报告原始字节数');
  assert.equal(stage.truncated.stdoutTruncated, true);
  assert.ok(bytes(stage.stdoutHead) <= DEFAULT_BYTE_BUDGET, `stdoutHead 必须 <= ${DEFAULT_BYTE_BUDGET}B`);
  assert.ok(bytes(stage.stdoutTail) <= DEFAULT_BYTE_BUDGET, `stdoutTail 必须 <= ${DEFAULT_BYTE_BUDGET}B`);
  assert.equal(stage.stdoutHead, 'x'.repeat(DEFAULT_BYTE_BUDGET));
  assert.equal(stage.stdoutTail, 'x'.repeat(DEFAULT_BYTE_BUDGET));

  // stdout / stderr 是两个独立预算：小 stderr 不该被大 stdout 挤掉。
  assert.equal(stage.truncated.stderrBytes, 11);
  assert.equal(stage.truncated.stderrTruncated, false);
  assert.equal(stage.stderrHead, 'stderr-keep');
  assert.equal(stage.stderrTail, 'stderr-keep');

  // 关键断言：100KB 输入，整份摘要必须稳定受控（否则上下文仍会被打穿）。
  const summaryBytes = bytes(JSON.stringify(result));
  assert.ok(summaryBytes < 9_000, `门禁摘要必须受控，实际 ${summaryBytes}B`);

  // 全量日志必须落盘且可读（摘要里的 fullLogPath 不是死链）。
  assert.ok(stage.fullLogPath, 'fullLogPath 必须存在');
  assert.ok(existsSync(stage.fullLogPath), `全量日志应可读：${stage.fullLogPath}`);
  const log = readFileSync(stage.fullLogPath, 'utf8');
  assert.ok(log.includes(payload), '全量日志必须包含未截断的原始输出');
  assert.ok(bytes(log) > 100_000, `全量日志应远大于摘要，实际 ${bytes(log)}B`);
  assert.ok(log.includes('# exitCategory: runtime_error'));
});

// ----------------------------- 5. 多字节边界：不切出替换字符

test('t29-5 多字节 UTF-8 按字节截断不产生替换字符', async () => {
  const cjk = '中文门禁'.repeat(20_000); // 3 字节/字，共约 240KB
  const { stage } = await runOne({
    started: true,
    exitCode: 0,
    signal: null,
    stdout: cjk,
    stderr: '',
  });

  assert.ok(bytes(stage.stdoutHead) <= DEFAULT_BYTE_BUDGET);
  assert.ok(bytes(stage.stdoutTail) <= DEFAULT_BYTE_BUDGET);
  assert.equal(stage.stdoutHead.includes(REPLACEMENT_CHAR), false, 'head 末尾不得切出半个字符');
  assert.equal(stage.stdoutTail.includes(REPLACEMENT_CHAR), false, 'tail 开头不得切出半个字符');
  assert.ok(stage.stdoutHead.startsWith('中文'));
  assert.equal(stage.exitCategory, EXIT_CATEGORY.PASSED);
});

// ------------------------------------ 6. 整体结论：passed / fail-fast

test('t29-6 整体结论：全绿才 overallPassed，失败即停且保留已跑阶段', async () => {
  const pass = { started: true, exitCode: 0, signal: null, stdout: 'ok', stderr: '' };
  const fail = { started: true, exitCode: 2, signal: null, stdout: '', stderr: 'boom: 风控扫描不通过' };

  const plan = (outcomes) => {
    let index = 0;
    return async () => outcomes[Math.min(index++, outcomes.length - 1)];
  };
  const stages = ['unit-tests', 'risk-scan', 'sync-plugin'].map((name) => ({ name, cmd: 'node', args: [] }));

  const green = await runGateStages({
    stages,
    cwd: REPO,
    logDir: TMP_ROOT,
    snapshot: SNAPSHOT,
    runner: plan([pass, pass, pass]),
  });
  assert.equal(green.overallPassed, true);
  assert.equal(green.stages.length, 3);
  assert.deepEqual(
    green.stages.map((stage) => stage.exitCategory),
    [EXIT_CATEGORY.PASSED, EXIT_CATEGORY.PASSED, EXIT_CATEGORY.PASSED],
  );
  assert.equal(green.candidateSnapshot.snapshotId, SNAPSHOT.snapshotId);

  // 默认 fail-fast：第二步失败，第三步不该再执行。
  const stopped = await runGateStages({
    stages,
    cwd: REPO,
    logDir: TMP_ROOT,
    snapshot: SNAPSHOT,
    runner: plan([pass, fail, pass]),
  });
  assert.equal(stopped.overallPassed, false);
  assert.equal(stopped.stages.length, 2, 'fail-fast 后不应再有第三阶段记录');
  assert.equal(stopped.stages[1].exitCategory, EXIT_CATEGORY.RUNTIME_ERROR);
  assert.equal(stopped.stages[1].exitCode, 2);

  // 关掉 fail-fast 时必须把后续阶段也跑完。
  const thorough = await runGateStages({
    stages,
    cwd: REPO,
    logDir: TMP_ROOT,
    snapshot: SNAPSHOT,
    stopOnFailure: false,
    runner: plan([pass, fail, pass]),
  });
  assert.equal(thorough.stages.length, 3);
  assert.equal(thorough.overallPassed, false);
});

// ------------------------------------ 7. 候选快照：同一候选才能互相印证

test('t29-7 candidateSnapshot：gitHead + dirtyFiles + dirtyHash 绑定且支持钉住 id', () => {
  const base = buildCandidateSnapshot({ gitHead: 'de0f4c7', dirtyFiles: [' M a.mjs', '?? b.mjs'] });
  assert.equal(base.gitHead, 'de0f4c7');
  assert.equal(base.dirtyFiles, 2);
  assert.match(base.dirtyHash, /^[0-9a-f]{12}$/);
  assert.ok(String(base.snapshotId).includes(base.dirtyHash));

  // 同样的 dirty 集必须得到同样的 hash（顺序无关）。
  const reordered = buildCandidateSnapshot({ gitHead: 'de0f4c7', dirtyFiles: ['?? b.mjs', ' M a.mjs'] });
  assert.equal(reordered.dirtyHash, base.dirtyHash);
  assert.equal(reordered.dirtyFiles, base.dirtyFiles);

  // dirty 集一变，hash 必须变——否则快照绑定就是摆设。
  const drifted = buildCandidateSnapshot({ gitHead: 'de0f4c7', dirtyFiles: [' M a.mjs'] });
  assert.notEqual(drifted.dirtyHash, base.dirtyHash);
  assert.equal(drifted.dirtyFiles, 1);

  // 也接受直接给数量（例如只有统计信息的调用方）。
  const counted = buildCandidateSnapshot({ gitHead: 'de0f4c7', dirtyFiles: 3 });
  assert.equal(counted.dirtyFiles, 3);

  // `--snapshot-id` 显式钉住的 id 必须原样保留。
  const pinned = buildCandidateSnapshot({ gitHead: 'de0f4c7', dirtyFiles: [], snapshotId: 'snap_wave1' });
  assert.equal(pinned.snapshotId, 'snap_wave1');
});

// ------------------------------------ 8. 纯函数边界：截断 / 分类 / 抽取

test('t29-8 truncateOutput / classifyStage / extractFirstFailure 边界', () => {
  const same = truncateOutput('abc', 4);
  assert.deepEqual(same, { head: 'abc', tail: 'abc', bytes: 3, truncated: false });

  const cut = truncateOutput('abcdefghij', 4);
  assert.equal(cut.head, 'abcd');
  assert.equal(cut.tail, 'ghij');
  assert.equal(cut.bytes, 10);
  assert.equal(cut.truncated, true);

  const empty = truncateOutput('', 4);
  assert.equal(empty.bytes, 0);
  assert.equal(empty.truncated, false);

  // 退出码 0 一律 passed，不受输出内容影响。
  assert.equal(classifyStage({ started: true, exitCode: 0, stdout: 'not ok 1 - 假的失败', stderr: '' }), EXIT_CATEGORY.PASSED);
  assert.equal(classifyStage({ started: false, exitCode: 0 }), EXIT_CATEGORY.NOT_STARTED);
  assert.equal(classifyStage({ started: true, exitCode: 3, stdout: '', stderr: 'x' }), EXIT_CATEGORY.RUNTIME_ERROR);

  // 双流都空时必须老实返回 null，不编造首个失败。
  assert.deepEqual(extractFirstFailure({ stdout: '', stderr: '', cwd: REPO }), {
    assertion: null,
    sourceAnchor: null,
    stream: null,
  });

  // stderr 里的失败同样要能被抽到（stdout 干净时不能空手而归）。
  const fromStderr = extractFirstFailure({
    stdout: '',
    stderr: 'Error: 插件挂载失败\n    at main (scripts/doctor.mjs:120:9)',
    cwd: REPO,
  });
  assert.equal(fromStderr.stream, 'stderr');
  assert.ok(String(fromStderr.assertion).includes('插件挂载失败'));
  assert.equal(fromStderr.sourceAnchor, 'scripts/doctor.mjs:120');
});
