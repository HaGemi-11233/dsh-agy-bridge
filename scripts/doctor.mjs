#!/usr/bin/env node
/**
 * DSH ⇄ AGY 双向桥：独立连通性体检器（只读，零写入）。
 *
 * 五项逐条打勾，并给可直接粘贴的修复口令：
 *   [Env]          Node.js >= 20 与 agy CLI 可执行性
 *   [DSH Profile]  注册项（依赖 / bundle）与 node_modules 链接是否指向当前仓库
 *   [Bridge]       状态文件 + 回环 /bridge/stats 握手（2s 超时），区分「DSH 未启动」与「在线」
 *   [AGY Plugin]   插件安装状态、UI 产物体积合法性、阴影备份目录冲突
 *   [IDE Companion] 可选的 Antigravity IDE 伴生扩展探测（只读，不阻断主桥）
 *   [Freshness]    源码 / UI 产物 / 已安装副本 / 运行中代码 是否彼此落后
 *
 * 用法：
 *   node scripts/doctor.mjs           # 人读
 *   node scripts/doctor.mjs --json    # 机读（CI / 排障复用）
 *
 * 退出码：0 = 无失败项（警告不阻断）；1 = 存在失败项；2 = 参数错误。
 */
import { spawnSync } from 'node:child_process';
import http from 'node:http';
import { existsSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

import {
  AGY_PLUGIN_LEGACY,
  AGY_PLUGIN_PRIMARY,
  AGY_PLUGIN_SOURCE,
  DEP_NAME,
  NODE_MIN_MAJOR,
  PLUGIN_SOURCE,
  REPO_ROOT,
  agyHome,
  collectFiles,
  dshHome,
  formatBytes,
  listProfiles,
  lstatOrNull,
  newestMtimeMs,
  nodeMajor,
  pathKey,
  readJsonSafe,
  realpathOrNull,
  isDirLink,
  toPosix,
} from './lib/bridge-install.mjs';
import { probeCapabilities } from '../dsh-plugin/lib/capability-handshake.mjs';

const HELP = `用法: node scripts/doctor.mjs [--json] [--fix [--dry-run]]

  --json      以 JSON 输出（默认人读）
  --fix       在只读体检后执行安全自愈（清理死 PID 的陈旧 discovery、同步 AGY 插件副本）
  --dry-run   与 --fix 联用：只列出拟定修复项，不写入
  --help, -h  显示本帮助

默认只读体检，不修改任何文件。退出码 0 = 无失败项，1 = 有失败项。
`;

function detectAgy() {
  const res = spawnSync('agy', ['--version'], { encoding: 'utf8', timeout: 10000, windowsHide: true });
  if (res.error) return { ok: false, detail: res.error.code === 'ENOENT' ? 'PATH 上找不到 agy' : res.error.message };
  if (res.status !== 0) return { ok: false, detail: `agy --version 退出码 ${res.status}` };
  return { ok: true, version: `${res.stdout || ''}${res.stderr || ''}`.trim().split(/\r?\n/)[0] || '未知版本' };
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

/** 2s 超时的单次 GET；永远 resolve，不抛异常。 */
function httpGetJson(url, headers, timeoutMs) {
  return new Promise((resolvePromise) => {
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      resolvePromise(value);
    };
    let req;
    try {
      req = http.get(url, { headers }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => {
          let json = null;
          try {
            json = JSON.parse(body);
          } catch {
            json = null;
          }
          done({ status: res.statusCode, body, json });
        });
        res.on('error', (err) => done({ status: res.statusCode, error: (err && err.code) || 'response-error' }));
      });
    } catch (err) {
      done({ error: (err && err.code) || 'request-error' });
      return;
    }
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      done({ error: 'ETIMEDOUT' });
    });
    req.on('error', (err) => done({ error: (err && err.code) || 'request-error' }));
  });
}

