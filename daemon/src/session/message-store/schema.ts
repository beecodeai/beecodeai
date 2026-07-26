/**
 * message-store/schema — per-session SQLite DDL 与 raw 序列化
 *
 * 存储模型（裁掉可从文件名推断的 session_id）：
 * - seq: AUTOINCREMENT（从 1 开始）
 * - kind: 'raw' | 'normalized'
 * - content_type: content schema 标识（无命名空间）
 * - ref_seq: normalized→来源 raw seq；raw 恒 NULL
 * - content: 纯内容 JSON
 */

// ─── SQL DDL ──────────────────────────────────────────────────────────

export const MESSAGES_TABLE_DDL = /* sql */ `
CREATE TABLE IF NOT EXISTS messages (
  seq          INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at   INTEGER NOT NULL,
  runtime_type TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN ('raw','normalized')),
  content_type TEXT NOT NULL,
  ref_seq      INTEGER CHECK ((kind='raw' AND ref_seq IS NULL) OR (kind='normalized' AND ref_seq IS NOT NULL)),
  content      TEXT NOT NULL
);
`

export const MESSAGES_INDEXES_DDL = /* sql */ `
CREATE INDEX IF NOT EXISTS idx_messages_kind_seq ON messages(kind, seq);
CREATE INDEX IF NOT EXISTS idx_messages_ref_seq  ON messages(ref_seq);
`

/** 执行 WAL + synchronous 配置 */
export const WAL_PRAGMAS = /* sql */ `
PRAGMA journal_mode=WAL;
PRAGMA synchronous=NORMAL;
`

// ─── serializeRawForStore ─────────────────────────────────────────────

/**
 * 将 raw fact 序列化为可存入 SQLite content 的 JSON 字符串。
 *
 * 处理：
 * - Error: 展开 name/message/stack/cause + enumerable 属性
 * - BigInt: 带标记的 string（"__bigint__:123"）
 * - Buffer/Uint8Array: base64 编码
 * - 循环引用: 安全降级
 * - JSON.stringify 失败: 返回一条 error 标记的 raw，不抛异常
 */
export function serializeRawForStore(raw: unknown): string {
  try {
    return JSON.stringify(preprocessRaw(raw), replacer)
  } catch {
    try {
      return JSON.stringify({
        __serialization_error__: true,
        type: typeof raw,
        constructor: (raw as unknown as Record<string, unknown>)?.constructor?.name ?? 'unknown',
      })
    } catch {
      return '{"__serialization_error__":true}'
    }
  }
}

/**
 * 预处理器：在 JSON.stringify 之前将 Buffer/Uint8Array 转为标记字符串。
 * 必须在 JSON.stringify 外部处理，因为 JSON.stringify 内部 replacer
 * 收到的是 toJSON 后的 plain object，Buffer.isBuffer 会返回 false。
 */
function preprocessRaw(value: unknown, seen?: WeakSet<object>): unknown {
  if (value === null || value === undefined) return value

  const s = seen ?? new WeakSet<object>()

  if (typeof value === 'object') {
    if (s.has(value as object)) {
      return `__circular__:${(value as object).constructor?.name ?? 'Object'}`
    }
    s.add(value as object)
  }

  if (Buffer.isBuffer(value)) {
    return `__base64__:${value.toString('base64')}`
  }

  if (value instanceof Uint8Array) {
    return `__base64__:${Buffer.from(value).toString('base64')}`
  }

  if (value instanceof Error) {
    const flat: Record<string, unknown> = {
      __error__: true,
      name: value.name,
      message: value.message,
    }
    if (value.stack) flat.stack = value.stack
    if (value.cause) flat.cause = preprocessRaw(value.cause, s)
    for (const k of Object.keys(value)) {
      if (!(k in flat)) {
        flat[k] = preprocessRaw((value as unknown as Record<string, unknown>)[k], s)
      }
    }
    return flat
  }

  if (Array.isArray(value)) {
    return value.map((v) => preprocessRaw(v, s))
  }

  if (typeof value === 'object') {
    const result: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      result[k] = preprocessRaw(v, s)
    }
    return result
  }

  return value
}

function replacer(_key: string, value: unknown): unknown {
  if (value === undefined) return null
  if (typeof value === 'bigint') {
    return `__bigint__:${value.toString()}`
  }
  return value
}

/** 检测并处理循环引用：使用 WeakSet 跟踪已访问对象 */
export function serializeRawForStoreSafe(raw: unknown): string {
  const preprocessed = preprocessRaw(raw)
  try {
    return JSON.stringify(preprocessed, replacer)
  } catch {
    try {
      return JSON.stringify({
        __serialization_error__: true,
        type: typeof raw,
      })
    } catch {
      return '{"__serialization_error__":true}'
    }
  }
}

// ─── content_type validator ───────────────────────────────────────────

const VALID_CONTENT_TYPES = new Set([
  'sdk_message',
  'session_terminated',
  'thread_item',
  'durable_event',
  'part',
  'delta_chunk',
  'system_prompt',
  'user_prompt',
  'aggregated_text',
  'terminal',
  'error',
  'stderr',
  'control_fact',
  'unknown',
])

export function isValidContentType(v: string): boolean {
  return VALID_CONTENT_TYPES.has(v)
}
