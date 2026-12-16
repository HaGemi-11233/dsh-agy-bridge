#!/usr/bin/env node
/**
 * Wave C2：统一渐进安装入口。
 *
 * 设计目标：
 *   1. 单端立即可用：只有 DSH 或只有 AGY 时 `ok: true`，不因为缺另一端阻断；
 *      缺失端的步骤标为 `deferred`，并给出“安装另一端后自动升级”的提示。
 *   2. `--dry-run` 只输出计划（可配 `--json`），不执行任何写入。
 *   3. 非 dry-run 时只按需执行已就绪的本地同步步骤，失败也不强行退出。
 *
 * 环境变量：DSH_BRIDGE_DSH_HOME / DSH_BRIDGE_AGY_HOME / CODEX_HOME 可覆盖根目录。
 */
import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { probeCapabilities } from '../dsh-plugin/lib/capability-handshake.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

const VALID_MODES = new Set(['auto', 'single', 'dual']);

const USAGE = `用法: node scripts/setup.mjs [--mode auto|single|dual] [--dry-run] [--json]

  --mode <auto|single|dual>  目标形态（默认 auto；缺失端标为 deferred，不阻断单端使用）
  --dry-run                  只输出安装计划，不写入、不执行同步
  --json                     以 JSON 输出
  --help, -h                 显示本帮助

单端（仅 DSH 或仅 AGY）立即可用；缺失端的步骤标记为 deferred，
安装另一端后再次运行会自动升级，不会因缺端失败退出。
环境变量: DSH_BRIDGE_DSH_HOME / DSH_BRIDGE_AGY_HOME / CODEX_HOME 可覆盖根目录。
`;

function nonEmpty(value) {
  if (value === undefined || value === null) return false;
  return String(value).trim().length > 0;
}

function resolveHome(explicit, envKey, env, fallbackDir) {
  if (nonEmpty(explicit)) return resolve(String(explicit));
  const envValue = env ? env[envKey] : undefined;
  if (nonEmpty(envValue)) return resolve(String(envValue));
  return join(homedir(), fallbackDir);
}

/**
 * 纯规划函数：探测当前能力并生成渐进安装计划。
 */
export function planProgressiveSetup({
  repoRoot,
  dshHome,
  agyHome,
  codexHome,
  mode = 'auto',
  env = process.env,
} = {}) {
  const root = nonEmpty(repoRoot) ? resolve(String(repoRoot)) : REPO_ROOT;
  const envObj = env && typeof env === 'object' ? env : process.env;
  const resolvedDshHome = resolveHome(dshHome, 'DSH_BRIDGE_DSH_HOME', envObj, '.dsh');
  const resolvedAgyHome = resolveHome(agyHome, 'DSH_BRIDGE_AGY_HOME', envObj, '.gemini');
  const resolvedCodexHome = resolveHome(codexHome, 'CODEX_HOME', envObj, '.codex');
  const normalizedMode = VALID_MODES.has(mode) ? mode : 'auto';

  const capabilities = probeCapabilities({
    dshHome: resolvedDshHome,
    agyHome: resolvedAgyHome,
    codexHome: resolvedCodexHome,
    env: envObj,
  });
  const endpoints = capabilities.endpoints;

  const steps = [];
  steps.push({
    id: 'agy-plugin-sync',
    title: '同步 AGY 全局插件副本',
    status: endpoints.agy ? 'ready' : 'deferred',
    detail: endpoints.agy
      ? '已检测到 AGY；可把仓库 agy-plugin/ 同步到本机插件目录'
      : '未检测到 AGY；DSH 侧仍可单端使用',
    ...(endpoints.agy
      ? { command: 'node scripts/sync-installed-agy-plugin.mjs --install' }
      : { hint: '安装 Antigravity（agy）后自动升级并同步 AGY 侧插件' }),
  });
  steps.push({
    id: 'dsh-register',
    title: '注册 DSH Profile / 挂载桥插件',
    status: endpoints.dsh ? 'ready' : 'deferred',
    detail: endpoints.dsh
      ? '已检测到 DSH；可按需注册或校验插件挂载'
      : '未检测到 DSH；AGY 侧仍可单端使用',
    ...(endpoints.dsh
      ? { command: 'node scripts/install.mjs' }
      : { hint: '安装 DeepSeek Harness 后自动升级并注册 DSH profile' }),
  });
  steps.push({
    id: 'handshake-summary',
    title: '输出能力握手与升级提示',
    status: 'ready',
    detail: `tier=${capabilities.tier} · recommendedProfile=${capabilities.recommendedProfile} · isolationLevel=${capabilities.isolationLevel}`,
    hint: capabilities.nextUpgradeHint,
  });

  const endpointStatus = {
    dsh: endpoints.dsh ? 'ready' : 'deferred',
    agy: endpoints.agy ? 'ready' : 'deferred',
    codex: endpoints.codex ? 'ready' : 'deferred',
  };

  return {
    ok: true,
    mode: normalizedMode,
    repoRoot: root,
    dshHome: resolvedDshHome,
    agyHome: resolvedAgyHome,
    codexHome: resolvedCodexHome,
    capabilities,
    recommendedProfile: capabilities.recommendedProfile,
    isolationLevel: capabilities.isolationLevel,
    nextUpgradeHint: capabilities.nextUpgradeHint,
    endpointStatus,
    deferredEndpoints: Object.keys(endpointStatus).filter((key) => endpointStatus[key] === 'deferred'),
    steps,
  };
}

