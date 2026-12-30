import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { AcpClient } from '../dsh-plugin/lib/acp-driver.mjs';

import {
  DEFAULT_TIMEOUT_SEC,
  FAMILY_ALIASES,
  MODEL_CATALOG,
  TIER_NAMES,
  TITLE_PREFIX,
  buildAcpRunOptions,
  buildCliPermissionArgs,
  classifyTaskComplexity,
  displayNameToCliModelId,
  mergeAcpCliFallback,
  parseAgyModelsOutput,
  parseAgyStreamJson,
  parseAvailableModelsFromError,
  pickCliFallbackModel,
  prepareWorkspaceAndPrompt,
  resolveDispatchEngine,
  resolveModel,
  resolveModelAndEffort,
  resolvePinnableModel,
  runAgy,
  runViaCli,
  selectModelForTask,
  stripCustomAgentArgs,
} from '../dsh-plugin/lib/agy-driver.mjs';
import * as driver from '../dsh-plugin/lib/agy-driver.mjs';
import { probeAgyUsage } from '../dsh-plugin/lib/usage-probe.mjs';

test('failed dispatch leaves no pending or cached background usage probe', async () => {
  const agyBin = join(tmpdir(), 'missing-agy-' + process.pid, 'offline');
  const result = await runAgy({ engine: 'cli', task: 'offline', agyBin, model: 'gemini-3.8-flash-low' });
  assert.equal(result.ok, false);
  let called = false;
  await probeAgyUsage(agyBin, {
    runner(_bin, _args, _opts, done) {
      called = true;
      queueMicrotask(() => done(null, '', ''));
    },
  });
  assert.equal(called, true, 'a previous probe would reuse its promise or cached result');
});
import {
  PIN_CACHE_LIMIT,
  clearPinnedModels,
  getPinnedModel,
  pinnedModelCount,
  rememberPinnedModel,
} from '../dsh-plugin/lib/model-pins.mjs';

// ---------------------------------------------------------------- 对外接口收敛

test('门面导出：MODEL_CATALOG 只剩 cli，hub/热池 API 全部移除，runAgy 仍在', () => {
  assert.deepEqual(Object.keys(MODEL_CATALOG), ['cli']);
  assert.equal(FAMILY_ALIASES.flash.hubModel, undefined, 'hub 模型别名必须随通道移除');

  // 契约 §3 黑名单：以下绑定不得再出现在 agy-driver 命名空间
  const removed = [
    'HUB_VERIFIED_MODELS',
    'markHubModelUnavailable',
    'isHubModelUnavailable',
    'clearHubUnavailableModels',
    'getHubModelsInfo',
    'listGuiProjects',
    'resolveProjectId',
    'parseTranscript',
    'findHubs',
    'createTranscriptTracker',
    'recoverFullHubTranscriptText',
    'runViaHub',
    'runViaHubOnce',
    'CliSessionPool',
    'defaultCliPool',
    'getWarmCliStats',
    'DEFAULT_WARM_IDLE_SEC',
    'DEFAULT_MAX_WARM_SESSIONS',
  ];
  for (const name of removed) {
    assert.equal(driver[name], undefined, `${name} 不得再导出`);
  }
  assert.equal(driver.CliSessionPool, undefined, 'CliSessionPool 必须是 undefined');

  // 门面本体与契约 §3 白名单仍在
  assert.equal(typeof driver.runAgy, 'function');
  assert.equal(typeof driver.resolveDispatchEngine, 'function');
  assert.equal(typeof driver.runViaCli, 'function');
  assert.equal(typeof driver.closeAllCliSessions, 'function');
  assert.equal(typeof driver.resolveAgyBinary, 'function');
  assert.equal(typeof driver.hasAgyCli, 'function');
  assert.equal(typeof driver.prepareWorkspaceAndPrompt, 'function');
  assert.equal(typeof driver.inspectCliTranscriptError, 'function');
  assert.equal(typeof driver.probeCliModels, 'function');
  assert.equal(DEFAULT_TIMEOUT_SEC, 600);
  assert.equal(TITLE_PREFIX, '[DSH委派] ');
  assert.ok(TIER_NAMES.includes('auto'));
  assert.ok(TIER_NAMES.includes('flagship'));
});

// ---------------------------------------------------------------- 模型路由

