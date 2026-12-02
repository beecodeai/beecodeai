/**
 * Mermaid 校验失败归类：只按错误的运行时类型判断，不扫描错误文案。
 *
 * Mermaid 的内容错误是普通 Error / YAMLException / UnknownDiagramError（语法、数值范围、
 * 引用不存在、图头 YAML 等）；运行环境或程序本身的问题会抛原生运行时错误
 * （ReferenceError/TypeError/RangeError 等，例如 DOM 缺失时的 window is not defined）。
 * 用户内容里出现的词（哪怕是 DOMPurify）不会改变归类。
 */
const RUNTIME_ERROR_NAMES = new Set([
  'ReferenceError',
  'TypeError',
  'RangeError',
  'EvalError',
  'URIError',
])

export function isMermaidRuntimeFault(error: unknown): boolean {
  return error instanceof Error && RUNTIME_ERROR_NAMES.has(error.name)
}
