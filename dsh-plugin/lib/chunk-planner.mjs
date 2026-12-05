/**
 * 分块契约校验与波次编排（纯函数、零副作用）。
 *
 * 用途：`docs/routing-rules.md` §10 要求多文件改动先出「文件独占分块清单」，
 * 再按分块并行实施。并行最容易翻车的地方是**两块写同一批文件**，而这类冲突
 * 靠人眼在十几个路径里比对很容易漏。这里把它做成可判定的校验：
 *
 * - 硬错误（`ok:false`）：空契约 / 重复 chunkId / 空 ownedFiles / 空 verifyCmd /
 *   路径重叠 / 依赖不存在 / 依赖成环；
 * - 软告警（写进 `warnings`）：`readOnlyRefs` 命中了别的块的 `ownedFiles` →
 *   自动补一条串行依赖，避免并行块读到改到一半的旧接口。
 *
 * 路径规范化按 Windows 事实做：剥盘符、反斜杠转 `/`、小写、去首尾斜杠，
 * 这样 `Docs/A.md` 与 `docs\a.md` 才会被认成同一文件（大小写不敏感文件系统）。
 */

import { isUncPath, windowsDriveLetter } from './permission-policy.mjs';

export const DEFAULT_MAX_CONCURRENCY = 3;

/**
 * 校验结果里的错误/告警码（便于调用方与测试稳定断言）。
 */
export const CHUNK_PLAN_CODES = Object.freeze({
  EMPTY_CHUNKS: 'EMPTY_CHUNKS',
  EMPTY_CHUNK_ID: 'EMPTY_CHUNK_ID',
  DUPLICATE_CHUNK_ID: 'DUPLICATE_CHUNK_ID',
  EMPTY_OWNED_FILES: 'EMPTY_OWNED_FILES',
  EMPTY_VERIFY_CMD: 'EMPTY_VERIFY_CMD',
  FILE_OVERLAP: 'FILE_OVERLAP',
  UNKNOWN_DEPENDENCY: 'UNKNOWN_DEPENDENCY',
  DEPENDENCY_CYCLE: 'DEPENDENCY_CYCLE',
  IMPLICIT_READ_AFTER_WRITE_DEP: 'IMPLICIT_READ_AFTER_WRITE_DEP',
  UNC_OWNED_FILE: 'UNC_OWNED_FILE',
  CROSS_DRIVE_OWNED_FILES: 'CROSS_DRIVE_OWNED_FILES',
});

/**
 * 规范化契约里的路径，用于「同一文件」判定。
 * @param {string} raw
 * @returns {string}
 */
