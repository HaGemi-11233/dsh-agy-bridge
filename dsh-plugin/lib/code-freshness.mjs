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
 *   只扫 `lib/*.mjs` 会漏掉入口文件的改动。
 */
import { readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

/** 本模块被 import 的时刻 —— 即插件代码真正进入 ESM 模块缓存的时刻。 */
export const MODULE_LOADED_AT_MS = Date.now();

const DEFAULT_TOLERANCE_MS = 500;
const ENTRY_FILES = ['index.js', 'index.mjs', 'index.cjs'];
const SCAN_DIRS = ['lib'];
const SOURCE_FILE_RE = /\.(mjs|cjs|js)$/i;

function collectSourceFiles(pluginRoot) {
  const files = [];
  for (const name of ENTRY_FILES) {
    const abs = join(pluginRoot, name);
    try {
      if (statSync(abs).isFile()) files.push(abs);
    } catch {
      /* 入口只用一种扩展名，缺失属正常 */
    }
  }
  for (const dir of SCAN_DIRS) {
    const absDir = join(pluginRoot, dir);
    let entries = [];
    try {
      entries = readdirSync(absDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !SOURCE_FILE_RE.test(entry.name)) continue;
      files.push(join(absDir, entry.name));
    }
  }
  return files;
}

/**
 * 判定插件源码是否比「当前运行中的模块加载时刻」更新。
 *
 * @param {object} [options]
 * @param {string} options.pluginRoot 插件根目录（含 index.js 与 lib/）
 * @param {number} [options.loadedAtMs] 模块加载时刻；默认取本模块的 `MODULE_LOADED_AT_MS`
 * @param {number} [options.toleranceMs] 容忍的文件系统时间戳抖动（默认 500ms）
 * @returns {{codeStale:boolean, loadedAtIso:string, newestFile:string, newestMtimeIso:string, deltaMs:number, scannedFiles:number, hint:string}}
 */
export function checkPluginCodeFreshness({
  pluginRoot,
  loadedAtMs = MODULE_LOADED_AT_MS,
  toleranceMs = DEFAULT_TOLERANCE_MS,
} = {}) {
  const root = String(pluginRoot || '').trim();
  const loaded = Number(loadedAtMs);
  const tolerance = Number.isFinite(Number(toleranceMs)) ? Number(toleranceMs) : DEFAULT_TOLERANCE_MS;

  const base = {
    codeStale: false,
    loadedAtIso: Number.isFinite(loaded) ? new Date(loaded).toISOString() : '',
    newestFile: '',
    newestMtimeIso: '',
    deltaMs: 0,
    scannedFiles: 0,
    hint: '',
  };

  if (!root) return { ...base, hint: '缺少 pluginRoot，无法判定代码新鲜度' };
  if (!Number.isFinite(loaded)) return { ...base, hint: '缺少有效的 loadedAtMs，无法判定代码新鲜度' };

  const files = collectSourceFiles(root);
  if (files.length === 0) {
    return { ...base, hint: `未在 ${root} 下找到可扫描的插件源文件` };
  }

  let newest = { abs: '', mtime: 0 };
  let scanned = 0;
  for (const abs of files) {
    let mtime = 0;
    try {
      mtime = statSync(abs).mtimeMs;
    } catch {
      continue;
    }
    scanned += 1;
    if (mtime > newest.mtime) newest = { abs, mtime };
  }

  const deltaMs = Math.round(newest.mtime - loaded);
  const codeStale = deltaMs > tolerance;
  return {
    codeStale,
    loadedAtIso: new Date(loaded).toISOString(),
    newestFile: newest.abs ? relative(root, newest.abs).replace(/\\/g, '/') : '',
    newestMtimeIso: newest.mtime ? new Date(newest.mtime).toISOString() : '',
    deltaMs,
    scannedFiles: scanned,
    hint: codeStale
      ? `代码已更新但宿主未重启（${relative(root, newest.abs).replace(/\\/g, '/')} 比模块加载时刻新 ${Math.round(
          deltaMs / 1000,
        )}s），请重启 DSH Desktop 使新代码生效`
      : '',
  };
}
