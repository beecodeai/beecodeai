/**
 * Provider 管理模块 — 模型查询工具函数
 *
 * 纯函数模块，不维护内存状态。
 */

/** 模型名 [1m]/[128k] 后缀正则 */
const MODEL_SUFFIX_RE = /\[([\d.]+)([km])\]$/i

/**
 * 从模型名中剥离 [1m]/[128k] 上下文窗口后缀，返回干净的模型名。
 */
export function cleanModelName(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const match = raw.match(MODEL_SUFFIX_RE)
  if (!match) return raw
  return raw.slice(0, match.index).trim()
}
