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
import { fileURLToPath } from 'node:url';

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
import { computePluginBuildId } from '../dsh-plugin/lib/code-freshness.mjs';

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

const BRIDGE_DISCOVERY_FILES = Object.freeze(['dsh-agy-bridge.json', 'dsh-agy-client.json']);
const ISOLATED_ENV_KEYS = Object.freeze([
  'DSH_BRIDGE_HOME',
  'DSH_BRIDGE_DSH_HOME',
  'DSH_BRIDGE_AGY_HOME',
  'DSH_AGY_BRIDGE_FILE',
]);

/** 第一个标记隔离测试/沙箱根目录的环境变量名；无则返回空串。 */
function isolationEnvKey(env = process.env) {
  for (const key of ISOLATED_ENV_KEYS) {
    if (String(env && env[key] ? env[key] : '').trim() !== '') return key;
  }
  return '';
}

/** @param {string} hostname */
function isLoopbackHostname(hostname) {
  return /^(?:localhost|\[?::1\]?|127(?:\.\d{1,3}){3})$/i.test(String(hostname || '').trim());
}

/** 2s 超时的单次 POST JSON；永远 resolve，不抛异常（与 httpGetJson 同口径）。 */
function httpPostJson(url, headers, body, timeoutMs) {
  return new Promise((resolvePromise) => {
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      resolvePromise(value);
    };
    const payload = Buffer.from(JSON.stringify(body === undefined ? {} : body), 'utf8');
    let req;
    try {
      req = http.request(
        url,
        {
          method: 'POST',
          headers: {
            accept: 'application/json',
            'content-type': 'application/json',
            'content-length': String(payload.length),
            ...headers,
          },
        },
        (res) => {
          let text = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            text += chunk;
          });
          res.on('end', () => {
            let json = null;
            try {
              json = JSON.parse(text);
            } catch {
              json = null;
            }
            done({ status: res.statusCode, body: text, json });
          });
          res.on('error', (err) => done({ status: res.statusCode, error: (err && err.code) || 'response-error' }));
        },
      );
    } catch (err) {
      done({ error: (err && err.code) || 'request-error' });
      return;
    }
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      done({ error: 'ETIMEDOUT' });
    });
    req.on('error', (err) => done({ error: (err && err.code) || 'request-error' }));
    req.write(payload);
    req.end();
  });
}

/**
 * 从仓库根 package.json 动态读取产品版本（唯一事实来源，禁止在脚本里硬编码）。
 *
 * @param {string} [repoRoot]
 * @returns {{ok: boolean, version: string, error: string}}
 */
export function readProductVersion(repoRoot = REPO_ROOT) {
  const read = readJsonSafe(join(repoRoot, 'package.json'));
  if (!read.ok) {
    return { ok: false, version: '', error: read.error && read.error.message ? read.error.message : 'unreadable' };
  }
  const raw = read.value && typeof read.value === 'object' ? read.value.version : '';
  const version = typeof raw === 'string' ? raw.trim() : '';
  if (version === '') return { ok: false, version: '', error: 'missing version' };
  return { ok: true, version, error: '' };
}

/**
 * 内置 fast 薄壳健康探针（只读）。
 *
 * 检查 agy-plugin 内置 fast 薄壳入口与 vendor/agy-fast 产物是否齐全（含
 * bin/lib/external-agy-fast.mjs），并确认 mcp_config.json / hooks.json 仍指向
 * fast-mcp-entry 与 fast-session-start。
 * 缺件属于仓库被裁剪或同步不完整，返回 fail。
 *
 * @param {{agyPluginDir?: string}} [options]
 */
