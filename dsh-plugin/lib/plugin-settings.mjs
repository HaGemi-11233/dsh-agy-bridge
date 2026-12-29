/**
 * Plugin settings schema & DSH -> AGY settings sync helper.
 *
 * Keeps `@local/dsh-agy-bridge` free of static `@deepseek-ai/*` imports:
 * - `buildConfigSchema(Schema)` builds a Cordis/Schemastery schema when the
 *   host provides `@deepseek-ai/schemastery` dynamically.
 * - `syncSettingsToFile()` persists cross-process settings (currently
 *   `tokenUsageMode`) to `~/.dsh/dsh-agy-bridge-settings.json` so AGY's
 *   synchronous `PostInvocation` hook can honor DSH-side changes without
 *   blocking on HTTP calls.
 */
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const SETTINGS_FILE_NAME = 'dsh-agy-bridge-settings.json';
export const TOKEN_USAGE_MODES = ['both', 'turn', 'step', 'off'];
export const DEFAULT_TOKEN_USAGE_MODE = 'both';

/**
 * Plain-language settings metadata matching the approved DSH settings layout.
 * Ordered as: 界面显示 -> 安全与权限 -> 提示与协作 -> 高级设置（一般不用改）.
 */
export const PLUGIN_SETTINGS_METADATA = [
  {
    group: '界面显示',
    key: 'tokenUsageMode',
    type: 'enum',
    options: TOKEN_USAGE_MODES,
    default: 'both',
    label: 'AGY 对话里的 Token 统计条',
    description: '控制每次回复后，要不要在对话里显示缓存命中和用量提示（环境变量设置优先）',
  },
  {
    group: '安全与权限',
    key: 'defaultSessionPermissionMode',
    type: 'enum',
    options: ['workspace-write', 'inherit'],
    default: 'workspace-write',
    label: '新开 DSH 会话的文件权限',
    description: '默认只能在当前项目文件夹里改文件，避免误改别处',
  },
  {
    group: '安全与权限',
    key: 'defaultSessionApprovalPolicy',
    type: 'enum',
    options: ['ask', 'inherit', 'never'],
    default: 'ask',
    label: '执行操作前要不要问我',
    description: '建议保留“每次询问”，能先确认再动重要文件',
  },
  {
    group: '安全与权限',
    key: 'dialogueExport',
    type: 'boolean',
    default: true,
    label: '历史对话自动存档',
    description: '对话结束后自动保存记录，方便以后搜索和引用',
  },
  {
    group: '提示与协作',
    key: 'injectPromptContext',
    type: 'boolean',
    default: true,
    label: '自动带入桥接消息',
    description: '让 DSH 干活时自动看到来自 AGY 的最新消息',
  },
  {
    group: '提示与协作',
    key: 'progressRules',
    type: 'boolean',
    default: true,
    label: '自动提醒汇报进度',
    description: '任务比较长时提醒 AI 定期告诉你做到哪了',
  },
  {
    group: '高级设置（一般不用改）',
    key: 'injectNotifications',
    type: 'boolean',
    default: false,
    label: '通知也带入上下文',
    description: '开启后，普通进度通知也会塞进 AI 提示词里',
  },
  {
    group: '高级设置（一般不用改）',
    key: 'injectPromptedAsks',
    type: 'boolean',
    default: false,
    label: '待回复提问也带入上下文',
    description: '开启后，已发出的待回复提问也会带入提示词',
  },
  {
    group: '高级设置（一般不用改）',
    key: 'defaultEngine',
    type: 'enum',
    options: ['acp', 'cli'],
    default: 'acp',
    label: '默认连接方式',
    description: '一般保持“自动长连接”（acp），更省事也更稳定',
  },
  {
    group: '高级设置（一般不用改）',
    key: 'routerLlm',
    type: 'boolean',
    default: false,
    label: '允许用额外模型判断分工',
    description: '开启后拿不准时多问一次模型，可能多花钱',
  },
  {
    group: '高级设置（一般不用改）',
    key: 'portFallback',
    type: 'boolean',
    default: true,
    label: '端口被占用时自动换端口',
    description: '默认 47821 被别的程序占用时自动换一个可用端口',
  },
];