test('resolveModel defaults to auto complexity routing and maps CLI tiers', () => {
  const def = resolveModel();
  assert.equal(def.tier, 'auto');
  assert.equal(def.autoComplexity, true);
  assert.equal(def.model, 'gemini-4-hydrogen-medium');

  // Legacy orchestrator alias maps cleanly to auto single-model routing
  assert.equal(resolveModel('orchestrator').tier, 'auto');
  assert.equal(resolveModel('orchestrator').autoComplexity, true);

  assert.equal(resolveModel('cheap', 'cli').model, 'gemini-4-hydrogen-low');
  assert.equal(resolveModel('light', 'cli').model, 'gemini-4-hydrogen-medium');
  assert.equal(resolveModel('daily', 'cli').model, 'gemini-4-neon-medium');
  assert.equal(resolveModel('planner', 'cli').model, 'gemini-4-carbon-medium');
  assert.equal(resolveModel('audit', 'cli').model, 'gemini-4-carbon-medium');
  assert.equal(resolveModel('flagship', 'cli').model, 'gemini-4-neon-high');
  assert.equal(resolveModel('flash', 'cli').model, 'gemini-4-hydrogen-low');

  // hub 通道已移除：engine 参数不再改变目录
  assert.equal(resolveModel('cheap', 'hub').model, 'gemini-4-hydrogen-low');
  assert.equal(resolveModel('light', 'hub').model, 'gemini-4-hydrogen-medium');

  assert.deepEqual(resolveModel('claude-opus-5-5-high'), { model: 'claude-opus-5-5-high', tier: null });
});

test('resolveModelAndEffort merges tier/family with effort and keeps default auto immune to effort=high', () => {
  assert.deepEqual(resolveModelAndEffort('light', 'low'), {
    model: 'gemini-4-hydrogen-low',
    tier: 'light',
    cliEffort: null,
  });
  assert.deepEqual(resolveModelAndEffort('hydrogen', 'xhigh'), {
    model: 'gemini-4-hydrogen-xhigh',
    tier: 'hydrogen',
    cliEffort: null,
  });
  assert.deepEqual(resolveModelAndEffort('carbon', 'xhigh'), {
    model: 'gemini-4-carbon-high',
    tier: 'carbon',
    cliEffort: null,
  });
  const autoRes = resolveModelAndEffort('auto', 'high');
  assert.equal(autoRes.tier, 'auto');
  assert.equal(autoRes.autoComplexity, true);
  assert.equal(autoRes.cliEffort, null);
});

test('classifyTaskComplexity and selectModelForTask pick a fixed single model and honor pinning', () => {
  assert.equal(classifyTaskComplexity({ task: 'ping' }), 'simple');
  assert.equal(classifyTaskComplexity({ task: '把这句话翻译成英文：你好世界' }), 'simple');
  assert.equal(classifyTaskComplexity({ task: '修复 login.mjs 里的空指针 bug 并跑单测' }), 'medium');
  assert.equal(classifyTaskComplexity({ task: '对整个桥接模块做全面架构评审与经济性根因分析' }), 'complex');
  assert.equal(classifyTaskComplexity({ task: '检查一下', mode: 'plan' }), 'complex');
  assert.equal(classifyTaskComplexity({ task: '读一下', files: ['a.js', 'b.js', 'c.js'] }), 'complex');
  assert.equal(classifyTaskComplexity({ task: 'ping', complexity: 'audit' }), 'audit');

  assert.equal(selectModelForTask({ task: 'ping', engine: 'cli' }).model, 'gemini-4-hydrogen-low');
  assert.equal(selectModelForTask({ task: '修复 auth.js 里的报错', engine: 'cli' }).model, 'gemini-4-hydrogen-medium');
  assert.equal(selectModelForTask({ task: '做一次深度架构重构设计方案', engine: 'cli' }).model, 'gemini-4-neon-medium');
  assert.equal(selectModelForTask({ task: 'ping', complexity: 'complex', engine: 'cli' }).model, 'gemini-4-neon-medium');
  assert.equal(selectModelForTask({ task: 'ping', complexity: 'audit', engine: 'cli' }).model, 'gemini-4-carbon-medium');

  // Pinned model stays fixed across follow-up turns even if follow-up text is short
  const pinned = selectModelForTask({
    task: '继续',
    conversationId: 'conv-pin-1',
    pinnedModel: { model: 'gemini-4-neon-medium', tier: 'auto', complexity: 'complex' },
  });
  assert.equal(pinned.model, 'gemini-4-neon-medium');
  assert.equal(pinned.pinned, true);
});

