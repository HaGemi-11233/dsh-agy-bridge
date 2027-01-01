/**
 * CLI 通道驱动（Phase 3：只保留短进程）。
 *
 * 每次调用都 spawn `agy -p --output-format stream-json`；不再有常驻热池 /
 * `--input-format stream-json` 会话。跨回合续接靠 `--conversation`。
 */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';

import { getCachedAgyUsage } from './usage-probe.mjs';
import { DEFAULT_PERMISSION_PROFILE, buildCliPermissionArgs, sanitizeAgySpawnEnv } from './permission-policy.mjs';
import { getPinnedModel, rememberPinnedModel } from './model-pins.mjs';
import {
  MODEL_CATALOG,
  getCliModelsCache,
  isInvalidModelSelectionError,
  parseAvailableModelsFromError,
  pickCliFallbackModel,
  selectModelForTask,
  stripCustomAgentArgs,
} from './model-router.mjs';
import { classifyUpstreamFailure } from './upstream-errors.mjs';

export const DEFAULT_TIMEOUT_SEC = 600;
export const TITLE_PREFIX = '[DSH委派] ';

/** 当前活跃的短进程子进程；`closeAllCliSessions` 只 kill 这里登记过的进程。 */
const activeCliChildren = new Set();

function normalizeFsPath(p) {
  if (!p || typeof p !== 'string') return '';
  let clean = p.trim();
  if (/^file:\/\//i.test(clean)) {
    try {
      clean = decodeURIComponent(clean.replace(/^file:\/\/\/?/i, ''));
    } catch {
      clean = clean.replace(/^file:\/\/\/?/i, '');
    }
  }
  clean = clean.replace(/\\/g, '/').replace(/\/+$/, '');
  if (process.platform === 'win32') {
    clean = clean.toLowerCase();
  }
  return clean;
}

export function resolveAgyBinary(customBin) {
  if (typeof customBin === 'string' && customBin.trim()) {
    return customBin.trim();
  }
  if (typeof process.env.AGY_BIN === 'string' && process.env.AGY_BIN.trim()) {
    return process.env.AGY_BIN.trim();
  }
  const localAppData = process.env.LOCALAPPDATA || '';
  if (localAppData) {
    const winBin = join(localAppData, 'agy', 'bin', 'agy.exe');
    if (existsSync(winBin)) return winBin;
  }
  return 'agy';
}

export function hasAgyCli(customBin) {
  const bin = resolveAgyBinary(customBin);
  if (bin === 'agy') return false;
  return existsSync(bin);
}

/**
 * Pure parser for `agy --output-format stream-json` NDJSON output.
 */
export function parseAgyStreamJson(raw) {
  const state = {
    conversationId: '',
    model: '',
    cwd: '',
    tools: [],
    text: '',
    usage: null,
    status: '',
    durationSeconds: null,
    numTurns: null,
    steps: [],
    errors: [],
  };
  if (!raw) return state;

  const lines = Array.isArray(raw) ? raw : String(raw).split('\n');
  for (const line of lines) {
    let ev;
    if (typeof line === 'string') {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        ev = JSON.parse(trimmed);
      } catch {
        continue;
      }
    } else {
      ev = line;
    }
    if (!ev || typeof ev !== 'object') continue;

    if (ev.event === 'init') {
      state.conversationId = ev.conversation_id || state.conversationId;
      state.model = ev.init?.model || state.model;
      state.cwd = ev.init?.cwd || state.cwd;
      if (Array.isArray(ev.init?.tools)) state.tools = ev.init.tools;
    } else if (ev.event === 'step_update' && ev.step_update) {
      const su = ev.step_update;
      state.conversationId = su.conversation_id || state.conversationId;
      if (typeof su.text_delta === 'string') {
        state.text += su.text_delta;
      }
      if (su.usage) {
        state.usage = su.usage;
      }
      if (su.state === 'DONE') {
        state.steps.push({
          stepIndex: su.step_index ?? null,
          stepType: su.step_type ?? '',
          durationSeconds: su.duration_seconds ?? null,
          usage: su.usage ?? null,
        });
      }
    } else if (ev.event === 'result' && ev.result) {
      const r = ev.result;
      state.conversationId = r.conversation_id || state.conversationId;
      state.status = r.status || state.status;
      if (typeof r.response === 'string' && r.response.length > 0) {
        state.text = r.response;
      }
      if (r.usage) state.usage = r.usage;
      if (r.duration_seconds !== undefined) state.durationSeconds = r.duration_seconds;
      if (r.num_turns !== undefined) state.numTurns = r.num_turns;
    } else if (ev.event === 'error') {
      state.errors.push(String(ev.error?.message || ev.message || JSON.stringify(ev)));
    }
  }

  return state;
}

