// 双端桥工作区/会话生命周期（方案 B）：
//   1) 持久化登记「桥创建的工作区 / 桥创建的会话」，文件缺失或损坏时安全初始化为空表；
//   2) 共享占用状态机 idle → reserved → running → idle → archiving → archived（复用与归档互斥）；
//   3) 空闲会话按 TTL 定时归档（默认 3h），归档失败安全回退 idle，绝不强制归档活跃会话；
//   4) 临时工作区零残留清理：只删宿主注册表条目，**绝不删物理目录**。
//
// 设计红线：
//   - 纯 Node 内置模块，零第三方依赖；
//   - 绝不自动认领、复用、归档或删除「未知」工作区/会话（只处理登记表里 createdByBridge === true 的记录）；
//   - 持久化文件只存元数据，不存消息正文、不存凭据。
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export const LIFECYCLE_SCHEMA_VERSION = 1;

/** 3h：桥会话「无活动」多久后允许自动归档。 */
export const DEFAULT_SESSION_ARCHIVE_TTL_MS = 10_800_000;
/** 5min：低频清理扫描间隔。 */
export const DEFAULT_CLEANUP_INTERVAL_MS = 300_000;
/** 复用租约：reserve 后多久未真正派发就允许被其它请求重新挑选，避免无 prompt 的占用永久卡死。 */
export const DEFAULT_RESERVATION_LEASE_MS = 60_000;

/** 占用状态机（顺序即合法推进方向，回退只允许 archiving → idle）。 */
export const SESSION_STATES = Object.freeze(['idle', 'reserved', 'running', 'archiving', 'archived']);

/** 默认根工作区标题（小写比较）：这两个永远不允许被自动 delete。 */
export const ROOT_WORKSPACE_TITLES = Object.freeze(['bridgelab', 'colab']);

