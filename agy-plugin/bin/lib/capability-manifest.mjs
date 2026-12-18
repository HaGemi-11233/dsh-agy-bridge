/**
 * Wave C1 Chunk 1：Capability Manifest（能力清单 + Tier 0 前缀稳定性）。
 *
 * 仅依赖 Node 内置 `node:crypto`；本文件在 dsh-plugin 与 agy-plugin 中各有一份
 * **字节级完全一致**的副本，保证 AGY 插件独立部署时不跨目录 import。
 * 严禁把 cwd / 时间 / sessionId / 端口等动态状态写进 Tier 0 前缀。
 */
import { createHash } from 'node:crypto';

const MANIFEST_VERSION = '1.0.0';

function deepFreeze(value) {
  if (!value || typeof value !== 'object') return value;
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return Object.freeze(value);
}

const MEMBER_WAIT_TARGETS = {
  type: 'array',
  description: 'Batch: wait up to 8 sessions within ONE shared deadline.',
  items: {
    type: 'object',
    properties: {
      sessionId: { type: 'string', description: 'Target DSH session ID.' },
      chunkId: { type: 'string', description: 'Chunk id inside runId (opt).' },
      sinceSeq: { type: 'number', description: 'Baseline seq for this target (opt).' },
    },
    required: ['sessionId'],
    additionalProperties: false,
  },
};

const BRIDGE_WAIT_TOOL = {
  name: 'bridge_wait',
  domain: 'read',
  description:
    'Wait for a DSH turn or collect pending/late replies. Supports a single session (compatible with dsh_wait: sessionId, askId, approvalId, sinceSeq, waitId, timeoutSec, stallTimeoutSec, waitMode, messagesMode, runId/chunkId, traceId) or a batch via targets[] (mode="all", maxConcurrency, returnWhen).',
  inputSchema: {
    type: 'object',
    properties: {
      sessionId: { type: 'string', description: 'Def: bound/latest.' },
      askId: { type: 'string', description: 'Fetch late ask_* reply.' },
      approvalId: { type: 'string', description: 'Wait apr_* decision.' },
      sinceSeq: { type: 'number', description: 'Baseline event seq.' },
      waitId: { type: 'string', description: 'Wait receipt id; same waitId continues without losing events.' },
      timeoutSec: { type: 'number', description: 'Seconds (0 = immediate snapshot; def 120).' },
      stallTimeoutSec: { type: 'number', description: 'Idle seconds before stalled (def 90; 0 off).' },
      waitMode: { type: 'string', enum: ['legacy', 'turn_end'], description: 'legacy (def) | turn_end.' },
      compactUnsettled: { type: 'boolean', description: 'Drop unresolved empty placeholders (def true).' },
      roles: { type: 'array', items: { type: 'string', enum: ['user', 'assistant'] } },
      maxTextChars: { type: 'number', description: 'Max chars/msg (200-50000).' },
      maxMessageChars: { type: 'number', description: 'Incremental summary budget per message.' },
      includeSystem: { type: 'boolean' },
      messagesMode: { type: 'string', enum: ['final_only', 'all'] },
      conversationId: { type: 'string' },
      runId: { type: 'string', description: 'Chunk run id for durable cursor state.' },
      chunkId: { type: 'string', description: 'Chunk id inside runId.' },
      traceId: { type: 'string' },
      targets: MEMBER_WAIT_TARGETS,
      mode: { type: 'string', enum: ['all'], description: 'Batch mode (only "all").' },
      maxConcurrency: { type: 'number' },
      maxTextCharsPerTarget: { type: 'number' },
      returnWhen: { type: 'string', enum: ['all', 'any', 'all_or_urgent'] },
      verbose: { type: 'boolean', default: false },
    },
    additionalProperties: false,
  },
};

