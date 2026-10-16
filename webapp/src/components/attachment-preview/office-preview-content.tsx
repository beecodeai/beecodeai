/**
 * Office 附件预览内容（懒加载，默认导出）。
 *
 * 按类型分发到四个渲染器：xlsx/xls/ods/xlsb/xlsm 与 csv/tsv → SheetJS 表格；
 * docx → docx-preview；doc → doc-codec 结构化块；pptx → @jvmr/pptx-to-html。
 *
 * 全部客户端解析，字节从签名 URL 取。不可信文档的边界：
 * - docx 显式 `renderAltChunks: false`（默认 true 会用无 sandbox 的 iframe 渲染内嵌 HTML），并清理非 http(s) 链接；
 * - pptx 的 HTML 字符串经 DOMPurify 清洗；
 * - 表格 / doc 自绘，全部用 textContent 与受控样式。
 */
import DOMPurify from 'dompurify'
import { FileWarning } from 'lucide-react'
import { type CSSProperties, useEffect, useRef, useState } from 'react'
import { errorText } from '@/lib/sdk'
import { getClient } from '@/services/agent-client'

type OfficeKind = 'spreadsheet' | 'delimited' | 'docx' | 'doc' | 'pptx'

interface OfficePreviewContentProps {
  kind: OfficeKind
  url: string
  title: string
}

const FETCH_TIMEOUT_MS = 30_000
/** 单表渲染行 / 列上限：避免上万个 DOM 节点卡死 WebView。 */
const MAX_ROWS = 1000
const MAX_COLS = 100
/** doc 渲染块上限。 */
const MAX_DOC_BLOCKS = 2000
/** pptx 渲染页数上限。 */
const MAX_SLIDES = 50

/** pptx-to-html 产出的 HTML 不可信：剥离 script / iframe / 事件处理器与 javascript: 链接。 */
export function sanitizeOfficeHtml(html: string): string {
  return DOMPurify.sanitize(html)
}

type LoadState =
  | { status: 'loading' }
  | { status: 'ready'; buffer: ArrayBuffer }
  | { status: 'error'; message: string }

function Centered({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center text-sm text-muted-foreground">
      {children}
    </div>
  )
}

function OfficeError({ message }: { message: string }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
      <FileWarning className="size-8 text-destructive" aria-hidden="true" />
      <p className="font-medium">无法预览此文件</p>
      <p className="break-all text-sm text-muted-foreground">{message}</p>
    </div>
  )
}

function TruncationNotice({ text }: { text: string }) {
  return (
    <div className="shrink-0 border-b border-amber-200 bg-amber-50 px-3 py-1.5 text-xs text-amber-800">
      {text}
    </div>
  )
}

export default function OfficePreviewContent({ kind, url, title }: OfficePreviewContentProps) {
  const [state, setState] = useState<LoadState>({ status: 'loading' })

  useEffect(() => {
    setState({ status: 'loading' })
    let cancelled = false
    const controller = new AbortController()
    const timeoutId = window.setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
    void (async () => {
      try {
        const client = getClient()
        if (!client) throw new Error('无法连接服务器，请稍后重试')
        const response = await client.file.readAccess(url, controller.signal)
        const buffer = await response.arrayBuffer()
        window.clearTimeout(timeoutId)
        if (cancelled) return
        setState({ status: 'ready', buffer })
      } catch (error) {
        window.clearTimeout(timeoutId)
        if (cancelled) return
        setState({
          status: 'error',
          message:
            error instanceof Error && error.name === 'AbortError'
              ? '文件读取超时，请稍后重试'
              : errorText(error),
        })
      }
    })()
    return () => {
      cancelled = true
      window.clearTimeout(timeoutId)
      controller.abort()
    }
  }, [url])

  if (state.status === 'loading') return <Centered>加载中...</Centered>
  if (state.status === 'error') return <OfficeError message={state.message} />
  if (kind === 'spreadsheet') return <SpreadsheetView buffer={state.buffer} delimited={false} />
  if (kind === 'delimited') return <SpreadsheetView buffer={state.buffer} delimited />
  if (kind === 'docx') return <DocxView buffer={state.buffer} />
  if (kind === 'doc') return <DocView buffer={state.buffer} />
  return <PptxView buffer={state.buffer} title={title} />
}

// ---------------------------------------------------------------------------
// 表格（xlsx / xls / ods / xlsb / xlsm / csv / tsv）—— SheetJS
// ---------------------------------------------------------------------------