/** UI 产物合法性：存在、> 5 KB、且除收尾标签外没有未转义的 </script。 */
function validateUiHtml(file) {
  if (!existsSync(file)) return { ok: false, reason: '文件缺失' };
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    return { ok: false, reason: `无法读取：${err.message}` };
  }
  const size = Buffer.byteLength(text, 'utf8');
  if (size < 5 * 1024) return { ok: false, reason: `体积仅 ${formatBytes(size)}（应 > 5 KB，可能是被截断的产物）`, size };
  const closers = (text.match(/<\/script/gi) || []).length;
  if (closers !== 1) {
    return { ok: false, reason: `出现 ${closers} 处 </script（应恰好 1 处，其余需转义）`, size };
  }
  return { ok: true, size };
}

function readMountEntry(pluginsFile) {
  if (!existsSync(pluginsFile)) return null;
  const read = readJsonSafe(pluginsFile);
  if (!read.ok) return { ok: false, reason: read.error.message };
  const data = read.value;
  const entries = Array.isArray(data) ? data : data && Array.isArray(data.entries) ? data.entries : [];
  const key = pathKey(toPosix(REPO_ROOT));
  const hit = entries.find((entry) => entry && typeof entry.path === 'string' && pathKey(entry.path) === key);
  return hit ? { ok: true, path: toPosix(hit.path), entry: hit } : { ok: false, reason: 'not-mounted' };
}

function checkEnv(checks) {
  const major = nodeMajor();
  const agy = detectAgy();
  if (major < NODE_MIN_MAJOR) {
    checks.push({
      id: 'env',
      label: 'Env',
      status: 'fail',
      detail: `Node.js ${process.versions.node} < ${NODE_MIN_MAJOR}`,
      hint: `升级 Node.js 到 ${NODE_MIN_MAJOR} 或更高版本`,
    });
    return;
  }
  if (!agy.ok) {
    checks.push({
      id: 'env',
      label: 'Env',
      status: 'warn',
      detail: `Node.js ${process.versions.node} · agy 不可用（${agy.detail}）`,
      hint: '安装 Antigravity 并确保 agy 在 PATH 上；DSH 侧仍可用，但 AGY 侧插件无法运行',
    });
    return;
  }
  checks.push({ id: 'env', label: 'Env', status: 'ok', detail: `Node.js ${process.versions.node} · agy ${agy.version}` });
}

function checkDshProfile(checks, ctx) {
  const home = dshHome();
  const { profiles, exists } = listProfiles(home);
  if (!exists) {
    checks.push({
      id: 'dsh-profile',
      label: 'DSH Profile',
      status: 'fail',
      detail: `未找到 DSH profile 目录：${toPosix(join(home, 'profiles'))}`,
      hint: '确认 DeepSeek Harness 已安装并至少启动过一次',
    });
    return;
  }

  const registered = [];
  const parseProblems = [];
  for (const profile of profiles) {
    if (!profile.hasPackage) continue;
    const read = readJsonSafe(profile.packageFile);
    if (!read.ok) {
      parseProblems.push(`${profile.name}: package.json 解析失败`);
      continue;
    }
    const pkg = read.value;
    const hasDep = Boolean(pkg && pkg.dependencies && Object.prototype.hasOwnProperty.call(pkg.dependencies, DEP_NAME));
    const profileCfg = pkg && pkg.dsh && pkg.dsh.profile ? pkg.dsh.profile : {};
    const inBundles = Array.isArray(profileCfg.bundles) && profileCfg.bundles.includes(DEP_NAME);
    const inAppend = Array.isArray(profileCfg.bundles_append) && profileCfg.bundles_append.includes(DEP_NAME);
    if (!hasDep && !inBundles && !inAppend) continue;

    const linkPath = join(profile.dir, 'node_modules', ...DEP_NAME.split('/'));
    const linkStat = lstatOrNull(linkPath);
    const resolvedPath = realpathOrNull(linkPath);
    const expected = realpathOrNull(PLUGIN_SOURCE);
    const linkOk = Boolean(resolvedPath && expected && pathKey(resolvedPath) === pathKey(expected));

    const issues = [];
    if (!hasDep) issues.push('缺少 dependencies 注册');
    if (!inBundles && !inAppend) issues.push('未加入 dsh.profile.bundles/bundles_append');
    if (!linkStat) issues.push('缺少 node_modules 链接');
    else if (!isDirLink(linkPath, linkStat)) issues.push('链接位置是真实目录（可能被包管理器实体化）');
    else if (!linkOk) issues.push(`链接指向旧路径：${toPosix(resolvedPath || '（无法解析）')}`);
    registered.push({ profile, issues, linkOk });
  }

  ctx.registered = registered;

  if (!registered.length) {
    const candidates = profiles.filter((p) => p.hasPackage).map((p) => p.name).join(', ') || '（无）';
    checks.push({
      id: 'dsh-profile',
      label: 'DSH Profile',
      status: 'fail',
      detail: `未在任何 profile 注册（候选：${candidates}）`,
      hint: `node scripts/install.mjs --profile=<名称>   # 例如 --profile=desktop`,
    });
    return;
  }

  const broken = registered.filter((item) => item.issues.length > 0);
  if (broken.length) {
    const detail = broken.map((item) => `${item.profile.name}: ${item.issues.join('、')}`).join('; ');
    checks.push({
      id: 'dsh-profile',
      label: 'DSH Profile',
      status: 'fail',
      detail,
      hint: `node scripts/install.mjs --profile=${broken[0].profile.name}   # 幂等修复注册与链接`,
    });
  } else {
    const names = registered.map((item) => item.profile.name).join(', ');
    checks.push({
      id: 'dsh-profile',
      label: 'DSH Profile',
      status: 'ok',
      detail: `${names} 已注册 · 链接 → ${toPosix(PLUGIN_SOURCE)}`,
    });
  }
}

