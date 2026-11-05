/**
 * 共享 shiki highlighter singleton + 语言解析
 *
 * 从 markdown-renderer.tsx 提取，供 MarkdownRenderer 和文件工具视图共用。
 */

/**
 * 已知语言清单：只用于按扩展名/文件名推断语言（见 guessLangFromPath），不在建引擎时预编译。
 * 预编译 36 种语言语法要 340ms；改成按需加载后，多数语言首次用到只要 2–7ms。
 */
export const KNOWN_LANGS = [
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
      // 只建引擎、不预编译语言：codeToHtml 对未加载的语言会直接抛错，
      // 所以所有渲染入口都必须走 highlightCode（它按需 loadLanguage）。
      return await createHighlighter({ themes: ['github-light'], langs: [] })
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

/** 精确文件名 → 语言；只收本轮点名的文件族与系统配置。 */
const FILENAME_LANGS: Record<string, string> = {
  dockerfile: 'docker',
  containerfile: 'docker',
  makefile: 'make',
  gnumakefile: 'make',
  'nginx.conf': 'nginx',
  'httpd.conf': 'apache',
  'apache2.conf': 'apache',
  sshd_config: 'ssh-config',
  ssh_config: 'ssh-config',
  'my.cnf': 'ini',
  '.gitconfig': 'ini',
  '.gitmodules': 'ini',
  '.editorconfig': 'ini',
  '.env': 'ini',
  '.bashrc': 'bash',
  '.bash_profile': 'bash',
  '.zshrc': 'bash',
  '.zprofile': 'bash',
  '.profile': 'bash',
}

/**
 * 扩展名 → 语言；只收本轮范围。
 * 与 LANG_ALIASES 分开：这里多为需要按需 loadLanguage 的罕见语言。
 */
const EXT_LANGS: Record<string, string> = {
  containerfile: 'docker',
  bat: 'bat',
  dart: 'dart',
  pl: 'perl',
  pm: 'perl',
  tex: 'tex',
  tcl: 'tcl',
  scm: 'scheme',
  service: 'systemd',
  timer: 'systemd',
  socket: 'systemd',
  mount: 'systemd',
  target: 'systemd',
  path: 'systemd',
  slice: 'systemd',
  scope: 'systemd',
  automount: 'systemd',
  swap: 'systemd',
  device: 'systemd',
  desktop: 'desktop',
  cnf: 'ini',
  repo: 'ini',
  network: 'ini',
  netdev: 'ini',
  link: 'ini',
  inf: 'ini',
  properties: 'ini',
}

/** 文档后缀优先于前缀：Dockerfile.txt 是文档，不是 Dockerfile 变体。 */
const DOCUMENT_EXTENSIONS = new Set(['txt', 'rst', 'adoc'])

function prefixLang(lower: string): string | undefined {
  if (lower.startsWith('dockerfile.') || lower.startsWith('containerfile.')) return 'docker'
  if (lower.startsWith('makefile.')) return 'make'
  if (lower.startsWith('.env.')) return 'ini'
  return undefined
}

/**
 * 根据文件路径推断 shiki 语言。
 * 规则（按优先级）：basename + 小写 → 精确文件名 → 扩展名语言 → 文档后缀 → 文件名前缀 → text。
 * 未知/歧义扩展名回退 'text'，只影响颜色，不影响预览准入。
 */
export function guessLangFromPath(filePath: string): string {
  const base = filePath.split(/[\\/]/).pop() ?? filePath
  const lower = base.toLowerCase()

  // 修复前写入的消息把下划线规范成了连字符（sshd_config → sshd-config）；历史内容精确名匹配时还原一次。
  const exact = FILENAME_LANGS[lower] ?? FILENAME_LANGS[lower.replace(/-/g, '_')]
  if (exact) return exact

  const ext = /\.[^.]+$/.exec(lower)?.[0].slice(1) ?? ''
  if (ext) {
    const byExtension =
      EXT_LANGS[ext] ?? LANG_ALIASES[ext] ?? (KNOWN_LANGS.includes(ext) ? ext : undefined)
    if (byExtension) return byExtension
    if (DOCUMENT_EXTENSIONS.has(ext)) return 'text'
  }
  return prefixLang(lower) ?? 'text'
}

/**
 * 预览语言：优先用真实/显示文件名（Dockerfile、run.bat），识别不出再用存储名兜底
 * （手写标签「报告」指向 .py 时仍能命中）。
 */
export function guessPreviewLang(filename: string, storedFilename: string): string {
  const byFilename = guessLangFromPath(filename)
  return byFilename !== 'text' ? byFilename : guessLangFromPath(storedFilename)
}

const failedLanguages = new Set<string>()

type ShikiLanguage = Parameters<Highlighter['loadLanguage']>[0]

/**
 * 高亮统一入口：已加载直接用；罕见语言按需 loadLanguage；失败记忆化并回退 text。
 * 返回 null 表示超长不渲染高亮，由调用方回退纯文本。
 */
export async function highlightCode(code: string, lang: string): Promise<string | null> {
  if (code.length > SHIKI_MAX_INPUT_LENGTH) return null
  const highlighter = await getHighlighter()
  const target = await ensureLanguage(highlighter, resolveLang(lang))
  return highlighter.codeToHtml(code, { lang: target, theme: 'github-light' })
}

async function ensureLanguage(highlighter: Highlighter, lang: string): Promise<string> {
  if (!lang) return 'text'
  if (highlighter.getLoadedLanguages().includes(lang)) return lang
  if (failedLanguages.has(lang)) return 'text'
  try {
    await highlighter.loadLanguage(lang as ShikiLanguage)
    return lang
  } catch {
    failedLanguages.add(lang)
    return 'text'
  }
}