test('selectModelForTask 配额降档：默认不自动降档，显式开启 autoQuotaDowngrade 后 complex→medium', () => {
  const lowQuota = { ok: true, lowestRemainingPct: 5 };
  const preserved = selectModelForTask({
    task: '做一次深度架构重构设计方案',
    engine: 'cli',
    quotaSnapshot: lowQuota,
  });
  assert.equal(preserved.model, MODEL_CATALOG.cli.complex);
  assert.equal(preserved.quotaDowngraded, undefined);

  const downgraded = selectModelForTask({
    task: '做一次深度架构重构设计方案',
    engine: 'cli',
    quotaSnapshot: lowQuota,
    autoQuotaDowngrade: true,
  });
  assert.equal(downgraded.model, MODEL_CATALOG.cli.medium);
  assert.equal(downgraded.quotaDowngraded, true);
  assert.equal(downgraded.quotaDowngradeFrom, MODEL_CATALOG.cli.complex);
  assert.equal(downgraded.complexity, 'complex');

  // 配额充足时不降档
  const healthy = selectModelForTask({
    task: '做一次深度架构重构设计方案',
    engine: 'cli',
    quotaSnapshot: { ok: true, lowestRemainingPct: 90 },
  });
  assert.equal(healthy.model, MODEL_CATALOG.cli.complex);
  assert.equal(healthy.quotaDowngraded, undefined);

  // 探测失败（ok:false）时按无配额处理
  const noSnapshot = selectModelForTask({
    task: '做一次深度架构重构设计方案',
    engine: 'cli',
    quotaSnapshot: { ok: false, lowestRemainingPct: 0.01 },
  });
  assert.equal(noSnapshot.model, MODEL_CATALOG.cli.complex);
  assert.equal(noSnapshot.quotaDowngraded, undefined);

  // 非 complex 任务不受降档影响
  const simple = selectModelForTask({ task: 'ping', quotaSnapshot: lowQuota });
  assert.equal(simple.model, MODEL_CATALOG.cli.simple);
  assert.equal(simple.quotaDowngraded, undefined);
});

test('model-pins: remember/get/clear 与 LRU 上限', () => {
  clearPinnedModels();
  assert.equal(getPinnedModel('c1'), null);
  rememberPinnedModel('c1', { model: 'm1', tier: 'auto', complexity: 'complex' });
  assert.deepEqual(getPinnedModel('c1'), { model: 'm1', tier: 'auto', complexity: 'complex' });
  rememberPinnedModel('', { model: 'x' });
  rememberPinnedModel('c2', { model: '' });
  assert.equal(pinnedModelCount(), 1);

  for (let i = 0; i < PIN_CACHE_LIMIT + 5; i += 1) {
    rememberPinnedModel(`c-${i}`, { model: `m-${i}` });
  }
  assert.equal(pinnedModelCount(), PIN_CACHE_LIMIT);
  clearPinnedModels();
  assert.equal(pinnedModelCount(), 0);
});

test('buildAcpRunOptions: prep.task/addDirs 透传，preserve 时不传 model', () => {
  const opts = {
    task: 'raw task',
    addDirs: ['E:/orig'],
    model: 'gemini-4-neon-medium',
    conversationId: 'conv-1',
  };
  const prep = { task: '[传入文件清单]\nraw task', cwd: 'E:/work', addDirs: ['E:/a', 'E:/b'] };
  const resolved = { model: 'gemini-4-neon-medium', tier: 'auto', complexity: 'complex' };

  const normal = buildAcpRunOptions({ opts, prep, resolved, preserveSessionModel: false });
  assert.equal(normal.task, prep.task);
  assert.equal(normal.cwd, 'E:/work');
  assert.deepEqual(normal.addDirs, ['E:/a', 'E:/b']);
  assert.equal(normal.model, 'gemini-4-neon-medium');
  assert.equal(normal.preserveSessionModel, false);

  const preserved = buildAcpRunOptions({ opts, prep, resolved, preserveSessionModel: true });
  assert.equal(preserved.model, '');
  assert.equal(preserved.preserveSessionModel, true);
});

// ---------------------------------------------------------------- stream-json 解析

