import { inArray } from 'drizzle-orm'
import { parseAttachmentRef } from './attachment-ref.js'
import { attachmentRefProblem } from './attachment-resolve.js'
import { attachments } from './db/schema.js'
import type { ServerDependencies } from './dependencies.js'
import { analyzeDocumentOrThrow } from './markdown-gate.js'
import { type AttachmentRefOccurrence, formatMarkdownIssues, MAX_ISSUES } from './markdown-lint.js'
import { resolveKnownContentType } from './mime-resolver.js'
import { RpcError } from './rpc.js'

interface RefIssue {
  line: number
  message: string
}

/**
 * 上传口的文档校验：格式规则 + 附件引用完整性，一条 400 返回全部问题。
 *
 * - 格式问题由 Markdown 门禁给出；引用式地址直接用门禁已解析出的 url，不另做查找。
 * - 引用检查按 id 批量查一次附件元数据；图片节点按现有 MIME 规则判类型。
 * - 结构被破坏时（未闭合围栏吞掉后文），被吞部分的引用不会成为节点，本轮只报格式。
 */
export async function assertDocumentOrThrow(
  deps: ServerDependencies,
  content: string,
  filename: string,
  requestId: string,
): Promise<void> {
  const label = `附件「${filename}」`
  const { issues, attachmentRefs } = await analyzeDocumentOrThrow(content, label, requestId)
  const refIssues = await findRefIssues(deps, attachmentRefs)
  if (issues.length === 0 && refIssues.length === 0) return
  const parts: string[] = []
  if (issues.length > 0) parts.push(formatMarkdownIssues(label, issues))
  if (refIssues.length > 0) parts.push(formatRefIssues(label, refIssues))
  throw new RpcError('InvalidParams', parts.join('\n\n'))
}

async function findRefIssues(
  deps: ServerDependencies,
  refs: readonly AttachmentRefOccurrence[],
): Promise<RefIssue[]> {
  if (refs.length === 0) return []
  const locations = refs.map((item) => parseAttachmentRef(item.ref))
  const ids = [...new Set(locations.map((location) => location.id))]
  const rows = await deps.db.orm.select().from(attachments).where(inArray(attachments.id, ids))
  const byId = new Map(rows.map((row) => [Number(row.id), row]))
  const issues: RefIssue[] = []
  for (let index = 0; index < refs.length; index += 1) {
    const item = refs[index]
    const location = locations[index]
    if (!item || !location) continue
    const row = byId.get(location.id)
    const problem = attachmentRefProblem(row, location)
    if (problem?.kind === 'missing') {
      issues.push({ line: item.line, message: `引用的 ${item.ref} 不存在` })
      continue
    }
    if (problem?.kind === 'extension') {
      issues.push({
        line: item.line,
        message: `引用的 ${item.ref} 与附件扩展名不一致（实际是 ${location.id}.${problem.actual}）`,
      })
      continue
    }
    if (!row || !item.image) continue
    const mediaType = resolveKnownContentType(row.filename)
    if (mediaType !== undefined && !mediaType.startsWith('image/'))
      issues.push({ line: item.line, message: `图片引用 ${item.ref} 不是图片` })
  }
  return issues
}

function formatRefIssues(label: string, issues: readonly RefIssue[]): string {
  const shown = issues.slice(0, MAX_ISSUES)
  const lines = shown.map((issue) => `- 第 ${issue.line} 行：${issue.message}`)
  const rest = issues.length - shown.length
  if (rest > 0) lines.push(`- 还有 ${rest} 处未列出`)
  return `${label}有 ${issues.length} 处引用问题：\n${lines.join('\n')}`
}