/**
 * 分隔文本解码：UTF-8 优先；非法 UTF-8（国内 Excel 导出的 GBK/ANSI CSV）回退 GB18030。
 * 必须先解码成字符串再交给 SheetJS：直接 type:'array' 会把 UTF-8 字节按 latin1 读，中文乱码。
 */
export function decodeDelimitedText(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer)
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    text = new TextDecoder('gb18030').decode(bytes)
  }
  // type:'string' 不会剥 BOM，首个表头会带不可见字符
  return text.startsWith('\uFEFF') ? text.slice(1) : text
}

interface SpreadsheetMerge {
  top: number
  left: number
  bottom: number
  right: number
}
interface SheetData {
  name: string
  matrix: string[][]
  merges: SpreadsheetMerge[]
  truncated: boolean
}

function SpreadsheetView({ buffer, delimited }: { buffer: ArrayBuffer; delimited: boolean }) {
  const [sheets, setSheets] = useState<SheetData[] | null>(null)
  const [active, setActive] = useState(0)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        // 用 @e965/xlsx（社区维护的 SheetJS 转发包）：npm 上的官方 xlsx 停在旧版，
        // 官方 0.20.3 只在 CDN 分发；不把压缩包 vendor 进仓库。升级前先与官方 CDN 产物比对。
        const XLSX = await import('@e965/xlsx')
        // 分隔文本走字符串解析（raw:true 让 CSV 单元格保持字符串，订单号/前导零/小数/日期不失真）；
        // 二进制工作簿走 array。
        const wb = delimited
          ? XLSX.read(decodeDelimitedText(buffer), { type: 'string', raw: true })
          : XLSX.read(new Uint8Array(buffer), { type: 'array' })
        const parsed: SheetData[] = wb.SheetNames.map((name) => {
          const ws = wb.Sheets[name]
          // 先按完整 !ref 判断截断，再只把可见范围交给 sheet_to_json：
          // 整表物化再 slice 会让大文件把所有行/列都转换一遍。
          const full = XLSX.utils.decode_range(ws['!ref'] ?? 'A1')
          const rowOverflow = full.e.r + 1 > MAX_ROWS
          const colOverflow = full.e.c + 1 > MAX_COLS
          const raw = XLSX.utils.sheet_to_json(ws, {
            header: 1,
            raw: false,
            defval: '',
            range: XLSX.utils.encode_range({
              s: { r: 0, c: 0 },
              e: {
                r: Math.min(full.e.r, MAX_ROWS - 1),
                c: Math.min(full.e.c, MAX_COLS - 1),
              },
            }),
          }) as unknown[][]
          const matrix = raw.map((row) =>
            row.slice(0, MAX_COLS).map((value) => (value == null ? '' : String(value))),
          )
          const merges = (ws['!merges'] ?? [])
            .filter((range) => range.s.r < MAX_ROWS && range.s.c < MAX_COLS)
            .map((range) => ({
              top: range.s.r,
              left: range.s.c,
              bottom: Math.min(range.e.r, MAX_ROWS - 1),
              right: Math.min(range.e.c, MAX_COLS - 1),
            }))
          return { name, matrix, merges, truncated: rowOverflow || colOverflow }
        })
        if (cancelled) return
        setSheets(parsed)
      } catch {
        if (!cancelled) setError('文件可能已损坏，或不是有效的表格文件')
      }
    })()
    return () => {
      cancelled = true
    }
  }, [buffer, delimited])

  if (error) return <OfficeError message={error} />
  if (!sheets) return <Centered>正在解析表格...</Centered>
  const sheet = sheets[active]
  if (!sheet) return <OfficeError message="此文件没有工作表" />

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {sheets.length > 1 && (
        <div className="flex shrink-0 divide-x divide-border overflow-x-auto border-b border-border bg-background">
          {sheets.map((item, index) => (
            <button
              type="button"
              key={item.name}
              onClick={() => setActive(index)}
              className={`relative shrink-0 whitespace-nowrap px-5 py-2 text-sm ${
                index === active ? 'font-medium text-primary' : 'text-foreground'
              }`}
            >
              {item.name}
              {index === active && (
                <span className="absolute inset-x-0 -bottom-px h-[3px] bg-primary" />
              )}
            </button>
          ))}
        </div>
      )}
      {sheet.truncated && (
        <TruncationNotice text={`仅显示前 ${MAX_ROWS} 行、${MAX_COLS} 列；完整内容请下载查看`} />
      )}
      <div className="min-h-0 flex-1 overflow-auto">
        <SheetTable sheet={sheet} />
      </div>
    </div>
  )
}