const BRIDGE_INSPECT_TOOL = {
  name: 'bridge_inspect',
  domain: 'read',
  description:
    'Read-only inspection via the DSH bridge. action: context (default, DSH context discovery/incremental), quote (read one session dialogue/evidence), library (dialogue archive list/search/status via libraryAction), cli_sessions (CLI session index), status (GET /bridge/status), verify (GET /bridge/verify for a run/chunk or session).',
  inputSchema: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['context', 'quote', 'library', 'cli_sessions', 'status', 'verify'],
        default: 'context',
        description: 'Inspection target.',
      },
      libraryAction: {
        type: 'string',
        enum: ['list', 'search', 'status'],
        default: 'list',
        description: 'Sub-action when action="library".',
      },
      sessionId: { type: 'string' },
      conversationId: { type: 'string' },
      limit: { type: 'number' },
      sinceSeq: { type: 'number' },
      roles: { type: 'array', items: { type: 'string', enum: ['user', 'assistant'] } },
      includeSystem: { type: 'boolean' },
      includeMeta: { type: 'boolean' },
      includeSubagents: { type: 'boolean' },
      maxTextChars: { type: 'number' },
      maxMessageChars: { type: 'number' },
      full: { type: 'boolean' },
      compact: { type: 'boolean' },
      provider: { type: 'string', enum: ['auto', 'dsh', 'agy'], default: 'auto' },
      view: { type: 'string', enum: ['dialogue', 'evidence'], default: 'dialogue' },
      fromTurn: { type: 'integer' },
      toTurn: { type: 'integer' },
      turn: { type: 'integer' },
      maxChars: { type: 'integer' },
      query: { type: 'string' },
      providers: { type: 'array', items: { type: 'string', enum: ['dsh', 'agy'] } },
      sessionIds: { type: 'array', items: { type: 'string' } },
      role: { type: 'string', enum: ['user', 'assistant'] },
      status: { type: 'array', items: { type: 'string' } },
      searchableOnly: { type: 'boolean' },
      sinceMs: { type: 'number' },
      untilMs: { type: 'number' },
      cursor: { type: 'string' },
      maxMatchesPerSession: { type: 'number' },
      caseSensitive: { type: 'boolean' },
      scope: { type: 'string', enum: ['current', 'allowed', 'all'] },
      currentWorkspace: { type: 'string' },
      callerRoots: { type: 'array', items: { type: 'string' } },
      jobId: { type: 'string' },
      runId: { type: 'string', description: 'action="verify": target run id.' },
      chunkId: { type: 'string', description: 'action="verify": target chunk id.' },
      workspaceRoot: { type: 'string', description: 'action="cli_sessions": optional roots filter.' },
      verbose: { type: 'boolean', default: false },
    },
    additionalProperties: false,
  },
};

const BRIDGE_SUBMIT_TOOL = {
  name: 'bridge_submit',
  domain: 'exec',
  description:
    'Mutating submission via the DSH bridge. action: create_session (default, create/reuse DSH session, optional prompt + wait), send_message (send prompt into a session: steer/queue), dialogue_sync (trigger asynchronous dialogue archive sync).',
  inputSchema: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['create_session', 'send_message', 'dialogue_sync'],
        default: 'create_session',
        description: 'Submission action.',
      },
      workspaceId: { type: 'string' },
      cwd: { type: 'string' },
      title: { type: 'string' },
      agentPreset: { type: 'string' },
      permissionMode: { type: 'string' },
      approvalPolicy: { type: 'string', enum: ['ask', 'never', 'inherit'] },
      autoRegisterWorkspace: { type: 'boolean' },
      forceNew: { type: 'boolean' },
      prompt: { type: 'string' },
      wait: { type: 'boolean' },
      timeoutSec: { type: 'number' },
      requestId: { type: 'string' },
      waitTimeoutSec: { type: 'number' },
      waitId: { type: 'string' },
      messagesMode: { type: 'string', enum: ['final_only', 'all'] },
      bind: { type: 'boolean' },
      conversationId: { type: 'string' },
      runId: { type: 'string' },
      chunkId: { type: 'string' },
      verifyCmd: { type: 'string' },
      verifyFile: { type: 'string' },
      verifyArgs: { type: 'array', items: { type: 'string' } },
      verifyCwd: { type: 'string' },
      frozenTestFiles: { type: 'array', items: { type: 'string' } },
      allowTestEdit: { type: 'boolean' },
      maxAttempts: { type: 'number' },
      wallSeconds: { type: 'number' },
      reviewAvailable: { type: 'boolean' },
      text: { type: 'string', description: 'send_message: canonical prompt body.' },
      message: { type: 'string', description: 'send_message: deprecated alias of text.' },
      sessionId: { type: 'string' },
      mode: { type: 'string', enum: ['auto', 'steer', 'queue'] },
      interrupt: { type: 'boolean' },
      providers: { type: 'array', items: { type: 'string', enum: ['dsh', 'agy'] } },
      sinceMs: { type: 'number' },
      limit: { type: 'number' },
      concurrency: { type: 'number' },
      verbose: { type: 'boolean', default: false },
    },
    additionalProperties: false,
  },
};