async function checkBridge(checks, ctx) {
  const discoveryFile = process.env.DSH_AGY_BRIDGE_FILE
    ? resolve(process.env.DSH_AGY_BRIDGE_FILE)
    : join(dshHome(), 'dsh-agy-bridge.json');
  if (!existsSync(discoveryFile)) {
    checks.push({
      id: 'bridge',
      label: 'Bridge',
      status: 'warn',
      detail: `未找到状态文件：${toPosix(discoveryFile)}`,
      hint: 'DSH 侧插件启动后会生成；若刚安装完成，重启 DSH 后再跑本体检',
    });
    return;
  }
  const read = readJsonSafe(discoveryFile);
  if (!read.ok) {
    checks.push({
      id: 'bridge',
      label: 'Bridge',
      status: 'fail',
      detail: `状态文件不是合法 JSON：${toPosix(discoveryFile)}`,
      hint: '删除该文件后重启 DSH（插件会重新生成）',
    });
    return;
  }
  const info = read.value || {};
  const host = info.host || '127.0.0.1';
  const port = Number(info.port);
  if (!Number.isInteger(port) || port <= 0) {
    checks.push({
      id: 'bridge',
      label: 'Bridge',
      status: 'fail',
      detail: `状态文件缺少合法 port（收到 ${JSON.stringify(info.port)}）`,
      hint: '删除该文件后重启 DSH（插件会重新生成）',
    });
    return;
  }

  const result = await httpGetJson(
    `http://${host}:${port}/bridge/stats`,
    { 'x-bridge-secret': String(info.secret || '') },
    2000,
  );

  if (result.status === 200 && result.json && result.json.ok) {
    ctx.online = true;
    ctx.stats = result.json;
    checks.push({
      id: 'bridge',
      label: 'Bridge',
      status: 'ok',
      detail: `握手在线 · 127.0.0.1:${port} · ${result.json.summary || 'stats ok'}`,
    });
    return;
  }
  if (result.status === 401) {
    checks.push({
      id: 'bridge',
      label: 'Bridge',
      status: 'fail',
      detail: `secret 不匹配（127.0.0.1:${port}）`,
      hint: 'DSH 可能已重启并换发 secret；确认 doctor 与 DSH 读的是同一份状态文件后重试',
    });
    return;
  }
  if (result.error) {
    const alive = pidAlive(Number(info.pid));
    const reachable = ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH'];
    if (reachable.includes(result.error)) {
      checks.push({
        id: 'bridge',
        label: 'Bridge',
        status: 'warn',
        detail: `端口 ${port} 无响应（${result.error}）· ${alive ? 'DSH 进程在，但插件未监听' : 'DSH 未启动（状态文件为残留）'}`,
        hint: alive ? '重启 DSH，让插件重新加载并监听端口' : '启动 DeepSeek Harness 后重试',
      });
      return;
    }
    checks.push({
      id: 'bridge',
      label: 'Bridge',
      status: 'warn',
      detail: `探测失败：${result.error}`,
      hint: '检查本机回环网络与防火墙设置',
    });
    return;
  }
  checks.push({
    id: 'bridge',
    label: 'Bridge',
    status: 'warn',
    detail: `握手返回 HTTP ${result.status}`,
    hint: '查看 DSH 日志中插件启动段',
  });
}