/** 0 基列号 → Excel 列标：0→A、25→Z、26→AA、99→CV。 */
export function columnLabel(index: number): string {
  let label = ''
  let n = index
  while (n >= 0) {
    label = String.fromCharCode(65 + (n % 26)) + label
    n = Math.floor(n / 26) - 1
  }
  return label
}

function SheetTable({ sheet }: { sheet: SheetData }) {
  const masters = new Map<string, { rowSpan: number; colSpan: number }>()
  const covered = new Set<string>()
  const key = (row: number, col: number) => `${row}:${col}`
  for (const merge of sheet.merges) {
    masters.set(key(merge.top, merge.left), {
      rowSpan: merge.bottom - merge.top + 1,
      colSpan: merge.right - merge.left + 1,
    })
    for (let r = merge.top; r <= merge.bottom; r++) {
      for (let c = merge.left; c <= merge.right; c++) {
        if (r !== merge.top || c !== merge.left) covered.add(key(r, c))
      }
    }
  }
  const columnCount = sheet.matrix.reduce((max, row) => Math.max(max, row.length), 0)
  return (
    <table className="border-collapse whitespace-nowrap text-xs">
      <thead>
        <tr>
          <td className="sticky left-0 top-0 z-30 border border-border bg-muted px-1.5 py-0.5" />
          {Array.from({ length: columnCount }, (_, col) => (
            <th
              // biome-ignore lint/suspicious/noArrayIndexKey: 列标为固定顺序的展示
              key={col}
              scope="col"
              className="sticky top-0 z-20 border border-border bg-muted px-1.5 py-0.5 text-center font-normal text-muted-foreground"
            >
              {columnLabel(col)}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {sheet.matrix.map((row, rowIndex) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: 表格行列为固定顺序的展示
          <tr key={rowIndex}>
            <th
              scope="row"
              className="sticky left-0 z-10 border border-border bg-muted px-1.5 py-0.5 text-center font-normal text-muted-foreground"
            >
              {rowIndex + 1}
            </th>
            {row.map((value, colIndex) => {
              if (covered.has(key(rowIndex, colIndex))) return null
              const span = masters.get(key(rowIndex, colIndex))
              return (
                <td
                  // biome-ignore lint/suspicious/noArrayIndexKey: 表格行列为固定顺序的展示
                  key={colIndex}
                  rowSpan={span?.rowSpan}
                  colSpan={span?.colSpan}
                  className={`border border-border px-1.5 py-0.5 align-middle ${
                    rowIndex === 0 ? 'bg-muted font-semibold' : ''
                  }`}
                >
                  {value}
                </td>
              )
            })}
          </tr>
        ))}
      </tbody>
    </table>
  )
}

// ---------------------------------------------------------------------------
// Word docx —— docx-preview
// ---------------------------------------------------------------------------

function DocxView({ buffer }: { buffer: ArrayBuffer }) {
  const bodyRef = useRef<HTMLDivElement>(null)
  const styleRef = useRef<HTMLDivElement>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const { renderAsync } = await import('docx-preview')
        const body = bodyRef.current
        const style = styleRef.current
        if (!body || !style) return
        // renderAltChunks 必须显式关闭：默认 true 会把内嵌 HTML 以无 sandbox 的 iframe 渲染。
        await renderAsync(buffer, body, style, {
          renderAltChunks: false,
          inWrapper: false,
          ignoreWidth: true,
          ignoreHeight: true,
          breakPages: false,
        })
        if (cancelled) return
        // docx-preview 会把文档页边距（默认每边 1 英寸）写成 section 的 padding，即使
        // ignoreWidth 也不会跳过：横向挤窄正文，纵向在顶部留出约 1 英寸空白。流式预览里
        // 页边距没有意义，四边都交给外层容器 p-3。
        for (const section of body.querySelectorAll<HTMLElement>('section.docx')) {
          section.style.paddingTop = ''
          section.style.paddingRight = ''
          section.style.paddingBottom = ''
          section.style.paddingLeft = ''
        }
        // 文档内链接不可信：移除非 http(s) 的 href。
        for (const anchor of body.querySelectorAll('a')) {
          const href = anchor.getAttribute('href') ?? ''
          if (!/^https?:\/\//i.test(href) && !href.startsWith('#')) anchor.removeAttribute('href')
        }
        setLoading(false)
      } catch {
        if (!cancelled) setError('文件可能已损坏，或不是有效的 Word 文档')
      }
    })()
    return () => {
      cancelled = true
    }
  }, [buffer])

  if (error) return <OfficeError message={error} />
  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div ref={styleRef} className="hidden" />
      <div ref={bodyRef} className="min-h-0 flex-1 overflow-auto bg-white p-3" />
      {loading && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center text-sm text-muted-foreground">
          正在解析文档...
        </div>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Word doc（旧版二进制）—— doc-codec
// ---------------------------------------------------------------------------

interface DocRun {
  text?: string
  bold?: boolean
  color?: { r: number; g: number; b: number }
  sizePt?: number
}
interface DocParagraph {
  kind: 'paragraph'
  runs?: DocRun[]
  headingLevel?: number
  alignment?: string
  list?: unknown
}
interface DocTable {
  kind: 'table'
  rows?: { cells?: { blocks?: DocBlock[] }[] }[]
}
type DocBlock = DocParagraph | DocTable | { kind: string }
interface DocContent {
  sections?: { blocks?: DocBlock[] }[]
}

/**
 * 按「结构单元」总数裁剪 doc 内容：一个段落、一个表格、一行、一个单元格各计 1。
 * 嵌套表格的行 / 单元格同样计数，避免单个大表格绕过 MAX_DOC_BLOCKS。
 */
export function takeDocBlocks(
  blocks: DocBlock[],
  budget: { remaining: number },
): { blocks: DocBlock[]; truncated: boolean } {
  const out: DocBlock[] = []
  for (const block of blocks) {
    if (budget.remaining <= 0) return { blocks: out, truncated: true }
    budget.remaining -= 1
    if (block.kind !== 'table') {
      out.push(block)
      continue
    }
    const table = block as DocTable
    const rows: NonNullable<DocTable['rows']> = []
    let tableTruncated = false
    for (const row of table.rows ?? []) {
      if (budget.remaining <= 0) {
        tableTruncated = true
        break
      }
      budget.remaining -= 1
      const cells: NonNullable<NonNullable<DocTable['rows']>[number]['cells']> = []
      for (const cell of row.cells ?? []) {
        if (budget.remaining <= 0) {
          tableTruncated = true
          break
        }
        budget.remaining -= 1
        const limited = takeDocBlocks(cell.blocks ?? [], budget)
        cells.push({ ...cell, blocks: limited.blocks })
        if (limited.truncated) {
          tableTruncated = true
          break
        }
      }
      rows.push({ ...row, cells })
      if (tableTruncated) break
    }
    out.push({ ...table, rows })
    if (tableTruncated) return { blocks: out, truncated: true }
  }
  return { blocks: out, truncated: false }
}

function DocView({ buffer }: { buffer: ArrayBuffer }) {
  const [content, setContent] = useState<DocContent | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const { readDocContent } = await import('doc-codec')
        const parsed = readDocContent(new Uint8Array(buffer)) as unknown as DocContent
        if (!cancelled) setContent(parsed)
      } catch {
        if (!cancelled) setError('文件可能已损坏，或不是有效的 Word 文档')
      }
    })()
    return () => {
      cancelled = true
    }
  }, [buffer])

  if (error) return <OfficeError message={error} />
  if (!content) return <Centered>正在解析文档...</Centered>
  const blocks = (content.sections ?? []).flatMap((section) => section.blocks ?? [])
  const { blocks: shown, truncated } = takeDocBlocks(blocks, { remaining: MAX_DOC_BLOCKS })
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {truncated && (
        <TruncationNotice
          text={`文档较长，仅显示前 ${MAX_DOC_BLOCKS} 个结构单元（段落 / 表格行 / 单元格）；完整内容请下载查看`}
        />
      )}
      <div className="min-h-0 flex-1 overflow-auto bg-white p-3 text-sm leading-relaxed text-foreground">
        {renderDocBlocks(shown)}
      </div>
    </div>
  )
}

