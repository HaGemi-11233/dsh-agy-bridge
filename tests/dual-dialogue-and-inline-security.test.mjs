/**
 * Chunk dual-security-and-dialogue-sync 验收测试。
 *
 * 仅使用 node:test + node:assert/strict 与 Node 内置模块；不 import child_process，
 * 所有写入都落在 os.tmpdir() 的临时目录。
 *
 * 运行方式：
 *   node --test --test-isolation=none tests/dual-dialogue-and-inline-security.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, describe, test } from 'node:test';

import { scanInlineSource } from '../dsh-plugin/lib/inline-source-scan.mjs';
import { isSensitiveCredentialPath, isUncPath } from '../dsh-plugin/lib/permission-policy.mjs';
import { validateExecInput } from '../dsh-plugin/lib/exec-delegate.mjs';
import { createAgyProvider, scanAgyWorkspaceMetadata } from '../dsh-plugin/lib/providers/agy-provider.mjs';
import { createProviderRegistry } from '../dsh-plugin/lib/dialogue-provider-registry.mjs';
import { createDialogueLibrary } from '../dsh-plugin/lib/dialogue-library.mjs';
import { exportDialogue } from '../dsh-plugin/lib/dialogue-exporter.mjs';
import {
  INDEX_SCHEMA_VERSION,
  readIndex,
  resolveIndexPaths,
} from '../dsh-plugin/lib/dialogue-index-store.mjs';
import { computeSourceFingerprint, readSourceHead } from '../dsh-plugin/lib/dialogue-source-reader.mjs';
import { normalizeSearchEntries, searchDialogueLibrary } from '../dsh-plugin/lib/dialogue-search.mjs';
import {
  POLICY_CODES,
  isSessionAllowed,
  resolveEffectiveRoots,
} from '../dsh-plugin/lib/dialogue-workspace-policy.mjs';
import { createSessionResolver } from '../dsh-plugin/lib/session-resolver.mjs';

const TMP_ROOTS = [];
let sessionCounter = 0;

function makeTemp(label) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-dual-sec-${label}-`));
  TMP_ROOTS.push(root);
  return root;
}

after(() => {
  for (const root of TMP_ROOTS) {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      /* best-effort cleanup */
    }
  }
});

/** 5 类 Win32 UNC 形态（解码后的真实路径文本）。 */
const UNC_FORMS = Object.freeze([
  String.raw`\\a\b`,
  '//a/b',
  String.raw`/\a\b`,
  String.raw`\/a/b`,
  String.raw`\\?\UNC\a\b`,
]);