function addDirsFromAddDirArgs(args = []) {
  const dirs = [];
  if (!Array.isArray(args)) return dirs;
  for (let i = 0; i < args.length; i += 1) {
    if (String(args[i]) === '--add-dir' && i + 1 < args.length) {
      dirs.push(String(args[i + 1]));
      i += 1;
    }
  }
  return dirs;
}

/**
 * 从 CLI transcript 里取本次回合的最后一条错误（CLI 退出码 0 但正文为空时兜底）。
 */
export function inspectCliTranscriptError(conversationId) {
  if (!conversationId) return '';
  const cliHome = process.env.AGY_CLI_HOME || join(homedir(), '.gemini', 'antigravity-cli');
  const txPath = join(cliHome, 'brain', String(conversationId), '.system_generated', 'logs', 'transcript.jsonl');
  if (!existsSync(txPath)) return '';
  let raw = '';
  try {
    raw = readFileSync(txPath, 'utf8');
  } catch {
    return '';
  }
  const lines = raw.split('\n').filter((l) => l.trim());
  let lastUserIdx = -1;
  const parsed = [];
  for (const line of lines) {
    try {
      const ev = JSON.parse(line);
      parsed.push(ev);
      if (ev.type === 'USER_INPUT') lastUserIdx = parsed.length - 1;
    } catch {
      /* ignore */
    }
  }
  const tail = lastUserIdx >= 0 ? parsed.slice(lastUserIdx + 1) : parsed;
  for (let i = tail.length - 1; i >= 0; i -= 1) {
    const ev = tail[i];
    if (ev.status === 'ERROR' || ev.type === 'ERROR_MESSAGE') {
      const msg = String(ev.error || ev.content || '').trim();
      if (msg) return msg;
    }
  }
  return '';
}

function isSubPath(parentDir, childPath) {
  const p = normalizeFsPath(parentDir);
  const c = normalizeFsPath(childPath);
  if (!p || !c) return false;
  return c === p || c.startsWith(`${p}/`);
}

