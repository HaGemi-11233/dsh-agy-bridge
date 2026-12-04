/**
 * 上游瞬时故障分类（纯函数、零依赖、零副作用）。
 *
 * 动机：ACP 与 CLI 两条通道都会把网关类错误折叠成自己的通用错误码
 * （`ACP_RPC_ERROR` / `CLI_FAILED`），而外层 T5 重试白名单只认
 * `EMPTY_RESULT` / `UPSTREAM_ERROR`，于是 `502/503/504` 这类「等 1.5 秒就好」
 * 的抖动永远拿不到重试；反过来，如果把 `429` 也塞进 `UPSTREAM_ERROR`，
 * 配额枯竭时重试只会加重风控、把等待时间翻倍。
 *
 * 因此这里把两类错误拆开（与 `docs/evaluation-plan.md` 的 `I-05`
 * 「上游直返 429 禁止静默重试放大限流」对齐）：
 *
 * - `RATE_LIMITED`：429 / 配额耗尽 / 余额不足 —— **永不重试**；
 * - `UPSTREAM_ERROR`：5xx 网关、连接重置、socket 挂断 —— 仅「零副作用」回合可重试。
 *
 * 其余情况返回空串，由调用方保留自己原有的驱动错误码（不篡改语义）。
 */

export const RATE_LIMITED = 'RATE_LIMITED';
export const UPSTREAM_ERROR = 'UPSTREAM_ERROR';

/** 可交给 T5 白名单重试的码。 */
export const RETRYABLE_UPSTREAM_CODES = Object.freeze([UPSTREAM_ERROR]);
/** 明确禁止重试的码。 */
export const NON_RETRYABLE_UPSTREAM_CODES = Object.freeze([RATE_LIMITED]);

/** 从错误正文里提取「状态码形态」的三位数：前面必须是行首/空白/括号/引号等分隔符。 */
const NUMBER_TOKEN_RE = /(?:^|[\s([<:="'`])((?:4|5)\d\d)(?=$|[\s)\]>.,:;"'`])/g;
/** 数字后面紧跟这些单位时不是状态码（如 `took 503ms`、`429 bytes`、`429 lines`）。 */
const UNIT_AFTER_NUMBER_RE = /^\s*(?:bytes?|chars?|lines?|items?|tokens?|rows?|steps?|ms|s|kb|mb|gb|px|%)\b/i;

/** 429 语义（限流/配额）文本。 */
const RATE_LIMIT_TEXT_RE =
  /\b(?:too\s+many\s+requests|rate[\s_-]?limit(?:ed|ing)?|resource[\s_-]?exhausted|quota[\s_-]?exceeded|exceeded\s+(?:your\s+)?(?:quota|budget|limit)|credit\s+balance\s+is\s+too\s+low|insufficient\s+quota)\b/i;

/** 瞬时网关/网络语义文本。 */
const TRANSIENT_TEXT_RE =
  /\b(?:bad\s+gateway|service\s+unavailable|gateway\s+time\s?out|upstream\s+(?:error|failure|connect\s+error|request\s+failed|timed\s?out)|overloaded|internal\s+server\s+error|econnreset|econnrefused|epipe|etimedout|und_err_socket|socket\s+hang\s+up|stream\s+interrupted|network\s+error|connection\s+(?:reset|closed|aborted|lost))\b/i;

/**
 * 确定性、与瞬时无关的错误族：命中即放弃归类，让驱动保留自己的错误码。
 * 顺序上必须最先判定 —— 否则 `permission denied (503)` 之类会被误当瞬时故障重试。
 */
const DEFINITIVE_TEXT_RE =
  /\b(?:invalid\s+model|model\s+not\s+found|unsupported\s+model|unknown\s+model|permission\s+denied|unauthorized|forbidden|not\s+logged\s+in|invalid\s+api\s?key|context\s+length|maximum\s+context|too\s+many\s+tokens)\b/i;

/** 瞬时状态码：只收 502/503/504/529，`500` 太泛（可能是确定性内部错误），交由文本规则判断。 */
const TRANSIENT_STATUS_CODES = new Set([502, 503, 504, 529]);
const RATE_LIMIT_STATUS_CODES = new Set([429]);

/**
 * 提取错误正文里出现的「状态码形态」数字。
 * @param {string} message
 * @returns {Set<number>}
 */
export function extractStatusCodes(message) {
  const text = String(message ?? '');
  const out = new Set();
  NUMBER_TOKEN_RE.lastIndex = 0;
  let match;
  while ((match = NUMBER_TOKEN_RE.exec(text)) !== null) {
    const after = text.slice(match.index + match[0].length);
    if (UNIT_AFTER_NUMBER_RE.test(after)) continue;
    out.add(Number(match[1]));
  }
  return out;
}

/**
 * 把上游错误正文归类成可判别的错误码。
 *
 * 判定顺序写死为：**确定性错误 → 限流 → 瞬时 → 不归类**。
 *
 * @param {string|Error|{message?: string}} rawError 错误正文或错误对象
 * @param {{ statusCode?: number }} [opts] 已知的 HTTP/gRPC 状态码（可选）
 * @returns {'' | 'RATE_LIMITED' | 'UPSTREAM_ERROR'} 未命中返回空串
 */
export function classifyUpstreamFailure(rawError, { statusCode } = {}) {
  const message =
    typeof rawError === 'string' ? rawError : String(rawError?.message ?? rawError ?? '');
  const explicit = Number(statusCode);
  if (message.trim() === '' && !Number.isFinite(explicit)) return '';

  if (DEFINITIVE_TEXT_RE.test(message)) return '';

  const codes = extractStatusCodes(message);
  if (Number.isFinite(explicit) && explicit > 0) codes.add(explicit);

  for (const code of codes) {
    if (RATE_LIMIT_STATUS_CODES.has(code)) return RATE_LIMITED;
  }
  if (RATE_LIMIT_TEXT_RE.test(message)) return RATE_LIMITED;

  for (const code of codes) {
    if (TRANSIENT_STATUS_CODES.has(code)) return UPSTREAM_ERROR;
  }
  if (TRANSIENT_TEXT_RE.test(message)) return UPSTREAM_ERROR;

  return '';
}

/** 该错误码是否属于「可重试的上游瞬时故障」。 */
export function isRetryableUpstreamCode(code) {
  return RETRYABLE_UPSTREAM_CODES.includes(String(code || ''));
}

/** 该错误码是否属于「明确禁止重试」的码（目前只有限流）。 */
export function isRateLimitedCode(code) {
  return NON_RETRYABLE_UPSTREAM_CODES.includes(String(code || ''));
}
