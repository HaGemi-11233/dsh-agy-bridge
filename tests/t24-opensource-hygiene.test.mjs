/**
 * T24：开源发布隐私零泄漏门禁。
 *
 * 目的：把「不要把本机用户名 / 私有工具链目录 / 专属凭据文件名提交到公开仓库」
 * 从一条口头约定焊成 `npm test` 里的一条硬断言——任何人 fork 后跑测试都会先过这道闸。
 *
 * 扫描范围：公开源码目录（dsh-plugin / agy-plugin / scripts / snippets / tests）+ 根 README。
 * 排除：node_modules、docs/archive（内部工单，本地保留不进公开树）、以及本文件自身
 * （它必须把被禁词写成字面量才能断言它们不出现）。
 */
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const SCAN_DIRS = ['dsh-plugin', 'agy-plugin', 'scripts', 'snippets', 'docs', 'tests'];
const SCAN_FILES = ['README.md', 'README.zh-CN.md'];
const TEXT_EXT_RE = /\.(mjs|cjs|js|json|md|yml|yaml|css|html|txt|sh)$/i;

/**
 * 被禁词：写成拼接形式，避免本文件自身命中（它自己也落在 tests/ 里）。
 * 注意：这里禁的是「本机路径形态的用户名」与私有目录，不是公开 GitHub 昵称
 * ——作者的公开账号名里同样含一组数字，那是有意公开的信息，不能误杀。
 */
const FORBIDDEN = [
  new RegExp('(?:[A-Za-z]:[\\\\/]|/)users[\\\\/]' + '11' + '233', 'i'),
  new RegExp('ustc' + '-oidc'),
  new RegExp('AGY' + '_Box'),
  new RegExp('DSH' + '_Box'),
];

const SELF = fileURLToPath(import.meta.url);

function walk(dir, out = []) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'archive') continue;
      walk(abs, out);
    } else if (entry.isFile() && TEXT_EXT_RE.test(entry.name)) {
      out.push(abs);
    }
  }
  return out;
}

function collectTargets() {
  const files = [];
  for (const dir of SCAN_DIRS) files.push(...walk(join(REPO, dir)));
  for (const name of SCAN_FILES) {
    const abs = join(REPO, name);
    try {
      if (statSync(abs).isFile()) files.push(abs);
    } catch {
      /* 文件不存在就不扫（README 允许暂缺，发布前由 gate 另行要求） */
    }
  }
  return files.filter((abs) => abs !== SELF);
}

function scan() {
  const hits = [];
  const targets = collectTargets();
  for (const abs of targets) {
    const rel = relative(REPO, abs).split(sep).join('/');
    let text;
    try {
      text = readFileSync(abs, 'utf8');
    } catch {
      continue;
    }
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      for (const re of FORBIDDEN) {
        if (re.test(lines[i])) {
          hits.push(`${rel}:${i + 1} 命中 ${re.source}`);
          break;
        }
      }
    }
  }
  return { hits, scanned: targets.length };
}

test('t24-1 公开源码目录 0 处隐私命中（本机用户名 / 专属凭据 / 私有工作区根）', () => {
  const { hits, scanned } = scan();
  assert.ok(scanned > 50, `扫描文件数异常偏少（${scanned}），门禁可能没真正工作`);
  assert.deepEqual(hits, [], `发现 ${hits.length} 处隐私泄漏：\n${hits.join('\n')}`);
});

test('t24-2 门禁自身有效：正样本必须被命中，且不误伤通用路径', () => {
  // 正样本：确保正则没有写成永不命中（防「门禁看起来绿、其实空转」）。
  const probe = ['C:/Users/' + '11' + '233' + '/.ssh', 'ustc' + '-oidc.bin', 'E:/AGY' + '_Box/x', 'D:/DSH' + '_Box/y'];
  for (const sample of probe) {
    assert.ok(
      FORBIDDEN.some((re) => re.test(sample)),
      `正样本未被拦截：${sample}`,
    );
  }
  // 负样本：换机器后的通用/中性路径，以及作者**有意公开**的 GitHub 昵称，必须放行。
  const safe = [
    'D:/workspace/demo',
    '/Users/alice/project',
    '~/.dsh/dsh-agy-bridge.json',
    'C:/Users/<username>/.ssh',
    'AGY_HOME',
    'HaGemi-' + '11' + '233',
    'https://github.com/HaGemi-' + '11' + '233',
  ];
  for (const sample of safe) {
    assert.ok(
      !FORBIDDEN.some((re) => re.test(sample)),
      `负样本被误伤：${sample}`,
    );
  }
});

test('t24-3 模板化占位符与双名兼容在位（升级期不回退）', () => {
  const snippet = JSON.parse(
    readFileSync(join(REPO, 'snippets', 'agy-global-permissions.snippet.json'), 'utf8'),
  );
  assert.ok(
    snippet.allow.includes('mcp(dsh-agy-bridge_dsh/*)'),
    '正式前缀 mcp(dsh-agy-bridge_dsh/*) 必须在 allow 里',
  );
  assert.ok(
    snippet.allow.includes('mcp(dsh-bridge_dsh/*)'),
    '旧前缀 mcp(dsh-bridge_dsh/*) 必须留作平滑升级',
  );
  assert.equal(snippet._home, '${AGY_HOME}', '权限模板必须用 ${AGY_HOME} 占位，不能写死 home');
  for (const rule of snippet.deny) {
    assert.ok(rule.includes('${AGY_HOME}'), `deny 路径规则必须模板化：${rule}`);
  }
});
