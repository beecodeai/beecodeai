/**
 * Markdown 内容校验：发布口（评论/任务描述）与上传口（Markdown 附件）共用同一套规则。
 *
 * 规则与前端渲染契约对齐（见 webapp/src/components/markdown）：
 * - 解析用 micromark/mdast，开 GFM 表格与数学扩展（singleDollarTextMath 关闭）；
 * - 围栏是否闭合以解析出的代码节点为准，不按行扫描（行扫描会在列表缩进、
 *   HTML 注释、引用里误判）；
 * - 链接/图片协议白名单与前端 transformMarkdownUrl / isAllowedImageSrc 一致，
 *   引用式链接/图片按定义解析后的地址判断；
 * - mention 的格式直接复用服务端的 parseAttachmentRef / parseWorkfileRef；
 * - Mermaid 用前端同版官方解析器（见 markdown-mermaid.ts）。
 *
 * 只做「一定会渲染坏/丢内容」的确定性检查，不做风格检查。
 */
import { fromMarkdown, type Options } from 'mdast-util-from-markdown'
import { gfmTableFromMarkdown } from 'mdast-util-gfm-table'
import { mathFromMarkdown } from 'mdast-util-math'
import { parse, postprocess, preprocess } from 'micromark'
import { gfmTable } from 'micromark-extension-gfm-table'
import { math } from 'micromark-extension-math'
import { parseAttachmentRef } from './attachment-ref.js'
import { parseMermaid } from './markdown-mermaid.js'
import { parseWorkfileRef } from './workfile-ref.js'

export interface MarkdownIssue {
  line: number
  column: number
  message: string
}

/** 正文里出现的一处附件引用；行号取节点（引用式取使用处）。 */
export interface AttachmentRefOccurrence {
  /** 引用的附件相对路径 `<id>.<扩展名>`，不含 `mention://attachment/` 前缀。 */
  ref: string
  /** 节点在正文里的起始行（1 基）。 */
  line: number
  /** 图片节点（`![...]` / `![...][id]`）；文件链接为 false。 */
  image: boolean
}

export interface MarkdownAnalysis {
  issues: MarkdownIssue[]
  attachmentRefs: AttachmentRefOccurrence[]
}

/** 错误一次最多展示的条数；其余汇总。 */
export const MAX_ISSUES = 20

const NUMERIC_MENTION_TYPES = new Set([
  'agent',
  'user',
  'task',
  'credential',
  'repo',
  'team',
  'memory',
])

const MENTION_PREFIX = /^mention:\/\//i

/** 与 webapp/src/components/markdown/markdown-url.ts 保持一致（一致性测试会断言）。 */
function isAllowedLink(url: string): boolean {
  if (/^(?:https?|mailto|tel):/i.test(url)) return true
  return /^(?:mention|attachment):\/\//i.test(url)
}

function isAllowedImage(url: string): boolean {
  if (/^https?:/i.test(url)) return true
  return /^(?:mention|attachment):\/\//i.test(url)
}

function normalize(content: string): string {
  return content.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
}

function containsCode(node: unknown): boolean {
  if (!node || typeof node !== 'object') return false
  const current = node as { type?: string; children?: unknown[] }
  if (current.type === 'code') return true
  return (current.children ?? []).some((child) => containsCode(child))
}

/** 节点在原文里的起始/结束 offset（没有位置信息时退回 0）。 */
function offsets(node: unknown): { start: number; end: number } {
  const position = (
    node as { position?: { start?: { offset?: number }; end?: { offset?: number } } }
  ).position
  return { start: position?.start?.offset ?? 0, end: position?.end?.offset ?? 0 }
}

/**
 * 未闭合围栏：用解析器（micromark）确认的围栏事件判断，不猜行。
 *
 * 每个 fenced code 块在事件流里有一条 codeFenced 记录；闭合围栏会产生第二个
 * codeFencedFence 事件，只有开始围栏时只有一个。
 * - 四空格缩进的代码块里字面的反引号不是围栏事件，不会误报；
 * - HTML 注释里的反引号同理；
 * - 引用、嵌套列表里各自的围栏分开计数，引用结束后的新围栏不会被当成它的闭合；
 * - 只扫一遍全文，不对每个代码块重新切分整篇文本。
 */
