import { createProgressSink } from './lib/host-progress.mjs';
/**
 * @local/dsh-agy-bridge — Host-only Cordis plugin for DeepSeek Harness (DSH).
 *
 * Exposes a loopback HTTP + Streamable HTTP MCP server so Antigravity (AGY)
 * can query DSH context, send notifications/asks/approvals, and prompt DSH
 * sessions safely via `sessionController.prompt()` (never `agent.inject()`).
 * Also registers DSH-side tools (`agy_run`, `agy_steer`, `agy_bridge_inbox`,
 * `agy_bridge_reply`, `agy_bridge_status`) and a per-step `systemPrompt.context`
 * digest (`interpolate: false`).
 *
 * Uses plain ESM + Node builtins only (zero `@deepseek-ai/*` static imports).
 */
import { createBridgePanel, mountBridgePanel } from './lib/bridge-panel.mjs';
import { ignoresQuota } from './lib/plugin-settings.mjs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { BridgeStore } from './lib/bridge-store.mjs';
import { startBridgeServer } from './lib/bridge-server.mjs';
import { SqliteDeltaLedger, isSqliteAvailable } from './lib/sqlite-ledger.mjs';
import { registerDshBridgeTools } from './lib/dsh-tools.mjs';
import { shutdownAll as shutdownAllJobs } from './lib/job-runtime.mjs';
import { closeAllCliSessions } from './lib/agy-driver.mjs';
import { closeAllAcpSessions } from './lib/acp-driver.mjs';
import {
  registerProgressRules,
  resolveProgressRulesConfig,
  shouldMountProgressRules,
} from './lib/progress-rules/index.mjs';
import {
  patchSharedSettings,
  readEffectiveTokenUsageMode,
  readSharedSettings,
  rebuildEffectiveSnapshot,
  resolveSharedProgressRules,
  resolveSettingsPaths,
  updateSharedSettings,
} from './lib/plugin-settings.mjs';

export const name = '@local/dsh-agy-bridge';
export const inject = [];

/**
 * Optional Schemastery loader: hosts without `@deepseek-ai/schemastery` must
 * still activate the plugin. A missing package only disables Config
 * validation; `apply` remains fully functional.
 */
async function loadOptionalSchemastery() {
  try {
    const mod = await import('@deepseek-ai/schemastery');
    const candidate = mod?.default ?? mod?.Schema ?? mod;
    return typeof candidate === 'function' && typeof candidate.object === 'function'
      ? candidate
      : null;
  } catch {
    return null;
  }
}

function schemaWithDefault(schema, value) {
  try {
    if (schema && typeof schema.default === 'function') return schema.default(value);
  } catch {
    /* optional metadata */
  }
  return schema;
}

function schemaWithDescription(schema, text) {
  try {
    if (schema && typeof schema.description === 'function') return schema.description(text);
  } catch {
    /* optional metadata */
  }
  return schema;
}

/**
 * Build the Host config schema. `Schema.object` is non-strict, so all existing
 * and future plugin fields pass through untouched; `progressRules` keeps its
 * boolean-or-object shape instead of being flattened into scalar switches.
 */
export function createPluginConfigSchema(Schema) {
  if (!Schema || typeof Schema.object !== 'function') return undefined;
  try {
    const tokenUsageMode = schemaWithDescription(
      schemaWithDefault(Schema.union(['both', 'turn', 'step', 'off']), 'both'),
      'Token usage display: both, turn, step, or off (default both).',
    );
    const progressRules = schemaWithDescription(
      Schema.union([Schema.boolean(), Schema.object({})]),
      'Progress rules: boolean or a configuration object (preserved as-is).',
    );
    const autoArchiveBridgeSessions = schemaWithDescription(schemaWithDefault(Schema.boolean(), false),
      '自动归档已完成且闲置 24 小时或空置 7 天的 Bridge 会话。默认关闭，工作区单独设置优先。');
    return Schema.object({ tokenUsageMode, progressRules, autoArchiveBridgeSessions });
  } catch {
    return undefined;
  }
}