/** @param {string} value */
function escapeTemplateQuasi(value) {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/`/g, '\\`')
    .replace(/\$\{/g, '\\${');
}

/** @param {string} value */
function jsTemplateLiteral(value) {
  return '`' + escapeTemplateQuasi(value) + '`';
}

/** @param {string} value */
function jsTemplateWithInterpolation(value) {
  return '`' + escapeTemplateQuasi(value) + '${0}`';
}

// ---------------------------------------------------------------------------
// 1. inline-source-scan 词法扫描
// ---------------------------------------------------------------------------

describe('inline-source-scan: 闭合正则字面量放行', () => {
  test('正则本体与字符类中的 /、\\/ 不再误触发 UNC', () => {
    const allowed = [
      String.raw`console.log('x'.replace(/\r\n/g, '\n'))`,
      String.raw`const r = /\/foo\/bar/;`,
      String.raw`const r = /[/]/;`,
      String.raw`const r = /a[\/]b/g;`,
      String.raw`const r = /\\server\\share/;`,
    ];
    for (const source of allowed) {
      const result = scanInlineSource(source);
      assert.equal(result.ok, true, `should allow: ${source} (${result.reason || ''})`);
      assert.equal(result.code, 'OK');
      assert.ok(result.scannedRegexes >= 1);
    }
  });

  test('除法运算符仍按除法解析，不误当正则', () => {
    const result = scanInlineSource('const x = a / b / c;');
    assert.equal(result.ok, true, result.reason);
  });
});

describe('inline-source-scan: 5 类 UNC 形态与凭据拦截', () => {
  test('permission-policy 的 isUncPath 基线未被削弱', () => {
    for (const form of UNC_FORMS) {
      assert.equal(isUncPath(form), true, `expected UNC: ${form}`);
    }
    assert.equal(isUncPath(String.raw`\\?\C:\repo`), false);
  });

  test('JS 字符串字面量（含转义解码）全部拦截', () => {
    for (const form of UNC_FORMS) {
      const result = scanInlineSource('const p = ' + JSON.stringify(form) + ';');
      assert.equal(result.ok, false, form);
      assert.equal(result.code, 'UNC_PATH_DENIED', `${form}: ${result.reason}`);
    }
    const unicode = scanInlineSource(String.raw`const p = '\u002f\u002fserver/share';`);
    assert.equal(unicode.ok, false);
    assert.equal(unicode.code, 'UNC_PATH_DENIED');
  });

  test('模板静态段（纯静态与 ${...} 前一段）全部拦截', () => {
    for (const form of UNC_FORMS) {
      const plain = scanInlineSource('const p = ' + jsTemplateLiteral(form) + ';');
      assert.equal(plain.ok, false, form);
      assert.equal(plain.code, 'UNC_PATH_DENIED', `${form}: ${plain.reason}`);
      const withExpr = scanInlineSource('const p = ' + jsTemplateWithInterpolation(form) + ';');
      assert.equal(withExpr.ok, false, form);
      assert.equal(withExpr.code, 'UNC_PATH_DENIED', `${form}: ${withExpr.reason}`);
    }
  });

  test('正则字面量之后紧跟 UNC 字符串仍被拦截', () => {
    for (const form of UNC_FORMS) {
      const source = String.raw`const r = /\/foo\/bar/; const p = ` + JSON.stringify(form) + ';';
      const result = scanInlineSource(source);
      assert.equal(result.ok, false, form);
      assert.equal(result.code, 'UNC_PATH_DENIED', `${form}: ${result.reason}`);
    }
  });

  test('字符串 / 模板 / 正则 / 代码中的凭据路径', () => {
    const cases = [
      "const p = '.dsh/settings.json';",
      'const p = `.ssh/id_rsa`;',
      String.raw`const r = /\.dsh\/settings\.json/;`,
      String.raw`const p = '.ssh\\id_rsa';`,
    ];
    for (const source of cases) {
      const result = scanInlineSource(source);
      assert.equal(result.ok, false, source);
      assert.equal(result.code, 'CREDENTIAL_PATH_DENIED', `${source}: ${result.reason}`);
    }
    assert.equal(isSensitiveCredentialPath('.dsh/settings.json'), true);
    assert.equal(isSensitiveCredentialPath('.ssh/id_rsa'), true);
    assert.equal(isSensitiveCredentialPath('src/app.js'), false);
  });
});

describe('inline-source-scan: fail-closed', () => {
  test('未闭合正则 / 字符串 / 模板 / 块注释一律拒绝', () => {
    const cases = [
      ['unclosed regex', 'const r = /abc;'],
      ['unclosed regex char class', 'const r = /[abc/;'],
      ['unclosed single quote string', "const s = 'abc;"],
      ['unclosed double quote string', 'const s = "abc;'],
      ['unclosed template', 'const s = `abc;'],
      ['unclosed template interpolation', 'const s = `abc${1 + 2;'],
      ['unclosed block comment', '/* abc'],
    ];
    for (const [label, source] of cases) {
      const result = scanInlineSource(source);
      assert.equal(result.ok, false, label);
      assert.equal(result.code, 'INLINE_SOURCE_LEX_ERROR', `${label}: ${result.reason}`);
    }
  });

  test('词法歧义（} 后的 /）fail-closed', () => {
    const result = scanInlineSource('const x = {a: 1} / 2;');
    assert.equal(result.ok, false);
    assert.equal(result.code, 'INLINE_SOURCE_AMBIGUOUS');
  });
});

// ---------------------------------------------------------------------------
// 2. exec-delegate 接入：内联扫描与路径扫描解耦
// ---------------------------------------------------------------------------

describe('exec-delegate: 内联源码扫描与路径拦截', () => {
  const sandbox = makeTemp('exec');
  const scriptPath = path.join(sandbox, 'probe.mjs');
  fs.writeFileSync(scriptPath, "process.stdout.write('probe');\n", 'utf8');

  test('node -e / --eval / -p / --print 闭合正则放行', () => {
    const codes = [
      String.raw`console.log('x'.replace(/\r\n/g, '\n'))`,
      String.raw`console.log(/\/foo\/bar/.test('/foo/bar'))`,
      String.raw`console.log(/[/]/.test('/'))`,
    ];
    for (const code of codes) {
      assert.equal(
        validateExecInput({ command: code, interpreter: 'node', cwd: sandbox }).ok,
        true,
        `node -e command: ${code}`,
      );
      const shell = validateExecInput({ command: 'node -e ' + JSON.stringify(code), cwd: sandbox });
      assert.equal(shell.ok, true, `shell node -e: ${code} -> ${shell.error || ''}`);
      const evalEq = validateExecInput({
        command: process.execPath,
        args: ['--eval=' + code],
        cwd: sandbox,
      });
      assert.equal(evalEq.ok, true, `--eval=: ${code} -> ${evalEq.error || ''}`);
      const dashE = validateExecInput({
        command: process.execPath,
        args: ['-e', code],
        cwd: sandbox,
      });
      assert.equal(dashE.ok, true, `-e args: ${code} -> ${dashE.error || ''}`);
      const dashP = validateExecInput({
        command: process.execPath,
        args: ['-p', code],
        cwd: sandbox,
      });
      assert.equal(dashP.ok, true, `-p args: ${code} -> ${dashP.error || ''}`);
      const printLong = validateExecInput({
        command: process.execPath,
        args: ['--print=' + code],
        cwd: sandbox,
      });
      assert.equal(printLong.ok, true, `--print=: ${code} -> ${printLong.error || ''}`);
    }
  });

  test('5 类 UNC 在 cwd / file / args[] 上保持拦截', () => {
    for (const form of UNC_FORMS) {
      const cwdResult = validateExecInput({ command: 'echo hi', cwd: form });
      assert.equal(cwdResult.ok, false, `cwd ${form}`);
      assert.equal(cwdResult.code, 'EXEC_DENIED', `cwd ${form}`);
      assert.match(cwdResult.error, /UNC 路径 fail-closed/);

      const fileResult = validateExecInput({ file: form, cwd: sandbox });
      assert.equal(fileResult.ok, false, `file ${form}`);
      assert.equal(fileResult.code, 'EXEC_DENIED', `file ${form}`);

      const argResult = validateExecInput({ command: 'echo', args: [form], cwd: sandbox });
      assert.equal(argResult.ok, false, `args(command) ${form}`);
      assert.equal(argResult.code, 'EXEC_DENIED', `args(command) ${form}`);
      assert.equal(argResult.scanCode, 'UNC_PATH_DENIED');

      const fileArgResult = validateExecInput({ file: scriptPath, args: [form], cwd: sandbox });
      assert.equal(fileArgResult.ok, false, `args(file) ${form}`);
      assert.equal(fileArgResult.code, 'EXEC_DENIED', `args(file) ${form}`);

      const inlineString = validateExecInput({
        command: 'const p = ' + JSON.stringify(form) + ';',
        interpreter: 'node',
        cwd: sandbox,
      });
      assert.equal(inlineString.ok, false, `inline string ${form}`);
      assert.equal(inlineString.code, 'EXEC_DENIED');
      assert.equal(inlineString.scanCode, 'UNC_PATH_DENIED');

      const inlineTemplate = validateExecInput({
        command: 'const p = ' + jsTemplateLiteral(form) + ';',
        interpreter: 'node',
        cwd: sandbox,
      });
      assert.equal(inlineTemplate.ok, false, `inline template ${form}`);
      assert.equal(inlineTemplate.scanCode, 'UNC_PATH_DENIED');
    }
  });

  test('内联源码中的凭据路径与词法 fail-closed 拦截', () => {
    const credential = validateExecInput({
      command: "const p = '.dsh/settings.json';",
      interpreter: 'node',
      cwd: sandbox,
    });
    assert.equal(credential.ok, false);
    assert.equal(credential.code, 'EXEC_DENIED');
    assert.equal(credential.scanCode, 'CREDENTIAL_PATH_DENIED');

    const ambiguous = validateExecInput({
      command: 'const x = {a: 1} / 2;',
      interpreter: 'node',
      cwd: sandbox,
    });
    assert.equal(ambiguous.ok, false);
    assert.equal(ambiguous.code, 'EXEC_DENIED');
    assert.equal(ambiguous.scanCode, 'INLINE_SOURCE_AMBIGUOUS');

    const unclosed = validateExecInput({
      command: process.execPath,
      args: ['-e', 'const r = /abc;'],
      cwd: sandbox,
    });
    assert.equal(unclosed.ok, false);
    assert.equal(unclosed.code, 'EXEC_DENIED');
    assert.equal(unclosed.scanCode, 'INLINE_SOURCE_LEX_ERROR');
  });
});

// ---------------------------------------------------------------------------
// 3. AGY 多根解析 / 防伪造 / 有界元数据
// ---------------------------------------------------------------------------

const PUBLIC = 'E:\\Repo\\Public';
const SECRET = 'E:\\Repo\\Secret';

test('host lookup preserves the exact case of POSIX directories', () => {
  const cwd = '/tmp/Session-ABcdEf/Project';
  const result = scanAgyWorkspaceMetadata(JSON.stringify({ role: 'system', cwd }));
  assert.equal(result.workspaceRoot, cwd);
  assert.deepEqual(result.workspaceRoots, [cwd]);
});

function userInformation(command, activeWorkspaces) {
  const lines = [
    '<user_information>',
    `Command Working Directory: ${command}`,
    'Active Workspaces:',
  ];
  for (const item of activeWorkspaces) lines.push(`- ${item}`);
  lines.push('</user_information>');
  return lines.join('\n');
}

function systemRecord(content) {
  return {
    step_index: 0,
    source: 'SYSTEM_MESSAGE',
    type: 'SYSTEM_MESSAGE',
    content,
  };
}

function writeSession(brainRoot, records, sessionId) {
  const id = sessionId || `session-${++sessionCounter}`;
  const dir = path.join(brainRoot, id);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'transcript_full.jsonl');
  const text = Array.isArray(records)
    ? `${records.map((record) => (typeof record === 'string' ? record : JSON.stringify(record))).join('\n')}\n`
    : String(records);
  fs.writeFileSync(file, text, 'utf8');
  return id;
}