function unclosedFences(source: string, extensions: Options['extensions']): number[] {
  const parser = parse({ extensions })
  const chunks = preprocess()(source, undefined, true)
  const events = postprocess(parser.document().write(chunks))
  const candidates: Array<{ line: number; start: number; end: number }> = []
  let open: { line: number; fences: number; start: number } | null = null
  for (const [kind, token] of events) {
    if (token.type === 'codeFenced') {
      if (kind === 'enter') open = { line: token.start.line, fences: 0, start: token.start.offset }
      else if (open) {
        if (open.fences < 2)
          candidates.push({ line: open.line, start: open.start, end: token.end.offset })
        open = null
      }
    } else if (!open) {
    } else if (token.type === 'codeFencedFence' && kind === 'enter') {
      open.fences += 1
    }
  }
  return candidates.map((candidate) => candidate.line)
}

/**
 * 单元格里是否还有可见内容：文本看非空白，图片/行内代码/HTML 等非空节点都算内容
 * （前端会把它们渲染出来；被丢弃就是内容损失）。
 */
function hasVisibleContent(node: unknown): boolean {
  if (!node || typeof node !== 'object') return false
  const current = node as { type?: string; value?: string; children?: unknown[] }
  if (current.type === 'text') return (current.value ?? '').trim().length > 0
  if (Array.isArray(current.children)) {
    return current.children.some((child) => hasVisibleContent(child))
  }
  return current.type !== undefined && current.type !== 'text'
}

function pushIssue(issues: MarkdownIssue[], line: number, column: number, message: string): void {
  issues.push({ line, column, message })
}

/**
 * 收集一处附件引用。格式不合法的引用已被 checkLink/checkImage 报错，这里跳过，
 * 不重复报、也不在引用检查阶段抛异常。
 */
function pushAttachmentRef(
  refs: AttachmentRefOccurrence[],
  url: string,
  line: number,
  image: boolean,
): void {
  if (!url.startsWith('mention://attachment/')) return
  try {
    parseAttachmentRef(url)
  } catch {
    return
  }
  refs.push({ ref: url.slice('mention://attachment/'.length), line, image })
}

function validateMentionUrl(
  url: string,
  line: number,
  column: number,
  issues: MarkdownIssue[],
  image: boolean,
): void {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    pushIssue(issues, line, column, 'mention 链接格式无效')
    return
  }
  const type = parsed.hostname.toLowerCase()
  let path = parsed.pathname.slice(1)
  try {
    path = decodeURIComponent(path)
  } catch {
    // 解码失败按原样判断，格式会命中非法分支。
  }
  // 图片只能指向附件/Workfile：先判类型，避免 taskevent 等分支提前放行。
  if (image && type !== 'attachment' && type !== 'workfile') {
    pushIssue(issues, line, column, '图片只能引用附件或 Workfile')
    return
  }
  if (type === 'taskevent') {
    const segments = path.split('/')
    const taskId = segments[0] ?? ''
    const eventId = segments[1] ?? ''
    const valid =
      segments.length === 2 &&
      /^[1-9]\d*$/.test(taskId) &&
      /^[1-9]\d*$/.test(eventId) &&
      Number.isSafeInteger(Number(taskId)) &&
      Number.isSafeInteger(Number(eventId))
    if (!valid) pushIssue(issues, line, column, 'taskevent 链接必须是两段正的安全整数')
    return
  }
  if (type === 'attachment') {
    try {
      parseAttachmentRef(url)
    } catch {
      pushIssue(issues, line, column, '附件链接格式无效（应为 mention://attachment/<id>.<扩展名>）')
    }
    return
  }
  if (type === 'workfile') {
    try {
      parseWorkfileRef(url)
    } catch {
      pushIssue(
        issues,
        line,
        column,
        'Workfile 链接格式无效（应为 mention://workfile/<computerId>/<id>.<扩展名>）',
      )
    }
    return
  }
  if (!NUMERIC_MENTION_TYPES.has(type)) {
    pushIssue(issues, line, column, '未知的 mention 类型：' + type)
    return
  }
  if (!/^[1-9]\d*$/.test(path) || !Number.isSafeInteger(Number(path))) {
    pushIssue(issues, line, column, type + ' 的 ID 必须是正的安全整数')
  }
}