const OPTION_LABELS = {
  tokenUsageMode: {
    both: '全部显示（默认）',
    turn: '只看每轮汇总',
    step: '只看每一步',
    off: '关闭显示',
  },
  defaultSessionPermissionMode: {
    'workspace-write': '仅当前项目可写（推荐）',
    inherit: '跟随软件默认',
  },
  defaultSessionApprovalPolicy: {
    ask: '每次询问（推荐）',
    inherit: '跟随软件默认',
    never: '不再询问（有风险）',
  },
  defaultEngine: {
    acp: '自动长连接（推荐）',
    cli: '命令行模式',
  },
};

export function normalizeTokenUsageMode(value) {
  const normalized = String(value ?? '').trim().toLowerCase();
  return TOKEN_USAGE_MODES.includes(normalized) ? normalized : DEFAULT_TOKEN_USAGE_MODE;
}

export function resolveSettingsFilePath({ config = {}, env = process.env, home } = {}) {
  if (config && config.settingsFile === false) return '';
  if (config && typeof config.settingsFile === 'string' && config.settingsFile.trim()) {
    return config.settingsFile.trim();
  }
  const fromEnv = env && typeof env.DSH_BRIDGE_SETTINGS_FILE === 'string'
    ? env.DSH_BRIDGE_SETTINGS_FILE.trim()
    : '';
  if (fromEnv) return fromEnv;
  const dshHome = env && typeof env.DSH_HOME === 'string' && env.DSH_HOME.trim()
    ? env.DSH_HOME.trim()
    : join(home || homedir(), '.dsh');
  return join(dshHome, SETTINGS_FILE_NAME);
}

/**
 * Atomically persist the synced settings payload for AGY hooks.
 * Fail-open: returns `{ ok: false, error }` instead of throwing.
 */
export function syncSettingsToFile({ config = {}, env = process.env, home } = {}) {
  try {
    const filePath = resolveSettingsFilePath({ config, env, home });
    if (!filePath) return { ok: true, skipped: true, path: '' };

    const payload = {
      version: 1,
      tokenUsageMode: normalizeTokenUsageMode(config?.tokenUsageMode ?? DEFAULT_TOKEN_USAGE_MODE),
      updatedAt: new Date().toISOString(),
    };

    mkdirSync(dirname(filePath), { recursive: true });
    const tmpPath = `${filePath}.${process.pid}.tmp`;
    writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    renameSync(tmpPath, filePath);
    return { ok: true, path: filePath, settings: payload };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

function attachMeta(node, meta) {
  let out = node;
  if (out && typeof out.default === 'function' && meta.default !== undefined) {
    out = out.default(meta.default);
  }
  const desc = `${meta.label}：${meta.description}`;
  if (out && typeof out.description === 'function') {
    out = out.description(desc);
  }
  return out;
}

function buildEnumNode(Schema, meta) {
  const labels = OPTION_LABELS[meta.key] || {};
  if (typeof Schema.union === 'function' && typeof Schema.const === 'function') {
    const members = meta.options.map((value) => {
      let item = Schema.const(value);
      if (labels[value] && item && typeof item.description === 'function') {
        item = item.description(labels[value]);
      }
      return item;
    });
    return attachMeta(Schema.union(members), meta);
  }
  return attachMeta(Schema.string(), meta);
}

/**
 * Build a Cordis/Schemastery Config schema without static `@deepseek-ai/*` deps.
 * Returns `null` when no compatible `Schema` builder is provided.
 */
export function buildConfigSchema(Schema) {
  if (!Schema || typeof Schema.object !== 'function') return null;

  const fields = {};
  for (const meta of PLUGIN_SETTINGS_METADATA) {
    if (meta.type === 'boolean') {
      fields[meta.key] = attachMeta(Schema.boolean(), meta);
    } else if (meta.type === 'enum') {
      fields[meta.key] = buildEnumNode(Schema, meta);
    }
  }

  return Schema.object(fields);
}

/**
 * Dynamically attempt to load `@deepseek-ai/schemastery` inside DSH host runtime.
 * Returns `null` gracefully in standalone Node environments.
 */
export async function loadHostConfigSchema() {
  try {
    const mod = await import('@deepseek-ai/schemastery');
    const Schema = mod?.default ?? mod?.Schema ?? mod;
    return buildConfigSchema(Schema);
  } catch {
    return null;
  }
}