function checkAgyPlugin(checks, ctx) {
  const pluginsRoot = join(agyHome(), 'config', 'plugins');
  const installed = [];
  for (const name of [AGY_PLUGIN_PRIMARY, AGY_PLUGIN_LEGACY]) {
    const dir = join(pluginsRoot, name);
    if (existsSync(dir)) installed.push({ name, dir, legacy: name === AGY_PLUGIN_LEGACY });
  }
  ctx.installed = installed;

  const repoUi = validateUiHtml(join(AGY_PLUGIN_SOURCE, 'ui', 'cli-sessions.html'));

  if (installed.length) {
    const problems = [];
    for (const item of installed) {
      const required = ['plugin.json', 'hooks.json', 'mcp_config.json', 'bin/dsh-bridge-mcp.mjs', 'ui/cli-sessions.html'];
      const missing = required.filter((rel) => !existsSync(join(item.dir, rel)));
      if (missing.length) {
        problems.push(`${item.name}: 缺 ${missing.join(', ')}`);
        continue;
      }
      const ui = validateUiHtml(join(item.dir, 'ui', 'cli-sessions.html'));
      if (!ui.ok) problems.push(`${item.name}/ui: ${ui.reason}`);
    }
    if (problems.length) {
      checks.push({
        id: 'agy-plugin',
        label: 'AGY Plugin',
        status: 'fail',
        detail: problems.join('; '),
        hint: 'node scripts/sync-installed-agy-plugin.mjs --install   # 重新同步副本',
      });
    } else {
      const uiSize = validateUiHtml(join(installed[0].dir, 'ui', 'cli-sessions.html')).size;
      checks.push({
        id: 'agy-plugin',
        label: 'AGY Plugin',
        status: 'ok',
        detail: `${installed.map((item) => (item.legacy ? `${item.name}（旧名）` : item.name)).join(', ')} · UI ${formatBytes(uiSize)} · 文件齐全`,
      });
    }
    const legacyOnly = installed.every((item) => item.legacy);
    if (legacyOnly) {
      checks.push({
        id: 'agy-plugin-legacy',
        label: 'AGY Plugin',
        status: 'warn',
        detail: `插件目录仍用旧名 ${AGY_PLUGIN_LEGACY}`,
        hint: `把 ${toPosix(join(pluginsRoot, AGY_PLUGIN_LEGACY))} 改名为 ${AGY_PLUGIN_PRIMARY}，或在 AGY 插件页重装，再重载 AGY`,
      });
    }
  } else {
    const mount = readMountEntry(join(agyHome(), 'config', 'plugins.json'));
    if (mount && mount.ok) {
      checks.push({
        id: 'agy-plugin',
        label: 'AGY Plugin',
        status: repoUi.ok ? 'ok' : 'fail',
        detail: repoUi.ok
          ? `以 mount 方式挂载：${mount.path} · 仓库 UI ${formatBytes(repoUi.size)}`
          : `mount 已挂载 ${mount.path}，但仓库 UI 产物异常：${repoUi.reason}`,
        hint: repoUi.ok ? '' : 'npm run build:ui',
      });
    } else {
      checks.push({
        id: 'agy-plugin',
        label: 'AGY Plugin',
        status: 'fail',
        detail: 'AGY 插件既未 copy 安装也未 mount 挂载',
        hint: 'node scripts/install.mjs   # 一键安装（默认 copy 模式）',
      });
    }
  }

  // 阴影备份目录：Antigravity 会扫描 plugins 下所有含 plugin.json 的子目录。
  if (existsSync(pluginsRoot)) {
    let shadows = [];
    try {
      shadows = readdirSync(pluginsRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && /^(?:dsh-agy-bridge|dsh-bridge)\./.test(entry.name))
        .map((entry) => entry.name);
    } catch {
      shadows = [];
    }
    if (shadows.length) {
      checks.push({
        id: 'agy-shadows',
        label: 'AGY Plugin',
        status: 'warn',
        detail: `检测到阴影备份目录：${shadows.join(', ')}`,
        hint: `Antigravity 会扫描这些目录并可能加载旧 UI/Hook；请把它们移出 ${toPosix(pluginsRoot)}`,
      });
    }
  }
}

