import esbuild from 'esbuild';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, '..');
const entryJs = resolve(rootDir, 'agy-plugin', 'ui', 'src', 'main.mjs');
const entryCss = resolve(rootDir, 'agy-plugin', 'ui', 'src', 'styles.css');
const outHtml = resolve(rootDir, 'agy-plugin', 'ui', 'cli-sessions.html');

const jsResult = await esbuild.build({
  entryPoints: [entryJs],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: ['es2022'],
  minify: true,
  write: false,
});

const rawJs = jsResult.outputFiles[0].text;
// 双端仓（无对端 CLI）的 UI 产物严禁夹带对端工具调用前缀。
const forbiddenToolPrefix = ['co', 'dex'].join('') + '_';
if (rawJs.includes(forbiddenToolPrefix)) {
  throw new Error(`UI bundle must not contain ${forbiddenToolPrefix} tool calls`);
}
// Prevent closing </script> inside bundled strings from breaking HTML parsing
const safeJs = rawJs.replace(/<\/script/gi, '<\\/script');
const css = readFileSync(entryCss, 'utf8');

const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="dsh-app" content="cli-sessions" />
  <title>CLI 会话 (DSH)</title>
  <style>${css}</style>
</head>
<body>
  <div id="app"></div>
  <script type="module">${safeJs}</script>
</body>
</html>
`;

mkdirSync(dirname(outHtml), { recursive: true });
writeFileSync(outHtml, html, 'utf8');
console.log(`Built ${outHtml} (${Buffer.byteLength(html, 'utf8')} bytes)`);