const BRIDGE_EXEC_TOOL = {
  name: 'bridge_exec',
  domain: 'exec',
  description:
    'Run a shell command or script file on the DSH host (compatible with dsh_exec: command XOR file, interpreter, args, cwd, timeoutSec, maxOutputChars; judge by exitCode).',
  inputSchema: {
    type: 'object',
    properties: {
      command: { type: 'string', description: 'Exclusive with file.' },
      file: { type: 'string', description: 'Script file; exclusive with command.' },
      interpreter: {
        type: 'string',
        enum: ['auto', 'bash', 'pwsh', 'node', 'python', 'cmd'],
        description: 'auto (by ext) | bash | pwsh | node | python | cmd',
      },
      args: { type: 'array', items: { type: 'string' } },
      cwd: { type: 'string', description: 'Def: host cwd.' },
      timeoutSec: { type: 'number', description: 'Seconds (1-600, def 120).' },
      maxOutputChars: { type: 'number', description: 'Def 20000.' },
      conversationId: { type: 'string' },
      verbose: { type: 'boolean', default: false },
    },
    additionalProperties: false,
  },
};

const BRIDGE_CONTROL_TOOL = {
  name: 'bridge_control',
  domain: 'exec',
  description:
    'Control-plane actions via the DSH bridge. action: notify (default, non-blocking progress/artifact notification), cancel_turn (hard interrupt current turn), ask (ask DSH; reply via agy_bridge_reply), approve (request allow/deny before sensitive action; put the approval action text in approvalAction).',
  inputSchema: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['cancel_turn', 'notify', 'ask', 'approve'],
        default: 'notify',
        description: 'Control action to dispatch.',
      },
      approvalAction: {
        type: 'string',
        description: 'action="approve": required sensitive-action description (dispatched as dsh_approve.action).',
      },
      title: { type: 'string' },
      message: { type: 'string' },
      kind: { type: 'string' },
      conversationId: { type: 'string' },
      sessionId: { type: 'string' },
      artifacts: { type: 'array', items: { type: 'string' } },
      question: { type: 'string' },
      options: { type: 'array', items: { type: 'string' } },
      context: { type: 'string' },
      promptSession: { type: 'boolean' },
      wait: { type: 'boolean' },
      timeoutSec: { type: 'number' },
      expectedTurnId: { type: 'string' },
      reason: { type: 'string' },
      detail: { type: 'string' },
      risk: { type: 'string', enum: ['low', 'medium', 'high'] },
      verbose: { type: 'boolean', default: false },
    },
    additionalProperties: false,
  },
};

const CODEX_CONSULT_TOOL = {
  name: 'codex_consult',
  domain: 'consult',
  description:
    'Read-only consult to the Codex peer for design/architecture questions, code explanation, or a second opinion. Never writes files or executes commands.',
  inputSchema: {
    type: 'object',
    properties: {
      prompt: { type: 'string', description: 'Question or review instruction for the Codex peer.' },
      context: { type: 'string', description: 'Optional extra context.' },
      cwd: { type: 'string', description: 'Workspace directory to read from.' },
      timeoutSec: { type: 'number' },
      verbose: { type: 'boolean', default: false },
    },
    required: ['prompt'],
    additionalProperties: false,
  },
};