/**
 * [IDE Companion] 可选的 Antigravity IDE 伴生扩展体检（只读，绝不阻断主桥）。
 *
 * 探测三件事：
 *   1. `~/.gemini/antigravity-ide`（IDE）与 `~/.gemini/antigravity`（桌面）数据目录是否存在；
 *   2. 平级仓库 `../dsh-agy-bridge-ide` 是否存在；
 *   3. 该目录下是否已有可安装的 `.vsix` 产物。
 *
 * 只写 ok / warn：没装 Antigravity IDE 是纯 CLI 用户的正常形态，因此不产生 fail，
 * 也不影响 doctor 的退出码（退出码只由 fail 决定）。
 */
function checkIdeCompanion(checks) {
  const geminiRoot = join(homedir(), '.gemini');
  const ideHome = join(geminiRoot, 'antigravity-ide');
  const desktopHome = join(geminiRoot, 'antigravity');
  const companionRoot = resolve(REPO_ROOT, '..', 'dsh-agy-bridge-ide');

  const idePresent = existsSync(ideHome);
  const desktopPresent = existsSync(desktopHome);

  let companionPresent = false;
  let vsixFiles = [];
  if (existsSync(companionRoot)) {
    companionPresent = true;
    try {
      vsixFiles = readdirSync(companionRoot).filter((name) => String(name).toLowerCase().endsWith('.vsix'));
    } catch {
      vsixFiles = [];
    }
  }

  const hosts = [idePresent ? 'IDE' : '', desktopPresent ? '桌面' : ''].filter(Boolean).join(' / ');
  if (!hosts) {
    checks.push({
      id: 'ide-companion',
      label: 'IDE Companion',
      status: 'ok',
      detail: '未检测到 Antigravity IDE / 桌面数据目录（纯 CLI 形态，可选项未启用）',
    });
    return;
  }

  const notes = [`检测到 Antigravity ${hosts} 数据目录`];
  const hints = [];
  if (!companionPresent) {
    notes.push(`平级目录 dsh-agy-bridge-ide 不存在（${toPosix(companionRoot)}）`);
    hints.push('如需 IDE 内嵌会话面板：把 dsh-agy-bridge-ide 放到本仓库平级目录');
  } else if (!vsixFiles.length) {
    notes.push('平级目录存在，但还没有 .vsix 产物');
    hints.push('在 dsh-agy-bridge-ide 里打包扩展（vsce package）后再安装');
  } else {
    notes.push(`伴生扩展产物就绪：${vsixFiles.slice(0, 3).join(', ')}`);
  }

  const ready = companionPresent && vsixFiles.length > 0;
  checks.push({
    id: 'ide-companion',
    label: 'IDE Companion',
    status: ready ? 'ok' : 'warn',
    detail: notes.join('；'),
    ...(ready ? {} : { hint: hints.join('  ·  ') }),
  });
}

