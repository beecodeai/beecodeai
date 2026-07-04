/**
 * 通用校验工具 — SLUG_REGEX + validateSlug
 */

/** slug 正则：字母数字开头结尾，中间可有点/下划线/连字符，1-64 字符 */
export const SLUG_REGEX = /^[a-zA-Z0-9]([a-zA-Z0-9._-]*[a-zA-Z0-9])?$/

/**
 * slug 校验，返回错误信息或 null（通过）。
 * @param label 场景化标签，用于空值提示（如 'ID'、'Slug'）
 */
export function validateSlug(value: string, label: string = '标识符'): string | null {
  if (!value) return `请输入${label}`
  if (value === '.' || value === '..') return `标识符不能为 "." 或 ".."`
  if (value.startsWith('.')) return '标识符不能以点开头'
  if (value.endsWith('.')) return '标识符不能以点结尾'
  if (!SLUG_REGEX.test(value))
    return '标识符仅支持字母、数字、点、下划线、连字符，1-64 个字符，首尾须为字母或数字'
  return null
}
