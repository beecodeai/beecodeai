/**
 * env-kv-editor — 环境变量 key-value 工具。
 *
 * 空 value 由调用方在 save 时通过 filterEmpty() 过滤。
 */

// ---------------------------------------------------------------------------
// 工具函数
// ---------------------------------------------------------------------------

/**
 * 过滤空值 key：value 为空字符串的条目不保存。
 * 由调用方在 save 时使用，编辑过程中保留空值以支持先输 key 后输 value 的流程。
 */
export function filterEmpty(value: Record<string, string>): Record<string, string> {
  const result: Record<string, string> = {}
  for (const [k, v] of Object.entries(value)) {
    if (k && v !== '') result[k] = v
  }
  return result
}
