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
  'tsx',
  'json',
  'html',
  'css',
  'scss',
  'less',
  'sql',
  'markdown',
  'yaml',
  'toml',
  'xml',
  'rust',
  'go',
  'java',
  'kotlin',
  'swift',
  'ruby',
  'php',
  'c',
  'cpp',
  'lua',
  'vue',
  'svelte',
  'astro',
  'ini',
  'diff',
  'docker',
  'make',
  'clojure',
]

/**
 * Shiki 高亮的输入长度上限：超过则不做高亮，直接渲染纯文本。
 * 超长内容会生成几十 MB 的高亮 HTML 并长时间占用主线程，移动端会卡死或崩溃。
 */
export const SHIKI_MAX_INPUT_LENGTH = 100 * 1024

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
  // shell
  sh: 'bash',
  shell: 'bash',
  zsh: 'bash',
  fish: 'bash',
  // python
  py: 'python',
  // javascript
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'javascript',
  // typescript
  ts: 'typescript',
  // markup
  yml: 'yaml',
  md: 'markdown',
  htm: 'html',
  // rust
  rs: 'rust',
  // kotlin
  kt: 'kotlin',
  kts: 'kotlin',
  // ruby
  rb: 'ruby',
  // clojure
  clj: 'clojure',
  // c/cpp
  h: 'c',
  hpp: 'cpp',
  // ini family
  cfg: 'ini',
  conf: 'ini',
  env: 'ini',
  // json family（jsonl/ndjson 按行 JSON、geojson/ipynb 整体是 JSON）
  jsonl: 'json',
  ndjson: 'json',
  geojson: 'json',
  ipynb: 'json',
  // diff
  patch: 'diff',
  // docker/make
  dockerfile: 'docker',
  makefile: 'make',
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
