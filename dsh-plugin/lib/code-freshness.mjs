/**
 * 插件代码新鲜度自检（P-03）。
 *
 * 背景：DSH 桌面端以 `link:` 方式加载 `dsh-plugin`，Node ESM 只在 **import 期**解析一次模块。
 * 改了 `.js` / `.mjs` 却不重启宿主，运行态永远是旧代码，而且**没有任何告警**——
 * 表现为「明明改了却没生效」，排障成本极高（本项目已踩过多次）。
 *
 * 关键设计决定（2026-12-04 修正）：判据用**模块加载时刻**，不用 HTTP 端口监听时刻。
 * - 端口可能因重绑而重启，但 ESM 模块缓存不会因此刷新 → 用监听时刻会漏判；
 * - 宿主整体重启时两者一起刷新 → 用模块加载时刻不会误报；
 * - 扫描范围必须包含入口文件，且本仓库入口是 `index.js`（**不是** `index.mjs`）——
 *   只扫 `lib/*.mjs` 会漏掉入口文件的改动；`lib/**` 子目录（如 core/、providers/）同样要扫。
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

/** 本模块被 import 的时刻 —— 即插件代码真正进入 ESM 模块缓存的时刻。 */
export const MODULE_LOADED_AT_MS = Date.now();

const DEFAULT_TOLERANCE_MS = 500;
const BUILD_ID_LENGTH = 16;
const ENTRY_FILES = Object.freeze(['index.js', 'index.mjs', 'index.cjs']);
const SCAN_DIR = 'lib';
const SOURCE_FILE_RE = /\.(js|mjs|cjs)$/i;
const MAX_SCAN_DEPTH = 12;
const SKIPPED_DIR_NAMES = new Set(['node_modules', '.git', '.cache']);

/** @param {string} value */
function toPosix(value) {
  return String(value).split(sep).join('/').replace(/\\/g, '/');
}

/**
 * 递归收集 `lib/**` 下的源文件。
 *
 * @param {string} directory
 * @param {number} depth
 * @param {string[]} out
 * @param {Set<string>} [visited]
 */
function walkSourceFiles(directory, depth, out, visited = new Set()) {
  if (depth > MAX_SCAN_DEPTH) return;

  let realDirectory = directory;
  try {
    realDirectory = statSync(directory).isDirectory() ? directory : '';
  } catch {
    return;
  }
  if (realDirectory === '') return;
  // 软链成环的保护：同一真实目录只进一次。
  const key = realDirectory.toLowerCase();
  if (visited.has(key)) return;
  visited.add(key);

  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    const absolute = join(directory, entry.name);
    let isDirectory = entry.isDirectory();
    let isFile = entry.isFile();

    // 符号链接按真实类型判断，避免漏掉（或绕进环）。
    if (entry.isSymbolicLink()) {
      try {
        const stat = statSync(absolute);
        isDirectory = stat.isDirectory();
        isFile = stat.isFile();
      } catch {
        continue;
      }
    }

    if (isDirectory) {
      if (SKIPPED_DIR_NAMES.has(entry.name.toLowerCase())) continue;
      walkSourceFiles(absolute, depth + 1, out, visited);
      continue;
    }
    if (isFile && SOURCE_FILE_RE.test(entry.name)) out.push(absolute);
  }
}

/**
 * 收集入口文件 + `lib/**` 全部源文件，按相对路径排序（保证指纹确定性）。
 *
 * @param {string} pluginRoot
 * @returns {string[]} 绝对路径
 */
function collectSourceFiles(pluginRoot) {
  const files = [];
  for (const name of ENTRY_FILES) {
    const absolute = join(pluginRoot, name);
    try {
      if (statSync(absolute).isFile()) files.push(absolute);
    } catch {
      // 入口只用一种扩展名，其余缺失属正常。
    }
  }
  walkSourceFiles(join(pluginRoot, SCAN_DIR), 0, files);

  const unique = [...new Set(files)];
  unique.sort((left, right) =>
    toPosix(relative(pluginRoot, left)).localeCompare(toPosix(relative(pluginRoot, right))),
  );
  return unique;
}

/**
 * 计算插件构建指纹：相对路径 + 文件大小 + 文件内容的确定性短 SHA-256。
 *
 * @param {string} pluginRoot
 * @returns {string} 16 位十六进制；`pluginRoot` 无效时返回 `''`
 */