/** 与 bridge-server 内部同口径的路径归一（Windows 忽略大小写、统一 '/'、去尾斜杠）。 */
export function normalizeLifecyclePathKey(p) {
  let key = String(p ?? '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (process.platform === 'win32') key = key.toLowerCase();
  return key;
}

/** 默认登记文件：`~/.dsh/dsh-agy-bridge-lifecycle.json`（可用 deps/env 覆盖便于单测隔离）。 */
export function defaultLifecycleFilePath() {
  return join(homedir(), '.dsh', 'dsh-agy-bridge-lifecycle.json');
}

function toIntMs(value, fallback = 0) {
  if (Number.isFinite(Number(value))) return Math.max(0, Math.floor(Number(value)));
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function toIso(value) {
  const ms = toIntMs(value, 0);
  return ms > 0 ? new Date(ms).toISOString() : null;
}

function readBoolConfig(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'boolean') return value;
  const s = String(value).trim().toLowerCase();
  if (s === 'true' || s === '1' || s === 'yes' || s === 'on') return true;
  if (s === 'false' || s === '0' || s === 'no' || s === 'off') return false;
  return fallback;
}

function readPositiveIntConfig(value, fallback) {
  const raw = Number(value);
  // 显式 0 合法（关闭定时器 / 立即到期），负数与非法值回落默认。
  if (Number.isFinite(raw) && raw >= 0) return Math.floor(raw);
  return fallback;
}

function readEnv(env, name) {
  if (!env || typeof env !== 'object') return undefined;
  const value = env[name];
  return value === undefined || value === null || value === '' ? undefined : value;
}

function isBlank(value) {
  return typeof value !== 'string' || value.trim() === '';
}

/**
 * 创建一个生命周期管理器。
 *
 * @param {object} options
 * @param {string} [options.filePath] 登记文件路径（默认 ~/.dsh/dsh-agy-bridge-lifecycle.json）
 * @param {object} [options.workspaceRegistry] 宿主 workspaceRegistry（get/list/archiveSession/delete）
 * @param {(id: string) => Promise<boolean>|boolean} [options.isSessionRunning] 宿主权威 running 判定
 * @param {(id: string) => boolean} [options.hasPendingDecisions] 该会话是否有未决 ask/approval
 * @param {(id: string) => boolean} [options.isBlocked] 是否在 bridge 的 blockedSessions 里
 * @param {object} [options.config] 桥 config（也接受扁平 deps 字段）
 * @param {object} [options.env] 环境变量表（默认 process.env）
 * @param {() => number} [options.now] 时钟注入（单测用）
 */
export function createBridgeLifecycle(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const config = opts.config && typeof opts.config === 'object' ? opts.config : opts;
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();

  const filePath = (() => {
    const raw =
      (typeof opts.filePath === 'string' && opts.filePath.trim() && opts.filePath) ||
      (typeof config.lifecycleFilePath === 'string' && config.lifecycleFilePath.trim()) ||
      readEnv(env, 'DSH_BRIDGE_LIFECYCLE_FILE') ||
      defaultLifecycleFilePath();
    return resolve(String(raw));
  })();

  const ttlMs = readPositiveIntConfig(
    config.sessionArchiveTtlMs ?? readEnv(env, 'DSH_BRIDGE_ARCHIVE_TTL_MS'),
    DEFAULT_SESSION_ARCHIVE_TTL_MS,
  );
  const cleanupIntervalMs = readPositiveIntConfig(
    config.sessionCleanupIntervalMs ?? readEnv(env, 'DSH_BRIDGE_CLEANUP_INTERVAL_MS'),
    DEFAULT_CLEANUP_INTERVAL_MS,
  );
  const reuseEnabled = readBoolConfig(config.reuseIdleBridgeSessions, true);
  const autoArchive = readBoolConfig(config.autoArchiveBridgeSessions, true);
  const leaseMs = readPositiveIntConfig(config.sessionReservationLeaseMs, DEFAULT_RESERVATION_LEASE_MS);

  const workspaceRegistry = opts.workspaceRegistry || null;
  const isSessionRunning = typeof opts.isSessionRunning === 'function' ? opts.isSessionRunning : null;
  const hasPendingDecisions = typeof opts.hasPendingDecisions === 'function' ? opts.hasPendingDecisions : null;
  const isBlocked = typeof opts.isBlocked === 'function' ? opts.isBlocked : null;

  // ── 持久化 ────────────────────────────────────────────────────────────────
  let records = { schemaVersion: LIFECYCLE_SCHEMA_VERSION, workspaces: {}, sessions: {} };

  function emptyRecords() {
    return { schemaVersion: LIFECYCLE_SCHEMA_VERSION, workspaces: {}, sessions: {} };
  }

  /** 文件缺失/损坏/形状不对 → 安全初始化为空表；**绝不**从宿主猜测内容。 */
  function load() {
    try {
      if (!existsSync(filePath)) return emptyRecords();
      const raw = readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return emptyRecords();
      const workspaces = parsed.workspaces && typeof parsed.workspaces === 'object' ? parsed.workspaces : {};
      const sessions = parsed.sessions && typeof parsed.sessions === 'object' ? parsed.sessions : {};
      const cleanWorkspaces = {};
      for (const [id, ws] of Object.entries(workspaces)) {
        if (!ws || typeof ws !== 'object') continue;
        const workspaceId = String(ws.workspaceId || id || '').trim();
        if (!workspaceId) continue;
        if (ws.createdByBridge !== true) continue;
        const kind = ws.kind === 'root' || ws.kind === 'temporary' ? ws.kind : 'temporary';
        cleanWorkspaces[workspaceId] = {
          workspaceId,
          path: String(ws.path || ''),
          normPath: normalizeLifecyclePathKey(ws.normPath || ws.path || ''),
          title: String(ws.title || ''),
          kind,
          createdByBridge: true,
          createdAt: typeof ws.createdAt === 'string' ? ws.createdAt : toIso(ws.createdAt),
        };
      }
      const cleanSessions = {};
      for (const [id, session] of Object.entries(sessions)) {
        if (!session || typeof session !== 'object') continue;
        const sessionId = String(session.sessionId || id || '').trim();
        if (!sessionId) continue;
        // 只认桥自己创建的会话；用户自建会话即便被写进文件也不认领。
        if (session.createdByBridge !== true) continue;
        cleanSessions[sessionId] = {
          sessionId,
          workspaceId: String(session.workspaceId || ''),
          cwd: String(session.cwd || ''),
          normTarget: normalizeLifecyclePathKey(session.normTarget || session.cwd || ''),
          agentPreset: String(session.agentPreset || ''),
          permissionMode: String(session.permissionMode || ''),
          approvalPolicy: String(session.approvalPolicy || ''),
          permissionConfirmed: session.permissionConfirmed === true,
          createdByBridge: true,
          createdAt: typeof session.createdAt === 'string' ? session.createdAt : toIso(session.createdAt),
          lastActiveAt: typeof session.lastActiveAt === 'string' ? session.lastActiveAt : toIso(session.lastActiveAt),
          archivedAt: typeof session.archivedAt === 'string' ? session.archivedAt : null,
        };
      }
      return { schemaVersion: LIFECYCLE_SCHEMA_VERSION, workspaces: cleanWorkspaces, sessions: cleanSessions };
    } catch {
      // 损坏文件绝不能阻断服务启动：安全初始化，等待下一次写入覆盖。
      return emptyRecords();
    }
  }

  /** 原子写：同目录 `.tmp` + renameSync；失败只影响旁路登记，绝不打断请求主路径。 */
  function persist() {
    try {
      mkdirSync(dirname(filePath), { recursive: true });
      const tmp = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(records, null, 2)}\n`, 'utf8');
      renameSync(tmp, filePath);
      return true;
    } catch {
      return false;
    }
  }

  records = load();

  // ── 内存运行时状态（reserved 带租约；绝不落盘，避免崩溃后留下永久的 reserved）──
  const runtime = new Map(); // sessionId → { state, reservedAt, leaseUntil }

  function runtimeOf(sessionId) {
    let entry = runtime.get(sessionId);
    if (!entry) {
      entry = { state: null, reservedAt: 0, leaseUntil: 0 };
      runtime.set(sessionId, entry);
    }
    return entry;
  }

  function stateOf(sessionId) {
    const session = records.sessions[sessionId];
    if (!session) return null;
    if (session.archivedAt) return 'archived';
    const entry = runtimeOf(sessionId);
    if (entry.state === 'reserved' && entry.leaseUntil > now()) return 'reserved';
    if (entry.state === 'reserved') {
      // 租约过期：视为空闲，允许重新挑选。
      entry.state = 'idle';
      entry.reservedAt = 0;
      entry.leaseUntil = 0;
    }
    if (entry.state === 'running' || entry.state === 'archiving') return entry.state;
    return 'idle';
  }

  function setState(sessionId, state) {
    const entry = runtimeOf(sessionId);
    entry.state = state;
    if (state === 'reserved') {
      entry.reservedAt = now();
      entry.leaseUntil = now() + leaseMs;
    } else {
      entry.reservedAt = 0;
      entry.leaseUntil = 0;
    }
    return state;
  }

  function normalizeAgentPreset(value) {
    return typeof value === 'string' ? value.trim().toLowerCase() : '';
  }

  function permissionCompatible(session, want) {
    if (!session) return false;
    // 只复用「已通过权限校验」的会话；未校验的一律不复用。
    if (session.permissionConfirmed !== true) return false;
    const modeOk =
      isBlank(want?.permissionMode) || session.permissionMode === String(want.permissionMode).trim();
    const policyOk =
      isBlank(want?.approvalPolicy) || session.approvalPolicy === String(want.approvalPolicy).trim();
    return modeOk && policyOk;
  }

  function isRootWorkspace(workspace) {
    if (!workspace) return true;
    const title = String(workspace.title || '').trim().toLowerCase();
    if (ROOT_WORKSPACE_TITLES.includes(title)) return true;
    // 默认物理路径 ~/.dsh/colab 也算根工作区（即便标题被改过）。
    const norm = normalizeLifecyclePathKey(workspace.normPath || workspace.path || '');
    const defaultColab = normalizeLifecyclePathKey(join(homedir(), '.dsh', 'colab'));
    return norm !== '' && norm === defaultColab;
  }

  const api = {
    filePath,
    schemaVersion: LIFECYCLE_SCHEMA_VERSION,
    ttlMs,
    cleanupIntervalMs,
    reuseEnabled,
    autoArchive,

    /** 只读快照（单测与 /bridge/stats 用）。 */
    snapshot() {
      return {
        filePath,
        ttlMs,
        cleanupIntervalMs,
        reuseEnabled,
        autoArchive,
        workspaces: Object.values(records.workspaces).map((ws) => ({ ...ws })),
        sessions: Object.values(records.sessions).map((session) => ({
          ...session,
          state: stateOf(session.sessionId),
        })),
      };
    },

    getWorkspace(workspaceId) {
      return records.workspaces[workspaceId] ? { ...records.workspaces[workspaceId] } : null;
    },

    getSession(sessionId) {
      const session = records.sessions[sessionId];
      return session ? { ...session, state: stateOf(sessionId) } : null;
    },

    sessionState(sessionId) {
      return stateOf(sessionId);
    },

    /** 登记桥创建的工作区（root = 默认 BridgeLab/CoLab；temporary = 自动登记出来的）。 */
    registerWorkspace({ workspaceId, path, title, kind = 'temporary', createdByBridge = true } = {}) {
      const id = typeof workspaceId === 'string' ? workspaceId.trim() : '';
      if (!id || createdByBridge !== true) return null;
      const existing = records.workspaces[id];
      const record = {
        workspaceId: id,
        path: String(path || existing?.path || ''),
        normPath: normalizeLifecyclePathKey(path || existing?.path || ''),
        title: String(title || existing?.title || ''),
        kind: kind === 'root' ? 'root' : 'temporary',
        createdByBridge: true,
        createdAt: existing?.createdAt || new Date(now()).toISOString(),
      };
      records.workspaces[id] = record;
      persist();
      return { ...record };
    },

    /** 登记桥创建的会话（只有 createdByBridge === true 才会被后续复用/归档/清理看到）。 */
    registerSession({
      sessionId,
      workspaceId = '',
      cwd = '',
      normTarget = '',
      agentPreset = '',
      permissionMode = '',
      approvalPolicy = '',
      permissionConfirmed = false,
      createdByBridge = true,
    } = {}) {
      const id = typeof sessionId === 'string' ? sessionId.trim() : '';
      if (!id || createdByBridge !== true) return null;
      const existing = records.sessions[id];
      const target = normTarget || cwd || '';
      const record = {
        sessionId: id,
        workspaceId: String(workspaceId || existing?.workspaceId || ''),
        cwd: String(cwd || existing?.cwd || ''),
        normTarget: normalizeLifecyclePathKey(target || existing?.normTarget || ''),
        agentPreset: String(agentPreset || existing?.agentPreset || ''),
        permissionMode: String(permissionMode || existing?.permissionMode || ''),
        approvalPolicy: String(approvalPolicy || existing?.approvalPolicy || ''),
        permissionConfirmed: permissionConfirmed === true || existing?.permissionConfirmed === true,
        createdByBridge: true,
        createdAt: existing?.createdAt || new Date(now()).toISOString(),
        lastActiveAt: existing?.lastActiveAt || new Date(now()).toISOString(),
        archivedAt: existing?.archivedAt || null,
      };
      records.sessions[id] = record;
      if (!runtime.has(id)) runtime.set(id, { state: 'idle', reservedAt: 0, leaseUntil: 0 });
      persist();
      return { ...record, state: stateOf(id) };
    },

    /** 真实派发：reserved → running，并刷新 lastActiveAt。 */
    noteDispatched(sessionId) {
      const id = typeof sessionId === 'string' ? sessionId.trim() : '';
      const session = records.sessions[id];
      if (!session) return null;
      setState(id, 'running');
      session.lastActiveAt = new Date(now()).toISOString();
      persist();
      return { ...session, state: 'running' };
    },

    /** 回合结束（活动/收到回复/用户回答或审批）：running → idle 并刷新 lastActiveAt。 */
    noteTurnEnd(sessionId) {
      const id = typeof sessionId === 'string' ? sessionId.trim() : '';
      const session = records.sessions[id];
      if (!session) return null;
      // archiving/archived 不允许被回合事件悄悄改回 idle。
      const current = stateOf(id);
      if (current === 'archiving' || current === 'archived') return { ...session, state: current };
      setState(id, 'idle');
      session.lastActiveAt = new Date(now()).toISOString();
      persist();
      return { ...session, state: 'idle' };
    },

    /**
     * 挑选可复用的空闲桥会话并立即置为 `reserved`（同步执行＝串行，天然避免并发争抢）。
     * 命中条件：同 normTarget、同 agentPreset、权限兼容、已通过权限校验、当前空闲未归档。
     */
    pickReusableSession({ normTarget = '', agentPreset = '', permissionMode = '', approvalPolicy = '' } = {}) {
      if (!reuseEnabled) return null;
      const targetKey = normalizeLifecyclePathKey(normTarget);
      if (!targetKey) return null;
      const wantPreset = normalizeAgentPreset(agentPreset);
      const candidates = [];
      for (const session of Object.values(records.sessions)) {
        if (session.archivedAt) continue;
        if (normalizeLifecyclePathKey(session.normTarget) !== targetKey) continue;
        if (stateOf(session.sessionId) !== 'idle') continue;
        // 调用方未指定 agentPreset：保留会话自身 preset（仍算兼容）；指定了就必须严格相同。
        if (wantPreset && normalizeAgentPreset(session.agentPreset) !== wantPreset) continue;
        if (!permissionCompatible(session, { permissionMode, approvalPolicy })) continue;
        candidates.push(session);
      }
      if (candidates.length === 0) return null;
      candidates.sort((a, b) => toIntMs(b.lastActiveAt, 0) - toIntMs(a.lastActiveAt, 0));
      const picked = candidates[0];
      setState(picked.sessionId, 'reserved');
      return { ...picked, state: 'reserved' };
    },

    /** 派发失败/放弃：reserved → idle，不刷新 lastActiveAt（这不算一次真实活动）。 */
    releaseReservation(sessionId) {
      const id = typeof sessionId === 'string' ? sessionId.trim() : '';
      if (!records.sessions[id]) return null;
      if (stateOf(id) !== 'reserved') return { ...records.sessions[id], state: stateOf(id) };
      setState(id, 'idle');
      return { ...records.sessions[id], state: 'idle' };
    },

    /** 归档单个会话（定时扫描与手动触发共用）。 */
    async archiveSessionNow(sessionId, { now: nowOverride } = {}) {
      const at = Number.isFinite(Number(nowOverride)) ? Number(nowOverride) : now();
      const id = typeof sessionId === 'string' ? sessionId.trim() : '';
      const session = records.sessions[id];
      if (!session) return { sessionId: id, skipped: 'unknown_session' };
      if (session.archivedAt) return { sessionId: id, skipped: 'archived' };
      if (stateOf(id) !== 'idle') return { sessionId: id, skipped: `state:${stateOf(id)}` };
      if (!workspaceRegistry || typeof workspaceRegistry.archiveSession !== 'function') {
        return { sessionId: id, skipped: 'no_archive_api' };
      }
      // 再次核验：绝不归档仍在跑/有未决 ask/approval/被 blocked 的会话。
      try {
        if (isSessionRunning && (await Promise.resolve(isSessionRunning(id))) === true) {
          return { sessionId: id, skipped: 'running' };
        }
      } catch {
        return { sessionId: id, skipped: 'running_check_failed' };
      }
      if (hasPendingDecisions && hasPendingDecisions(id) === true) {
        return { sessionId: id, skipped: 'pending_decision' };
      }
      if (isBlocked && isBlocked(id) === true) return { sessionId: id, skipped: 'blocked' };

      setState(id, 'archiving');
      try {
        // 绝不传 stopActivity:true 强制归档，让宿主自己拒绝活跃会话。
        await workspaceRegistry.archiveSession(id);
      } catch (err) {
        // 宿主的活跃会话错误：安全跳过，回退 idle 等下一轮。
        setState(id, 'idle');
        return { sessionId: id, skipped: 'active_session', error: String(err?.message || err) };
      }
      session.archivedAt = new Date(at).toISOString();
      setState(id, 'archived');
      persist();
      return { sessionId: id, archived: true };
    },

    /**
     * 临时工作区零残留清理（方案 B）：只有五项条件同时成立才删**注册表条目**，
     * 物理目录一律不碰。任一条件不满足就跳过，绝不猜测。
     */
    async cleanupTemporaryWorkspaces() {
      const deleted = [];
      const skipped = [];
      if (!workspaceRegistry || typeof workspaceRegistry.delete !== 'function') {
        return { deleted, skipped: [{ reason: 'no_delete_api' }] };
      }
      for (const ws of Object.values(records.workspaces)) {
        // 1) 可信登记：桥创建 + temporary。
        if (ws.createdByBridge !== true || ws.kind !== 'temporary') continue;
        // 3) 非默认根工作区（BridgeLab / CoLab / ~/.dsh/colab）。
        if (isRootWorkspace(ws)) continue;
        const hostWs = await (async () => {
          try {
            if (typeof workspaceRegistry.get !== 'function') return null;
            return await Promise.resolve(workspaceRegistry.get(ws.workspaceId));
          } catch {
            return null;
          }
        })();
        // 2) 宿主记录必须存在且 ID / 归一化路径一致。
        if (!hostWs || typeof hostWs !== 'object') {
          skipped.push({ workspaceId: ws.workspaceId, reason: 'host_record_missing' });
          continue;
        }
        const hostId = String(hostWs.id ?? hostWs.workspaceId ?? '').trim();
        if (hostId !== ws.workspaceId) {
          skipped.push({ workspaceId: ws.workspaceId, reason: 'host_id_mismatch' });
          continue;
        }
        const hostPathKey = normalizeLifecyclePathKey(hostWs.path);
        if (!hostPathKey || hostPathKey !== ws.normPath) {
          skipped.push({ workspaceId: ws.workspaceId, reason: 'host_path_mismatch' });
          continue;
        }
        // 4) 该工作区下全部会话都已归档，且没有活跃/占用/未登记的用户会话。
        const declared = Array.isArray(hostWs.sessionIds)
          ? hostWs.sessionIds.map((x) => String(x || '').trim()).filter(Boolean)
          : null;
        const bridgeSessions = Object.values(records.sessions).filter(
          (s) => s.workspaceId === ws.workspaceId,
        );
        const listed = declared ?? bridgeSessions.map((s) => s.sessionId);
        let unsafe = false;
        for (const sid of listed) {
          const session = records.sessions[sid];
          if (session && !session.archivedAt) {
            unsafe = true;
            break;
          }
          if (!session) {
            const state = stateOf(sid);
            // 宿主列里有、桥登记里没有的会话：可能是用户自建 → 一律保护。
            if (state === null || state !== 'archived') {
              unsafe = true;
              break;
            }
          }
        }
        if (!unsafe) {
          for (const session of bridgeSessions) {
            if (!session.archivedAt) {
              unsafe = true;
              break;
            }
            const state = stateOf(session.sessionId);
            if (state === 'running' || state === 'reserved' || state === 'archiving') {
              unsafe = true;
              break;
            }
          }
        }
        if (unsafe) {
          skipped.push({ workspaceId: ws.workspaceId, reason: 'sessions_not_all_archived' });
          continue;
        }
        try {
          await workspaceRegistry.delete(ws.workspaceId);
        } catch (err) {
          skipped.push({
            workspaceId: ws.workspaceId,
            reason: 'delete_failed',
            error: String(err?.message || err),
          });
          continue;
        }
        // 5) 清理成功后从登记表移除。
        delete records.workspaces[ws.workspaceId];
        persist();
        deleted.push(ws.workspaceId);
      }
      return { deleted, skipped };
    },

    /** 手动/定时共用的清理扫描（单实例防重入）。 */
    async runCleanupSweep({ now: nowOverride } = {}) {
      const at = Number.isFinite(Number(nowOverride)) ? Number(nowOverride) : now();
      if (sweeping) return { skipped: 'reentrant', archived: [], deletedWorkspaces: [] };
      sweeping = true;
      try {
        const archived = [];
        if (autoArchive) {
          for (const session of Object.values(records.sessions)) {
            if (session.archivedAt) continue;
            if (at - toIntMs(session.lastActiveAt, 0) < ttlMs) continue;
            const out = await api.archiveSessionNow(session.sessionId, { now: at });
            if (out.archived) archived.push(out.sessionId);
          }
        }
        const cleanup = await api.cleanupTemporaryWorkspaces();
        return { archived, deletedWorkspaces: cleanup.deleted, skipped: cleanup.skipped };
      } finally {
        sweeping = false;
      }
    },

    /** 打开低频定时器（必须 unref，close() 时清理）。 */
    start() {
      if (timer) return false;
      if (!autoArchive && !reuseEnabled) return false;
      timer = setInterval(() => {
        // 定时器内的异常绝不能抛出到事件循环。
        void api.runCleanupSweep().catch(() => {});
      }, cleanupIntervalMs);
      timer.unref?.();
      return true;
    },

    /** 服务 close() 时调用：清定时器、清租约（登记文件保留）。 */
    close() {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      runtime.clear();
      return true;
    },

    /** 单测钩子：直接改 lastActiveAt（不走真实时间）。 */
    setLastActiveAt(sessionId, value) {
      const session = records.sessions[sessionId];
      if (!session) return null;
      session.lastActiveAt = toIso(value) || new Date(now()).toISOString();
      persist();
      return { ...session };
    },
  };

  let timer = null;
  let sweeping = false;

  return api;
}
