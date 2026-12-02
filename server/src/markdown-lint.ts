/**
 * Markdown 内容校验：发布口（评论/任务描述）与上传口（Markdown 附件）共用同一套规则。
 *
 * 规则与前端渲染契约对齐（见 webapp/src/components/markdown）：
 * - 解析用 micromark/mdast，开 GFM 表格与数学扩展（singleDollarTextMath 关闭）；
 * - 链接/图片协议白名单与前端 transformMarkdownUrl / isAllowedImageSrc 一致；
 * - mention 的格式直接复用服务端的 parseAttachmentRef / parseWorkfileRef，不另写宽松判据；
 * - Mermaid 用前端同版官方解析器（见 markdown-mermaid.ts）。
 *
 * 只做「一定会渲染坏/丢内容」的确定性检查，不做风格检查。
 */
import { fromMarkdown, type Options } from 'mdast-util-from-markdown'
import { gfmTableFromMarkdown } from 'mdast-util-gfm-table'
import { mathFromMarkdown } from 'mdast-util-math'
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

/** 错误一次最多展示的条数；其余汇总。 */
const MAX_ISSUES = 20

const BT = String.fromCharCode(96)
const FENCE_OPEN = new RegExp('^( {0,3})(' + BT + '{3,}|~{3,})(.*)$')
const FENCE_CLOSE = new RegExp('^( {0,3})(' + BT + '{3,}|~{3,})[ \\t]*$')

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

/**
 * 未闭合围栏：按 CommonMark 语义扫描——同一行首最多 3 个空格，
 * 反引号围栏的 info string 不能含反引号；闭合须同字符、长度不小于开始、后面只有空白。
 * 缩进 4+ 空格是缩进代码块，引用/列表里的围栏行首不是围栏字符，这里不追踪（不会误报）。
 */
function findUnclosedFence(content: string): number | undefined {
  const lines = content.split('\n')
  let open: { char: string; length: number; line: number } | null = null
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? ''
    if (open === null) {
      const match = FENCE_OPEN.exec(line)
      if (!match) continue
      const fence = match[2] ?? ''
      const info = match[3] ?? ''
      if (fence[0] === BT && info.includes(BT)) continue
      open = { char: fence[0] ?? '', length: fence.length, line: index }
      continue
    }
    const close = FENCE_CLOSE.exec(line)
    if (close && (close[2] ?? '')[0] === open.char && (close[2] ?? '').length >= open.length) {
      open = null
    }
  }
  return open ? open.line + 1 : undefined
}

function nodeText(node: unknown): string {
  if (!node || typeof node !== 'object') return ''
  const value = node as {
    type?: string
    value?: string
    alt?: string
    children?: unknown[]
  }
  if (value.type === 'image') return value.alt ?? ''
  if (typeof value.value === 'string') return value.value
  if (Array.isArray(value.children)) return value.children.map(nodeText).join('')
  return ''
}