export function computePluginBuildId(pluginRoot) {
  const root = typeof pluginRoot === 'string' ? pluginRoot.trim() : '';
  if (root === '') return '';

  const hash = createHash('sha256');
  let files;
  try {
    files = collectSourceFiles(root);
  } catch {
    return '';
  }

  for (const absolute of files) {
    let content;
    try {
      content = readFileSync(absolute);
    } catch {
      continue;
    }
    const relPath = toPosix(relative(root, absolute));
    hash.update(relPath, 'utf8');
    hash.update('\u0000');
    hash.update(String(content.length), 'utf8');
    hash.update('\u0000');
    hash.update(content);
    hash.update('\u0000');
  }

  return hash.digest('hex').slice(0, BUILD_ID_LENGTH);
}

/**
 * 判定插件源码是否比「当前运行中的模块加载时刻」更新。
 *
 * @param {object} [options]
 * @param {string} options.pluginRoot 插件根目录（含 index.js 与 lib/）
 * @param {number} [options.loadedAtMs] 模块加载时刻；默认取本模块的 `MODULE_LOADED_AT_MS`
 * @param {number} [options.toleranceMs] 容忍的文件系统时间戳抖动（默认 500ms）
 * @returns {{
 *   stale: boolean, codeStale: boolean, buildId: string, loadedAtIso: string,
 *   newestFile: string, newestMtimeIso: string, deltaMs: number, scannedFiles: number, hint: string
 * }}
 */
export function checkPluginCodeFreshness(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const root = typeof opts.pluginRoot === 'string' ? opts.pluginRoot.trim() : '';
  const loadedAtMs = Number(opts.loadedAtMs ?? MODULE_LOADED_AT_MS);
  const toleranceRaw = Number(opts.toleranceMs);
  const toleranceMs = Number.isFinite(toleranceRaw) ? Math.max(0, toleranceRaw) : DEFAULT_TOLERANCE_MS;

  const base = {
    stale: false,
    codeStale: false,
    buildId: '',
    loadedAtIso: Number.isFinite(loadedAtMs) ? new Date(loadedAtMs).toISOString() : '',
    newestFile: '',
    newestMtimeIso: '',
    deltaMs: 0,
    scannedFiles: 0,
    hint: '',
  };

  if (root === '') return { ...base, hint: '缺少 pluginRoot，无法判定代码新鲜度' };
  if (!Number.isFinite(loadedAtMs)) {
    return { ...base, hint: '缺少有效的 loadedAtMs，无法判定代码新鲜度' };
  }

  let files;
  try {
    files = collectSourceFiles(root);
  } catch {
    return { ...base, hint: `未在 ${root} 下找到可扫描的插件源文件` };
  }
  if (files.length === 0) {
    return { ...base, hint: `未在 ${root} 下找到可扫描的插件源文件` };
  }

  let newest = { absolute: '', mtimeMs: 0 };
  let scannedFiles = 0;
  for (const absolute of files) {
    let mtimeMs = 0;
    try {
      mtimeMs = statSync(absolute).mtimeMs;
    } catch {
      continue;
    }
    scannedFiles += 1;
    if (mtimeMs > newest.mtimeMs) newest = { absolute, mtimeMs };
  }

  const latestMtimeMs = Number.isFinite(newest.mtimeMs) ? newest.mtimeMs : 0;
  const normalizedNewest = latestMtimeMs > Number.MAX_SAFE_INTEGER ? loadedAtMs : latestMtimeMs;
  const deltaMs = Math.round(normalizedNewest - loadedAtMs);
  const codeStale = deltaMs > toleranceMs;
  const buildId = computePluginBuildId(root);
  const newestFilePath = newest.absolute ? toPosix(relative(root, newest.absolute)) : '';

  return {
    stale: codeStale,
    codeStale,
    buildId,
    loadedAtIso: new Date(loadedAtMs).toISOString(),
    newestFile: newestFilePath,
    newestMtimeIso: latestMtimeMs ? new Date(latestMtimeMs).toISOString() : '',
    deltaMs,
    scannedFiles,
    hint: codeStale
      ? `代码已更新但宿主未重启（${newestFilePath} 比模块加载时刻新 ${Math.round(
          deltaMs / 1000,
        )}s），请重启 DSH Desktop 使新代码生效`
      : '',
  };
}
