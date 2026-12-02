/**
 * Mermaid 校验失败归类：内容错误（Agent 能改）还是校验器内部故障。
 *
 * 归类只影响用户看到什么：内容错误 400 并指出图的问题；内部故障 500 并只写日志。
 * Mermaid 对语法、数值范围、引用不存在、图头 YAML 等都抛普通 Error/字符串，
 * 只有 DOM/模块加载这类运行时问题才是内部故障。
 */
export type MermaidFailureKind = 'content' | 'internal'

const INTERNAL_PATTERNS = [
  /\bwindow is not defined\b/i,
  /\bdocument is not defined\b/i,
  /\bnavigator is not defined\b/i,
  /DOMPurify/i,
  /is not a function/i,
  /Cannot read propert/i,
  /Decompression failed/i,
  /Cannot find module/i,
  /ENOENT/i,
  /out of memory|heap limit|allocation failed/i,
]

export function mermaidFailureKind(error: unknown): MermaidFailureKind {
  const message = error instanceof Error ? error.message : String(error)
  const name = error instanceof Error ? error.name : ''
  if (INTERNAL_PATTERNS.some((pattern) => pattern.test(message))) return 'internal'
  // 环境缺失通常以 ReferenceError/TypeError 出现；其余普通 Error 都是内容问题。
  if (
    (name === 'ReferenceError' || name === 'TypeError') &&
    /is not defined|is not a function/i.test(message)
  )
    return 'internal'
  return 'content'
}