function checkLink(
  url: string,
  line: number,
  column: number,
  issues: MarkdownIssue[],
  autoLink: boolean,
): void {
  if (autoLink) {
    pushIssue(
      issues,
      line,
      column,
      '自动链接 <URL> 不是带说明的链接；请写成 [说明](URL)，或把 URL 放进代码块',
    )
    return
  }
  if (MENTION_PREFIX.test(url)) {
    validateMentionUrl(url, line, column, issues, false)
    return
  }
  if (!isAllowedLink(url)) {
    pushIssue(
      issues,
      line,
      column,
      '链接地址不是可点击的形式（只支持 http(s)/mailto/tel/mention/attachment）',
    )
  }
}

function checkImage(url: string, line: number, column: number, issues: MarkdownIssue[]): void {
  if (MENTION_PREFIX.test(url)) {
    validateMentionUrl(url, line, column, issues, true)
    return
  }
  if (!isAllowedImage(url)) {
    pushIssue(
      issues,
      line,
      column,
      '图片地址无法显示（只支持 http(s)/附件/Workfile，不能是 base64 或相对路径）',
    )
  }
}

/** 解析出来的 Mermaid 图块：正文先同步出其它问题，再串行交给 Worker。 */
interface MermaidBlock {
  definition: string
  line: number
}

interface PendingLint {
  issues: MarkdownIssue[]
  mermaid: MermaidBlock[]
  attachmentRefs: AttachmentRefOccurrence[]
}

function collect(content: string): PendingLint {
  const source = normalize(content)
  const pending: PendingLint = { issues: [], mermaid: [], attachmentRefs: [] }

  const extensions = [gfmTable(), math({ singleDollarTextMath: false })]
  const options: Options = {
    extensions,
    mdastExtensions: [gfmTableFromMarkdown(), mathFromMarkdown()],
  }
  const tree = fromMarkdown(source, options) as unknown as {
    type: string
    children?: unknown[]
  }
  // 没有代码块就不必再跑一遍事件流（大文档上这一步等于一次完整解析）。
  const hasCodeBlock = (tree.children ?? []).some((child) => containsCode(child))
  const unclosedLines = new Set(hasCodeBlock ? unclosedFences(source, extensions) : [])

  /** 引用式链接/图片的定义：identifier -> url。 */
  const definitions = new Map<string, string>()
  const collectDefinitions = (node: unknown): void => {
    if (!node || typeof node !== 'object') return
    const current = node as {
      type?: string
      identifier?: string
      url?: string
      children?: unknown[]
    }
    // CommonMark 用第一条定义；重复定义后者不生效，校验也要按第一条判断。
    if (current.type === 'definition' && current.identifier && current.url !== undefined) {
      const key = current.identifier.toLowerCase()
      if (!definitions.has(key)) definitions.set(key, current.url)
    }
    for (const child of current.children ?? []) collectDefinitions(child)
  }
  for (const child of tree.children ?? []) collectDefinitions(child)

  const walk = (node: unknown, inLink: boolean): void => {
    if (!node || typeof node !== 'object') return
    const current = node as {
      type: string
      value?: string
      url?: string
      identifier?: string
      lang?: string | null
      position?: { start: { line: number; column: number } }
      children?: unknown[]
    }
    const line = current.position?.start.line ?? 1
    const column = current.position?.start.column ?? 1
    switch (current.type) {
      case 'code': {
        // 只跳过完全没有内容的未闭合块（没吞任何东西）；有内容就按未闭合处理，
        // 不靠空行之类的写法线索猜作者意图。
        if (unclosedLines.has(line) && (current.value ?? '').trim().length > 0) {
          pushIssue(
            pending.issues,
            line,
            1,
            '代码围栏没有闭合，后面的内容会全部渲染成代码块；请补上结束围栏',
          )
        }
        if ((current.lang ?? '').toLowerCase() === 'mermaid') {
          pending.mermaid.push({ definition: current.value ?? '', line })
        }
        break
      }
      case 'table': {
        const rows = (current.children ?? []) as Array<{
          children?: unknown[]
          position?: { start: { line: number } }
        }>
        const header = rows[0]?.children?.length ?? 0
        for (const row of rows.slice(1)) {
          const cells = row.children ?? []
          if (cells.length <= header) continue
          if (!cells.slice(header).some((cell) => hasVisibleContent(cell))) continue
          pushIssue(
            pending.issues,
            row.position?.start.line ?? line,
            1,
            '表格这一行有 ' +
              cells.length +
              ' 个单元格，多于表头的 ' +
              header +
              ' 个；多出的单元格会被丢弃',
          )
        }
        break
      }
      case 'link': {
        const raw = source.slice(offsets(current).start, offsets(current).end)
        checkLink(current.url ?? '', line, column, pending.issues, raw.startsWith('<'))
        // 内联链接：地址就在节点上。
        pushAttachmentRef(pending.attachmentRefs, current.url ?? '', line, false)
        break
      }
      case 'linkReference': {
        const url = definitions.get((current.identifier ?? '').toLowerCase())
        if (url !== undefined) {
          checkLink(url, line, column, pending.issues, false)
          // 引用式：地址用格式门禁已经解析出的定义地址，不另做查找。
          pushAttachmentRef(pending.attachmentRefs, url, line, false)
        }
        break
      }
      case 'image': {
        checkImage(current.url ?? '', line, column, pending.issues)
        pushAttachmentRef(pending.attachmentRefs, current.url ?? '', line, true)
        break
      }
      case 'imageReference': {
        const url = definitions.get((current.identifier ?? '').toLowerCase())
        if (url !== undefined) {
          checkImage(url, line, column, pending.issues)
          pushAttachmentRef(pending.attachmentRefs, url, line, true)
        }
        break
      }
      case 'text': {
        if (inLink) break
        const value = current.value ?? ''
        const mention = /mention:\/\/[^\s)\]<>]+/i.exec(value)
        if (mention) {
          const before = value.slice(0, mention.index)
          const offsetLines = before.split('\n').length - 1
          pushIssue(
            pending.issues,
            line + offsetLines,
            column,
            '裸 mention 链接不会被识别为引用；请写成 [文字](mention://...)',
          )
        }
        const url = /https?:\/\/[^\s<>]+/i.exec(value)
        if (url) {
          const before = value.slice(0, url.index)
          const offsetLines = before.split('\n').length - 1
          pushIssue(
            pending.issues,
            line + offsetLines,
            column,
            '裸链接不会渲染成可点击入口；请写成 [说明](URL)，或把 URL 放进代码块',
          )
        }
        break
      }
      default:
        break
    }
    const children = Array.isArray(current.children) ? current.children : []
    for (const child of children) walk(child, inLink || current.type === 'link')
  }

  for (const child of tree.children ?? []) walk(child, false)
  return pending
}