test('parseAgyStreamJson parses real 5-line agy v1.5.18 NDJSON stream', () => {
  const sample = [
    JSON.stringify({
      event: 'init',
      conversation_id: '2c1368c1-32ad-4624-95b6-aba8ba6f26af',
      init: { model: 'gemini-3.8-flash-low', cwd: 'D:\\workspace\\demo', tools: ['run_command', 'read_file'] },
    }),
    JSON.stringify({
      event: 'step_update',
      step_update: { conversation_id: '2c1368c1-32ad-4624-95b6-aba8ba6f26af', step_index: 0, state: 'DONE', step_type: 'user_input' },
    }),
    JSON.stringify({
      event: 'step_update',
      step_update: { conversation_id: '2c1368c1-32ad-4624-95b6-aba8ba6f26af', step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: '测' },
    }),
    JSON.stringify({
      event: 'step_update',
      step_update: {
        conversation_id: '2c1368c1-32ad-4624-95b6-aba8ba6f26af',
        step_index: 1,
        state: 'DONE',
        step_type: 'agent_response',
        text_delta: '试\n',
        duration_seconds: 2.9,
        usage: { input_tokens: 11603, output_tokens: 1, thinking_tokens: 0, total_tokens: 11604 },
      },
    }),
    JSON.stringify({
      event: 'result',
      result: {
        conversation_id: '2c1368c1-32ad-4624-95b6-aba8ba6f26af',
        status: 'SUCCESS',
        response: '测试\n',
        duration_seconds: 2.94,
        num_turns: 1,
        usage: { input_tokens: 11603, output_tokens: 1, thinking_tokens: 0, total_tokens: 11604 },
      },
    }),
  ].join('\n');

  const parsed = parseAgyStreamJson(sample);
  assert.equal(parsed.conversationId, '2c1368c1-32ad-4624-95b6-aba8ba6f26af');
  assert.equal(parsed.model, 'gemini-3.8-flash-low');
  assert.equal(parsed.text, '测试\n');
  assert.equal(parsed.usage.total_tokens, 11604);
  assert.equal(parsed.steps.length, 2);
});

// ---------------------------------------------------------------- 权限参数与 --add-dir