export function probeBuiltinFastShell(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const root =
    typeof opts.agyPluginDir === 'string' && opts.agyPluginDir.trim() !== ''
      ? resolve(opts.agyPluginDir.trim())
      : AGY_PLUGIN_SOURCE;

  const requiredFiles = [
    ['bin/fast-mcp-entry.mjs', 'fast MCP 薄壳入口'],
    ['bin/fast-session-start.mjs', 'fast SessionStart 薄壳入口'],
    ['bin/lib/external-agy-fast.mjs', '外部 agy-fast 探测模块'],
    ['bin/vendor/agy-fast/mcp-server.mjs', '内置 agy-fast MCP 服务'],
    ['bin/vendor/agy-fast/session-start.mjs', '内置 agy-fast SessionStart'],
    ['bin/vendor/agy-fast/LICENSE', '内置 agy-fast 许可文件'],
  ];
  const problems = [];
  const present = [];
  for (const [rel, label] of requiredFiles) {
    const file = join(root, rel);
    let size = 0;
    try {
      size = statSync(file).size;
      if (!statSync(file).isFile()) size = 0;
    } catch {
      size = 0;
    }
    if (size <= 0) problems.push(`缺少 ${rel}（${label}）`);
    else present.push(rel);
  }

  // mcp_config.json 必须仍把 fast server 指向 fast-mcp-entry.mjs。
  const mcpFile = join(root, 'mcp_config.json');
  try {
    const mcp = JSON.parse(readFileSync(mcpFile, 'utf8'));
    const fast = mcp && mcp.mcpServers && mcp.mcpServers.fast ? mcp.mcpServers.fast : null;
    const args = fast && Array.isArray(fast.args) ? fast.args.map(String) : [];
    const hasEntry = args.some((arg) => arg.replace(/\\/g, '/').endsWith('/bin/fast-mcp-entry.mjs'));
    if (!fast) problems.push('mcp_config.json 缺少 mcpServers.fast');
    else if (!hasEntry) problems.push('mcp_config.json 的 fast server 未指向 bin/fast-mcp-entry.mjs');
  } catch (err) {
    problems.push(`mcp_config.json 不可读：${err.message}`);
  }

  // hooks.json 的 SessionStart 必须仍指向 fast-session-start.mjs。
  const hooksFile = join(root, 'hooks.json');
  try {
    const hooks = JSON.parse(readFileSync(hooksFile, 'utf8'));
    let hasSessionStart = false;
    for (const group of Object.values(hooks || {})) {
      if (!group || typeof group !== 'object' || !Array.isArray(group.SessionStart)) continue;
      for (const entry of group.SessionStart) {
        const command = entry && typeof entry.command === 'string' ? entry.command : '';
        if (command.replace(/\\/g, '/').includes('fast-session-start.mjs')) hasSessionStart = true;
      }
    }
    if (!hasSessionStart) problems.push('hooks.json 缺少指向 fast-session-start.mjs 的 SessionStart hook');
  } catch (err) {
    problems.push(`hooks.json 不可读：${err.message}`);
  }

  const ok = problems.length === 0;
  return {
    ok,
    status: ok ? 'ok' : 'fail',
    root: toPosix(root),
    present,
    problems,
    detail: ok
      ? `内置 fast 薄壳健康：${present.length} 个文件齐全 · mcp_config/hooks 指向有效`
      : `内置 fast 薄壳异常：${problems.join('；')}`,
    hint: ok
      ? ''
      : '确认 agy-plugin/bin/vendor/agy-fast 未被裁剪；如需修复副本运行 node scripts/sync-installed-agy-plugin.mjs --install',
  };
}

/**
 * 三端契约对齐入口：内置 fast 薄壳探针（check item id: builtin-fast-probe）。
 * 与 `probeBuiltinFastShell` 同一实现，额外带稳定 checkId 供 doctor 报告使用。
 *
 * @param {{agyPluginDir?: string}} [options]
 */
export function checkBuiltinFastProbe(options = {}) {
  const outcome = probeBuiltinFastShell(options);
  return { ...outcome, checkId: 'builtin-fast-probe' };
}

/**
 * 实时生产桥探针（只读）：读取 discovery 文件，探测 /bridge/status 的
 * buildId / stale 真检，并确认 /bridge/readonly/* 路由在线。
 *
 * 离线（无 discovery 文件或端口无响应）与隔离环境跳过且不报失败；
 * 可达但 buildId 不匹配或 stale=true 属于真实陈旧，返回 fail。
 *
 * @param {{discoveryDir?: string, sourceBuildId?: string, allowIsolated?: boolean, env?: object}} [options]
 */