const CODEX_REVIEW_TOOL = {
  name: 'codex_review',
  domain: 'consult',
  description:
    'Read-only Codex peer review of code or changes. Never modifies files; returns review findings as text.',
  inputSchema: {
    type: 'object',
    properties: {
      prompt: { type: 'string', description: 'Review focus / instructions.' },
      files: { type: 'array', items: { type: 'string' }, description: 'Optional file paths to focus on.' },
      cwd: { type: 'string', description: 'Workspace directory to review.' },
      timeoutSec: { type: 'number' },
      verbose: { type: 'boolean', default: false },
    },
    required: ['prompt'],
    additionalProperties: false,
  },
};

const DUAL_RESIDENT_TOOLS = [
  BRIDGE_WAIT_TOOL,
  BRIDGE_INSPECT_TOOL,
  BRIDGE_SUBMIT_TOOL,
  BRIDGE_EXEC_TOOL,
  BRIDGE_CONTROL_TOOL,
];

const TRI_RESIDENT_TOOLS = [
  BRIDGE_WAIT_TOOL,
  BRIDGE_INSPECT_TOOL,
  BRIDGE_SUBMIT_TOOL,
  BRIDGE_EXEC_TOOL,
  BRIDGE_CONTROL_TOOL,
  CODEX_CONSULT_TOOL,
  CODEX_REVIEW_TOOL,
];

const ROUTE_DOMAINS = [
  // ── read 域 ──────────────────────────────────────────────────────────────
  { method: 'GET', pathPrefix: '/bridge/health', exact: true, domain: 'read' },
  { method: 'GET', pathPrefix: '/bridge/stats', exact: true, domain: 'read' },
  { method: 'GET', pathPrefix: '/bridge/status', exact: true, domain: 'read' },
  { method: 'GET', pathPrefix: '/bridge/ledger/deltas', exact: true, domain: 'read' },
  { method: 'POST', pathPrefix: '/bridge/ledger/deltas', exact: true, domain: 'read' },
  { method: 'GET', pathPrefix: '/bridge/ledger/ab', exact: true, domain: 'read' },
  { method: 'POST', pathPrefix: '/bridge/ledger/ab', exact: true, domain: 'read' },
  { method: 'GET', pathPrefix: '/bridge/context', exact: true, domain: 'read' },
  { method: 'POST', pathPrefix: '/bridge/quote', exact: true, domain: 'read' },
  { method: 'GET', pathPrefix: '/bridge/dialogue-library/list', exact: true, domain: 'read' },
  { method: 'POST', pathPrefix: '/bridge/dialogue-library/list', exact: true, domain: 'read' },
  { method: 'GET', pathPrefix: '/bridge/dialogue-library/search', exact: true, domain: 'read' },
  { method: 'POST', pathPrefix: '/bridge/dialogue-library/search', exact: true, domain: 'read' },
  { method: 'GET', pathPrefix: '/bridge/dialogue-library/status', exact: true, domain: 'read' },
  { method: 'GET', pathPrefix: '/bridge/cli-sessions', exact: true, domain: 'read' },
  { method: 'POST', pathPrefix: '/bridge/cli-sessions', exact: true, domain: 'read' },
  { method: 'GET', pathPrefix: '/bridge/wait/receipt', exact: true, domain: 'read' },
  { method: 'POST', pathPrefix: '/bridge/wait/receipt', exact: true, domain: 'read' },
  { method: 'POST', pathPrefix: '/bridge/wait-turn', exact: true, domain: 'read' },
  { method: 'POST', pathPrefix: '/bridge/wait-batch', exact: true, domain: 'read' },
  { method: 'GET', pathPrefix: '/bridge/leases', exact: true, domain: 'read' },
  { method: 'GET', pathPrefix: '/bridge/verify', exact: false, domain: 'read' },
  { method: 'GET', pathPrefix: '/bridge/runs', exact: false, domain: 'read' },
  { method: 'GET', pathPrefix: '/bridge/cli/warm', exact: true, domain: 'read' },
  { method: 'GET', pathPrefix: '/bridge/cli/quota', exact: true, domain: 'read' },
  // ── exec 域 ──────────────────────────────────────────────────────────────
  { method: 'POST', pathPrefix: '/bridge/dialogue-library/sync', exact: true, domain: 'exec' },
  { method: 'POST', pathPrefix: '/bridge/leases/acquire', exact: true, domain: 'exec' },
  { method: 'POST', pathPrefix: '/bridge/leases/heartbeat', exact: true, domain: 'exec' },
  { method: 'POST', pathPrefix: '/bridge/leases/release', exact: true, domain: 'exec' },
  { method: 'POST', pathPrefix: '/bridge/runs', exact: false, domain: 'exec' },
  { method: 'POST', pathPrefix: '/bridge/cancel-turn', exact: true, domain: 'exec' },
  { method: 'POST', pathPrefix: '/bridge/notify', exact: true, domain: 'exec' },
  { method: 'POST', pathPrefix: '/bridge/ask', exact: true, domain: 'exec' },
  { method: 'POST', pathPrefix: '/bridge/approve', exact: true, domain: 'exec' },
  { method: 'POST', pathPrefix: '/bridge/chunks/dispatch', exact: true, domain: 'exec' },
  { method: 'POST', pathPrefix: '/bridge/session/create', exact: true, domain: 'exec' },
  { method: 'POST', pathPrefix: '/bridge/create-session', exact: true, domain: 'exec' },
  { method: 'POST', pathPrefix: '/bridge/exec', exact: true, domain: 'exec' },
  { method: 'POST', pathPrefix: '/bridge/prompt-dsh', exact: true, domain: 'exec' },
  { method: 'POST', pathPrefix: '/bridge/steer/enqueue', exact: true, domain: 'exec' },
  { method: 'POST', pathPrefix: '/bridge/steer/poll', exact: true, domain: 'exec' },
  { method: 'POST', pathPrefix: '/bridge/reply', exact: true, domain: 'exec' },
  { method: 'POST', pathPrefix: '/bridge/cli/run', exact: true, domain: 'exec' },
];