/**
 * 校验一段 Markdown，返回按行号排序的问题列表。
 * Mermaid 语法错误按图块处理；校验器自身故障会抛出（由 markdown-gate 映射成 500）。
 */
export async function analyzeDocument(content: string): Promise<MarkdownAnalysis> {
  const pending = collect(content)
  for (const block of pending.mermaid) {
    const result = await parseMermaid(block.definition)
    if (result.ok) continue
    const relative = /on line (\d+)/i.exec(result.message)
    const definitionLines = block.definition.split('\n').length
    const offset = relative ? Math.min(Number(relative[1]), definitionLines) : 1
    const line = block.line + offset
    const summary = result.message.split('\n')[0] ?? result.message
    pushIssue(pending.issues, line, 1, 'Mermaid 图语法错误：' + summary)
  }
  return {
    issues: pending.issues.sort(
      (left, right) => left.line - right.line || left.column - right.column,
    ),
    attachmentRefs: pending.attachmentRefs,
  }
}

/** 只要格式问题（发布口：评论正文、任务描述）。 */
export async function lintMarkdown(content: string): Promise<MarkdownIssue[]> {
  return (await analyzeDocument(content)).issues
}

/** 把问题列表渲染成给人看的一段话（最多 20 条）。 */
export function formatMarkdownIssues(label: string, issues: readonly MarkdownIssue[]): string {
  const shown = issues.slice(0, MAX_ISSUES)
  const lines = shown.map((issue) => '- 第 ' + issue.line + ' 行：' + issue.message)
  const rest = issues.length - shown.length
  if (rest > 0) lines.push('- 还有 ' + rest + ' 处未列出')
  return label + '有 ' + issues.length + ' 处 Markdown 格式问题：\n' + lines.join('\n')
}