function checkFreshness(checks, ctx) {
  const pluginFiles = collectFiles(PLUGIN_SOURCE, {
    predicate: (rel) => rel === 'index.js' || (rel.startsWith('lib/') && rel.endsWith('.mjs')),
  }).map((rel) => join(PLUGIN_SOURCE, rel));
  const codeNewest = newestMtimeMs(pluginFiles);

  const uiSourceFiles = collectFiles(join(AGY_PLUGIN_SOURCE, 'ui', 'src')).map((rel) =>
    join(AGY_PLUGIN_SOURCE, 'ui', 'src', rel),
  );
  const uiSourceNewest = newestMtimeMs(uiSourceFiles);
  const uiHtml = join(AGY_PLUGIN_SOURCE, 'ui', 'cli-sessions.html');
  let uiHtmlMtime = 0;
  try {
    uiHtmlMtime = statSync(uiHtml).mtimeMs;
  } catch {
    uiHtmlMtime = 0;
  }

  const notes = [];
  const hints = [];

  if (uiHtmlMtime > 0 && uiSourceNewest > uiHtmlMtime + 500) {
    notes.push('UI 源码比产物新');
    hints.push('npm run build:ui');
  }

  if (ctx.online && ctx.stats && ctx.stats.codeStale === true) {
    notes.push('运行中的插件代码比源码旧');
    hints.push((ctx.stats.freshness && ctx.stats.freshness.hint) || '重启 DSH 以加载新代码');
  }

  for (const item of ctx.installed || []) {
    const repoFiles = collectFiles(AGY_PLUGIN_SOURCE);
    let stale = 0;
    for (const rel of repoFiles) {
      try {
        if (statSync(join(AGY_PLUGIN_SOURCE, rel)).mtimeMs > statSync(join(item.dir, rel)).mtimeMs + 500) stale += 1;
      } catch {
        /* 副本缺文件由上一项检查负责 */
      }
    }
    if (stale > 0) {
      notes.push(`AGY 副本落后仓库（${stale} 个文件较旧）`);
      hints.push('node scripts/sync-installed-agy-plugin.mjs');
    }
  }

  if (notes.length) {
    checks.push({
      id: 'freshness',
      label: 'Freshness',
      status: 'warn',
      detail: notes.join('；'),
      hint: [...new Set(hints)].join('  ·  '),
    });
    return;
  }
  checks.push({
    id: 'freshness',
    label: 'Freshness',
    status: 'ok',
    detail: `源码 / UI 产物 / 已安装副本 / 运行态一致（源码最新 ${new Date(codeNewest || Date.now()).toISOString()}）`,
  });
}

function checkCapabilityHandshake(checks, ctx) {
  const caps = probeCapabilities({ dshHome: dshHome(), agyHome: agyHome() });
  if (ctx && typeof ctx === 'object') ctx.handshake = caps;
  const endpoints = caps.endpoints;
  const endpointDetail = `dsh=${endpoints.dsh ? 'on' : 'off'} agy=${endpoints.agy ? 'on' : 'off'} codex=${endpoints.codex ? 'on' : 'off'}`;
  checks.push({
    id: 'handshake',
    label: 'handshake',
    status: caps.tier === 'none' ? 'warn' : 'ok',
    detail: `tier ${caps.tier} · isolation ${caps.isolationLevel} · recommended ${caps.recommendedProfile} · ${endpointDetail}`,
    ...(caps.tier === 'none' ? { hint: caps.nextUpgradeHint } : {}),
  });
}

function findInstalledAgyCopy(agyHomeDir) {
  const pluginsRoot = join(agyHomeDir, 'config', 'plugins');
  for (const name of [AGY_PLUGIN_PRIMARY, AGY_PLUGIN_LEGACY]) {
    const dir = join(pluginsRoot, name);
    const st = lstatOrNull(dir);
    if (st && st.isDirectory() && !st.isSymbolicLink()) return { dir, pluginsRoot, name };
  }
  return null;
}

function agyCopyDrift(repoRoot, installedDir) {
  const sourceRoot = join(repoRoot, 'agy-plugin');
  if (!existsSync(sourceRoot)) return null;
  const files = collectFiles(sourceRoot);
  let missing = 0;
  let changed = 0;
  for (const rel of files) {
    const src = join(sourceRoot, rel);
    const dest = join(installedDir, rel);
    if (!existsSync(dest)) {
      missing += 1;
      continue;
    }
    try {
      if (!readFileSync(src).equals(readFileSync(dest))) changed += 1;
    } catch {
      missing += 1;
    }
  }
  return { total: files.length, missing, changed, drifted: missing > 0 || changed > 0 };
}