// Top-level await is intentional: the import is optional and failure falls
// back to `Config = undefined` (no validation, no throw).
const OptionalSchema = await loadOptionalSchemastery();
export const Config = createPluginConfigSchema(OptionalSchema);

/**
 * Explicit settings entry bound to the same path/env resolution as the
 * startup read. `read` never writes; `update` diffs against the current file
 * and submits only changed leaf fields.
 */
export function createSharedSettingsEntry(defaults = {}) {
  const base = defaults && typeof defaults === 'object' ? { ...defaults } : {};
  const merge = (opts) => ({ ...base, ...(opts && typeof opts === 'object' ? opts : {}) });
  let settingsFile = '';
  try {
    settingsFile = resolveSettingsPaths(base).settingsFile;
  } catch {
    settingsFile = '';
  }
  return {
    settingsFile,
    read: (opts = {}) => readSharedSettings(merge(opts)),
    update: (patch, opts = {}) => updateSharedSettings(patch, merge(opts)),
    patch: (patch, opts = {}) => updateSharedSettings(patch, merge(opts)),
    patchSharedSettings: (patch, opts = {}) => updateSharedSettings(patch, merge(opts)),
    readEffectiveTokenUsageMode: (opts = {}) => readEffectiveTokenUsageMode(merge(opts)),
    rebuildEffectiveSnapshot: (opts = {}) => rebuildEffectiveSnapshot(merge(opts)),
  };
}

export {
  patchSharedSettings,
  readEffectiveTokenUsageMode,
  readSharedSettings,
  rebuildEffectiveSnapshot,
  updateSharedSettings,
};

function sessionIdOf(context) {
  if (typeof context !== 'object' || context === null) return '';
  for (const holder of [context.agent, context.scope]) {
    if (typeof holder !== 'object' || holder === null) continue;
    const id = holder.session?.id ?? holder.id;
    if (typeof id === 'string' && id !== '') return id;
  }
  return context.sessionId ?? context.session?.id ?? '';
}

