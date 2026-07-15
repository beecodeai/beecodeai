/**
 * File Type Utils — 附件文件类型分类
 *
 * 按扩展名将附件分为三类：
 * - md: Markdown 文档 → MarkdownRenderer 渲染
 * - code: 代码文件 → ShikiCodeBlock 语法高亮
 * - text: 纯文本 → <pre> 等宽字体显示
 *
 * 不在这些集合中的文件（PDF/Office/zip等）走 WebView 打开。
 */

export type PreviewType = 'md' | 'code' | 'text'

/** Markdown 文件扩展名 */
const MD_EXTS = new Set(['md', 'markdown'])

/** 代码文件扩展名 — 可用 Shiki 语法高亮 */
const CODE_EXTS = new Set([
  'py',
  'js',
  'ts',
  'tsx',
  'jsx',
  'mjs',
  'cjs',
  'css',
  'scss',
  'less',
  'json',
  'yaml',
  'yml',
  'toml',
  'xml',
  'html',
  'htm',
  'sql',
  'sh',
  'bash',
  'zsh',
  'fish',
  'rs',
  'go',
  'java',
  'kt',
  'kts',
  'swift',
  'c',
  'cpp',
  'h',
  'hpp',
  'rb',
  'php',
  'lua',
  'r',
  'scala',
  'clj',
  'vue',
  'svelte',
  'astro',
  'dockerfile',
  'makefile',
  'ini',
  'cfg',
  'conf',
  'env',
  'diff',
  'patch',
])

/** 纯文本文件扩展名 — 无格式，等宽字体展示 */
const TEXT_EXTS = new Set(['txt', 'log'])

/** 从文件名提取小写扩展名 */
function getExt(filename: string): string {
  return filename.split('.').pop()?.toLowerCase() ?? ''
}

/** 判断文件是否可以用 APP 组件内联渲染 */
export function isTextPreviewable(filename: string): boolean {
  const ext = getExt(filename)
  return MD_EXTS.has(ext) || CODE_EXTS.has(ext) || TEXT_EXTS.has(ext)
}

/** 获取文件的预览类型 */
export function getPreviewType(filename: string): PreviewType {
  const ext = getExt(filename)
  if (MD_EXTS.has(ext)) return 'md'
  if (CODE_EXTS.has(ext)) return 'code'
  return 'text'
}