function parseArgs(argv) {
  const parsed = { help: false, dryRun: false, json: false, mode: 'auto', error: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      parsed.help = true;
    } else if (arg === '--dry-run') {
      parsed.dryRun = true;
    } else if (arg === '--json') {
      parsed.json = true;
    } else if (arg === '--mode') {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) {
        parsed.error = '--mode 缺少取值（auto|single|dual）';
        break;
      }
      if (!VALID_MODES.has(value)) {
        parsed.error = `无效的 --mode 取值：${value}（应为 auto|single|dual）`;
        break;
      }
      parsed.mode = value;
      i += 1;
    } else if (arg.startsWith('--mode=')) {
      const value = arg.slice('--mode='.length);
      if (!VALID_MODES.has(value)) {
        parsed.error = `无效的 --mode 取值：${value}（应为 auto|single|dual）`;
        break;
      }
      parsed.mode = value;
    } else {
      parsed.error = `未知参数：${arg}`;
      break;
    }
  }
  return parsed;
}

function executeReadySteps(plan, env) {
  for (const step of plan.steps) {
    if (step.id !== 'agy-plugin-sync' || step.status !== 'ready') continue;
    const script = join(plan.repoRoot, 'scripts', 'sync-installed-agy-plugin.mjs');
    if (!existsSync(script)) {
      step.status = 'skipped';
      step.detail = `未找到同步脚本：${script}`;
      continue;
    }
    const result = spawnSync(process.execPath, [script, '--install'], {
      cwd: plan.repoRoot,
      env: {
        ...env,
        DSH_BRIDGE_AGY_HOME: plan.agyHome,
        DSH_BRIDGE_DSH_HOME: plan.dshHome,
      },
      encoding: 'utf8',
      timeout: 120000,
      windowsHide: true,
    });
    const output = `${result.stdout || ''}${result.stderr || ''}`.trim();
    if (result.error || result.status !== 0) {
      step.status = 'failed';
      step.output = result.error ? result.error.message : output;
      step.hint = '同步未完成，但单端仍可用；可稍后重跑 node scripts/setup.mjs';
    } else {
      step.status = 'done';
      step.output = output;
    }
  }
  for (const step of plan.steps) {
    if (step.id === 'dsh-register' && step.status === 'ready') {
      step.detail = `${step.detail}；本入口不强制改写 profile，可运行 node scripts/install.mjs 完成注册`;
    }
  }
  return plan;
}

function printHuman(plan) {
  console.log('[setup] DSH ⇄ AGY 能力握手渐进安装计划');
  console.log(`  模式: ${plan.mode} · tier: ${plan.capabilities.tier} · recommendedProfile: ${plan.recommendedProfile}`);
  console.log(`  DSH : ${plan.dshHome} (${plan.endpointStatus.dsh})`);
  console.log(`  AGY : ${plan.agyHome} (${plan.endpointStatus.agy})`);
  console.log(`  Codex: ${plan.codexHome} (${plan.endpointStatus.codex})`);
  console.log(`  隔离级别: ${plan.isolationLevel}`);
  console.log(`  升级提示: ${plan.nextUpgradeHint}`);
  console.log('');
  for (const step of plan.steps) {
    const icon =
      step.status === 'ready' || step.status === 'done'
        ? '✓'
        : step.status === 'deferred'
          ? '…'
          : step.status === 'failed'
            ? '✗'
            : '-';
    console.log(`  ${icon} [${step.id}] ${step.title} · ${step.status}`);
    if (step.detail) console.log(`      ${step.detail}`);
    if (step.hint && step.status !== 'ready') console.log(`      → ${step.hint}`);
    if (step.output) {
      const tail = String(step.output).split(/\r?\n/).slice(-3).join('\n      ');
      console.log(`      ${tail}`);
    }
  }
  console.log('\n结果: 单端立即可用；缺失端仅标为 deferred，不阻断使用。');
}

function main() {
  const argv = process.argv.slice(2);
  const parsed = parseArgs(argv);
  if (parsed.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (parsed.error) {
    process.stderr.write(`✗ ${parsed.error}\n\n`);
    process.stderr.write(USAGE);
    return 2;
  }
  const env = process.env;
  const plan = planProgressiveSetup({
    repoRoot: REPO_ROOT,
    dshHome: resolveHome(undefined, 'DSH_BRIDGE_DSH_HOME', env, '.dsh'),
    agyHome: resolveHome(undefined, 'DSH_BRIDGE_AGY_HOME', env, '.gemini'),
    codexHome: resolveHome(undefined, 'CODEX_HOME', env, '.codex'),
    mode: parsed.mode,
    env,
  });
  if (!parsed.dryRun) executeReadySteps(plan, env);
  if (parsed.json) process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
  else printHuman(plan);
  return 0;
}

/** 仅当本文件作为脚本直接执行时才跑 main()；被单测 import 时保持零副作用。 */
function isDirectRun() {
  const entry = process.argv[1];
  if (!entry) return false;
  const candidates = [];
  try {
    candidates.push(pathToFileURL(entry).href);
  } catch {
    /* ignore */
  }
  try {
    candidates.push(pathToFileURL(realpathSync(entry)).href);
  } catch {
    /* ignore */
  }
  return candidates.includes(import.meta.url);
}

if (isDirectRun()) process.exitCode = main();