test('buildCliPermissionArgs and prepareWorkspaceAndPrompt configure full access and --add-dir', () => {
  const args = buildCliPermissionArgs([], true, 'full');
  assert.equal(args[0], '--settings');
  const parsed = JSON.parse(args[1]);
  assert.equal(parsed.toolPermission, 'always-proceed');
  assert.equal(parsed.allowNonWorkspaceAccess, true);
  assert.ok(parsed.permissions.allow.includes('read_file(*)'));
  assert.ok(parsed.permissions.allow.includes('command(*)'));
  assert.ok(parsed.permissions.allow.includes('write_file(*)'));
  assert.ok(!parsed.permissions.allow.includes('unsandboxed(*)'));

  const tmpBase = mkdtempSync(join(tmpdir(), 'dsh-agy-prep-'));
  const cwdDir = join(tmpBase, 'ws');
  const extDir = join(tmpBase, 'external');
  const extFile = join(extDir, 'doc.md');
  mkdirSync(cwdDir, { recursive: true });
  mkdirSync(extDir, { recursive: true });
  writeFileSync(extFile, 'hi', 'utf8');

  try {
    const prep = prepareWorkspaceAndPrompt({
      task: 'Inspect passed file',
      cwd: cwdDir,
      files: [extFile],
    });
    assert.deepEqual(prep.addDirArgs, ['--add-dir', extDir]);
    assert.match(prep.task, /传入文件清单/);
    assert.match(prep.task, /doc\.md/);
  } finally {
    rmSync(tmpBase, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- CLI 短进程通道

function writeMockCli(dir, name, body, extra = '') {
  const script = join(dir, name);
  writeFileSync(script, `${body}${extra}`, 'utf8');
  return script;
}

test('runViaCli 只走短进程：每次 spawn agy -p --output-format stream-json，无 --input-format、不保留热进程', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-agy-short-'));
  const argvLog = join(tmpDir, 'argv.jsonl');
  const mockScript = writeMockCli(
    tmpDir,
    'mock-short.mjs',
    `
import { appendFileSync } from 'node:fs';

const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify(args) + '\\n');
const convIdx = args.indexOf('--conversation');
const cid = convIdx >= 0 ? args[convIdx + 1] : 'cli-conv-1';
const pIdx = args.indexOf('-p');
const prompt = pIdx >= 0 ? args[pIdx + 1] : '';
console.log(JSON.stringify({ event: 'init', conversation_id: cid, init: { model: 'gemini-4-hydrogen-low', tools: ['read_file'] } }));
console.log(JSON.stringify({ event: 'step_update', step_update: { conversation_id: cid, step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: 'ACK:' + prompt } }));
console.log(JSON.stringify({ event: 'result', result: { conversation_id: cid, status: 'SUCCESS', response: 'ACK:' + prompt, num_turns: 1, usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } } }));
`,
  );

  try {
    const r1 = await runViaCli({
      task: 'oneshot-check',
      model: 'cheap',
      conversationId: 'conv-existing-99',
      agyBin: process.execPath,
      extraArgs: [mockScript],
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.warm, false);
    assert.equal(r1.conversationId, 'conv-existing-99');
    assert.equal(r1.text, 'ACK:oneshot-check');

    // persistent:true 也被忽略：不可能复用进程
    const r2 = await runViaCli({
      task: 'second-call',
      model: 'cheap',
      conversationId: 'conv-existing-99',
      persistent: true,
      agyBin: process.execPath,
      extraArgs: [mockScript],
    });
    assert.equal(r2.ok, true);
    assert.equal(r2.warm, false);
    assert.equal(r2.text, 'ACK:second-call');

    const calls = readFileSync(argvLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(calls.length, 2, '每次调用都必须 spawn 一个新进程（无热池复用）');
    for (const argv of calls) {
      assert.ok(argv.includes('-p'), '必须带 -p 短进程参数');
      assert.ok(argv.includes('--output-format'));
      assert.ok(argv.includes('stream-json'));
      assert.ok(!argv.includes('--input-format'), '不得再使用常驻 stdin 会话');
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runViaCli 空任务直接返回 EMPTY_TASK，closeAllCliSessions 可重复调用', () => {
  return (async () => {
    const res = await runViaCli({ task: '   ' });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'EMPTY_TASK');
    assert.equal(res.engine, 'cli');

    assert.doesNotThrow(() => driver.closeAllCliSessions());
    assert.doesNotThrow(() => driver.closeAllCliSessions());
  })();
});

test('runViaCli --add-dir：外部文件目录进入 argv，复杂任务选中 Neon-Medium 且忽略 effort', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-agy-adddir-'));
  const extDir = join(tmpDir, 'ext');
  const extFile = join(extDir, 'spec.md');
  const cwd = join(tmpDir, 'workspace');
  mkdirSync(cwd);
  mkdirSync(extDir, { recursive: true });
  writeFileSync(extFile, 'spec', 'utf8');
  const argvLog = join(tmpDir, 'argv.jsonl');
  const mockScript = writeMockCli(
    tmpDir,
    'mock-adddir.mjs',
    `
import { appendFileSync } from 'node:fs';

const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify(args) + '\\n');
const convIdx = args.indexOf('--conversation');
const cid = convIdx >= 0 ? args[convIdx + 1] : 'adddir-conv-1';
console.log(JSON.stringify({ event: 'init', conversation_id: cid, init: { model: 'gemini-4-neon-medium', tools: ['read_file'] } }));
console.log(JSON.stringify({ event: 'result', result: { conversation_id: cid, status: 'SUCCESS', response: 'OK', num_turns: 1 } }));
`,
  );

  try {
    const res = await runViaCli({
      task: '对这份规格做深度架构评审与重构方案设计',
      files: [extFile],
      cwd,
      effort: 'high', // auto 档位必须忽略 effort
      agyBin: process.execPath,
      extraArgs: [mockScript],
    });
    assert.equal(res.ok, true);
    assert.equal(res.model, 'gemini-4-neon-medium');
    assert.equal(res.complexity, 'complex');
    assert.equal(res.warm, false);

    const argv = JSON.parse(readFileSync(argvLog, 'utf8').trim().split('\n')[0]);
    const addDirIdx = argv.indexOf('--add-dir');
    assert.ok(addDirIdx >= 0, '外部文件目录必须通过 --add-dir 传入');
    assert.equal(argv[addDirIdx + 1], extDir);
    const modelIdx = argv.indexOf('--model');
    assert.equal(argv[modelIdx + 1], 'gemini-4-neon-medium');
    assert.ok(!argv.includes('--effort'), 'auto 档位不得把 effort 下发给 CLI');
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('closeAllCliSessions 同步 kill 正在跑的短进程（只动本模块登记的进程）', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-agy-kill-'));
  const startedMark = join(tmpDir, 'started.txt');
  const mockScript = writeMockCli(
    tmpDir,
    'mock-slow.mjs',
    `
import { writeFileSync } from 'node:fs';

writeFileSync(${JSON.stringify(startedMark)}, 'started');
setTimeout(() => {
  console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'slow-conv', status: 'SUCCESS', response: 'TOO_LATE' } }));
}, 60_000);
`,
  );

  try {
    const pending = runViaCli({
      task: 'slow-task',
      agyBin: process.execPath,
      extraArgs: [mockScript],
      timeoutSec: 120,
    });

    const deadline = Date.now() + 5000;
    while (!existsSync(startedMark) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(existsSync(startedMark), true, '子进程应已启动');

    driver.closeAllCliSessions();

    const res = await Promise.race([
      pending,
      new Promise((r) => setTimeout(() => r({ ok: 'timeout' }), 5000)),
    ]);
    assert.notEqual(res.ok, 'timeout', 'closeAllCliSessions 必须真的终止子进程');
    assert.equal(res.ok, false, '被 kill 的回合不应报成功');
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runViaCli automatically falls back on invalid model selection (same-family -> channel medium)', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-agy-fb-'));
  const triedFile = join(tmpDir, 'tried.txt');
  const mockScript = writeMockCli(
    tmpDir,
    'mock-fallback.mjs',
    `
import { appendFileSync } from 'node:fs';

const args = process.argv.slice(2);
const model = args[args.indexOf('--model') + 1] || '';
appendFileSync(${JSON.stringify(triedFile)}, model + '\\n');

const availBlock = 'Available models:\\n  Claude Opus 5.5 (Low)\\n  Gemini 4 Hydrogen (Medium)\\n  Gemini 4 Neon (Medium)';
if (model === 'claude-opus-9-9-high' || model === 'claude-opus-5-5-low') {
  console.error('error: invalid model selection (--model "' + model + '"): not recognized\\n' + availBlock);
  process.exit(1);
}
if (model === 'gemini-4-hydrogen-medium') {
  console.log(JSON.stringify({ event: 'init', conversation_id: 'fb-conv-1', init: { model, tools: [] } }));
  console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'fb-conv-1', status: 'SUCCESS', response: 'FALLBACK_OK', num_turns: 1 } }));
  process.exit(0);
}
console.error('error: invalid model selection (--model "' + model + '"): rejected\\n' + availBlock);
process.exit(1);
`,
  );

  try {
    const res = await runViaCli({
      task: 'hello',
      model: 'claude-opus-9-9-high',
      agyBin: process.execPath,
      extraArgs: [mockScript],
    });
    assert.equal(res.ok, true);
    assert.equal(res.model, 'gemini-4-hydrogen-medium');
    assert.equal(res.fallbackFrom, 'claude-opus-9-9-high');
    assert.equal(res.text, 'FALLBACK_OK');

    const tried = readFileSync(triedFile, 'utf8').trim().split('\n');
    assert.deepEqual(tried, ['claude-opus-9-9-high', 'claude-opus-5-5-low', 'gemini-4-hydrogen-medium']);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- 通道选择 / hub 已移除

test('resolveDispatchEngine：auto 默认 acp，显式 acp/cli 原样，hub 归为 hub', () => {
  assert.deepEqual(resolveDispatchEngine({}), { engine: 'acp', reason: 'auto-default', requested: 'auto' });
  assert.equal(resolveDispatchEngine({ engine: 'auto' }).engine, 'acp');
  assert.equal(resolveDispatchEngine({ engine: 'auto', defaultEngine: 'acp' }).engine, 'acp');
  assert.equal(resolveDispatchEngine({ engine: 'auto', defaultEngine: 'cli' }).engine, 'cli');

  assert.equal(resolveDispatchEngine({ engine: 'acp' }).engine, 'acp');
  assert.equal(resolveDispatchEngine({ engine: 'cli' }).engine, 'cli');

  // visible 语义保持：true → hub（随后 HUB_REMOVED），false 强制 cli
  assert.equal(resolveDispatchEngine({ visible: true }).engine, 'hub');
  assert.equal(resolveDispatchEngine({ visible: false, engine: 'acp' }).engine, 'cli');
  assert.equal(resolveDispatchEngine({ engine: 'hub' }).engine, 'hub');
});

test('resolveDispatchEngine：ACP 不接受 jsonSchema / --settings，命中回退 cli', () => {
  const withSchema = resolveDispatchEngine({ engine: 'acp', jsonSchema: '{"type":"object"}' });
  assert.equal(withSchema.engine, 'cli');
  assert.equal(withSchema.reason, 'acp-incompatible-flags');

  assert.equal(resolveDispatchEngine({ engine: 'acp', extraArgs: ['--settings', '{}'] }).engine, 'cli');
  assert.equal(resolveDispatchEngine({ engine: 'auto', extraArgs: ['--settings', '{}'] }).engine, 'cli');
});

test('runAgy：engine:hub / visible:true 返回 HUB_REMOVED（不抛异常、不残留 HUB_NO_CONTINUE）', async () => {
  const byEngine = await runAgy({ task: 'x', engine: 'hub', agyBin: process.execPath });
  assert.equal(byEngine.ok, false);
  assert.equal(byEngine.code, 'HUB_REMOVED');
  assert.equal(byEngine.engine, 'hub');
  assert.match(byEngine.error, /hub 通道已在 v2 移除/);
  assert.match(byEngine.error, /engine:"acp"/);

  const byVisible = await runAgy({ task: 'x', visible: true, agyBin: process.execPath });
  assert.equal(byVisible.code, 'HUB_REMOVED');

  const withConversation = await runAgy({
    task: 'x',
    engine: 'hub',
    conversationId: 'hub-conv-1',
    agyBin: process.execPath,
  });
  assert.equal(withConversation.code, 'HUB_REMOVED', 'hub 续接也统一返回 HUB_REMOVED');
});

// ---------------------------------------------------------------- 模型探测工具

test('stripCustomAgentArgs strips --agent flags by default and preserves other args', () => {
  assert.deepEqual(
    stripCustomAgentArgs(['--agent', 'custom-bot', '--add-dir', 'D:\\workspace\\demo', '--agent=plugin-bot', '--verbose']),
    ['--add-dir', 'D:\\workspace\\demo', '--verbose'],
  );
  assert.deepEqual(stripCustomAgentArgs(['--agent', '--mode', 'plan']), ['--mode', 'plan']);
  assert.deepEqual(
    stripCustomAgentArgs(['--agent', 'custom-bot', '--agent=plugin-bot'], true),
    ['--agent', 'custom-bot', '--agent=plugin-bot'],
  );
});

test('parseAvailableModelsFromError, displayNameToCliModelId, parseAgyModelsOutput, and pickCliFallbackModel', () => {
  assert.equal(displayNameToCliModelId('Gemini 4 Neon (Medium)'), 'gemini-4-neon-medium');
  assert.equal(displayNameToCliModelId('Claude Opus 5.5 (Low)'), 'claude-opus-5-5-low');
  assert.equal(displayNameToCliModelId('Orchestrator (Carbon)'), 'gemini-pro-orchestrator');
  assert.equal(displayNameToCliModelId('Orchestrator (Neon)'), 'gemini-pro-orchestrator-neon');

  const sampleErr = [
    'error: invalid model selection (--model "gemini-3.8-flash-low" --effort ""): model gemini-3.8-flash-low is not recognized',
    'Available models:',
    '  Gemini 4 Neon (Medium)',
    '  Gemini 4 Hydrogen (Medium)',
    '  Gemini 4 Hydrogen (Low)',
    '  Orchestrator (Carbon)',
    '  Claude Opus 5.5 (Medium)',
  ].join('\n');

  const parsed = parseAvailableModelsFromError(sampleErr);
  assert.deepEqual(parsed, [
    'gemini-4-neon-medium',
    'gemini-4-hydrogen-medium',
    'gemini-4-hydrogen-low',
    'gemini-pro-orchestrator',
    'claude-opus-5-5-medium',
  ]);

  // Attempt 1 picks same-family first
  assert.equal(
    pickCliFallbackModel('claude-opus-9-9-high', parsed, new Set(['claude-opus-9-9-high']), 1),
    'claude-opus-5-5-medium',
  );
  // Attempt 2 falls back to channel medium
  assert.equal(
    pickCliFallbackModel('claude-opus-9-9-high', parsed, new Set(['claude-opus-9-9-high', 'claude-opus-5-5-medium']), 2),
    MODEL_CATALOG.cli.medium,
  );

  const cliModelsOut =
    'Fetching available models...\ngemini-4-neon-medium\tGemini 4 Neon (Medium)\nclaude-sonnet-5-5-low\tClaude Sonnet 5.5 (Low)\n';
  assert.deepEqual(parseAgyModelsOutput(cliModelsOut), ['gemini-4-neon-medium', 'claude-sonnet-5-5-low']);
});

// ---------------------------------------------------------------------------
// Issue #1：请求模型 / 已确认模型 / 模型级回退 / 通道回退 分开记录
// ---------------------------------------------------------------------------

const MOCK_ACP_SERVER = fileURLToPath(new URL('./fixtures/mock-acp-server.mjs', import.meta.url));

test('mergeAcpCliFallback: 双回退保留 acp 通道语义并单列模型来源', () => {
  const merged = mergeAcpCliFallback(
    {
      ok: true,
      engine: 'cli',
      model: 'gemini-4-hydrogen-medium',
      fallbackFrom: 'claude-opus-9-9-high',
      requestedModel: 'claude-opus-9-9-high',
      text: 'x',
    },
    { error: 'acp crashed' },
  );
  assert.equal(merged.fallbackFrom, 'acp', '通道回退字段保持 acp 语义');
  assert.equal(merged.fallbackReason, 'acp crashed');
  assert.equal(merged.modelFallbackFrom, 'claude-opus-9-9-high', '模型来源必须单列保留');
  assert.equal(merged.requestedModel, 'claude-opus-9-9-high');
  assert.equal(merged.model, 'gemini-4-hydrogen-medium');

  const noModelFallback = mergeAcpCliFallback(
    { ok: true, model: 'gemini-4-carbon-medium', requestedModel: 'gemini-4-carbon-medium' },
    { error: 'x' },
  );
  assert.equal(noModelFallback.fallbackFrom, 'acp');
  assert.equal(noModelFallback.modelFallbackFrom, undefined);
});

test('resolvePinnableModel: 未确认模型不参与会话锁定', () => {
  assert.equal(resolvePinnableModel({ model: 'gemini-4-carbon-medium', modelConfirmed: true }), 'gemini-4-carbon-medium');
  assert.equal(resolvePinnableModel({ model: 'gemini-4-carbon-medium' }), 'gemini-4-carbon-medium');
  assert.equal(resolvePinnableModel({ model: 'gemini-4-carbon-medium', modelConfirmed: false }), '');
  assert.equal(resolvePinnableModel({ model: '' }), '');
});

test('runAgy: ACP 失败转 CLI 且 CLI 又换模型时，双重回退字段互不覆盖', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-agy-dfb-'));
  const mockCli = writeMockCli(
    tmpDir,
    'mock-double.mjs',
    `
const args = process.argv.slice(2);
const model = args[args.indexOf('--model') + 1] || '';
const avail = 'Available models:\\n  Gemini 4 Hydrogen (Medium)\\n  Gemini 4 Neon (Medium)';
if (model === 'claude-opus-9-9-high') {
  console.error('error: invalid model selection (--model "' + model + '"): not recognized\\n' + avail);
  process.exit(1);
}
if (model === 'gemini-4-hydrogen-medium') {
  console.log(JSON.stringify({ event: 'init', conversation_id: 'dfb-conv', init: { model, tools: [] } }));
  console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'dfb-conv', status: 'SUCCESS', response: 'DOUBLE_OK', num_turns: 1 } }));
  process.exit(0);
}
console.error('error: invalid model selection');
process.exit(1);
`,
  );
  const acp = new AcpClient({
    agyBin: process.execPath,
    extraArgs: [MOCK_ACP_SERVER],
    env: { MOCK_ACP_MODE: 'crash-pre' },
    idleTimeoutMs: 60_000,
    requestTimeoutMs: 4_000,
    connectTimeoutMs: 4_000,
  });

  try {
    const res = await runAgy({
      task: 'hello',
      engine: 'acp',
      acpClient: acp,
      agyBin: process.execPath,
      extraArgs: [mockCli],
      model: 'claude-opus-9-9-high',
    });
    assert.equal(res.ok, true);
    assert.equal(res.text, 'DOUBLE_OK');
    assert.equal(res.fallbackFrom, 'acp', '通道回退仍标记 acp');
    assert.equal(res.modelFallbackFrom, 'claude-opus-9-9-high', 'CLI 的模型级回退不得被 acp 覆盖');
    assert.equal(res.requestedModel, 'claude-opus-9-9-high');
    assert.equal(res.model, 'gemini-4-hydrogen-medium');
  } finally {
    await acp.dispose();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runAgy: ACP 成功只锁定协议已确认的模型', async () => {
  clearPinnedModels();
  const acp = new AcpClient({
    agyBin: process.execPath,
    extraArgs: [MOCK_ACP_SERVER],
    env: { MOCK_ACP_MODE: 'normal' },
    idleTimeoutMs: 60_000,
    requestTimeoutMs: 4_000,
    connectTimeoutMs: 4_000,
  });
  try {
    const res = await runAgy({
      task: 'pin me',
      engine: 'acp',
      acpClient: acp,
      agyBin: process.execPath,
      model: 'mock-model-b',
    });
    assert.equal(res.ok, true);
    assert.equal(res.model, 'mock-model-b');
    assert.equal(res.modelConfirmed, true);
    const pin = getPinnedModel(res.conversationId);
    assert.equal(pin?.model, 'mock-model-b', '确认过的模型应参与会话锁定');
  } finally {
    await acp.dispose();
    clearPinnedModels();
  }
});

test('runAgy: 模型未知且切换失败时不写会话锁定', async () => {
  clearPinnedModels();
  const acp = new AcpClient({
    agyBin: process.execPath,
    extraArgs: [MOCK_ACP_SERVER],
    env: {
      MOCK_ACP_MODE: 'normal',
      MOCK_ACP_CURRENT_MODEL: '',
      MOCK_ACP_SET_MODEL_ERROR: 'no such model',
    },
    idleTimeoutMs: 60_000,
    requestTimeoutMs: 4_000,
    connectTimeoutMs: 4_000,
  });
  try {
    const res = await runAgy({
      task: 'unknown model',
      engine: 'acp',
      acpClient: acp,
      agyBin: process.execPath,
      model: 'mock-model-b',
    });
    assert.equal(res.ok, true);
    assert.equal(res.model, '', '未知模型不得回填请求值');
    assert.equal(res.modelConfirmed, false);
    assert.equal(getPinnedModel(res.conversationId), null, '未确认模型不得被锁定');
  } finally {
    await acp.dispose();
    clearPinnedModels();
  }
});
