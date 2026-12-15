import { chmodSync, closeSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { VERIFY_STATES } from './verify-fsm.mjs';

// P0-A：按 `runId` 持久化的分块运行记录（RunStore）。
//
// 设计约束（对应 Handoff §2.2 / §2.3 / §2.4）：
// 1. 落盘位置固定为 `<runsDir>/<runId>.json`，`runsDir` 默认 `<bridgeStateDir>/runs`；
//    原子写 `tmp + rename`，文件权限 0o600（Windows 上 chmod 基本无副作用，失败静默）。
// 2. 三类状态严格分离，互不代写：
//    - `workerState`：dispatched / running / reply_received / stopped_no_reply / failed
//    - `artifactState`：pending / ready / scope_violation（只由产物核对更新）
//    - `gateState`：pending / passed / failed（**只**由门禁汇总器更新，本文件只提供 set）
// 3. 游标语义：`sinceSeq = Math.max(baselineSeq, lastCollectedSeq)`；`baselineSeq` 必须在
//    派发 prompt **之前**采样，避免「快速完成」时把新回复算进基线而漏收。
// 4. `lastCollectedSeq` 只在**真正收到回复**时前移；`stopped_no_reply` 保持游标不动，
//    这样迟到的回复仍能被后续 `dsh_wait` 找回（幂等且不丢结果）。

const DEFAULT_RUNS_SUBDIR = 'runs';
const RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const CHUNK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export const WORKER_STATES = Object.freeze([
  'dispatched',
  'running',
  'reply_received',
  'stopped_no_reply',
  'failed',
]);
export const ARTIFACT_STATES = Object.freeze(['pending', 'ready', 'scope_violation']);
export const GATE_STATES = Object.freeze(['pending', 'passed', 'failed']);

/** `runId` / `chunkId` 的路径安全校验：只允许字母数字与 `._-`，禁止 `..` 与分隔符。 */
export function sanitizeRunId(raw) {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value || !RUN_ID_RE.test(value) || value.includes('..')) return '';
  return value;
}

export function sanitizeChunkId(raw) {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value || !CHUNK_ID_RE.test(value) || value.includes('..')) return '';
  return value;
}

