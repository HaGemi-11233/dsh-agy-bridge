/**
 * 会话级模型锁定（pinned model）缓存。
 *
 * 设计目标：
 * - 同一个 `conversationId` 的续接回合默认沿用首轮模型，避免 `session/set_model`
 *   切换打穿 Prompt Cache。
 * - 缓存只在桥接进程内有效；跨桥接重启时由 ACP `session/resume` 返回的
 *   `session.model` + `preserveSessionModel` 兜底，不依赖磁盘持久化。
 * - 显式传入 `model` / `complexity` 时不使用 pin（由调用方覆盖）。
 *
 * 不存凭据、不写磁盘；最多保留 500 个会话，超出按插入顺序淘汰最旧项。
 */
const MAX_PINS = 500;
const pins = new Map(); // conversationId -> { model, tier, complexity }

export const PIN_CACHE_LIMIT = MAX_PINS;

function normalizeConversationId(conversationId) {
  return String(conversationId || '').trim();
}

/** 读取会话锁定的模型；没有则返回 null。 */
export function getPinnedModel(conversationId) {
  const key = normalizeConversationId(conversationId);
  if (!key) return null;
  const entry = pins.get(key);
  if (!entry) return null;
  return { ...entry };
}

/**
 * 记住某个会话的模型。只接受非空模型 id；空 conversationId 或空 model 直接忽略。
 * 重复写入会刷新 LRU 顺序。
 */
export function rememberPinnedModel(conversationId, pin = {}) {
  const key = normalizeConversationId(conversationId);
  const model = String(pin?.model || '').trim();
  if (!key || !model) return null;
  const entry = {
    model,
    tier: String(pin?.tier || 'auto'),
    complexity: String(pin?.complexity || 'medium'),
  };
  if (pins.has(key)) pins.delete(key);
  pins.set(key, entry);
  while (pins.size > MAX_PINS) {
    const oldest = pins.keys().next().value;
    pins.delete(oldest);
  }
  return { ...entry };
}

/** 忘记某个会话的 pin（例如显式切换模型失败或会话已关闭）。 */
export function forgetPinnedModel(conversationId) {
  const key = normalizeConversationId(conversationId);
  return key ? pins.delete(key) : false;
}

/** 测试/卸载辅助：清空全部 pin。 */
export function clearPinnedModels() {
  pins.clear();
}

/** 当前 pin 数量（测试/状态展示用）。 */
export function pinnedModelCount() {
  return pins.size;
}
