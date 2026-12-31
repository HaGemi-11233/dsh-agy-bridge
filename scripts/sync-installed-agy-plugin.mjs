#!/usr/bin/env node
/**
 * 把仓库 agy-plugin/ 同步到本机已安装的 AGY 全局插件副本。
 *
 * 目标目录自动探测：
 *   1) ~/.gemini/config/plugins/dsh-agy-bridge（正式名）
 *   2) ~/.gemini/config/plugins/dsh-bridge     （旧名，存在时沿用并打印迁移提示）
 *
 * 源：  <repo>/agy-plugin
 *
 * 用法：
 *   node scripts/sync-installed-agy-plugin.mjs            # 覆盖同步
 *   node scripts/sync-installed-agy-plugin.mjs --dry-run  # 只列出将要同步的文件
 *   node scripts/sync-installed-agy-plugin.mjs --install  # 目标目录不存在时先创建（首次安装）
 *
 * 目标根目录可用 DSH_BRIDGE_AGY_HOME 覆盖（默认 ~/.gemini），便于沙箱单测。
 *
 * 同步清单（保留目录结构）：
 *   hooks.json、mcp_config.json、plugin.json、bin/（递归）、rules/（递归）、
 *   ui/cli-sessions.html、ui/settings.html
 *
 * `bin/` 走**整目录递归**收集，因此 `bin/lib/` 下的客户端模块（如
 * `bin/lib/sparse-response.mjs` 稀疏回传、`bin/lib/bridge-client.mjs`、
 * `bin/lib/mcp-stdio.mjs`）会随 `bin/dsh-bridge-mcp.mjs` 一起同步，不需要单独列名。
 * 下面的 `REQUIRED_CLIENT_FILES` 对「整目录递归」这一事实做显式校验：一旦有人把
 * 清单改成白名单却漏掉依赖，同步会在写入前失败，而不是让 AGY 侧 import 阶段崩溃。
 *
 * 副本不存在或为符号链接时跳过并说明（DSH 侧用 link: 指向仓库，AGY 侧才是独立拷贝）；
 * 传 --install 时目标不存在会先建目录再同步（供 scripts/install.mjs 首次安装使用）。
 */
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const SOURCE = join(REPO_ROOT, 'agy-plugin');
const AGY_HOME = process.env.DSH_BRIDGE_AGY_HOME
  ? resolve(process.env.DSH_BRIDGE_AGY_HOME)
  : join(homedir(), '.gemini');
const PLUGINS_ROOT = join(AGY_HOME, 'config', 'plugins');
const PRIMARY_NAME = 'dsh-agy-bridge';
const LEGACY_NAME = 'dsh-bridge';
const ITEMS = [
  'hooks.json',
  'mcp_config.json',
  'plugin.json',
  'bin',
  'rules',
  'ui/cli-sessions.html',
  'ui/settings.html',
];
/**
 * 客户端硬依赖：缺任何一个，AGY 侧 MCP 进程都会在 import 阶段直接崩（而不是降级），
 * 所以必须在写入前拦住。`bin` 是递归收集，这两个文件正常情况下必然在清单里。
 */
const REQUIRED_CLIENT_FILES = ['bin/dsh-bridge-mcp.mjs', 'bin/lib/sparse-response.mjs'];

const USAGE = `用法: node scripts/sync-installed-agy-plugin.mjs [--dry-run] [--install] [--force]

  --dry-run   只列出将要同步的文件，不写入
  --install   目标插件目录不存在时先创建（首次安装用），否则按原行为跳过
  --force     强制覆盖（即使目标目录检测到三端统一桥指纹）
  --help, -h  显示本帮助

环境变量: DSH_BRIDGE_AGY_HOME 覆盖 AGY 根目录（默认 ~/.gemini）
`;

function printUsage() {
  process.stdout.write(USAGE);
}