export const CAPABILITY_MANIFEST = deepFreeze({
  version: MANIFEST_VERSION,
  domains: {
    read: { secretField: 'readSecret' },
    consult: { secretField: 'consultSecret' },
    exec: { secretField: 'execSecret' },
  },
  residentTools: {
    dual: DUAL_RESIDENT_TOOLS,
    tri: TRI_RESIDENT_TOOLS,
  },
  routeDomains: ROUTE_DOMAINS,
});

const LEGACY_TOOL_DOMAINS = Object.freeze({
  dsh_context: 'read',
  dsh_wait: 'read',
  dsh_quote_session: 'read',
  dsh_dialogue_library: 'read',
  dsh_cli_sessions: 'read',
  dsh_notify: 'exec',
  dsh_ask: 'exec',
  dsh_approve: 'exec',
  dsh_create_session: 'exec',
  dsh_dispatch_chunks: 'exec',
  dsh_exec: 'exec',
  dsh_send_message: 'exec',
  dsh_dialogue_sync: 'exec',
  dsh_cancel_turn: 'exec',
});

const TOOL_DOMAIN_MAP = (() => {
  const map = new Map();
  for (const list of [CAPABILITY_MANIFEST.residentTools.dual, CAPABILITY_MANIFEST.residentTools.tri]) {
    for (const tool of list) map.set(tool.name, tool.domain);
  }
  for (const [name, domain] of Object.entries(LEGACY_TOOL_DOMAINS)) map.set(name, domain);
  return map;
})();

function normalizeProfile(profile) {
  return profile === 'tri' ? 'tri' : 'dual';
}