function runAgyPluginSync(repoRoot, agyHomeDir) {
  const script = join(repoRoot, 'scripts', 'sync-installed-agy-plugin.mjs');
  if (!existsSync(script)) {
    return { ok: false, detail: `未找到 scripts/sync-installed-agy-plugin.mjs：${toPosix(script)}` };
  }
  const res = spawnSync(process.execPath, [script, '--install'], {
    cwd: repoRoot,
    env: { ...process.env, DSH_BRIDGE_AGY_HOME: agyHomeDir },
    encoding: 'utf8',
    timeout: 60000,
    windowsHide: true,
  });
  if (res.error) return { ok: false, detail: res.error.message };
  if (res.status !== 0) {
    const tail = `${res.stderr || ''}${res.stdout || ''}`
      .trim()
      .split(/\r?\n/)
      .slice(-3)
      .join(' | ');
    return { ok: false, detail: `同步脚本退出码 ${res.status}${tail ? `：${tail}` : ''}` };
  }
  return { ok: true, detail: '已调用 sync-installed-agy-plugin.mjs --install' };
}

/**
 * 安全自愈（仅在 doctor --fix 时调用）：
 *   1. 清理记录的 pid 已不存活的陈旧 discovery 文件；
 *   2. AGY 插件副本缺失必需文件或与仓库漂移时，调用 sync-installed-agy-plugin.mjs 覆盖同步；
 *   3. dryRun 时只记录 planned 项，不写入任何文件。
 */
export function applySafeFixes({
  checks,
  dryRun = false,
  dshHomeDir = dshHome(),
  agyHomeDir = agyHome(),
  repoRoot = REPO_ROOT,
} = {}) {
  const fixes = [];
  const discoveryFile = process.env.DSH_AGY_BRIDGE_FILE
    ? resolve(process.env.DSH_AGY_BRIDGE_FILE)
    : join(dshHomeDir, 'dsh-agy-bridge.json');

  if (existsSync(discoveryFile)) {
    const read = readJsonSafe(discoveryFile);
    if (read.ok) {
      const info = read.value || {};
      const pid = Number(info.pid);
      if (Number.isInteger(pid) && pid > 0 && !pidAlive(pid)) {
        const fix = {
          id: 'stale-discovery',
          type: 'stale-discovery',
          action: 'delete',
          target: toPosix(discoveryFile),
          status: dryRun ? 'planned' : 'applied',
          detail: `discovery 记录的 pid ${pid} 已不存活，${dryRun ? '拟删除' : '已删除'}陈旧状态文件`,
        };
        if (!dryRun) {
          try {
            rmSync(discoveryFile, { force: true });
          } catch (err) {
            fix.status = 'failed';
            fix.detail = `删除陈旧 discovery 失败：${err.message}`;
          }
        }
        fixes.push(fix);
      }
    }
  }

  const installed = findInstalledAgyCopy(agyHomeDir);
  const pluginsRoot = join(agyHomeDir, 'config', 'plugins');
  const anyCopyPath = [AGY_PLUGIN_PRIMARY, AGY_PLUGIN_LEGACY]
    .map((name) => join(pluginsRoot, name))
    .some((path) => existsSync(path));

  if (installed) {
    const drift = agyCopyDrift(repoRoot, installed.dir);
    if (drift && drift.drifted) {
      const fix = {
        id: 'agy-plugin-sync',
        type: 'agy-plugin-sync',
        action: 'sync',
        target: toPosix(installed.dir),
        status: dryRun ? 'planned' : 'applied',
        detail: `AGY 插件副本与仓库不一致（缺失 ${drift.missing} / 漂移 ${drift.changed}），${
          dryRun ? '拟调用 sync-installed-agy-plugin.mjs --install 覆盖同步' : '覆盖同步 AGY 插件副本'
        }`,
        command: 'node scripts/sync-installed-agy-plugin.mjs --install',
      };
      if (!dryRun) {
        const synced = runAgyPluginSync(repoRoot, agyHomeDir);
        if (!synced.ok) {
          fix.status = 'failed';
          fix.detail = synced.detail;
        } else {
          fix.detail = `${fix.detail}；${synced.detail}`;
        }
      }
      fixes.push(fix);
    }
  } else if (
    existsSync(agyHomeDir) &&
    !anyCopyPath &&
    !readMountEntry(join(agyHomeDir, 'config', 'plugins.json'))
  ) {
    const target = join(pluginsRoot, AGY_PLUGIN_PRIMARY);
    const fix = {
      id: 'agy-plugin-install',
      type: 'agy-plugin-install',
      action: 'install',
      target: toPosix(target),
      status: dryRun ? 'planned' : 'applied',
      detail: `未检测到 AGY 插件副本，${
        dryRun ? '拟调用 sync-installed-agy-plugin.mjs --install 安装' : '安装 AGY 插件副本'
      }`,
      command: 'node scripts/sync-installed-agy-plugin.mjs --install',
    };
    if (!dryRun) {
      const synced = runAgyPluginSync(repoRoot, agyHomeDir);
      if (!synced.ok) {
        fix.status = 'failed';
        fix.detail = synced.detail;
      } else {
        fix.detail = `${fix.detail}；${synced.detail}`;
      }
    }
    fixes.push(fix);
  }

  // checks 保留在签名里，便于未来按检查结果决定是否自愈；当前修复只依据文件系统事实。
  void checks;
  return fixes;
}