/** 优先同步到正式目录；正式目录不存在但旧目录存在时沿用旧目录，并提示改名。 */
function resolveTarget() {
  const primary = join(PLUGINS_ROOT, PRIMARY_NAME);
  const legacy = join(PLUGINS_ROOT, LEGACY_NAME);
  if (existsSync(primary)) return { target: primary, legacyFallback: false };
  if (existsSync(legacy)) return { target: legacy, legacyFallback: true };
  return { target: primary, legacyFallback: false };
}

function collectFiles(rel) {
  const abs = join(SOURCE, rel);
  if (!existsSync(abs)) return { missing: true, files: [] };
  const st = statSync(abs);
  if (st.isDirectory()) {
    const files = [];
    for (const entry of readdirSync(abs, { withFileTypes: true })) {
      const childRel = `${rel}/${entry.name}`;
      if (entry.isDirectory()) files.push(...collectFiles(childRel).files);
      else if (entry.isFile()) files.push(childRel);
      else console.warn(`! 跳过非普通文件：${childRel}`);
    }
    return { missing: false, files };
  }
  if (!st.isFile()) {
    console.warn(`! 跳过非普通文件：${rel}`);
    return { missing: false, files: [] };
  }
  return { missing: false, files: [rel] };
}

function sameContent(a, b) {
  try {
    return readFileSync(a).equals(readFileSync(b));
  } catch {
    return false;
  }
}