function docRunStyle(run: DocRun): CSSProperties {
  const style: CSSProperties = {}
  if (run.bold) style.fontWeight = 600
  if (run.color) {
    style.color = `rgb(${Math.round(run.color.r * 255)}, ${Math.round(run.color.g * 255)}, ${Math.round(run.color.b * 255)})`
  }
  if (run.sizePt) style.fontSize = `${(run.sizePt * 96) / 72}px`
  return style
}

function renderDocBlocks(blocks: DocBlock[]) {
  return blocks.map((block, index) => {
    if (block.kind === 'table') {
      const table = block as DocTable
      return (
        // biome-ignore lint/suspicious/noArrayIndexKey: doc 段落为固定顺序的展示
        <table key={index} className="my-2 border-collapse text-xs">
          <tbody>
            {(table.rows ?? []).map((row, rowIndex) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: doc 表格为固定顺序的展示
              <tr key={rowIndex}>
                {(row.cells ?? []).map((cell, cellIndex) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: doc 表格为固定顺序的展示
                  <td key={cellIndex} className="border border-foreground/40 px-2 py-1 align-top">
                    {renderDocBlocks(cell.blocks ?? [])}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      )
    }
    const paragraph = block as DocParagraph
    const level = Math.min(paragraph.headingLevel ?? 0, 3)
    const runs = (paragraph.runs ?? []).map((run, runIndex) => (
      // biome-ignore lint/suspicious/noArrayIndexKey: 文本 run 为固定顺序的展示
      <span key={runIndex} style={docRunStyle(run)}>
        {run.text ?? ''}
      </span>
    ))
    const body =
      level > 0 ? (
        <p
          className={`my-1 font-semibold ${level === 1 ? 'text-lg' : level === 2 ? 'text-base' : 'text-sm'}`}
        >
          {runs}
        </p>
      ) : (
        <p
          className="my-1"
          style={
            paragraph.alignment
              ? { textAlign: paragraph.alignment as CSSProperties['textAlign'] }
              : undefined
          }
        >
          {runs}
        </p>
      )
    if (paragraph.list) {
      return (
        // biome-ignore lint/suspicious/noArrayIndexKey: doc 段落为固定顺序的展示
        <ul key={index} className="my-1 list-disc pl-5">
          <li>{body}</li>
        </ul>
      )
    }
    // biome-ignore lint/suspicious/noArrayIndexKey: doc 段落为固定顺序的展示
    return <div key={index}>{body}</div>
  })
}

// ---------------------------------------------------------------------------
// PPT pptx —— @jvmr/pptx-to-html
// ---------------------------------------------------------------------------

function PptxView({ buffer, title }: { buffer: ArrayBuffer; title: string }) {
  const containerRef = useRef<HTMLDivElement>(null)
  const [slides, setSlides] = useState<string[] | null>(null)
  const [truncated, setTruncated] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const { pptxToHtml } = await import('@jvmr/pptx-to-html')
        // 容器常挂，此处能拿到真实宽度；pptxToHtml 按该宽度等比缩放每一页。
        const width = Math.max(containerRef.current?.clientWidth ?? 0, 280)
        const rendered = await pptxToHtml(buffer, {
          width,
          height: Math.round((width * 9) / 16),
          scaleToFit: true,
        })
        if (cancelled) return
        setTruncated(rendered.length > MAX_SLIDES)
        setSlides(rendered.slice(0, MAX_SLIDES).map(sanitizeOfficeHtml))
      } catch {
        if (!cancelled) setError('文件可能已损坏，或不是有效的 PPT 文档')
      }
    })()
    return () => {
      cancelled = true
    }
  }, [buffer])

  return (
    <div ref={containerRef} className="flex min-h-0 flex-1 flex-col bg-muted/30">
      {truncated && <TruncationNotice text={`仅显示前 ${MAX_SLIDES} 页；完整内容请下载查看`} />}
      {error ? (
        <OfficeError message={error} />
      ) : !slides ? (
        <Centered>正在解析演示文稿...</Centered>
      ) : slides.length === 0 ? (
        <OfficeError message="此文件没有可显示的幻灯片" />
      ) : (
        <div className="min-h-0 flex-1 overflow-auto p-2">
          <div className="flex flex-col items-center gap-3">
            {slides.map((slide, index) => (
              <div
                // biome-ignore lint/suspicious/noArrayIndexKey: 幻灯片为固定顺序的展示
                key={index}
                role="group"
                aria-label={`${title} 第 ${index + 1} 页`}
                // 库默认给 .slide-container 铺黑底（letterbox）；改为透明，露出 App 的浅色背景。
                className="[&_.slide-container]:!bg-transparent"
                // biome-ignore lint/security/noDangerouslySetInnerHtml: HTML 来自 pptx-to-html 且已 DOMPurify 清洗。
                dangerouslySetInnerHTML={{ __html: slide }}
              />
            ))}
          </div>
        </div>
      )}
    </div>
  )
}