function summarize(checks) {
  const summary = { ok: 0, warn: 0, fail: 0 };
  for (const check of checks) summary[check.status] = (summary[check.status] || 0) + 1;
  return summary;
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(HELP);
    return 0;
  }
  const knownFlags = new Set(['--json', '--fix', '--dry-run']);
  const unknown = argv.filter((arg) => !knownFlags.has(arg));
  if (unknown.length) {
    for (const arg of unknown) console.error(`✗ 未知参数：${arg}`);
    process.stderr.write('\n');
    process.stderr.write(HELP);
    return 2;
  }
  const jsonOut = argv.includes('--json');
  const fixMode = argv.includes('--fix');
  const dryRun = argv.includes('--dry-run');

  const checks = [];
  const ctx = {};
  checkEnv(checks);
  checkDshProfile(checks, ctx);
  await checkBridge(checks, ctx);
  checkAgyPlugin(checks, ctx);
  checkIdeCompanion(checks);
  checkFreshness(checks, ctx);
  checkCapabilityHandshake(checks, ctx);

  const summary = summarize(checks);
  const report = {
    generatedAt: new Date().toISOString(),
    repo: toPosix(REPO_ROOT),
    dshHome: toPosix(dshHome()),
    agyHome: toPosix(agyHome()),
    checks,
    summary,
  };
  if (fixMode) {
    report.fixes = applySafeFixes({
      checks,
      dryRun,
      dshHomeDir: dshHome(),
      agyHomeDir: agyHome(),
      repoRoot: REPO_ROOT,
    });
  }

  if (jsonOut) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    const icon = (status) => (status === 'ok' ? '✓' : status === 'warn' ? '⚠' : '✗');
    console.log(`[doctor] DSH ⇄ AGY bridge 自检`);
    console.log(`  仓库: ${report.repo}`);
    console.log(`  DSH : ${report.dshHome}`);
    console.log(`  AGY : ${report.agyHome}`);
    console.log('');
    for (const check of checks) {
      console.log(`  ${icon(check.status)} [${check.label}] ${check.detail}`);
      if (check.hint && check.status !== 'ok') console.log(`      → ${check.hint}`);
    }
    console.log(`\n汇总: ${summary.ok} 通过 / ${summary.warn} 警告 / ${summary.fail} 失败`);
    if (summary.fail > 0) console.log('  → 请先修失败项；警告项不阻断使用。');
    if (fixMode) {
      if (!report.fixes.length) {
        console.log('\n[fix] 未发现可安全自愈项。');
      } else {
        console.log(`\n[fix] ${dryRun ? '拟定修复项（未写入）' : '安全自愈结果'}：`);
        for (const fix of report.fixes) {
          const action =
            fix.status === 'planned' ? '计划' : fix.status === 'applied' ? '已修复' : fix.status === 'failed' ? '失败' : fix.status;
          console.log(`  ${action} [${fix.id}] ${fix.detail}`);
        }
      }
    }
  }
  return summary.fail > 0 ? 1 : 0;
}

process.exitCode = await main();