function pushIssue(issues: MarkdownIssue[], line: number, column: number, message: string): void {
  issues.push({ line, column, message })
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
  if (image) {
    pushIssue(issues, line, column, '图片只能引用附件或 Workfile')
    return
  }
  if (!NUMERIC_MENTION_TYPES.has(type)) {
    pushIssue(issues, line, column, `未知的 mention 类型：${type}`)
    return
  }
  if (!/^[1-9]\d*$/.test(path) || !Number.isSafeInteger(Number(path))) {
    pushIssue(issues, line, column, `${type} 的 ID 必须是正的安全整数`)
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
}

function collect(content: string): PendingLint {
  const source = normalize(content)
  const pending: PendingLint = { issues: [], mermaid: [] }
  const unclosed = findUnclosedFence(source)
  if (unclosed !== undefined) {
    pushIssue(
      pending.issues,
      unclosed,
      1,
      '代码围栏没有闭合，后面的内容会全部渲染成代码块；请补上结束围栏',
    )
  }

  const options: Options = {
    extensions: [gfmTable(), math({ singleDollarTextMath: false })],
    mdastExtensions: [gfmTableFromMarkdown(), mathFromMarkdown()],
  }
  const tree = fromMarkdown(source, options) as unknown as {
    type: string
    children?: unknown[]
  }

  const walk = (node: unknown, inLink: boolean): void => {
    if (!node || typeof node !== 'object') return
    const current = node as {
      type: string
      value?: string
      url?: string
      lang?: string | null
      alt?: string
      position?: { start: { line: number; column: number; offset?: number } }
      children?: unknown[]
    }
    const line = current.position?.start.line ?? 1
    const column = current.position?.start.column ?? 1
    switch (current.type) {
      case 'code': {
        if ((current.lang ?? '').toLowerCase() === 'mermaid') {
          pending.mermaid.push({ definition: current.value ?? '', line })
        }
        break
      }
      case 'table': {
        const rows = (current.children ?? []) as Array<{
          children?: Array<{ children?: unknown[] }>
          position?: { start: { line: number } }
        }>
        const header = rows[0]?.children?.length ?? 0
        for (const row of rows.slice(1)) {
          const cells = row.children ?? []
          if (cells.length <= header) continue
          const extraHasContent = cells
            .slice(header)
            .some((cell) => nodeText(cell).trim().length > 0)
          if (extraHasContent) {
            pushIssue(
              pending.issues,
              row.position?.start.line ?? line,
              1,
              `表格这一行有 ${cells.length} 个单元格，多于表头的 ${header} 个；多出的非空单元格会被丢弃`,
            )
          }
        }
        break
      }
      case 'link': {
        const url = current.url ?? ''
        const raw = source.slice(
          current.position?.start.offset ?? 0,
          (current.position as { end?: { offset?: number } } | undefined)?.end?.offset ?? 0,
        )
        if (raw.startsWith('<')) {
          pushIssue(
            pending.issues,
            line,
            column,
            '自动链接 <URL> 不是带说明的链接；请写成 [说明](URL)，或把 URL 放进代码块',
          )
        } else if (MENTION_PREFIX.test(url)) {
          validateMentionUrl(url, line, column, pending.issues, false)
        } else if (!isAllowedLink(url)) {
          pushIssue(
            pending.issues,
            line,
            column,
            '链接地址不是可点击的形式（只支持 http(s)/mailto/tel/mention/attachment）',
          )
        }
        break
      }
      case 'image': {
        const url = current.url ?? ''
        if (MENTION_PREFIX.test(url)) {
          validateMentionUrl(url, line, column, pending.issues, true)
        } else if (!isAllowedImage(url)) {
          pushIssue(
            pending.issues,
            line,
            column,
            '图片地址无法显示（只支持 http(s)/附件/Workfile，不能是 base64 或相对路径）',
          )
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
 * Mermaid 语法错误按图块处理；解析器自身故障抛 MarkdownCheckerUnavailable。
 */
export async function lintMarkdown(content: string): Promise<MarkdownIssue[]> {
  const pending = collect(content)
  for (const block of pending.mermaid) {
    const result = await parseMermaid(block.definition)
    if (result.ok) continue
    const relative = /on line (\d+)/i.exec(result.message)
    const definitionLines = block.definition.split('\n').length
    const offset = relative ? Math.min(Number(relative[1]), definitionLines) : 1
    const line = block.line + offset
    const summary = result.message.split('\n')[0] ?? result.message
    pushIssue(pending.issues, line, 1, `Mermaid 图语法错误：${summary}`)
  }
  return pending.issues.sort((left, right) => left.line - right.line || left.column - right.column)
}

/** 把问题列表渲染成给人看的一段话（最多 20 条）。 */
export function formatMarkdownIssues(label: string, issues: readonly MarkdownIssue[]): string {
  const shown = issues.slice(0, MAX_ISSUES)
  const lines = shown.map((issue) => `- 第 ${issue.line} 行：${issue.message}`)
  const rest = issues.length - shown.length
  if (rest > 0) lines.push(`- 还有 ${rest} 处未列出`)
  return `${label}有 ${issues.length} 处 Markdown 格式问题：\n${lines.join('\n')}`
}