export async function probeProductionBridgeLive(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const isolatedBy = isolationEnvKey(env);
  const discoveryDir =
    typeof opts.discoveryDir === 'string' && opts.discoveryDir.trim() !== ''
      ? resolve(opts.discoveryDir.trim())
      : env.DSH_BRIDGE_DSH_HOME && String(env.DSH_BRIDGE_DSH_HOME).trim() !== ''
        ? resolve(String(env.DSH_BRIDGE_DSH_HOME).trim())
        : dshHome();
  const sourceBuildId =
    typeof opts.sourceBuildId === 'string' && opts.sourceBuildId.trim() !== ''
      ? opts.sourceBuildId.trim()
      : computePluginBuildId(PLUGIN_SOURCE);
  const allowIsolated = opts.allowIsolated === true;

  if (isolatedBy !== '' && !allowIsolated) {
    return {
      status: 'ok',
      skipped: true,
      detail: `跳过：隔离环境（已设置 ${isolatedBy}），生产桥实时探针不适用`,
      evidence: `discoveryDir=${toPosix(discoveryDir)}; sourceBuildId=${sourceBuildId.slice(0, 12)}…`,
    };
  }

  const present = [];
  for (const name of BRIDGE_DISCOVERY_FILES) {
    const file = join(discoveryDir, name);
    if (!existsSync(file)) continue;
    const read = readJsonSafe(file);
    if (!read.ok) {
      throw new Error(`production bridge discovery file is not valid JSON: ${toPosix(file)} (${read.error.message})`);
    }
    const record = read.value;
    if (!record || typeof record !== 'object' || Array.isArray(record)) {
      throw new Error(`production bridge discovery file must be a JSON object: ${toPosix(file)}`);
    }
    present.push({ file, name, record });
  }
  if (present.length === 0) {
    return {
      status: 'ok',
      skipped: true,
      detail: `跳过：未找到生产桥 discovery 文件（${discoveryDir}），离线或桥未运行`,
      evidence: `looked for ${BRIDGE_DISCOVERY_FILES.join(', ')}; sourceBuildId=${sourceBuildId.slice(0, 12)}…`,
    };
  }

  const verified = [];
  const unreachable = [];
  const reachableErrors = ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE'];
  for (const { file, name, record } of present) {
    const host = typeof record.host === 'string' && record.host.trim() !== '' ? record.host.trim() : '127.0.0.1';
    const port = Number(record.port);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) {
      throw new Error(`production bridge discovery file has no valid port: ${toPosix(file)}`);
    }
    const url = `http://${host}:${port}`;
    if (!isLoopbackHostname(host)) {
      throw new Error(`production bridge discovery file must point at a loopback http endpoint: ${toPosix(file)}`);
    }
    const secret =
      typeof record.secret === 'string' && record.secret.trim() !== ''
        ? record.secret.trim()
        : typeof record.readSecret === 'string' && record.readSecret.trim() !== ''
          ? record.readSecret.trim()
          : record.secrets && typeof record.secrets.read === 'string'
            ? record.secrets.read.trim()
            : '';
    if (secret === '') {
      throw new Error(`production bridge discovery file has no bridge secret: ${toPosix(file)}`);
    }

    const statusResp = await httpGetJson(`${url}/bridge/status`, { 'x-bridge-secret': secret }, 4000);
    if (statusResp.error) {
      if (reachableErrors.includes(statusResp.error)) {
        unreachable.push(`${name} (${statusResp.error})`);
        continue;
      }
      throw new Error(`live production bridge /bridge/status probe failed: ${statusResp.error}`);
    }
    if (statusResp.status !== 200) {
      throw new Error(
        `live production bridge /bridge/status must be 200, got ${statusResp.status}: ${String(statusResp.body || '').slice(0, 160)}`,
      );
    }
    const status = statusResp.json;
    if (!status || typeof status !== 'object') {
      throw new Error('live production bridge /bridge/status must return a JSON object');
    }
    if (status.ok !== true) throw new Error('live production bridge /bridge/status must report ok:true');
    if (status.buildId !== sourceBuildId) {
      throw new Error(
        `live production bridge buildId ${status.buildId} != current source buildId ${sourceBuildId}; restart DSH to load the current plugin code`,
      );
    }
    if (status.stale === true) {
      throw new Error(
        `live production bridge reports stale=true; restart DSH to load the current plugin code`,
      );
    }
    const recordBuildId = typeof record.buildId === 'string' ? record.buildId : '';
    if (recordBuildId !== '' && status.buildId !== recordBuildId) {
      throw new Error(
        `live production bridge buildId ${status.buildId} != discovery startup buildId ${recordBuildId}; restart DSH to load the current plugin code`,
      );
    }

    const readonly = await httpPostJson(
      `${url}/bridge/readonly/read-batch`,
      { 'x-bridge-secret': secret },
      {},
      5000,
    );
    if (readonly.error) {
      throw new Error(`live production bridge /bridge/readonly/read-batch probe failed: ${readonly.error}`);
    }
    if (readonly.status === 404) {
      throw new Error(
        'live production bridge /bridge/readonly/read-batch returned 404 (old bridge without readonly routes); restart/upgrade the running bridge',
      );
    }
    if (![200, 400, 403].includes(readonly.status)) {
      throw new Error(
        `live production bridge /bridge/readonly/read-batch must answer 200/400/403, got ${readonly.status}`,
      );
    }
    verified.push(`${name} readonly=${readonly.status}`);
  }

  if (verified.length === 0) {
    return {
      status: 'ok',
      skipped: true,
      detail: `跳过：discovery 文件存在但无运行中的生产桥应答（${unreachable.join('; ')}）`,
      evidence: `discoveryDir=${toPosix(discoveryDir)}; sourceBuildId=${sourceBuildId.slice(0, 12)}…; ${unreachable.join('; ')}`,
    };
  }
  return {
    status: 'ok',
    skipped: false,
    detail: `生产桥在线 · buildId=${sourceBuildId.slice(0, 12)}… · stale=false · /bridge/readonly/* 可达`,
    evidence: `${verified.join('; ')}${unreachable.length ? `; ignored unreachable: ${unreachable.join('; ')}` : ''}`,
  };
}