function collectExistingDirs(candidatePath, baseCwd, dirsSet) {
  if (!candidatePath || typeof candidatePath !== 'string') return '';
  let clean = candidatePath.trim().replace(/^@/, '').replace(/^["']+|["']+$/g, '');
  if (!clean) return '';
  const abs = isAbsolute(clean) ? resolve(clean) : resolve(baseCwd, clean);
  try {
    if (existsSync(abs)) {
      const st = statSync(abs);
      const dir = st.isDirectory() ? abs : dirname(abs);
      if (!isSubPath(baseCwd, dir)) {
        dirsSet.add(dir);
      }
      return abs;
    }
  } catch {
    /* ignore */
  }
  return abs;
}

export function prepareWorkspaceAndPrompt({ task, cwd, files = [], addDirs = [] } = {}) {
  const baseCwd = resolve(cwd || process.cwd());
  const dirsSet = new Set();
  const listedFiles = [];

  if (Array.isArray(files)) {
    for (const f of files) {
      if (typeof f !== 'string' || !f.trim()) continue;
      const abs = collectExistingDirs(f, baseCwd, dirsSet);
      if (abs) listedFiles.push(abs);
    }
  }

  if (Array.isArray(addDirs)) {
    for (const d of addDirs) {
      if (typeof d !== 'string' || !d.trim()) continue;
      collectExistingDirs(d, baseCwd, dirsSet);
    }
  }

  const rawTask = String(task || '');
  // Auto-detect Windows drive-letter paths mentioned in task text (up to 6 extra dirs)
  const winPathRe = /(?:^|[\s"'`(@])([A-Za-z]:[\\/][^\s"'`<>|*?()[\]]+)/g;
  let m;
  while ((m = winPathRe.exec(rawTask)) !== null && dirsSet.size < 6) {
    const candidate = m[1].replace(/[.,;:!?。，；：！？]+$/, '');
    collectExistingDirs(candidate, baseCwd, dirsSet);
  }

  const addDirArgs = [];
  for (const dir of dirsSet) {
    addDirArgs.push('--add-dir', dir);
  }

  let finalTask = rawTask;
  if (listedFiles.length > 0) {
    finalTask = `[传入文件清单（可直接用 read_file 读取）]\n${listedFiles.map((f) => `- ${f}`).join('\n')}\n\n${rawTask}`;
  }

  return { cwd: baseCwd, task: finalTask, addDirArgs, addDirs: [...dirsSet] };
}

async function withCliModelFallback({ initialModel, initialCliEffort, bin, runAttempt }) {
  const requestedModel = String(initialModel || '').trim();
  const tried = new Set();
  let currentModel = initialModel;
  let currentEffort = initialCliEffort;
  let lastAvailable = [];
  let lastRes = null;

  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (currentModel) tried.add(currentModel);
    const res = await runAttempt({ modelId: currentModel, cliEffort: currentEffort, attempt });
    lastRes = res;

    if (res.ok) {
      const accepted = String(res.model || currentModel || '').trim();
      if (requestedModel && currentModel && currentModel !== requestedModel) {
        // 纯模型回退：`fallbackFrom` 保留模型来源语义（向后兼容），并额外单列
        // `modelFallbackFrom` / `requestedModel`，让通道回退字段不被模型语义混用。
        return {
          ...res,
          fallbackFrom: requestedModel,
          modelFallbackFrom: requestedModel,
          requestedModel,
          modelConfirmed: Boolean(accepted),
          modelUnavailableEvent: true,
        };
      }
      return {
        ...res,
        requestedModel,
        modelConfirmed: Boolean(accepted),
      };
    }

    if (!requestedModel || !isInvalidModelSelectionError(res.error)) {
      return { ...res, requestedModel, modelConfirmed: false };
    }

    const parsed = parseAvailableModelsFromError(res.error);
    if (parsed.length > 0) {
      lastAvailable = parsed;
    } else if (lastAvailable.length === 0) {
      const cached = getCliModelsCache(bin);
      if (cached?.models?.length) lastAvailable = cached.models;
    }

    if (attempt >= 2) break;

    const nextModel = pickCliFallbackModel(requestedModel || initialModel, lastAvailable, tried, attempt + 1);
    if (!nextModel || tried.has(nextModel)) break;

    currentModel = nextModel;
    currentEffort = null;
  }

  const availText = lastAvailable.length > 0 ? lastAvailable.join(', ') : Object.values(MODEL_CATALOG.cli).join(', ');
  const triedText = [...tried].join(' -> ');
  return {
    ...lastRes,
    code: 'INVALID_MODEL',
    error: `${lastRes?.error || 'invalid model selection'}\n[已自动降级尝试: ${triedText}；可用模型: ${availText}]`,
    hint: `CLI 可用模型: ${availText}`,
    availableModels: lastAvailable.length > 0 ? lastAvailable : Object.values(MODEL_CATALOG.cli),
    triedModels: [...tried],
    requestedModel,
    modelConfirmed: false,
    modelUnavailableEvent: true,
  };
}

/**
 * 单次短进程尝试：`agy -p <task> --output-format stream-json`。
 */
async function runViaCliOneShotAttempt({
  prep,
  modelId,
  tier,
  cliEffort,
  conversationId,
  mode,
  permissionProfile = DEFAULT_PERMISSION_PROFILE,
  jsonSchema,
  timeoutSec = DEFAULT_TIMEOUT_SEC,
  bin,
  extraArgs = [],
  allowCustomAgent = false,
  autoAllowBridgeTools = true,
  onInit,
  onDelta,
  signal,
  registerPid,
  unregisterPid,
} = {}) {
  signal?.throwIfAborted();
  const safeExtra = stripCustomAgentArgs(extraArgs, allowCustomAgent === true);
  const effectiveMode = mode || (safeExtra.includes('--mode') ? '' : 'accept-edits');
  const args = [
    ...safeExtra,
    ...buildCliPermissionArgs(safeExtra, autoAllowBridgeTools !== false, permissionProfile, {
      cwd: prep.cwd,
      addDirs: addDirsFromAddDirArgs(prep.addDirArgs),
    }),
    ...(safeExtra.includes('--add-dir') ? [] : prep.addDirArgs),
    '-p',
    prep.task,
    '--output-format',
    'stream-json',
  ];
  if (modelId) args.push('--model', modelId);
  if (conversationId) args.push('--conversation', String(conversationId));
  if (effectiveMode) args.push('--mode', String(effectiveMode));
  if (cliEffort) args.push('--effort', String(cliEffort));
  if (jsonSchema) {
    args.push('--json-schema', typeof jsonSchema === 'string' ? jsonSchema : JSON.stringify(jsonSchema));
  }

  const started = Date.now();
  const timeoutMs = Math.max(1000, Math.min(3600_000, Number(timeoutSec) * 1000 || DEFAULT_TIMEOUT_SEC * 1000));

  return await new Promise((resolvePromise) => {
    let settled = false;
    let timedOut = false;
    let stdoutBuf = '';
    let stderrText = '';
    const parsedEvents = [];
    let liveConversationId = conversationId || '';
    let liveText = '';

    const child = spawn(bin, args, {
      cwd: prep.cwd,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: sanitizeAgySpawnEnv(),
      // A job owns its process tree. Standalone calls use Node's abort handling.
      signal: registerPid ? undefined : signal,
    });
    activeCliChildren.add(child);
    if (child.pid && registerPid) {
      registerPid(child.pid);
      child.once('exit', () => unregisterPid?.(child.pid));
    }

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill();
      } catch {
        /* ignore */
      }
    }, timeoutMs);
    timer.unref?.();

    const processLine = (line) => {
      const s = line.trim();
      if (!s) return;
      let ev;
      try {
        ev = JSON.parse(s);
      } catch {
        return;
      }
      parsedEvents.push(ev);
      if (ev.event === 'init') {
        liveConversationId = ev.conversation_id || liveConversationId;
        if (typeof onInit === 'function') {
          try {
            onInit({ conversationId: liveConversationId, model: ev.init?.model || modelId });
          } catch {
            /* ignore */
          }
        }
      } else if (ev.event === 'step_update' && ev.step_update) {
        if (typeof ev.step_update.text_delta === 'string') {
          liveText += ev.step_update.text_delta;
          if (typeof onDelta === 'function') {
            try {
              onDelta(ev.step_update.text_delta, ev.step_update);
            } catch {
              /* ignore */
            }
          }
        }
      }
    };

    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      let idx;
      while ((idx = stdoutBuf.indexOf('\n')) >= 0) {
        const line = stdoutBuf.slice(0, idx);
        stdoutBuf = stdoutBuf.slice(idx + 1);
        processLine(line);
      }
    });

    child.stderr.on('data', (chunk) => {
      if (stderrText.length < 16384) {
        stderrText += chunk.toString('utf8');
      }
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      activeCliChildren.delete(child);
      clearTimeout(timer);
      resolvePromise({
        ok: false,
        code: err?.code === 'ENOENT' ? 'AGY_CLI_NOT_FOUND' : 'CLI_SPAWN_ERROR',
        engine: 'cli',
        warm: false,
        visible: false,
        error: err?.message || String(err),
        hint: err?.code === 'ENOENT' ? '未找到 agy CLI，可安装至 %LOCALAPPDATA%\\agy\\bin\\agy.exe 或改用 engine="acp"。' : '',
        text: '',
        conversationId: liveConversationId,
        model: modelId,
        tier,
        elapsedMs: Date.now() - started,
      });
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      activeCliChildren.delete(child);
      clearTimeout(timer);
      if (stdoutBuf.trim()) processLine(stdoutBuf);

      const summary = parseAgyStreamJson(parsedEvents);
      const elapsedMs = Date.now() - started;
      const finalCid = summary.conversationId || liveConversationId;
      const finalText = summary.text || liveText;

      if (timedOut) {
        return resolvePromise({
          ok: false,
          code: 'TIMEOUT',
          engine: 'cli',
          warm: false,
          visible: false,
          error: `agy CLI 超时 (${timeoutSec}s)`,
          text: finalText,
          conversationId: finalCid,
          model: summary.model || modelId,
          tier,
          usage: summary.usage,
          elapsedMs,
        });
      }

      if (code !== 0 || (summary.status && summary.status !== 'SUCCESS')) {
        const errMsg =
          summary.errors.join('; ') ||
          stderrText.trim() ||
          `agy exited with code ${code}${summary.status ? ` status=${summary.status}` : ''}`;
        // 保留 CLI_* 语义；只有当它不是「模型选择」这类确定性错误时，才把瞬时网关错 / 限流错
        // 还原成可判别的码。注意 withCliModelFallback 只依据 res.error 文本判定 422 降级，
        // 改 code 不会打断自动降级链。
        const mapped = isInvalidModelSelectionError(errMsg) ? '' : classifyUpstreamFailure(errMsg);
        return resolvePromise({
          ok: false,
          code: mapped || (summary.status ? `CLI_${summary.status}` : 'CLI_FAILED'),
          engine: 'cli',
          warm: false,
          visible: false,
          error: errMsg,
          text: finalText,
          conversationId: finalCid,
          model: summary.model || modelId,
          tier,
          usage: summary.usage,
          numTurns: summary.numTurns,
          elapsedMs,
        });
      }

      if (!String(finalText || '').trim()) {
        const txErr = inspectCliTranscriptError(finalCid);
        if (txErr) {
          return resolvePromise({
            ok: false,
            code: /permission/i.test(txErr) ? 'PERMISSION_DENIED' : 'CLI_STEP_ERROR',
            engine: 'cli',
            warm: false,
            visible: false,
            error: txErr,
            text: '',
            conversationId: finalCid,
            model: summary.model || modelId,
            tier,
            usage: summary.usage,
            numTurns: summary.numTurns ?? 1,
            elapsedMs,
          });
        }
        // 退出码 0、无 transcript 错误、正文全空，且一个工具步骤都没跑：上游确实空转了一圈，
        // 归 EMPTY_RESULT 交给 T5 重试 1 次；只要跑过任何工具步骤就仍算成功（有副作用不重跑）。
        if (summary.steps.length === 0) {
          return resolvePromise({
            ok: false,
            code: 'EMPTY_RESULT',
            engine: 'cli',
            warm: false,
            visible: false,
            error: 'agy CLI exited 0 with empty text and zero steps',
            text: '',
            conversationId: finalCid,
            model: summary.model || modelId,
            tier,
            usage: summary.usage,
            numTurns: summary.numTurns ?? 1,
            elapsedMs,
          });
        }
      }

      resolvePromise({
        ok: true,
        code: 'OK',
        engine: 'cli',
        warm: false,
        visible: false,
        text: finalText,
        conversationId: finalCid,
        model: summary.model || modelId,
        tier,
        usage: summary.usage,
        numTurns: summary.numTurns ?? 1,
        durationSeconds: summary.durationSeconds,
        steps: summary.steps.length,
        elapsedMs,
      });
    });
  });
}