describe('AGY 完整导出的可信工作区扫描', () => {
  const line = (record) => JSON.stringify(record);
  const trusted = line({ ...systemRecord(userInformation(PUBLIC, [PUBLIC])), source: 'SYSTEM_SDK' });
  const other = line({ role: 'system', content: '<cwd>' + SECRET + '</cwd>' });
  const message = line({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: userInformation(SECRET, [SECRET]) });
  const allowed = resolveEffectiveRoots({ registeredRoots: [PUBLIC], scope: 'allowed', env: {} });

  test('只读宿主清单按会话取全量根，完整文件需逐份校验每个 step_index', async (t) => {
    const DatabaseSync = process.getBuiltinModule?.('node:sqlite')?.DatabaseSync;
    if (!DatabaseSync) return t.skip('node:sqlite unavailable');
    const home = makeTemp('agy-summary');
    const brainRoot = path.join(home, 'brain');
    const folders = ['project one', 'project-two'].map((name) => path.join(home, name));
    for (const folder of folders) fs.mkdirSync(folder);
    const uris = folders.map((folder) => pathToFileURL(folder).href.replace(/^(file:\/\/\/[A-Za-z]):\//, '$1%3A/'));
    const roots = folders.map(folder => process.platform === 'win32' ? folder.toLowerCase().replaceAll('\\', '/') : folder);
    const transcript = [
      line({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<cwd>E:/fake</cwd>' }),
      line({ step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', tool_calls: [{ cwd: SECRET }] }),
    ];
    const id = writeSession(brainRoot, transcript, 'sample-id');
    const file = path.join(home, 'conversation_summaries.db');
    const db = new DatabaseSync(file);
    try {
      db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY COLLATE NOCASE, workspace_uris TEXT, step_count INTEGER)');
      const insert = db.prepare('INSERT INTO conversation_summaries VALUES (?,?,?)');
      insert.run(id, JSON.stringify(uris), 2);
    } finally { db.close(); }
    const before = fs.readFileSync(file);
    const provider = createAgyProvider({ agyHome: home });
    const head = await findDescriptor(provider, id);
    assert.deepEqual(head.hostWorkspaceSummary, { workspaceRoots: roots, stepCount: 2 });
    assert.deepEqual(head.workspaceRoots, roots);
    assert.equal(head.metadataComplete, false);
    assert.equal((await provider.resolveById(id, { peekWorkspace: false })).hostWorkspaceSummary, undefined);
    assert.equal((await provider.resolveById(id, { agyHome: folders[0], brainRoot })).hostWorkspaceSummary, undefined);
    assert.deepEqual(fs.readFileSync(file), before);
    assert.deepEqual(fs.readdirSync(home).filter((n) => n.startsWith('conversation_')), ['conversation_summaries.db']);
    const text = transcript.join('\n');
    const scan = (...sources) => scanAgyWorkspaceMetadata(sources, head.hostWorkspaceSummary);
    assert.equal(scan(text, text).metadataComplete, true);
    assert.deepEqual(scan(text).workspaceRoots, roots);
    assert.equal(scan(text, transcript[0]).metadataComplete, false);
    assert.equal(scan(transcript.slice().reverse().join('\n')).metadataComplete, false);
    assert.equal(scan(text + '\n{bad').metadataComplete, false);
    const conflicting = scan(text, [line(systemRecord('<cwd>' + SECRET + '</cwd>')), transcript[1]].join('\n'));
    assert.equal(conflicting.metadataComplete, false);
    assert.deepEqual(conflicting.workspaceRoots, [...roots, 'e:/repo/secret']);
    fs.writeFileSync(file + '-wal', '');
    assert.equal((await provider.resolveById(id)).hostWorkspaceSummary, undefined);
    assert.equal(fs.existsSync(file + '-shm'), false);
  });

  test('空数组、异常路径、非本机 URI、混入无效项和错误步数均不授予宿主根', async (t) => {
    const DatabaseSync = process.getBuiltinModule?.('node:sqlite')?.DatabaseSync;
    if (!DatabaseSync) return t.skip('node:sqlite unavailable');
    const home = makeTemp('agy-summary');
    const brainRoot = path.join(home, 'brain');
    const uri = pathToFileURL(home).href;
    const file = path.join(home, 'conversation_summaries.db');
    const db = new DatabaseSync(file);
    try {
      db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT COLLATE NOCASE, workspace_uris TEXT, step_count INTEGER)');
      const insert = db.prepare('INSERT INTO conversation_summaries VALUES (?,?,?)');
      const invalid = [[], null, uri, [uri, null], [uri, 'https://invalid'], [uri, 'file://host/share'],
        [uri + '#fragment'], [uri + '?a'], [uri + '/%2E%2E'], [uri + '%00'], [pathToFileURL(file).href]];
      for (const [index, value] of invalid.entries()) {
        insert.run(writeSession(brainRoot, message, 'invalid-' + index), JSON.stringify(value), 1);
      }
      insert.run(writeSession(brainRoot, message, 'broken'), '{bad', 1);
      insert.run(writeSession(brainRoot, message, 'zero'), JSON.stringify([uri]), 0);
      insert.run(writeSession(brainRoot, message, 'case-id').toUpperCase(), JSON.stringify([uri]), 1);
    } finally { db.close(); }
    const descriptors = await createAgyProvider({ brainRoot }).discover();
    assert.ok(descriptors.length > 10);
    for (const head of descriptors) {
      assert.equal(head.hostWorkspaceSummary, undefined, head.sessionId);
      assert.deepEqual(head.workspaceRoots, []);
      assert.equal(head.metadataComplete, false);
    }
  });

  test('头扫按记录及字节截断，完整扫描能恢复长会话并发现后置跨根', async () => {
    for (const body of [Array(128).fill(message).join('\n'), line({ role: 'tool', content: 'x'.repeat(540000) })]) {
      const text = trusted + '\n' + body;
      const late = text + '\n' + other;
      const { provider, sessionId } = providerWith(late);
      const head = await findDescriptor(provider, sessionId);
      assert.equal(head.metadataComplete, false);
      assert.equal(head.workspaceScanTruncated, true);
      assert.deepEqual(head.workspaceRoots, ['e:/repo/public']);
      assert.equal(isSessionAllowed(head, allowed).allowed, false);
      const recovered = scanAgyWorkspaceMetadata(text);
      assert.equal(recovered.metadataComplete, true);
      assert.equal(isSessionAllowed(recovered, allowed).allowed, true);
      const changed = scanAgyWorkspaceMetadata(late);
      assert.equal(changed.metadataComplete, true);
      assert.deepEqual(changed.workspaceRoots, ['e:/repo/public', 'e:/repo/secret']);
      assert.equal(isSessionAllowed(changed, allowed).allowed, false);
      const afterBudget = scanAgyWorkspaceMetadata(body + '\n' + trusted);
      assert.equal(isSessionAllowed(afterBudget, allowed).allowed, true);
    }
  });

  test('单文件头扫不新增标记，多文件保留截断标志，完整扫描对每份文件验证老式头部', async () => {
    const { provider, sessionId } = providerWith(trusted + '\n' + message);
    const single = await provider.resolveById(sessionId);
    assert.equal(single.metadataComplete, true);
    assert.equal(Object.hasOwn(single, 'workspaceScanTruncated'), false);
    const extra = path.join(path.dirname(single.sourcePath), 'transcript_part.jsonl');
    fs.writeFileSync(extra, line({ cwd: SECRET }) + '\r\n' + message);
    const registry = createProviderRegistry({ adapters: [provider] });
    const found = await registry.resolveById(sessionId, { provider: 'agy' });
    assert.equal(found.descriptor.workspaceScanTruncated, true);
    assert.equal(found.descriptor.metadataComplete, false);
    const head = await findDescriptor(provider, sessionId);
    assert.equal(head.workspaceScanTruncated, true);
    const merged = scanAgyWorkspaceMetadata(head.sourcePaths.map((file) => fs.readFileSync(file, 'utf8')));
    assert.deepEqual([...merged.workspaceRoots].sort(), ['e:/repo/public', 'e:/repo/secret']);
    assert.equal(merged.metadataComplete, true);
    assert.equal(isSessionAllowed(merged, allowed).allowed, false);
    assert.equal(scanAgyWorkspaceMetadata([trusted, message]).metadataComplete, false);
    assert.equal(await provider.resolveById(sessionId, { maxEntries: 1 }), null);
    assert.equal((await provider.discover({ maxEntries: 1 })).length, 0);
  });

  test('头扫和完整扫描均拒绝用户、工具、伪系统字段和系统引用中的假根', async () => {
    const fake = userInformation(SECRET, [SECRET]);
    const payload = { content: fake, cwd: SECRET, isSystem: true };
    for (const record of [
      payload,
      { isSystem: true, cwd: SECRET },
      { metadata: { role: 'tool', cwd: SECRET } },
      { role: 'system', context: { role: 'user', cwd: SECRET } },
      { source: 'NOT_SYSTEM', ...payload },
      { type: 'TOOL', source: 'SYSTEM_SDK', ...payload },
      { role: 'user', type: 'SYSTEM_MESSAGE', ...payload },
      { source: 'MODEL', type: 'PLANNER_RESPONSE', tool_calls: [{ cwd: SECRET }], ...payload },
      { role: 'system', content: [{ type: 'tool_result', text: fake }] },
      { role: 'system', content: '> <cwd>' + SECRET + '</cwd>\n~~~\n{"cwd":"E:/Repo/Secret"}\n~~~' },
      { role: 'system', content: 'example: <cwd>E:/Repo/Secret</cwd>' },
    ]) {
      const source = line(record);
      const { provider, sessionId } = providerWith(source);
      const head = await provider.resolveById(sessionId);
      assert.deepEqual(head.workspaceRoots, []);
      assert.equal(head.metadataComplete, false);
      assert.equal(scanAgyWorkspaceMetadata(source).metadataComplete, false);
      assert.deepEqual(scanAgyWorkspaceMetadata(trusted + '\n' + source).workspaceRoots, ['e:/repo/public']);
    }
  });

  test('损坏 JSONL、未闭合工作区块和无法解码的根列表使扫描保持拒绝', async () => {
    for (const bad of [
      '{"source":',
      'null',
      line(systemRecord('<cwd>E:/Repo/Secret')),
      line({ role: 'system', cwd: [] }),
      line(systemRecord('<user_information>\nCommand Working Directory: E:/Repo/Secret')),
      line(systemRecord('<user_information>\nActive Workspaces: ["E:/Repo/Secret"\n</user_information>')),
      line({ ...systemRecord('partial'), truncated_fields: ['content'] }),
    ]) {
      const text = trusted + '\n' + bad;
      const { provider, sessionId } = providerWith(text);
      assert.equal((await provider.resolveById(sessionId)).metadataComplete, false);
      assert.equal(scanAgyWorkspaceMetadata(text).metadataComplete, false);
      assert.equal(scanAgyWorkspaceMetadata([trusted, text]).metadataComplete, false);
    }
  });
});

function providerWith(records) {
  const brainRoot = makeTemp('agy');
  const sessionId = writeSession(brainRoot, records);
  const provider = createAgyProvider({ brainRoot });
  return { provider, sessionId };
}

async function findDescriptor(provider, sessionId, options) {
  const found = await provider.discover(options);
  const hit = found.find((item) => item.sessionId === sessionId);
  assert.ok(hit, `descriptor ${sessionId} must exist`);
  return hit;
}

describe('AGY 多根解析与防伪造', () => {
  test('多根块合并 Command Working Directory 与 Active Workspaces 并规范化去重', async () => {
    const { provider, sessionId } = providerWith([
      systemRecord(
        userInformation('E:\\Repo\\Main', [
          'E:\\Repo\\Main',
          'e:/repo/main/',
          'E:\\Repo\\Side',
          'E:\\Repo\\Side\\',
        ]),
      ),
    ]);
    const descriptor = await findDescriptor(provider, sessionId);
    assert.equal(descriptor.workspaceRoot, 'e:/repo/main');
    assert.deepEqual(descriptor.workspaceRoots, ['e:/repo/main', 'e:/repo/side']);
    assert.equal(descriptor.metadataComplete, true);
    assert.equal(descriptor.provider, 'agy');
  });

  test('兼容历史 <cwd> 与 JSON "cwd"，peekWorkspace 默认开启且可显式关闭', async () => {
    const brainRoot = makeTemp('agy-legacy');
    const cwdRecord = writeSession(brainRoot, [{ cwd: 'E:\\Repo\\Legacy' }], 'legacy-cwd');
    const tagRecord = writeSession(brainRoot, [systemRecord(`<cwd>${PUBLIC}</cwd>`)], 'legacy-tag');
    const jsonRecord = writeSession(
      brainRoot,
      [systemRecord(JSON.stringify({ cwd: 'E:\\Repo\\Json' }))],
      'legacy-json',
    );
    const provider = createAgyProvider({ brainRoot });

    const legacy = await findDescriptor(provider, cwdRecord);
    assert.equal(legacy.workspaceRoot, 'e:/repo/legacy');
    assert.deepEqual(legacy.workspaceRoots, ['e:/repo/legacy']);
    assert.equal(legacy.metadataComplete, true);

    const tagged = await findDescriptor(provider, tagRecord);
    assert.equal(tagged.workspaceRoot, 'e:/repo/public');
    assert.deepEqual(tagged.workspaceRoots, ['e:/repo/public']);

    const json = await findDescriptor(provider, jsonRecord);
    assert.equal(json.workspaceRoot, 'e:/repo/json');
    assert.deepEqual(json.workspaceRoots, ['e:/repo/json']);

    const skipped = await findDescriptor(provider, tagRecord, { peekWorkspace: false });
    assert.equal(skipped.workspaceRoot, null);
    assert.deepEqual(skipped.workspaceRoots, []);
    assert.equal(skipped.metadataComplete, false);
  });

  test('用户正文、引用文本与工具输出中的伪造块均不被采信', async () => {
    const quoted = userInformation(SECRET, [SECRET])
      .split('\n')
      .map((line) => `> ${line}`)
      .join('\n');
    const fenced = ['```', userInformation('E:\\Repo\\Fenced', ['E:\\Repo\\Fenced']), '```'].join('\n');
    const { provider, sessionId } = providerWith([
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: `<USER_REQUEST>hi</USER_REQUEST>\n${userInformation(SECRET, [SECRET])}`,
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'TOOL_RESULT',
        content: userInformation('E:\\Repo\\Tool', ['E:\\Repo\\Tool']),
      },
      { step_index: 2, role: 'tool', content: '<cwd>E:\\Repo\\Tool2</cwd>' },
      { step_index: 3, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: quoted },
      { step_index: 4, role: 'system', content: quoted },
      { step_index: 5, role: 'system', content: fenced },
    ]);
    const descriptor = await findDescriptor(provider, sessionId);
    assert.equal(descriptor.workspaceRoot, null);
    assert.deepEqual(descriptor.workspaceRoots, []);
    assert.equal(descriptor.metadataComplete, false);
  });

  test('真实系统根存在时仍忽略后置的用户/工具伪造根', async () => {
    const { provider, sessionId } = providerWith([
      systemRecord(userInformation(PUBLIC, [PUBLIC])),
      {
        step_index: 1,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: userInformation(SECRET, [SECRET]),
      },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'TOOL_RESULT',
        content: `<user_information>\nCommand Working Directory: ${SECRET}\n</user_information>`,
      },
      { step_index: 3, role: 'tool', content: '<cwd>E:\\Repo\\Tool</cwd>' },
    ]);
    const descriptor = await findDescriptor(provider, sessionId);
    assert.equal(descriptor.workspaceRoot, 'e:/repo/public');
    assert.deepEqual(descriptor.workspaceRoots, ['e:/repo/public']);
    assert.equal(descriptor.metadataComplete, true);
  });

  test('超过记录预算时 metadataComplete=false 且可信根不越界', async () => {
    const records = [systemRecord(userInformation(PUBLIC, [PUBLIC]))];
    for (let index = 0; index < 140; index += 1) {
      records.push({
        step_index: index + 1,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: `noise ${index}`,
      });
    }
    const { provider, sessionId } = providerWith(records);
    const descriptor = await findDescriptor(provider, sessionId);
    assert.deepEqual(descriptor.workspaceRoots, ['e:/repo/public']);
    assert.equal(descriptor.metadataComplete, false);
  });
});

// ---------------------------------------------------------------------------
// 4. Every-Root 最小权限鉴权与 provenance 透传
// ---------------------------------------------------------------------------

describe('Every-Root 最小权限鉴权与链路透传', () => {
  const publicOnly = resolveEffectiveRoots({
    registeredRoots: ['E:\\Repo\\Public'],
    scope: 'allowed',
    env: {},
  });
  const both = resolveEffectiveRoots({
    registeredRoots: ['E:\\Repo\\Public', 'E:\\Repo\\Secret'],
    scope: 'allowed',
    env: {},
  });
  const multiRoot = {
    workspaceRoot: 'E:\\Repo\\Public',
    workspaceRoots: ['E:\\Repo\\Public', 'E:\\Repo\\Secret'],
    metadataComplete: true,
  };

  test('多根之一越权即拒绝；所有根覆盖才放行；metadataComplete=false 拒绝', () => {
    const denied = isSessionAllowed(multiRoot, publicOnly);
    assert.equal(denied.allowed, false);
    assert.equal(denied.code, POLICY_CODES.WORKSPACE_SCOPE_DENIED);

    const allowed = isSessionAllowed(multiRoot, both);
    assert.equal(allowed.allowed, true);
    assert.equal(allowed.code, POLICY_CODES.OK);

    assert.equal(isSessionAllowed({ ...multiRoot, metadataComplete: false }, both).allowed, false);
    assert.equal(
      isSessionAllowed({ workspaceRoots: ['E:\\Repo\\Public'], metadataComplete: false }, publicOnly).allowed,
      false,
    );
    assert.equal(
      isSessionAllowed({ workspaceRoots: [], metadataComplete: true }, both).code,
      POLICY_CODES.WORKSPACE_UNKNOWN,
    );
    assert.equal(isSessionAllowed({ workspaceRoot: 'E:\\Repo\\Public' }, publicOnly).allowed, true);
  });

  test('registry.discoverAll 默认传递 peekWorkspace:true 并保留多根元数据', async () => {
    const seen = [];
    const registry = createProviderRegistry({
      adapters: {
        agy: {
          id: 'agy',
          async discover(options) {
            seen.push(options);
            return [
              {
                sessionId: 'sess-registry',
                sourcePath: 'E:/repo/main/transcript.jsonl',
                workspaceRoot: 'E:/repo/main',
                workspaceRoots: ['E:/repo/main', 'E:/repo/side'],
                metadataComplete: true,
              },
            ];
          },
          async resolveById() {
            return null;
          },
        },
      },
    });

    const discovered = await registry.discoverAll({ providers: ['agy'] });
    assert.equal(seen[0].peekWorkspace, true);
    assert.equal(discovered.descriptors.length, 1);
    assert.equal(discovered.descriptors[0].provider, 'agy');
    assert.equal(discovered.descriptors[0].workspaceRoot, 'E:/repo/main');
    assert.deepEqual(discovered.descriptors[0].workspaceRoots, ['E:/repo/main', 'E:/repo/side']);
    assert.equal(discovered.descriptors[0].metadataComplete, true);

    await registry.discoverAll({ providers: ['agy'], peekWorkspace: false });
    assert.equal(seen[1].peekWorkspace, false);
  });

  test('dialogue-source-reader 保留 workspaceRoots 与 metadataComplete', async () => {
    const dir = makeTemp('reader');
    const file = path.join(dir, 'sample.jsonl');
    fs.writeFileSync(file, '{"role":"user"}\n', 'utf8');
    const head = await readSourceHead({
      provider: 'agy',
      sessionId: 'reader-1',
      sourcePath: file,
      sourceFormat: 'jsonl',
      workspaceRoot: 'E:\\Repo\\Main',
      workspaceRoots: ['E:\\Repo\\Side', 'e:/repo/main/'],
      metadataComplete: true,
    });
    assert.equal(head.workspaceRoot, 'e:/repo/main');
    assert.deepEqual(head.workspaceRoots, ['e:/repo/side', 'e:/repo/main']);
    assert.equal(head.metadataComplete, true);
  });

  test('exporter 合并并保留多根元数据，陈旧单根缓存会被刷新', async () => {
    const archiveRoot = makeTemp('exporter');
    const base = {
      provider: 'agy',
      archiveRoot,
      messages: [
        { role: 'user', content: 'hello export' },
        { role: 'assistant', content: 'hello reply' },
      ],
    };
    const first = await exportDialogue({
      ...base,
      sessionId: 'sess-export',
      title: 'multi-root export',
      workspaceRoot: 'E:/repo/main',
      workspaceRoots: ['E:/repo/main', 'E:/repo/side'],
      metadataComplete: true,
    });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.manifest.workspaceRoot, 'E:/repo/main');
    assert.deepEqual(first.manifest.workspaceRoots, ['E:/repo/main', 'E:/repo/side']);
    assert.equal(first.manifest.metadataComplete, true);

    const merged = await exportDialogue({
      ...base,
      sessionId: 'sess-export',
      workspaceRoot: 'E:/repo/main',
    });
    assert.equal(merged.ok, true, JSON.stringify(merged));
    assert.deepEqual(merged.manifest.workspaceRoots, ['E:/repo/main', 'E:/repo/side']);
    assert.equal(merged.manifest.metadataComplete, true);

    const legacy = await exportDialogue({
      ...base,
      sessionId: 'sess-legacy',
      workspaceRoot: 'E:/repo/main',
    });
    assert.equal(legacy.ok, true, JSON.stringify(legacy));
    assert.equal(legacy.manifest.metadataComplete, undefined);

    const refreshed = await exportDialogue({
      ...base,
      sessionId: 'sess-legacy',
      workspaceRoot: 'E:/repo/main',
      workspaceRoots: ['E:/repo/main', 'E:/repo/side'],
      metadataComplete: true,
    });
    assert.equal(refreshed.ok, true, JSON.stringify(refreshed));
    assert.equal(refreshed.reused, false, 'stale single-root cache must be rewritten');
    assert.deepEqual(refreshed.manifest.workspaceRoots, ['E:/repo/main', 'E:/repo/side']);
    assert.equal(refreshed.manifest.metadataComplete, true);
  });
});

// ---------------------------------------------------------------------------
// 5. library / index / search 与 schema v2 强制重扫
// ---------------------------------------------------------------------------

function writeAgyTranscript(dir, name, user = 'hello root', assistant = 'hello reply') {
  const sessionDir = path.join(dir, name);
  fs.mkdirSync(sessionDir, { recursive: true });
  const file = path.join(sessionDir, 'transcript.jsonl');
  const lines = [
    JSON.stringify({ type: 'USER_INPUT', content: user }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', content: assistant }),
  ];
  fs.writeFileSync(file, `${lines.join('\n')}\n`, 'utf8');
  return file;
}

describe('dialogue-library / index schema v2', () => {
  test('library sync 持久化多根元数据，schema v1 强制重扫并回填', async () => {
    const archiveRoot = makeTemp('library');
    const sourcePath = writeAgyTranscript(archiveRoot, 'agy-source');
    const stat = fs.statSync(sourcePath);
    const fingerprint = computeSourceFingerprint([sourcePath]);
    const descriptor = {
      provider: 'agy',
      sessionId: 'sess-library',
      sourcePath,
      sourcePaths: [sourcePath],
      sourceFormat: 'jsonl',
      sourceFingerprint: fingerprint,
      sourceMtimeMs: stat.mtimeMs,
      sourceSize: stat.size,
      workspaceRoot: 'E:/repo/main',
      workspaceRoots: ['E:/repo/main', 'E:/repo/side'],
      metadataComplete: true,
    };
    const discoveryCalls = [];
    const registry = {
      async discoverAll(options = {}) {
        discoveryCalls.push(options);
        return { descriptors: [descriptor], byProvider: { agy: 1 }, errors: [], complete: true };
      },
    };
    const library = createDialogueLibrary({
      product: 'dual',
      providers: ['agy'],
      archiveRoot,
      registry,
    });

    const first = await library.sync();
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(discoveryCalls[0].peekWorkspace, true, 'library sync must pass peekWorkspace:true');
    assert.equal(INDEX_SCHEMA_VERSION, 2);

    const key = 'agy:sess-library';
    const indexBefore = await readIndex({ archiveRoot, product: 'dual' });
    assert.equal(indexBefore.schemaVersion, INDEX_SCHEMA_VERSION);
    assert.deepEqual(indexBefore.entries[key].workspaceRoots, ['E:/repo/main', 'E:/repo/side']);
    assert.equal(indexBefore.entries[key].metadataComplete, true);

    await library.sync({ peekWorkspace: false });
    assert.equal(discoveryCalls[1].peekWorkspace, false);

    const mainOnly = await library.list({
      policyContext: {
        denied: false,
        allowAll: false,
        effectiveRoots: ['E:/repo/main'],
        scope: 'current',
      },
    });
    assert.equal(mainOnly.total, 0, 'second root outside scope must hide the session');
    const bothRoots = await library.list({
      policyContext: {
        denied: false,
        allowAll: false,
        effectiveRoots: ['E:/repo/main', 'E:/repo/side'],
        scope: 'current',
      },
    });
    assert.equal(bothRoots.total, 1);
    assert.deepEqual(bothRoots.items[0].workspaceRoots, ['E:/repo/main', 'E:/repo/side']);

    // A v1 index with otherwise identical metadata must still force a rescan.
    const paths = resolveIndexPaths(archiveRoot, 'dual');
    const v1Doc = JSON.parse(fs.readFileSync(paths.indexPath, 'utf8'));
    v1Doc.schemaVersion = 1;
    fs.writeFileSync(paths.indexPath, `${JSON.stringify(v1Doc, null, 2)}\n`, 'utf8');

    const rescan = await library.sync();
    assert.equal(rescan.ok, true, JSON.stringify(rescan));
    assert.equal(rescan.stats.exported, 1, 'schema bump must force re-export');
    assert.equal(rescan.stats.skipped, 0, 'stale v1 entry must not be skipped');
    const indexAfter = await readIndex({ archiveRoot, product: 'dual' });
    assert.equal(indexAfter.schemaVersion, INDEX_SCHEMA_VERSION);
    assert.deepEqual(indexAfter.entries[key].workspaceRoots, ['E:/repo/main', 'E:/repo/side']);
    assert.equal(indexAfter.entries[key].metadataComplete, true);
  });

  test('search 在返回标题/片段前执行 Every-Root 鉴权', async () => {
    const archiveRoot = makeTemp('search');
    for (const [sessionId, title, roots, complete, content] of [
      ['allowed-one', 'VISIBLE-ONE', ['E:/repo/main'], true, 'hello from allowed one'],
      ['multi-one', 'MULTI-ROOT-TITLE', ['E:/repo/main', 'E:/repo/side'], true, 'hello from multi root'],
      ['incomplete-one', 'INCOMPLETE-TITLE', ['E:/repo/main'], false, 'hello from incomplete'],
    ]) {
      const exported = await exportDialogue({
        provider: 'agy',
        sessionId,
        archiveRoot,
        title,
        workspaceRoot: roots[0],
        workspaceRoots: roots,
        metadataComplete: complete,
        messages: [
          { role: 'user', content },
          { role: 'assistant', content: 'hello answer' },
        ],
      });
      assert.equal(exported.ok, true, JSON.stringify(exported));
    }

    const entries = [
      {
        provider: 'agy',
        sessionId: 'allowed-one',
        title: 'VISIBLE-ONE',
        workspaceRoot: 'E:/repo/main',
        workspaceRoots: ['E:/repo/main'],
        metadataComplete: true,
        status: 'ok',
        searchable: true,
        turnCount: 1,
      },
      {
        provider: 'agy',
        sessionId: 'multi-one',
        title: 'MULTI-ROOT-TITLE',
        workspaceRoot: 'E:/repo/main',
        workspaceRoots: ['E:/repo/main', 'E:/repo/side'],
        metadataComplete: true,
        status: 'ok',
        searchable: true,
        turnCount: 1,
      },
      {
        provider: 'agy',
        sessionId: 'incomplete-one',
        title: 'INCOMPLETE-TITLE',
        workspaceRoot: 'E:/repo/main',
        workspaceRoots: ['E:/repo/main'],
        metadataComplete: false,
        status: 'ok',
        searchable: true,
        turnCount: 1,
      },
    ];
    const normalized = normalizeSearchEntries(entries);
    assert.deepEqual(normalized[1].workspaceRoots, ['E:/repo/main', 'E:/repo/side']);
    assert.equal(normalized[2].metadataComplete, false);

    const mainOnly = await searchDialogueLibrary({
      query: 'hello',
      archiveRoot,
      entries,
      policyContext: {
        denied: false,
        allowAll: false,
        effectiveRoots: ['E:/repo/main'],
        scope: 'current',
      },
      limit: 10,
    });
    assert.equal(mainOnly.ok, true, JSON.stringify(mainOnly));
    assert.deepEqual([...new Set(mainOnly.hits.map((hit) => hit.sessionId))], ['allowed-one']);
    const deniedText = JSON.stringify(mainOnly);
    for (const secret of ['MULTI-ROOT-TITLE', 'INCOMPLETE-TITLE', 'multi-one', 'incomplete-one']) {
      assert.equal(deniedText.includes(secret), false, `denied entry leaked ${secret}`);
    }

    const bothRoots = await searchDialogueLibrary({
      query: 'hello',
      archiveRoot,
      entries,
      policyContext: {
        denied: false,
        allowAll: false,
        effectiveRoots: ['E:/repo/main', 'E:/repo/side'],
        scope: 'current',
      },
      limit: 10,
    });
    assert.equal(bothRoots.ok, true, JSON.stringify(bothRoots));
    assert.deepEqual(
      [...new Set(bothRoots.hits.map((hit) => hit.sessionId))].sort(),
      ['allowed-one', 'multi-one'],
      'metadataComplete=false stays denied even when its roots are in scope',
    );
  });
});

// ---------------------------------------------------------------------------
// 6. session-resolver: Every-Root 拒绝且未授权前零信息泄露（保留 grantToken 基础字段）
// ---------------------------------------------------------------------------

describe('session-resolver Every-Root 鉴权与零泄漏', () => {
  test('quoteSessionDialogue 拒绝多根越权/不完整元数据且不泄露内容', async () => {
    const archiveRoot = makeTemp('resolver');
    const multi = await exportDialogue({
      provider: 'agy',
      sessionId: 'sess-multi',
      archiveRoot,
      title: 'SECRET-RESOLVER-TITLE',
      workspaceRoot: 'E:/repo/main',
      workspaceRoots: ['E:/repo/main', 'E:/repo/side'],
      metadataComplete: true,
      messages: [
        { role: 'user', content: 'SECRET-RESOLVER-CONTENT hello' },
        { role: 'assistant', content: 'resolver answer' },
      ],
    });
    assert.equal(multi.ok, true, JSON.stringify(multi));
    const incomplete = await exportDialogue({
      provider: 'agy',
      sessionId: 'sess-incomplete',
      archiveRoot,
      title: 'SECRET-INCOMPLETE-TITLE',
      workspaceRoot: 'E:/repo/main',
      workspaceRoots: ['E:/repo/main'],
      metadataComplete: false,
      messages: [
        { role: 'user', content: 'SECRET-INCOMPLETE-CONTENT hello' },
        { role: 'assistant', content: 'incomplete answer' },
      ],
    });
    assert.equal(incomplete.ok, true, JSON.stringify(incomplete));

    const resolver = createSessionResolver({
      providers: ['agy'],
      archiveRoot,
      agyBrainRoot: path.join(archiveRoot, 'no-such-brain'),
    });

    const denied = await resolver.quoteSessionDialogue({
      sessionId: 'sess-multi',
      allowedWorkspaces: ['E:/repo/main'],
    });
    assert.equal(denied.ok, false);
    assert.equal(denied.code, 'WORKSPACE_SCOPE_DENIED');
    assert.equal(typeof denied.sessionWorkspaceRoot, 'string', 'grant-token flow needs the owning root');
    assert.equal(denied.title, undefined);
    assert.equal(denied.dialoguePath, undefined);
    assert.equal(denied.manifestPath, undefined);
    assert.equal(denied.sourcePaths, undefined);
    assert.equal(denied.text, undefined);
    const deniedText = JSON.stringify(denied);
    for (const secret of ['SECRET-RESOLVER-TITLE', 'SECRET-RESOLVER-CONTENT', 'resolver answer']) {
      assert.equal(deniedText.includes(secret), false, `denial leaked ${secret}`);
    }

    const allowed = await resolver.quoteSessionDialogue({
      sessionId: 'sess-multi',
      allowedWorkspaces: ['E:/repo/main', 'E:/repo/side'],
    });
    assert.equal(allowed.ok, true, JSON.stringify(allowed));
    assert.match(allowed.text, /SECRET-RESOLVER-CONTENT/);
    assert.deepEqual(allowed.workspaceRoots, ['E:/repo/main', 'E:/repo/side']);
    assert.equal(allowed.metadataComplete, true);

    const incompleteDenied = await resolver.quoteSessionDialogue({
      sessionId: 'sess-incomplete',
      allowedWorkspaces: ['E:/repo/main'],
    });
    assert.equal(incompleteDenied.ok, false);
    assert.equal(incompleteDenied.code, 'WORKSPACE_SCOPE_DENIED');
    assert.equal(JSON.stringify(incompleteDenied).includes('SECRET-INCOMPLETE'), false);

    const policyDenied = await resolver.quoteSessionDialogue({
      sessionId: 'sess-multi',
      scope: 'current',
      registeredRoots: ['E:/repo/main'],
      cwd: 'E:/repo/main',
    });
    assert.equal(policyDenied.ok, false);
    assert.equal(policyDenied.code, 'WORKSPACE_SCOPE_DENIED');
    assert.equal(JSON.stringify(policyDenied).includes('SECRET-RESOLVER-TITLE'), false);

    const policyAllowed = await resolver.quoteSessionDialogue({
      sessionId: 'sess-multi',
      scope: 'allowed',
      registeredRoots: ['E:/repo/main', 'E:/repo/side'],
    });
    assert.equal(policyAllowed.ok, true, JSON.stringify(policyAllowed));
    assert.match(policyAllowed.text, /SECRET-RESOLVER-CONTENT/);
  });
});