export function normalizeContractPath(raw) {
  let path = String(raw ?? '').trim().replace(/\\/g, '/');
  if (path === '') return '';
  path = path.replace(/^[a-zA-Z]:/, ''); // 剥盘符
  path = path.replace(/\/{2,}/g, '/');
  path = path.replace(/^\.\//, '');
  path = path.toLowerCase();
  return path.replace(/^\/+/, '').replace(/\/+$/, '');
}

/** 两个规范化路径是否指向同一路径或互为父子目录。 */
export function pathsOverlap(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  return a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function uniqueNormalized(list) {
  const out = [];
  const seen = new Set();
  for (const item of Array.isArray(list) ? list : []) {
    const normalized = normalizeContractPath(item);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}

function findCycle(unplaced, adjacency) {
  const state = new Map();
  const stack = [];
  let cycle = null;
  const visit = (id) => {
    if (cycle) return;
    state.set(id, 1);
    stack.push(id);
    for (const next of adjacency.get(id) || []) {
      if (!unplaced.has(next)) continue;
      const st = state.get(next) || 0;
      if (st === 1) {
        const start = stack.indexOf(next);
        cycle = [...stack.slice(start), next];
        return;
      }
      if (st === 0) {
        visit(next);
        if (cycle) return;
      }
    }
    stack.pop();
    state.set(id, 2);
  };
  for (const id of unplaced) {
    if ((state.get(id) || 0) === 0) {
      visit(id);
      if (cycle) break;
    }
  }
  return cycle;
}

/**
 * 校验分块契约并排布并行波次。
 *
 * @param {{chunks?: Array<object>}} contract
 * @param {{maxConcurrency?: number}} [options]
 * @returns {{
 *   ok: boolean,
 *   maxConcurrency: number,
 *   errors: Array<object>,
 *   warnings: Array<object>,
 *   sharedRecommendations: string[],
 *   chunks: Array<object>,
 *   layers: string[][],
 *   waves: string[][],
 * }}
 */
export function planChunks(contract, { maxConcurrency = DEFAULT_MAX_CONCURRENCY } = {}) {
  const errors = [];
  const warnings = [];
  const sharedRecommendations = [];
  const limit = Math.max(1, Math.floor(Number(maxConcurrency) || DEFAULT_MAX_CONCURRENCY));

  const rawChunks = Array.isArray(contract?.chunks) ? contract.chunks : [];
  if (rawChunks.length === 0) {
    return {
      ok: false,
      maxConcurrency: limit,
      errors: [{ code: CHUNK_PLAN_CODES.EMPTY_CHUNKS, message: '分块契约为空：chunks 必须是至少含一项的数组' }],
      warnings,
      sharedRecommendations,
      chunks: [],
      layers: [],
      waves: [],
    };
  }

  const chunks = [];
  const seenIds = new Set();
  rawChunks.forEach((raw, index) => {
    const label = `第 ${index + 1} 块`;
    const chunkId = String(raw?.chunkId ?? '').trim();
    const ownedFilesRaw = Array.isArray(raw?.ownedFiles) ? raw.ownedFiles.map(String) : [];
    const readOnlyRefsRaw = Array.isArray(raw?.readOnlyRefs) ? raw.readOnlyRefs.map(String) : [];
    const verifyCmd = String(raw?.verifyCmd ?? '').trim();

    // UNC / 跨盘符 fail-closed：归一化会剥掉盘符并把 `//server/share` 压成
    // `/server/share`，若不先拦，跨盘符的两个同名相对路径会被误判为「同一文件」。
    for (const [field, list] of [
      ['ownedFiles', ownedFilesRaw],
      ['readOnlyRefs', readOnlyRefsRaw],
    ]) {
      for (const file of list) {
        if (!isUncPath(file)) continue;
        errors.push({
          code: CHUNK_PLAN_CODES.UNC_OWNED_FILE,
          message: `${chunkId || label} 的 ${field} 命中 UNC 路径（fail-closed，不得作为并行块文件）：${file}`,
          chunkId,
          file,
        });
      }
    }
    const ownedDrives = [...new Set(ownedFilesRaw.map(windowsDriveLetter).filter(Boolean))];
    if (ownedDrives.length > 1) {
      errors.push({
        code: CHUNK_PLAN_CODES.CROSS_DRIVE_OWNED_FILES,
        message: `${chunkId || label} 的 ownedFiles 跨盘符（fail-closed）：${ownedDrives.join(' / ')}`,
        chunkId,
      });
    }

    if (!chunkId) {
      errors.push({ code: CHUNK_PLAN_CODES.EMPTY_CHUNK_ID, message: `${label}缺少 chunkId`, index });
    } else if (seenIds.has(chunkId)) {
      errors.push({
        code: CHUNK_PLAN_CODES.DUPLICATE_CHUNK_ID,
        message: `chunkId 重复：${chunkId}`,
        chunkId,
      });
    } else {
      seenIds.add(chunkId);
    }
    if (ownedFilesRaw.length === 0) {
      errors.push({
        code: CHUNK_PLAN_CODES.EMPTY_OWNED_FILES,
        message: `${chunkId || label} 的 ownedFiles 为空：并行块必须有独占文件`,
        chunkId,
      });
    }
    if (!verifyCmd) {
      errors.push({
        code: CHUNK_PLAN_CODES.EMPTY_VERIFY_CMD,
        message: `${chunkId || label} 缺少 verifyCmd：没有验收命令的块无法判定完成`,
        chunkId,
      });
    }

    chunks.push({
      index,
      chunkId,
      ownedFiles: ownedFilesRaw,
      ownedFilesNormalized: uniqueNormalized(ownedFilesRaw),
      readOnlyRefs: readOnlyRefsRaw,
      readOnlyRefsNormalized: uniqueNormalized(raw?.readOnlyRefs),
      verifyCmd,
      dependsOn: [
        ...new Set(
          (Array.isArray(raw?.dependsOn) ? raw.dependsOn : [])
            .map((dep) => String(dep ?? '').trim())
            .filter(Boolean),
        ),
      ],
    });
  });

  // ---- 1. 文件独占性 ----
  for (let i = 0; i < chunks.length; i += 1) {
    for (let j = i + 1; j < chunks.length; j += 1) {
      const a = chunks[i];
      const b = chunks[j];
      for (const fileA of a.ownedFilesNormalized) {
        for (const fileB of b.ownedFilesNormalized) {
          if (!pathsOverlap(fileA, fileB)) continue;
          // 冲突路径取较浅的一层：a/b 与 a/b/c.mjs 冲突出在 a/b 这棵子树上。
          const conflict = fileA.startsWith(`${fileB}/`) ? fileB : fileA;
          errors.push({
            code: CHUNK_PLAN_CODES.FILE_OVERLAP,
            message: `${a.chunkId} 与 ${b.chunkId} 争用同一路径：${conflict}`,
            chunkIds: [a.chunkId, b.chunkId],
            file: conflict,
          });
          sharedRecommendations.push(
            `把 ${conflict} 从并行块中移出，改由主会话在汇总阶段统一修改（共享路径不得并行写）`,
          );
        }
      }
    }
  }

  // ---- 2. 依赖存在性 ----
  const idSet = new Set(chunks.map((chunk) => chunk.chunkId).filter(Boolean));
  for (const chunk of chunks) {
    if (!chunk.chunkId) continue;
    for (const dep of chunk.dependsOn) {
      if (dep === chunk.chunkId) {
        errors.push({
          code: CHUNK_PLAN_CODES.DEPENDENCY_CYCLE,
          message: `${chunk.chunkId} 依赖了自己`,
          cycle: [chunk.chunkId, chunk.chunkId],
        });
        continue;
      }
      if (!idSet.has(dep)) {
        errors.push({
          code: CHUNK_PLAN_CODES.UNKNOWN_DEPENDENCY,
          message: `${chunk.chunkId} 依赖了不存在的块：${dep}`,
          chunkId: chunk.chunkId,
          dependency: dep,
        });
      }
    }
  }

  // ---- 3. 隐式依赖：只读引用别人的独占文件 → 必须等对方改完 ----
  const implicitByChunk = new Map();
  for (const reader of chunks) {
    if (!reader.chunkId) continue;
    for (const owner of chunks) {
      if (!owner.chunkId || owner.chunkId === reader.chunkId) continue;
      const hits = reader.readOnlyRefsNormalized.some((ref) =>
        owner.ownedFilesNormalized.some((owned) => pathsOverlap(ref, owned)),
      );
      if (!hits) continue;
      if (reader.dependsOn.includes(owner.chunkId)) continue;
      const list = implicitByChunk.get(reader.chunkId) || [];
      if (list.includes(owner.chunkId)) continue;
      list.push(owner.chunkId);
      implicitByChunk.set(reader.chunkId, list);
      warnings.push({
        code: CHUNK_PLAN_CODES.IMPLICIT_READ_AFTER_WRITE_DEP,
        message: `${reader.chunkId} 的 readOnlyRefs 命中 ${owner.chunkId} 的独占文件，已自动追加串行依赖 ${owner.chunkId} → ${reader.chunkId}`,
        chunkIds: [owner.chunkId, reader.chunkId],
      });
    }
  }

  for (const chunk of chunks) {
    if (!chunk.chunkId) continue;
    const implicit = implicitByChunk.get(chunk.chunkId) || [];
    chunk.implicitDependsOn = implicit;
    chunk.effectiveDependsOn = [...new Set([...chunk.dependsOn, ...implicit])].filter((dep) =>
      idSet.has(dep),
    );
  }

  // ---- 4. 拓扑分层（含隐式依赖）----
  const adjacency = new Map();
  const indegree = new Map();
  for (const chunk of chunks) {
    if (!chunk.chunkId) continue;
    adjacency.set(chunk.chunkId, []);
    indegree.set(chunk.chunkId, 0);
  }
  for (const chunk of chunks) {
    if (!chunk.chunkId) continue;
    for (const dep of chunk.effectiveDependsOn || []) {
      adjacency.get(dep).push(chunk.chunkId);
      indegree.set(chunk.chunkId, indegree.get(chunk.chunkId) + 1);
    }
  }

  const pending = new Map(indegree);
  const placed = new Set();
  const layers = [];
  while (placed.size < indegree.size) {
    const layer = chunks
      .filter((chunk) => chunk.chunkId && !placed.has(chunk.chunkId) && (pending.get(chunk.chunkId) || 0) === 0)
      .map((chunk) => chunk.chunkId);
    if (layer.length === 0) break; // 有环
    layers.push(layer);
    for (const id of layer) {
      placed.add(id);
      for (const next of adjacency.get(id) || []) {
        pending.set(next, (pending.get(next) || 0) - 1);
      }
    }
  }

  if (placed.size < indegree.size) {
    const unplaced = new Set([...indegree.keys()].filter((id) => !placed.has(id)));
    const cycle = findCycle(unplaced, adjacency) || [...unplaced];
    errors.push({
      code: CHUNK_PLAN_CODES.DEPENDENCY_CYCLE,
      message: `依赖成环：${cycle.join(' → ')}`,
      cycle,
    });
  }

  // ---- 5. 受控并发：单层超过 maxConcurrency 时切子波 ----
  const waves = [];
  for (const layer of layers) {
    for (let i = 0; i < layer.length; i += limit) waves.push(layer.slice(i, i + limit));
  }

  return {
    ok: errors.length === 0,
    maxConcurrency: limit,
    errors,
    warnings,
    sharedRecommendations,
    chunks: chunks.map((chunk) => ({
      chunkId: chunk.chunkId,
      ownedFiles: chunk.ownedFiles,
      readOnlyRefs: chunk.readOnlyRefs,
      verifyCmd: chunk.verifyCmd,
      dependsOn: chunk.dependsOn,
      implicitDependsOn: chunk.implicitDependsOn || [],
      effectiveDependsOn: chunk.effectiveDependsOn || chunk.dependsOn,
    })),
    layers,
    waves,
  };
}