export function syncInstalledAgyPlugin({ dryRun = false, install = false, force = false, beforeWrite, checkOnly = false } = {}) {
  const { target: TARGET, legacyFallback: LEGACY_FALLBACK } = resolveTarget();
  const log = checkOnly ? () => {} : console.log;
  log(`${dryRun ? '[dry-run] ' : ''}同步 AGY 全局插件副本`);
  log(`源:   ${SOURCE}`);
  log(`目标: ${TARGET}`);
  if (LEGACY_FALLBACK) {
    log(
      `\n⚠ 未检测到正式目录 ${join(PLUGINS_ROOT, PRIMARY_NAME)}，本次写入旧目录 ${LEGACY_NAME}。\n` +
        `  迁移建议：把该目录改名为 ${PRIMARY_NAME}（或删掉后重新在 AGY 插件页安装），再重载 AGY。`,
    );
  }

  let targetStat = null;
  try {
    targetStat = lstatSync(TARGET);
  } catch {
    targetStat = null;
  }

  if (!targetStat) {
    if (!install) {
      log(`\n- 目标不存在，跳过同步。`);
      log(`  AGY 侧尚未安装该插件（${TARGET}）；DSH 侧用 link: 指向仓库，不需要同步。`);
      log(`  如需首次安装，重跑时加 --install。`);
      return 0;
    }
    if (dryRun) log(`[dry-run] 将创建目标目录：${TARGET}`);
  } else if (targetStat.isSymbolicLink()) {
    log(`\n- 目标是符号链接，AGY 会直接读取仓库内容，无需覆盖，跳过。`);
    return 0;
  } else if (!targetStat.isDirectory()) {
    console.error(`\n✗ 目标存在但不是目录：${TARGET}`);
    return 1;
  } else if (!force && existsSync(join(TARGET, 'bin', 'tri-agy-mcp.mjs'))) {
    log(`\n- 检测到目标目录已安装三端统一桥（存在 bin/tri-agy-mcp.mjs），拒绝覆盖并跳过。`);
    log(`  目标: ${TARGET}`);
    log(`  如需强制回退为双端桥，请显式传入 --force。`);
    return 0;
  }

  let listed = 0;
  const files = [];
  for (const item of ITEMS) {
    const collected = collectFiles(item);
    if (collected.missing) {
      console.warn(`! 源中缺少 ${item}，跳过该项`);
      continue;
    }
    files.push(...collected.files);
    listed += collected.files.length;
  }

  // 整目录递归的显式校验：清单被改成白名单并漏掉依赖时，写入前就失败。
  const missingRequired = REQUIRED_CLIENT_FILES.filter((rel) => !files.includes(rel));
  if (missingRequired.length > 0) {
    console.error(`\n✗ 同步清单缺少客户端硬依赖：${missingRequired.join(', ')}`);
    console.error('  bin/ 采用整目录递归收集；出现该错误说明源树被裁剪或清单被改成了白名单。');
    return 1;
  }
  // Validate the entire copy set before touching the first file.
  for (const rel of files) {
    let dest = TARGET;
    const parts = rel.split('/');
    for (const [index, part] of parts.entries()) {
      dest = join(dest, part);
      const stat = lstatSync(dest, { throwIfNoEntry: false });
      if (!stat) break;
      if (index === parts.length - 1 ? !stat.isFile() : !stat.isDirectory()) {
        console.error(`✗ AGY 安装目标冲突：${dest}`);
        return 1;
      }
    }
  }
  if (checkOnly) return 0;
  console.log(`  含稀疏回传模块 bin/lib/sparse-response.mjs（默认稀疏；DSH_BRIDGE_VERBOSE_RESPONSE=1 可关闭）`);

  let copied = 0;
  let updated = 0;
  let unchanged = 0;
  for (const rel of files) {
    const src = join(SOURCE, rel);
    const dest = join(TARGET, rel);
    const size = statSync(src).size;
    const destExists = existsSync(dest);

    if (destExists && sameContent(src, dest)) {
      unchanged += 1;
      console.log(`  = ${rel} (${size} B) 未变化`);
      continue;
    }

    const verb = destExists ? '更新' : '新增';
    if (dryRun) {
      console.log(`  ${destExists ? '~' : '+'} ${rel} (${size} B) 将${verb}`);
    } else {
      beforeWrite?.(dest);
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(src, dest);
      console.log(`  ${destExists ? '~' : '+'} ${rel} (${size} B) 已${verb}`);
    }
    if (destExists) updated += 1;
    else copied += 1;
  }

  const summary = dryRun
    ? `\n[dry-run] 计划同步 ${files.length} 个文件（新增 ${copied} / 更新 ${updated} / 未变化 ${unchanged}），未写入。`
    : `\n同步完成：${files.length} 个文件（新增 ${copied} / 更新 ${updated} / 未变化 ${unchanged}）→ ${TARGET}`;
  console.log(summary);
  if (files.length !== listed) console.log(`（清单项 ${listed}，实际处理 ${files.length}）`);

  // 检测 ~/.gemini/config/plugins 下是否存在 dsh-agy-bridge.* / dsh-bridge.* 阴影备份目录
  // （会与正式目录冲突并加载旧 UI/Hook）
  try {
    const pluginsRoot = dirname(TARGET);
    const shadows = readdirSync(pluginsRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory() && /^(?:dsh-agy-bridge|dsh-bridge)\./.test(e.name))
      .map((e) => e.name);
    if (shadows.length > 0) {
      console.warn(`\n⚠ 检测到插件扫描目录存在阴影备份目录：${shadows.join(', ')}`);
      console.warn(`  Antigravity 会扫描 ${pluginsRoot} 下所有含 plugin.json 的子目录，可能导致加载旧版 UI/Hook！`);
      console.warn(`  请将这些备份目录移出 ${pluginsRoot}（例如移至仓库外 backups/ 目录）后重载 AGY。`);
    }
  } catch {
    /* ignore */
  }

  if (!dryRun && !beforeWrite) console.log('提示：AGY 桌面端/CLI 需重载插件或新开一轮才会读到新的 hooks 与工具声明。');
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--help') || process.argv.includes('-h')) printUsage();
  else process.exitCode = syncInstalledAgyPlugin({
    dryRun: process.argv.includes('--dry-run'),
    install: process.argv.includes('--install'),
    force: process.argv.includes('--force'),
  });
}
