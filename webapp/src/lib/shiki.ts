/**
 * 共享 shiki highlighter singleton + 语言解析
 *
 * 从 markdown-renderer.tsx 提取，供 MarkdownRenderer 和文件工具视图共用。
 */

export const PRELOAD_LANGS = [
  'text',
  'bash',
  'sh',
  'shell',
  'python',
  'javascript',
  'typescript',
  'json',
  'html',
  'css',
  'sql',
  'markdown',
  'yaml',
  'toml',
  'rust',
  'go',
  'java',
  'c',
  'cpp',
  'diff',
]

export type Highlighter = Awaited<ReturnType<typeof import('shiki')['createHighlighter']>>

let highlighterPromise: Promise<Highlighter> | null = null

export function getHighlighter(): Promise<Highlighter> {
  if (!highlighterPromise) {
    highlighterPromise = import('shiki').then(async ({ createHighlighter }) => {
      return await createHighlighter({ themes: ['github-light'], langs: PRELOAD_LANGS })
    })
  }
  return highlighterPromise
}

const LANG_ALIASES: Record<string, string> = {
  sh: 'bash',
  shell: 'bash',
  zsh: 'bash',
  py: 'python',
  js: 'javascript',
  ts: 'typescript',
  yml: 'yaml',
  md: 'markdown',
}

export function resolveLang(lang: string): string {
  return LANG_ALIASES[lang.toLowerCase()] || lang.toLowerCase()
}

/**
 * 根据文件路径推断 shiki 语言。
 * 未知扩展名回退到 'text'。
 */
export function guessLangFromPath(filePath: string): string {
  const match = /\.([^.]+)$/.exec(filePath)
  const ext = match?.[1] || ''
  return resolveLang(ext) || 'text'
}