function toInt(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

function nowIso() {
  return new Date().toISOString();
}

/** 原子写：同目录 tmp → rename，权限 0o600。失败抛出由调用方决定是否吞。 */
function writeJsonAtomic(filePath, data) {
  const dir = join(filePath, '..');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${Date.now().toString(36)}.${Math.random()
    .toString(36)
    .slice(2, 8)}.tmp`;
  const payload = `${JSON.stringify(data, null, 2)}\n`;
  let fd = null;
  try {
    fd = openSync(tmpPath, 'w', 0o600);
    writeSync(fd, payload, null, 'utf8');
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
  try {
    chmodSync(tmpPath, 0o600);
  } catch {
    /* Windows 上 chmod 可能不可用，不影响正确性 */
  }
  renameSync(tmpPath, filePath);
  try {
    chmodSync(filePath, 0o600);
  } catch {
    /* 同上 */
  }
}

/** 精简 verifyContract（冻结验收契约）：只保留白名单字段，未知字段不落盘。 */
function normalizeVerifyContract(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const str = (v) => (typeof v === 'string' ? v : '');
  const args = Array.isArray(raw.verifyArgs)
    ? raw.verifyArgs.map((a) => String(a)).slice(0, 256)
    : [];
  const frozenTestFiles = Array.isArray(raw.frozenTestFiles)
    ? raw.frozenTestFiles.filter((x) => typeof x === 'string' && x.trim()).slice(0, 256)
    : [];
  let frozenTestHashes = {};
  if (raw.frozenTestHashes && typeof raw.frozenTestHashes === 'object' && !Array.isArray(raw.frozenTestHashes)) {
    const entries = Object.entries(raw.frozenTestHashes).slice(0, 512);
    frozenTestHashes = Object.fromEntries(
      entries.map(([k, v]) => [String(k), typeof v === 'string' && v ? v : null]),
    );
  }
  const maxAttempts = (() => {
    const n = Number(raw.maxAttempts);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 2;
  })();
  const wallSeconds = (() => {
    const n = Number(raw.wallSeconds);
    return Number.isFinite(n) && n > 0 ? n : 300;
  })();
  return {
    ...(typeof raw.key === 'string' && raw.key ? { key: raw.key } : {}),
    runId: str(raw.runId),
    chunkId: str(raw.chunkId),
    sessionId: str(raw.sessionId),
    workspaceRoot: str(raw.workspaceRoot),
    verifyCmd: str(raw.verifyCmd),
    verifyFile: str(raw.verifyFile),
    verifyArgs: args,
    verifyCwd: str(raw.verifyCwd),
    frozenTestFiles,
    frozenTestHashes,
    allowTestEdit: raw.allowTestEdit === true,
    maxAttempts,
    wallSeconds,
    reviewAvailable: raw.reviewAvailable === true,
    admittedAt: str(raw.admittedAt),
  };
}

/** 精简工作区审计摘要（仅保留核对结论与路径清单，不落文件内容）。 */
function normalizeWorkspaceAudit(raw) {  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const list = (value) => (Array.isArray(value) ? value.slice(0, 256) : []);
  return {
    ok: raw.ok === true,
    scopeViolation: raw.scopeViolation === true,
    freezeRequired: raw.freezeRequired === true,
    mode: raw.mode === 'read' ? 'read' : 'write',
    outOfScopeFiles: list(raw.outOfScopeFiles),
    inScopeFiles: list(raw.inScopeFiles),
    hostMetadataSideEffects: list(raw.hostMetadataSideEffects),
    cleanedHostMetadata: Array.isArray(raw.cleanedHostMetadata)
      ? raw.cleanedHostMetadata.filter((x) => typeof x === 'string').slice(0, 32)
      : [],
    changedCount: toInt(raw.changedCount, 0),
    auditedAt: typeof raw.auditedAt === 'string' ? raw.auditedAt : nowIso(),
  };
}

/** 读回时补齐缺省字段，保证老记录（或手工写的记录）形状一致。 */
function normalizeChunk(raw, chunkId) {
  const c = raw && typeof raw === 'object' ? raw : {};
  const ownedFiles = Array.isArray(c.ownedFiles)
    ? c.ownedFiles.filter((x) => typeof x === 'string' && x.trim()).slice(0, 256)
    : [];
  const workspaceAudit = normalizeWorkspaceAudit(c.workspaceAudit);
  const verifyContract = normalizeVerifyContract(c.verifyContract);
  const verifyState = VERIFY_STATES.includes(c.verifyState) ? c.verifyState : '';
  const verifyAttempts = Array.isArray(c.verifyAttempts)
    ? c.verifyAttempts
        .filter((a) => a && typeof a === 'object' && !Array.isArray(a))
        .slice(-16)
        .map((a) => structuredCloneSafe(a))
    : [];
  return {
    chunkId: sanitizeChunkId(c.chunkId) || chunkId,
    sessionId: typeof c.sessionId === 'string' ? c.sessionId : '',
    turnId: c.turnId ?? null,
    baselineSeq: toInt(c.baselineSeq, 0),
    lastCollectedSeq: toInt(c.lastCollectedSeq, 0),
    expectedOutputs: Array.isArray(c.expectedOutputs)
      ? c.expectedOutputs.filter((x) => typeof x === 'string' && x.trim()).slice(0, 64)
      : [],
    workerState: WORKER_STATES.includes(c.workerState) ? c.workerState : 'dispatched',
    artifactState: ARTIFACT_STATES.includes(c.artifactState) ? c.artifactState : 'pending',
    gateState: GATE_STATES.includes(c.gateState) ? c.gateState : 'pending',
    lastUpdatedAt: typeof c.lastUpdatedAt === 'string' ? c.lastUpdatedAt : nowIso(),
    ...(c.traceId ? { traceId: String(c.traceId) } : {}),
    ...(typeof c.workspaceRoot === 'string' && c.workspaceRoot ? { workspaceRoot: c.workspaceRoot } : {}),
    ...(typeof c.leaseId === 'string' && c.leaseId ? { leaseId: c.leaseId } : {}),
    ...(c.leaseMode === 'write' || c.leaseMode === 'read' ? { leaseMode: c.leaseMode } : {}),
    ...(Number.isFinite(c.fencingToken) ? { fencingToken: c.fencingToken } : {}),
    ...(ownedFiles.length > 0 ? { ownedFiles } : {}),
    ...(workspaceAudit ? { workspaceAudit } : {}),
    ...(verifyContract ? { verifyContract } : {}),
    ...(verifyState ? { verifyState } : {}),
    ...(verifyAttempts.length > 0 ? { verifyAttempts } : {}),
  };
}

function normalizeRecord(raw, runId) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const chunks = r.chunks && typeof r.chunks === 'object' && !Array.isArray(r.chunks) ? r.chunks : {};
  const out = {};
  for (const [key, value] of Object.entries(chunks)) {
    const chunkId = sanitizeChunkId(key);
    if (!chunkId) continue;
    out[chunkId] = normalizeChunk(value, chunkId);
  }
  return {
    runId,
    createdAt: typeof r.createdAt === 'string' ? r.createdAt : nowIso(),
    updatedAt: typeof r.updatedAt === 'string' ? r.updatedAt : nowIso(),
    contractRef:
      r.contractRef && typeof r.contractRef === 'object'
        ? {
            ...(typeof r.contractRef.path === 'string' ? { path: r.contractRef.path } : {}),
            ...(typeof r.contractRef.gitHead === 'string' ? { gitHead: r.contractRef.gitHead } : {}),
          }
        : {},
    chunks: out,
  };
}

export class RunStore {
  #runsDir;

  constructor(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const dir =
      typeof opts.runsDir === 'string' && opts.runsDir.trim()
        ? opts.runsDir.trim()
        : join(homedir(), '.dsh', 'dsh-agy-bridge', DEFAULT_RUNS_SUBDIR);
    this.#runsDir = dir;
  }

  get runsDir() {
    return this.#runsDir;
  }

  filePathFor(runId) {
    const id = sanitizeRunId(runId);
    return id ? join(this.#runsDir, `${id}.json`) : '';
  }

  /**
   * 读一个 run；不存在/损坏一律返回 null（旁路数据，绝不因坏文件拖垮请求）。
   * 刻意**不做进程内缓存**：换仓/重建客户端后同一进程里可能并存多个实例，
   * 只要走磁盘就一定是各实例共同的真值；小 JSON 的读取成本可忽略。
   */
  readRun(runId) {
    const id = sanitizeRunId(runId);
    if (!id) return null;
    try {
      const raw = readFileSync(this.filePathFor(id), 'utf8');
      return normalizeRecord(JSON.parse(raw), id);
    } catch {
      return null;
    }
  }

  /** 列出所有 run 的轻量摘要（不返回 chunks 全文）。 */
  listRuns() {
    let files = [];
    try {
      files = readdirSync(this.#runsDir);
    } catch {
      return [];
    }
    const out = [];
    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      const id = sanitizeRunId(file.slice(0, -5));
      if (!id) continue;
      const record = this.readRun(id);
      if (!record) continue;
      const chunkList = Object.values(record.chunks);
      out.push({
        runId: record.runId,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
        contractRef: record.contractRef,
        chunkCount: chunkList.length,
        chunks: chunkList.map((c) => ({
          chunkId: c.chunkId,
          sessionId: c.sessionId,
          sinceSeq: Math.max(c.baselineSeq, c.lastCollectedSeq),
          workerState: c.workerState,
          artifactState: c.artifactState,
          gateState: c.gateState,
        })),
      });
    }
    out.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    return out;
  }

  /** 写入（内部统一入口）：更新 updatedAt 后原子落盘。 */
  #persist(record) {
    const next = { ...record, updatedAt: nowIso() };
    try {
      writeJsonAtomic(this.filePathFor(next.runId), next);
    } catch {
      // 旁路：落盘失败不能让等待/派发失败；返回内存真值由调用方继续使用。
    }
    return structuredCloneSafe(next);
  }

  /** 确保 run 存在；`contractRef` 只补不覆盖空值。 */
  ensureRun(runId, { contractRef } = {}) {
    const id = sanitizeRunId(runId);
    if (!id) return null;
    const existing = this.readRun(id);
    if (existing) {
      if (contractRef && typeof contractRef === 'object') {
        const merged = { ...existing.contractRef, ...contractRef };
        return this.#persist({ ...existing, contractRef: merged });
      }
      return existing;
    }
    return this.#persist({
      runId: id,
      createdAt: nowIso(),
      updatedAt: nowIso(),
      contractRef: contractRef && typeof contractRef === 'object' ? { ...contractRef } : {},
      chunks: {},
    });
  }

  getChunk(runId, chunkId) {
    const record = this.readRun(runId);
    const cid = sanitizeChunkId(chunkId);
    if (!record || !cid) return null;
    return record.chunks[cid] || null;
  }

  /**
   * 派发前登记分块：`baselineSeq` 必须在 prompt 发出**之前**采样。
   * 幂等：重复调用只补空字段，不把已有的 lastCollectedSeq 回退。
   */
  beginChunk({
    runId,
    chunkId,
    sessionId = '',
    baselineSeq = 0,
    expectedOutputs = [],
    traceId = '',
    turnId = null,
    workspaceRoot = '',
    leaseId = '',
    leaseMode = '',
    fencingToken = null,
    ownedFiles = [],
    workspaceAudit = null,
  } = {}) {
    const record = this.ensureRun(runId);
    const cid = sanitizeChunkId(chunkId);
    if (!record || !cid) return null;
    const prev = record.chunks[cid];
    const next = normalizeChunk(
      {
        ...(prev || {}),
        chunkId: cid,
        sessionId: prev?.sessionId || (typeof sessionId === 'string' ? sessionId : ''),
        turnId: prev?.turnId ?? turnId,
        baselineSeq: prev ? Math.min(toInt(prev.baselineSeq, 0), toInt(baselineSeq, 0)) : toInt(baselineSeq, 0),
        lastCollectedSeq: prev ? toInt(prev.lastCollectedSeq, 0) : 0,
        expectedOutputs:
          Array.isArray(expectedOutputs) && expectedOutputs.length > 0
            ? expectedOutputs
            : prev?.expectedOutputs || [],
        workerState: prev?.workerState && prev.workerState !== 'failed' ? prev.workerState : 'dispatched',
        artifactState: prev?.artifactState || 'pending',
        gateState: prev?.gateState || 'pending',
        traceId: traceId || prev?.traceId || '',
        lastUpdatedAt: nowIso(),
        ...(typeof workspaceRoot === 'string' && workspaceRoot.trim()
          ? { workspaceRoot: workspaceRoot.trim() }
          : {}),
        ...(typeof leaseId === 'string' && leaseId.trim() ? { leaseId: leaseId.trim() } : {}),
        ...(leaseMode === 'write' || leaseMode === 'read' ? { leaseMode } : {}),
        ...(Number.isFinite(fencingToken) ? { fencingToken } : {}),
        ...(Array.isArray(ownedFiles) && ownedFiles.length > 0 ? { ownedFiles } : {}),
        ...(workspaceAudit && typeof workspaceAudit === 'object' ? { workspaceAudit } : {}),
      },
      cid,
    );
    const chunks = { ...record.chunks, [cid]: next };
    return this.#persist({ ...record, chunks }).chunks[cid];
  }

  /** 通用补丁：只允许改白名单字段，三类状态之间不会互相串写。 */
  patchChunk(runId, chunkId, patch = {}) {
    const record = this.readRun(runId);
    const cid = sanitizeChunkId(chunkId);
    if (!record || !cid) return null;
    const prev = record.chunks[cid] || normalizeChunk({ chunkId: cid }, cid);
    const p = patch && typeof patch === 'object' ? patch : {};
    const next = normalizeChunk(
      {
        ...prev,
        sessionId: typeof p.sessionId === 'string' && p.sessionId ? p.sessionId : prev.sessionId,
        turnId: p.turnId !== undefined ? p.turnId : prev.turnId,
        baselineSeq: p.baselineSeq !== undefined ? toInt(p.baselineSeq, prev.baselineSeq) : prev.baselineSeq,
        lastCollectedSeq:
          p.lastCollectedSeq !== undefined
            ? Math.max(prev.lastCollectedSeq, toInt(p.lastCollectedSeq, prev.lastCollectedSeq))
            : prev.lastCollectedSeq,
        expectedOutputs:
          Array.isArray(p.expectedOutputs) && p.expectedOutputs.length > 0
            ? p.expectedOutputs
            : prev.expectedOutputs,
        workerState: WORKER_STATES.includes(p.workerState) ? p.workerState : prev.workerState,
        artifactState: ARTIFACT_STATES.includes(p.artifactState) ? p.artifactState : prev.artifactState,
        gateState: GATE_STATES.includes(p.gateState) ? p.gateState : prev.gateState,
        traceId: typeof p.traceId === 'string' && p.traceId ? p.traceId : prev.traceId,
        lastUpdatedAt: nowIso(),
        ...(typeof p.workspaceRoot === 'string' && p.workspaceRoot.trim()
          ? { workspaceRoot: p.workspaceRoot.trim() }
          : {}),
        ...(typeof p.leaseId === 'string' && p.leaseId.trim() ? { leaseId: p.leaseId.trim() } : {}),
        ...(p.leaseMode === 'write' || p.leaseMode === 'read' ? { leaseMode: p.leaseMode } : {}),
        ...(p.fencingToken !== undefined && Number.isFinite(Number(p.fencingToken))
          ? { fencingToken: Number(p.fencingToken) }
          : {}),
        ...(Array.isArray(p.ownedFiles) && p.ownedFiles.length > 0 ? { ownedFiles: p.ownedFiles } : {}),
        ...(p.workspaceAudit && typeof p.workspaceAudit === 'object' ? { workspaceAudit: p.workspaceAudit } : {}),
        ...(p.verifyContract && typeof p.verifyContract === 'object' && !Array.isArray(p.verifyContract)
          ? { verifyContract: p.verifyContract }
          : {}),
        ...(VERIFY_STATES.includes(p.verifyState) ? { verifyState: p.verifyState } : {}),
      },
      cid,
    );
    const chunks = { ...record.chunks, [cid]: next };
    return this.#persist({ ...record, chunks }).chunks[cid];
  }

  /**
   * 验收尝试落盘：去重追加 verifyAttempts（上限 16 条），更新 verifyState；
   * verifyState === 'passed' 时同步 gateState='passed'，'escalated' 时 gateState='failed'。
   */
  recordVerifyAttempt(
    runId,
    chunkId,
    { verifyState, verifyContract, attempt, escalationReason } = {},
  ) {
    const record = this.readRun(runId);
    const cid = sanitizeChunkId(chunkId);
    if (!record || !cid) return null;
    const prev = record.chunks[cid] || normalizeChunk({ chunkId: cid }, cid);
    const prevAttempts = Array.isArray(prev.verifyAttempts) ? prev.verifyAttempts.slice() : [];
    let verifyAttempts = prevAttempts;
    if (attempt && typeof attempt === 'object' && !Array.isArray(attempt)) {
      const clean = structuredCloneSafe(attempt);
      if (typeof escalationReason === 'string' && escalationReason && clean.escalationReason === undefined) {
        clean.escalationReason = escalationReason;
      }
      const serialized = JSON.stringify(clean);
      const exists = prevAttempts.some((item) => {
        try {
          return JSON.stringify(item) === serialized;
        } catch {
          return false;
        }
      });
      if (!exists) verifyAttempts = [...prevAttempts, clean].slice(-16);
    }
    const nextState = VERIFY_STATES.includes(verifyState) ? verifyState : prev.verifyState || '';
    let gateState = prev.gateState;
    if (nextState === 'passed') gateState = 'passed';
    else if (nextState === 'escalated') gateState = 'failed';
    const next = normalizeChunk(
      {
        ...prev,
        ...(verifyContract && typeof verifyContract === 'object' && !Array.isArray(verifyContract)
          ? { verifyContract }
          : {}),
        ...(nextState ? { verifyState: nextState } : {}),
        ...(verifyAttempts.length > 0 ? { verifyAttempts } : {}),
        gateState,
        lastUpdatedAt: nowIso(),
      },
      cid,
    );
    const chunks = { ...record.chunks, [cid]: next };
    return this.#persist({ ...record, chunks }).chunks[cid];
  }

  /**
   * 等待开始前解析游标：绑定 `runId + chunkId` 时**只**用
   * `Math.max(baselineSeq, lastCollectedSeq)`，绝不在此刻重新采样当前 lastSeq。
   */
  resolveSinceSeq({ runId, chunkId } = {}) {
    const record = this.readRun(runId);
    const cid = sanitizeChunkId(chunkId);
    if (!record || !cid) return { found: false, sinceSeq: null, baselineSeq: 0, lastCollectedSeq: 0 };
    const chunk = record.chunks[cid] || null;
    if (!chunk) return { found: false, sinceSeq: null, baselineSeq: 0, lastCollectedSeq: 0 };
    const baselineSeq = toInt(chunk.baselineSeq, 0);
    const lastCollectedSeq = toInt(chunk.lastCollectedSeq, 0);
    return {
      found: true,
      sinceSeq: Math.max(baselineSeq, lastCollectedSeq),
      baselineSeq,
      lastCollectedSeq,
      chunk,
    };
  }

  /**
   * 收口后回写：`workerState` 严格按「是否真的收到回复」判定。
   * `lastCollectedSeq` 仅在收到回复时前移（stopped_no_reply 不动游标，留给后续补收）。
   * 本方法**永不**写 `gateState`，`artifactState` 也不在此更新。
   */
  collectResult({
    runId,
    chunkId,
    lastSeq,
    status = '',
    hasReply = false,
    sessionId = '',
    traceId = '',
  } = {}) {
    const record = this.readRun(runId);
    const cid = sanitizeChunkId(chunkId);
    if (!record || !cid) return null;
    const prev = record.chunks[cid] || normalizeChunk({ chunkId: cid, sessionId }, cid);

    let workerState = prev.workerState;
    if (status === 'waiting_for_user') {
      // 等人回答不是完成，也不是停止：worker 保持 running，游标一律不进（hasReply 恒为 false）。
      workerState = 'running';
    } else if (status === 'completed') {
      workerState = hasReply ? 'reply_received' : 'stopped_no_reply';
    } else if (status === 'stalled') {
      // 仍 running 且只是长时间无活动：不是完成，也不是停止。
      workerState = 'running';
    } else if (status === 'still_running') {
      workerState = 'running';
    } else if (status === 'timeout') {
      // timeout 的语义是「会话已停止但增量为空」→ 严禁标成完成。
      workerState = hasReply ? 'reply_received' : 'stopped_no_reply';
    } else if (status === 'failed' || status === 'error') {
      workerState = 'failed';
    }

    const nextSeq = hasReply ? Math.max(prev.lastCollectedSeq, toInt(lastSeq, 0)) : prev.lastCollectedSeq;
    const next = normalizeChunk(
      {
        ...prev,
        sessionId: prev.sessionId || (typeof sessionId === 'string' ? sessionId : ''),
        lastCollectedSeq: nextSeq,
        workerState,
        traceId: traceId || prev.traceId,
        lastUpdatedAt: nowIso(),
      },
      cid,
    );
    const chunks = { ...record.chunks, [cid]: next };
    return this.#persist({ ...record, chunks }).chunks[cid];
  }

  /** 产物核对：`expectedOutputs` 全覆盖 → ready；出现越界改动 → scope_violation。 */
  verifyArtifacts(runId, chunkId, { produced = [], changed = [] } = {}) {
    const record = this.readRun(runId);
    const cid = sanitizeChunkId(chunkId);
    if (!record || !cid) return null;
    const prev = record.chunks[cid];
    if (!prev) return null;
    const producedSet = new Set(
      (Array.isArray(produced) ? produced : []).map((x) => String(x).replace(/\\/g, '/').trim()),
    );
    const expected = prev.expectedOutputs.map((x) => String(x).replace(/\\/g, '/').trim());
    const changedSet = new Set(
      (Array.isArray(changed) ? changed : []).map((x) => String(x).replace(/\\/g, '/').trim()),
    );
    const missing = expected.filter((x) => !producedSet.has(x) && !changedSet.has(x));
    const expectedSet = new Set(expected);
    const outOfScope = [...new Set([...producedSet, ...changedSet])].filter(
      (x) => x && !expectedSet.has(x),
    );
    const artifactState = outOfScope.length > 0 ? 'scope_violation' : missing.length === 0 ? 'ready' : 'pending';
    const next = normalizeChunk(
      { ...prev, artifactState, lastUpdatedAt: nowIso() },
      cid,
    );
    const chunks = { ...record.chunks, [cid]: next };
    const saved = this.#persist({ ...record, chunks });
    return {
      chunk: saved.chunks[cid],
      artifactState,
      missing,
      outOfScope,
    };
  }

  /**
   * 工作区核账落盘：保存精简 workspaceAudit 摘要；出现越界改动时把 artifactState
   * 标为 scope_violation（只标记冻结，绝不自动回滚业务文件）。
   */
  recordWorkspaceAudit(runId, chunkId, auditResult) {
    const record = this.readRun(runId);
    const cid = sanitizeChunkId(chunkId);
    if (!record || !cid) return null;
    if (!auditResult || typeof auditResult !== 'object' || Array.isArray(auditResult)) return null;
    const prev = record.chunks[cid] || normalizeChunk({ chunkId: cid }, cid);
    const workspaceAudit = normalizeWorkspaceAudit({
      ...auditResult,
      ...(typeof auditResult.auditedAt === 'string' && auditResult.auditedAt
        ? { auditedAt: auditResult.auditedAt }
        : { auditedAt: nowIso() }),
    });
    const artifactState = auditResult.scopeViolation === true ? 'scope_violation' : prev.artifactState;
    const next = normalizeChunk(
      {
        ...prev,
        artifactState,
        workspaceAudit,
        lastUpdatedAt: nowIso(),
      },
      cid,
    );
    const chunks = { ...record.chunks, [cid]: next };
    return this.#persist({ ...record, chunks }).chunks[cid];
  }

  /** 门禁结果唯一写入口（P0-B 汇总器调用；本 chunk 只提供 API）。 */
  setGateState(runId, chunkId, gateState) {
    if (!GATE_STATES.includes(gateState)) return null;
    return this.patchChunk(runId, chunkId, { gateState });
  }

  setWorkerState(runId, chunkId, workerState) {
    if (!WORKER_STATES.includes(workerState)) return null;
    return this.patchChunk(runId, chunkId, { workerState });
  }

  /** 换仓/重建客户端后的恢复视图：带齐 sessionId 与游标，重复读取完全幂等。 */
  resumeView(runId) {
    const record = this.readRun(runId);
    if (!record) return null;
    return {
      runId: record.runId,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      contractRef: record.contractRef,
      chunks: Object.values(record.chunks).map((c) => ({
        chunkId: c.chunkId,
        sessionId: c.sessionId,
        turnId: c.turnId,
        baselineSeq: c.baselineSeq,
        lastCollectedSeq: c.lastCollectedSeq,
        sinceSeq: Math.max(c.baselineSeq, c.lastCollectedSeq),
        expectedOutputs: c.expectedOutputs,
        workerState: c.workerState,
        artifactState: c.artifactState,
        gateState: c.gateState,
        ...(c.workspaceRoot !== undefined ? { workspaceRoot: c.workspaceRoot } : {}),
        ...(c.leaseId !== undefined ? { leaseId: c.leaseId } : {}),
        ...(c.leaseMode !== undefined ? { leaseMode: c.leaseMode } : {}),
        ...(c.fencingToken !== undefined ? { fencingToken: c.fencingToken } : {}),
        ...(c.ownedFiles !== undefined ? { ownedFiles: c.ownedFiles } : {}),
        ...(c.workspaceAudit !== undefined ? { workspaceAudit: c.workspaceAudit } : {}),
        ...(c.verifyContract !== undefined ? { verifyContract: c.verifyContract } : {}),
        ...(c.verifyState !== undefined ? { verifyState: c.verifyState } : {}),
        ...(c.verifyAttempts !== undefined ? { verifyAttempts: c.verifyAttempts } : {}),
      })),
    };
  }

  deleteRun(runId) {
    const id = sanitizeRunId(runId);
    if (!id) return false;
    try {
      unlinkSync(this.filePathFor(id));
      return true;
    } catch {
      return false;
    }
  }

  /** 测试/诊断：返回磁盘上是否存在该 run 文件（不读内容）。 */
  exists(runId) {
    const file = this.filePathFor(runId);
    if (!file) return false;
    try {
      return statSync(file).isFile();
    } catch {
      return false;
    }
  }
}

function structuredCloneSafe(value) {
  try {
    return structuredClone(value);
  } catch {
    return JSON.parse(JSON.stringify(value));
  }
}

export default RunStore;