export function apply(ctx, rawConfig = {}) {
  const config = rawConfig && typeof rawConfig === 'object' ? rawConfig : {};
  const auditFile =
    config.auditFile === false
      ? ''
      : typeof config.auditFile === 'string' && config.auditFile
        ? config.auditFile
        : join(homedir(), '.dsh', 'dsh-agy-bridge-audit.jsonl');

  const store = new BridgeStore({
    auditFile,
    // B4：DSH 终态对话实时导出（默认开启；config.dialogueExport === false 可关闭）。
    // 归档失败在 store 内部静默吞掉，绝不影响桥接主链路。
    dialogueExport: config.dialogueExport !== false,
    ...(typeof config.dialogueArchiveRoot === 'string' && config.dialogueArchiveRoot.trim()
      ? { dialogueArchiveRoot: config.dialogueArchiveRoot.trim() }
      : {}),
  });
  let activeServer = null;
  let serverError = null;
  let disposed = false;

  const logWarn = (msg) => {
    try {
      ctx.logger?.warn?.(`[dsh-agy-bridge] ${msg}`);
    } catch {
      /* ignore */
    }
  };

  // 共享偏好只在启动时只读加载；默认值绝不回写，只有显式 updateSettings
  // （或导出的 updateSharedSettings / patchSharedSettings）才会落盘。
  const sharedSettingsOptions =
    typeof config.settingsFile === 'string' && config.settingsFile.trim()
      ? { settingsFile: config.settingsFile.trim() }
      : {};
  let initialSharedSettings = { settings: {}, revision: 0, source: 'default' };
  try {
    initialSharedSettings = readSharedSettings(sharedSettingsOptions);
  } catch (err) {
    logWarn(`shared settings read failed: ${err?.message || err}`);
  }
  const settingsEntry = createSharedSettingsEntry(sharedSettingsOptions);

  // ── W3-C：SQLite Delta 账本（双端 agy / dsh 用量账本）──────────────────────
  // 构造失败（原生 sqlite 缺失 / 路径不可写）只静默降级为 null，绝不阻塞插件启动；
  // 服务端收到 null 时三条账本路由返回 available:false，其余能力完全不受影响。
  let deltaLedger = null;
  try {
    if (isSqliteAvailable()) {
      const ledgerPath =
        typeof config.deltaLedgerPath === 'string' && config.deltaLedgerPath.trim()
          ? config.deltaLedgerPath.trim()
          : '';
      deltaLedger = new SqliteDeltaLedger(ledgerPath ? { dbPath: ledgerPath } : {});
    }
  } catch (err) {
    deltaLedger = null;
    logWarn(`delta ledger unavailable: ${err?.message || err}`);
  }
  // 服务端配置保持原样，仅追加账本实例（不用修改 config 对象本身）。
  const bridgePanel = createBridgePanel({
    runtime: () => activeServer?.jobRuntime,
    sessions: () => activeServer?.dshSessions,
    providers: ['agy'],
    ignoreQuota: app => ignoresQuota(readSharedSettings(sharedSettingsOptions).settings, app),
  });
  mountBridgePanel(ctx, bridgePanel, sessionIdOf);
  const serverConfig = deltaLedger ? { ...config, deltaLedger } : config;

  const serverReady = startBridgeServer(ctx, store, serverConfig)
    .then((srv) => {
      if (disposed) {
        return srv.close().catch(() => {});
      }
      activeServer = srv;
      return srv;
    })
    .catch((err) => {
      serverError = err;
      logWarn(`failed to start bridge server: ${err?.message || err}`);
      return null;
    });

  ctx.effect(() => () => {
    disposed = true;
    closeAllCliSessions();
    void closeAllAcpSessions().catch(() => {});
    store.dispose();
    // W3-C：账本连接必须随插件停用关闭；关闭失败不影响停用流程。
    if (deltaLedger) {
      try {
        deltaLedger.close();
      } catch {
        /* 账本关闭失败不影响停用 */
      }
      deltaLedger = null;
    }
    // B4：插件停用时兜底收口共享 JobRuntime（bridge-server.close() 一般已先收口，
    // 这里是「服务未启动/启动失败」路径的唯一清理点）。失败不影响停用流程。
    try {
      shutdownAllJobs({
        reason: 'plugin_dispose',
        ...(typeof config.jobsRoot === 'string' && config.jobsRoot.trim()
          ? { jobsRoot: config.jobsRoot.trim() }
          : {}),
      });
    } catch {
      /* Job 收口失败不影响插件停用 */
    }
    if (activeServer) {
      void activeServer.close().catch(() => {});
    }
  }, 'dsh-agy-bridge:lifecycle');

  const progress = createProgressSink(store);
  try {
    ctx.on('agent/assistant-stream', progress.stream, { global: true });
  } catch {
    // Older hosts send assistant/chunk via session/event instead.
  }

  try {
    ctx.on(
      'agent/status',
      (payload) => {
        const sid = payload?.agent?.session?.id ?? payload?.agent?.id ?? payload?.sessionId;
        if (typeof sid === 'string' && sid) {
          store.noteSessionActivity(sid, payload?.status === 'running');
        }
      },
      { global: true },
    );
  } catch {
    /* optional event */
  }

  try {
    ctx.on(
      'session/event',
      (session, event) => {
        const sid = session?.id ?? session?.header?.id ?? event?.sessionId;
        if (typeof sid === 'string' && sid) {
          const running = event?.type === 'turn/start' ? true : event?.type === 'turn/end' ? false : undefined;
          activeServer?.dshSessions?.onEvent(sid, event);
          store.noteSessionActivity(sid, running);
          progress.event(sid, event?.type, event?.data);
        }
      },
      { global: true },
    );
  } catch {
    /* optional event */
  }

  let liveLlm = null;
  if (typeof ctx.inject === 'function') {
    try {
      ctx.inject(['llm'], (llmScoped) => {
        liveLlm = llmScoped?.llm || (typeof llmScoped?.get === 'function' ? llmScoped.get('llm') : null) || null;
        llmScoped.effect?.(
          () => () => {
            liveLlm = null;
          },
          'dsh-agy-bridge:llm',
        );
      });
    } catch {
      /* optional host llm service */
    }

    ctx.inject(['tools'], (scoped) => {
      const disposeTools = registerDshBridgeTools(scoped, {
        bridgePanel,
        getDshSessions: () => activeServer?.dshSessions,
        store,
        config,
        getLlm: () =>
          liveLlm ||
          (typeof scoped?.get === 'function' ? scoped.get('llm') : null) ||
          scoped?.llm ||
          (typeof ctx?.get === 'function' ? ctx.get('llm') : null) ||
          ctx?.llm ||
          null,
        serverInfo: () => ({
          host: activeServer?.host || config.host || '127.0.0.1',
          port: activeServer?.port || 0,
          discoveryFile: activeServer?.discoveryFile || '',
          error: serverError ? String(serverError.message || serverError) : '',
        }),
      });
      scoped.effect(() => disposeTools, 'dsh-agy-bridge:tools');
    });

    if (config.injectPromptContext !== false) {
      ctx.inject(['systemPrompt'], (scoped) => {
        scoped.effect(() =>
          scoped.systemPrompt.context({
            name: 'dsh-agy-bridge:inbox',
            order: Number.isFinite(Number(config.promptOrder)) ? Number(config.promptOrder) : 640,
            interpolate: false,
            text(context) {
              try {
                return (
                  store.renderPromptContext(sessionIdOf(context), {
                    includeNotifications: config.injectNotifications === true,
                    includePromptedAsks: config.injectPromptedAsks === true,
                  }) || ''
                );
              } catch {
                return '';
              }
            },
          }),
        );
      });
    }
  }

  // 内置 progress-rules：默认开启（config.progressRules !== false），支持 true / false / 配置对象。
  // 插件配置优先；未配置时沿用共享偏好里保存的对象（不拍平、不改写）。
  // 挂载前先做自动避让，避免与独立安装的 @local/dsh-progress-rules 双重注入。
  const effectiveProgressRules =
    config.progressRules !== undefined
      ? config.progressRules
    : resolveSharedProgressRules(initialSharedSettings?.settings);
  const progressRulesConfig = resolveProgressRulesConfig(effectiveProgressRules);
  if (progressRulesConfig !== null) {
    const mountProgressRules = (target) => {
      try {
        if (!shouldMountProgressRules(target, effectiveProgressRules)) {
          try {
            ctx.logger?.info?.('[dsh-agy-bridge] standalone progress-rules detected, skipping built-in registration');
          } catch {
            /* 诊断信息失败不影响主流程 */
          }
          return;
        }
        registerProgressRules(target, progressRulesConfig);
      } catch (err) {
        logWarn(`progress rules registration failed: ${err?.message || err}`);
      }
    };
    if (typeof ctx.inject === 'function') {
      try {
        ctx.inject(['systemPrompt'], mountProgressRules);
      } catch {
        mountProgressRules(ctx);
      }
    } else {
      mountProgressRules(ctx);
    }
  }

  return {
    store,
    serverReady,
    settings: settingsEntry,
    sharedSettings: initialSharedSettings,
    updateSettings: (patch, opts) => settingsEntry.update(patch, opts),
  };
}

// Cordis collects the entry point's return value as a teardown effect.
// Direct callers still receive the service from the named apply() above.
async function applyCordis(ctx, config) {
  await apply(ctx, config).serverReady;
}

export default { name, inject, Config, apply: applyCordis };
