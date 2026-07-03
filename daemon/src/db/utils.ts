/**
 * DB 工具函数 — JSON 数组解析等通用操作
 */

/** 安全解析 JSON 数组字符串，解析失败返回空数组 */
export function parseJsonArray(raw: string): string[] {
  try {
    return JSON.parse(raw)
  } catch {
    return []
  }
}