/**
 * 短进程回合：解析模型 → 逐次 spawn（模型不可用自动降级）。
 */
async function runViaCliOneShot(opts = {}) {
  const {
    task,
    model,
    complexity,
    conversationId,
    mode,
    effort,
    cwd,
    files,
    addDirs,
    agyBin,
  } = opts;
  const prep = prepareWorkspaceAndPrompt({ task, cwd, files, addDirs });
  const pinned = getPinnedModel(conversationId);
  const resolved = selectModelForTask({
    model: opts.inheritModel ? 'inherit' : model,
    effort,
    complexity,
    engine: 'cli',
    task,
    files,
    addDirs,
    mode,
    conversationId,
    pinnedModel: pinned,
    quotaSnapshot: opts.ignoreQuota ? null : getCachedAgyUsage(agyBin),
  });
  const bin = resolveAgyBinary(agyBin);
  const { tier, complexity: resolvedComplexity } = resolved;

  const res = await withCliModelFallback({
    initialModel: resolved.model,
    initialCliEffort: resolved.cliEffort,
    bin,
    runAttempt: ({ modelId, cliEffort }) =>
      runViaCliOneShotAttempt({
        ...opts,
        prep,
        bin,
        modelId,
        tier,
        cliEffort,
      }),
  });

  if (res.ok) {
    const cid = res.conversationId || conversationId;
    // 只锁定 CLI 实际接受的模型；拿不到模型 id 时不 pin（未知不锁定）。
    const confirmedModel = String(res.model || '').trim();
    if (cid && confirmedModel && res.modelConfirmed !== false) {
      rememberPinnedModel(cid, {
        model: confirmedModel,
        tier: resolved.tier,
        complexity: resolved.complexity,
      });
    }
  }

  return {
    ...res,
    ...(resolvedComplexity ? { complexity: resolvedComplexity } : {}),
    // 与 ACP 路径保持一致：把路由层的低配额降档透传给调用方，
    // 让 agy_run 能在返回头部标注「实际用的是轻模型」。
    ...(resolved.quotaDowngraded
      ? {
          quotaDowngraded: true,
          quotaDowngradeFrom: resolved.quotaDowngradeFrom || '',
          quotaDowngradeReason: resolved.quotaDowngradeReason || '',
        }
      : {}),
  };
}

/**
 * 运行一次 CLI 回合（Phase 3：只保留短进程路径）。
 *
 * 每次调用都 spawn `agy -p --output-format stream-json`；`persistent` 参数被忽略，
 * 跨回合续接靠 `--conversation`（没有常驻进程，也就没有热池复用）。
 * 返回值仍带 `warm:false`，以兼容旧的输出消费方。
 */
export async function runViaCli(opts = {}) {
  if (!opts.task || !String(opts.task).trim()) {
    return { ok: false, code: 'EMPTY_TASK', engine: 'cli', error: 'task is required', text: '' };
  }
  return await runViaCliOneShot(opts);
}

/**
 * 同步 kill 当前活跃的短进程子进程（宿主关闭 / `Plugin.close` / 进程 exit 用）。
 * 只处理本模块 spawn 并登记过的子进程。
 */
export function closeAllCliSessions() {
  for (const child of activeCliChildren) {
    try {
      if (child && child.exitCode === null && !child.killed) child.kill();
    } catch {
      /* ignore */
    }
  }
  activeCliChildren.clear();
}

process.once('exit', () => {
  try {
    closeAllCliSessions();
  } catch {
    /* ignore: process is exiting */
  }
});