async function checkProductionBridgeLive(checks, ctx) {
  let outcome;
  try {
    outcome = await probeProductionBridgeLive();
  } catch (err) {
    outcome = {
      status: 'fail',
      detail: err && err.message ? err.message : String(err),
      hint: '重启 DSH 加载当前插件代码；确认 doctor 与 DSH 读取同一 discovery 文件',
    };
  }
  if (ctx && typeof ctx === 'object') ctx.productionBridgeLive = outcome;
  checks.push({
    id: 'production-bridge-live',
    label: 'Production Bridge',
    status: outcome.status || 'fail',
    detail: outcome.detail || '',
    ...(outcome.hint && outcome.status !== 'ok' ? { hint: outcome.hint } : {}),
  });
}

function checkBuiltinFastShell(checks, ctx) {
  const outcome = checkBuiltinFastProbe();
  if (ctx && typeof ctx === 'object') {
    ctx.fastShell = outcome;
    ctx.builtinFastProbe = outcome;
  }
  checks.push({
    id: 'builtin-fast-probe',
    label: 'Builtin Fast Probe',
    status: outcome.status,
    detail: outcome.detail,
    ...(outcome.hint ? { hint: outcome.hint } : {}),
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
  const endpointDetail = `dsh=${endpoints.dsh ? 'on' : 'off'} agy=${endpoints.agy ? 'on' : 'off'}`;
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
  await checkProductionBridgeLive(checks, ctx);
  checkAgyPlugin(checks, ctx);
  checkBuiltinFastShell(checks, ctx);
  checkIdeCompanion(checks);
  checkFreshness(checks, ctx);
  checkCapabilityHandshake(checks, ctx);

  const summary = summarize(checks);
  const product = readProductVersion();
  const report = {
    generatedAt: new Date().toISOString(),
    productVersion: product.version,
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
    console.log(`[doctor] DSH ⇄ AGY bridge 自检 · v${report.productVersion || 'unknown'}`);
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

const isEntryPoint = (() => {
  try {
    return process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
})();

if (isEntryPoint) {
  process.exitCode = await main();
}