function normalizePathname(pathname) {
  const raw = typeof pathname === 'string' ? pathname : '';
  let pathPart = raw.split('?')[0].split('#')[0].trim();
  if (!pathPart) return '/';
  if (!pathPart.startsWith('/')) pathPart = `/${pathPart}`;
  return pathPart;
}

/** 返回固定顺序、无动态字段的 MCP tool 定义（剥离 domain 等内部字段）。 */
export function getResidentTools(profile = 'dual') {
  const key = normalizeProfile(profile);
  return CAPABILITY_MANIFEST.residentTools[key].map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
  }));
}

/** 工具名 → 能力域（覆盖 5/7 常驻新工具与 13 个 legacy dsh_* 工具）；未知返回 null。 */
export function resolveToolDomain(toolName) {
  if (typeof toolName !== 'string' || !toolName.trim()) return null;
  return TOOL_DOMAIN_MAP.get(toolName.trim()) || null;
}

/** 服务端：按方法 + 路径查表得到所需域；未匹配默认 'exec'（安全失败关闭）。 */
export function resolveRequiredDomain(method, pathname) {
  const m = String(method || 'GET').toUpperCase();
  const p = normalizePathname(pathname);
  for (const route of CAPABILITY_MANIFEST.routeDomains) {
    if (route.method !== m) continue;
    const matched = route.exact
      ? p === route.pathPrefix
      : p === route.pathPrefix || p.startsWith(`${route.pathPrefix}/`);
    if (matched) return route.domain;
  }
  return 'exec';
}

/** 客户端：与服务端同源查表，返回应发送的安全域 'read' | 'exec'。 */
export function resolveClientDomainForPath(method, pathname) {
  const domain = resolveRequiredDomain(method, pathname);
  return domain === 'read' ? 'read' : 'exec';
}

/** 确定性 Tier 0 前缀：固定字段顺序，不含任何动态状态。 */
export function serializeTier0Prefix({ profile = 'dual', staticRules = '' } = {}) {
  const normalizedProfile = normalizeProfile(profile);
  const rules = typeof staticRules === 'string' ? staticRules : String(staticRules ?? '');
  return JSON.stringify({
    version: CAPABILITY_MANIFEST.version,
    profile: normalizedProfile,
    domains: CAPABILITY_MANIFEST.domains,
    tools: getResidentTools(normalizedProfile),
    routeDomains: CAPABILITY_MANIFEST.routeDomains,
    staticRules: rules,
  });
}

/** Tier 0 前缀的 SHA-256 前 16 位 hex。 */
export function computeTier0PrefixHash({ profile = 'dual', staticRules = '' } = {}) {
  const serialized = serializeTier0Prefix({ profile, staticRules });
  return createHash('sha256').update(serialized, 'utf8').digest('hex').slice(0, 16);
}

/**
 * Prompt cache key：
 * - hotShards <= 1: `bridge:${profile}:${tier0Hash}`（跨仓库共享 Tier 0）；
 * - hotShards > 1: 按 workspaceId SHA-256 前 8 位取无符号整数 % hotShards 分片。
 */
export function buildPromptCacheKey({ profile = 'dual', tier0Hash = '', workspaceId = '', hotShards = 1 } = {}) {
  const normalizedProfile = normalizeProfile(profile);
  const hash = typeof tier0Hash === 'string' ? tier0Hash : String(tier0Hash ?? '');
  const rawShards = Number(hotShards);
  const shards = Number.isFinite(rawShards) ? Math.floor(rawShards) : 1;
  const base = `bridge:${normalizedProfile}:${hash}`;
  if (!(shards > 1)) return base;
  const wid = typeof workspaceId === 'string' ? workspaceId : String(workspaceId ?? '');
  const digest = createHash('sha256').update(wid, 'utf8').digest('hex');
  const unsigned = parseInt(digest.slice(0, 8), 16) >>> 0;
  const shard = unsigned % shards;
  return `${base}:${shard}`;
}

export default CAPABILITY_MANIFEST;
