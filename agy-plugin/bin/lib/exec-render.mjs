/**
 * `/bridge/exec` 结构化结果 → AGY 可读文本。
 *
 * 为什么单独成模块：`dsh-bridge-mcp.mjs` 顶层会直接 `startMcpStdioServer(...)`，
 * 单测 import 它等于把 stdio 服务器拉起来挂住测试进程。把纯渲染逻辑抽到
 * 这个零副作用文件里，测试可以只 import 它。
 *
 * 口径必须与 DSH 侧 `dsh-plugin/lib/exec-delegate.mjs` 的 `EXEC_HINTS` 一致：
 * 调用方（模型）只有看到 `hint:` 才能一轮定位 PATH / 解释器 / 超时类问题。
 */

/**
 * @param {object} res `/bridge/exec` 返回体
 * @returns {string}
 */
export function renderExecResult(res = {}) {
  const head = [
    `[DSH exec] ok=${res.ok}`,
    `code=${res.code || 'UNKNOWN'}`,
    `exit=${res.exitCode ?? '—'}`,
    `interpreter=${res.interpreter || '—'}`,
    `elapsed=${res.elapsedMs ?? 0}ms`,
  ];
  // T4/T11：信号与 spawn 失败码是排障第一现场，必须透传到模型能读到的那一行。
  if (res.signal) head.push(`signal=${res.signal}`);
  if (res.spawnErrorCode) head.push(`spawnErrorCode=${res.spawnErrorCode}`);

  const flags = `${res.truncated ? ' (output truncated)' : ''}${res.timedOut ? ' (timed out)' : ''}`;
  const parts = [head.join(' ') + flags];
  if (res.error) parts.push(`error: ${res.error}`);
  if (res.hint) parts.push(`hint: ${res.hint}`);
  parts.push('--- stdout ---', res.stdout || '(empty)');
  parts.push('--- stderr ---', res.stderr || '(empty)');
  return parts.join('\n');
}
