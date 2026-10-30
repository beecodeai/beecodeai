import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { configure, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import OfficePreviewContent, {
  columnLabel,
  decodeDelimitedText,
  sanitizeOfficeHtml,
  takeDocBlocks,
} from '@/components/attachment-preview/office-preview-content'

const here = dirname(fileURLToPath(import.meta.url))
const fixturesDir = join(here, '..', 'fixtures', 'office')
const fixture = (name: string) => readFileSync(join(fixturesDir, name))

const { mockReadAccess } = vi.hoisted(() => ({ mockReadAccess: vi.fn() }))
vi.mock('@/services/agent-client', () => ({
  getClient: () => ({ file: { readAccess: mockReadAccess } }),
}))

// 本文件所有断言都在等 Office 解析完成：SheetJS / docx-preview / doc-codec / pptx-to-html
// 都是 CPU 密集的同步工作量。隔离跑 65–330ms，全量并行时同一 worker 被拖慢 3–6 倍
// （task 44479：docx 用例 1007ms 顶着默认 1000ms 预算失败，pptx 同样停在 loading 文案上）。
// 统一把等待预算放到 5s：断言内容不变，真挂死仍由 vitest 默认的 5s 用例超时兜住。
configure({ asyncUtilTimeout: 5000 })

function respondWith(bytes: Uint8Array) {
  mockReadAccess.mockResolvedValue(new Response(bytes))
}

describe('OfficePreviewContent', () => {
  beforeEach(() => {
    mockReadAccess.mockReset()
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('renders an xlsx workbook as a table with sheet tabs', async () => {
    respondWith(fixture('workbook.xlsx'))
    render(<OfficePreviewContent kind="spreadsheet" url="https://s/x" title="workbook.xlsx" />)

    await waitFor(() => expect(screen.getByText('无线键盘')).toBeInTheDocument())
    expect(screen.getByText('销售明细')).toBeInTheDocument()
    expect(screen.getByText('汇总')).toBeInTheDocument()
    // Excel 式列标 + 行号
    expect(screen.getByRole('columnheader', { name: 'A', exact: true })).toBeInTheDocument()
    expect(screen.getByRole('rowheader', { name: '1', exact: true })).toBeInTheDocument()
  })

  it('renders an xls workbook as a table', async () => {
    respondWith(fixture('workbook.xls'))
    render(<OfficePreviewContent kind="spreadsheet" url="https://s/x" title="workbook.xls" />)

    await waitFor(() => expect(screen.getByText('无线键盘')).toBeInTheDocument())
  })

  it('renders a docx document', async () => {
    respondWith(fixture('document.docx'))
    render(<OfficePreviewContent kind="docx" url="https://s/d" title="document.docx" />)

    await waitFor(() => expect(document.body.textContent).toContain('2026 年度产品规划'))
  })

  it('drops all docx page-margin padding on flow render', async () => {
    respondWith(fixture('document.docx'))
    const { container } = render(
      <OfficePreviewContent kind="docx" url="https://s/d" title="document.docx" />,
    )

    await waitFor(() => expect(document.body.textContent).toContain('2026 年度产品规划'))
    const section = container.querySelector<HTMLElement>('section.docx')
    expect(section).not.toBeNull()
    expect(section?.style.paddingTop).toBe('')
    expect(section?.style.paddingRight).toBe('')
    expect(section?.style.paddingBottom).toBe('')
    expect(section?.style.paddingLeft).toBe('')
  })

  it('renders a legacy doc document', async () => {
    respondWith(fixture('document.doc'))
    render(<OfficePreviewContent kind="doc" url="https://s/d" title="document.doc" />)

    await waitFor(() => expect(document.body.textContent).toContain('2026 年度产品规划'))
  })

  it('renders a pptx presentation', async () => {
    respondWith(fixture('presentation.pptx'))
    render(<OfficePreviewContent kind="pptx" url="https://s/p" title="presentation.pptx" />)

    await waitFor(() => expect(document.body.textContent).toContain('文档预览能力规划'))
  })

  it('shows an error state for a corrupt file', async () => {
    // 纯文本会被 SheetJS 当成 CSV 解析，用必须是 zip 的 docx 覆盖损坏分支。
    respondWith(Buffer.from('this is not an office document'))
    render(<OfficePreviewContent kind="docx" url="https://s/d" title="broken.docx" />)

    await waitFor(() => expect(screen.getByText('无法预览此文件')).toBeInTheDocument())
  })

  it('shows an error state when the file cannot be fetched', async () => {
    mockReadAccess.mockRejectedValue(new Error('network down'))
    render(<OfficePreviewContent kind="docx" url="https://s/d" title="document.docx" />)

    await waitFor(() => expect(screen.getByText('无法预览此文件')).toBeInTheDocument())
  })

  it('does not render docx altChunk HTML (renderAltChunks disabled)', async () => {
    respondWith(fixture('altchunk.docx'))
    const { container } = render(
      <OfficePreviewContent kind="docx" url="https://s/a" title="altchunk.docx" />,
    )

    await waitFor(() => expect(document.body.textContent).toContain('ALTCHUNK_BASE_TEXT'))
    expect(container.querySelectorAll('iframe')).toHaveLength(0)
    expect(document.body.textContent).not.toContain('ALTCHUNK_MARKER_CONTENT')
  })

  it('altChunk fixture is effective (docx-preview alone would render an iframe)', async () => {
    const { renderAsync } = await import('docx-preview')
    const body = document.createElement('div')
    const style = document.createElement('div')

    await renderAsync(fixture('altchunk.docx'), body, style, { renderAltChunks: true })
    expect(body.querySelectorAll('iframe').length).toBeGreaterThan(0)
  })

  it('sanitizes pptx HTML (strips scripts / iframes / handlers / javascript URLs)', () => {
    const dirty =
      '<div><script>window.x=1</script><iframe src="https://evil"></iframe>' +
      '<img src="x" onerror="window.y=1"><a href="javascript:window.z=1">go</a></div>'

    const clean = sanitizeOfficeHtml(dirty)
    expect(clean).not.toMatch(/<script|<iframe|onerror|javascript:/i)
  })

  it('counts nested table rows/cells toward the doc block budget', () => {
    const hugeTable = {
      kind: 'table' as const,
      rows: Array.from({ length: 500 }, (_, r) => ({
        cells: Array.from({ length: 10 }, (_, c) => ({
          blocks: [{ kind: 'paragraph' as const, runs: [{ text: `r${r}c${c}` }] }],
        })),
      })),
    }

    const { blocks, truncated } = takeDocBlocks([hugeTable], { remaining: 100 })
    expect(truncated).toBe(true)

    interface TreeNode {
      kind: string
      rows?: { cells?: { blocks?: TreeNode[] }[] }[]
    }
    let units = 0
    const walk = (list: TreeNode[]) => {
      for (const node of list) {
        units += 1
        if (node.kind !== 'table') continue
        for (const row of node.rows ?? []) {
          units += 1
          for (const cell of row.cells ?? []) {
            units += 1
            walk((cell.blocks ?? []) as TreeNode[])
          }
        }
      }
    }
    walk(blocks as unknown as TreeNode[])
    expect(units).toBeLessThanOrEqual(100)
  })
})

describe('CSV / TSV 分隔文本表格', () => {
  beforeEach(() => {
    mockReadAccess.mockReset()
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('renders UTF-8 CSV as a table with Chinese preserved', async () => {
    respondWith(new TextEncoder().encode('姓名,金额\n张三,128600.00\n'))
    render(<OfficePreviewContent kind="delimited" url="https://s/c" title="data.csv" />)

    await waitFor(() => expect(screen.getByText('姓名')).toBeInTheDocument())
    expect(screen.getByText('张三')).toBeInTheDocument()
    // CSV 单元格按字符串保留，金额不会丢小数
    expect(screen.getByText('128600.00')).toBeInTheDocument()
  })

  it('renders TSV as a table', async () => {
    respondWith(new TextEncoder().encode('姓名\t金额\n李四\t1\n'))
    render(<OfficePreviewContent kind="delimited" url="https://s/t" title="data.tsv" />)

    await waitFor(() => expect(screen.getByText('姓名')).toBeInTheDocument())
    expect(screen.getByText('李四')).toBeInTheDocument()
  })

  it('decodes GBK CSV (国内 Excel 导出) without mojibake', async () => {
    respondWith(
      Uint8Array.from([
        0xd0, 0xd5, 0xc3, 0xfb, 0x2c, 0xbd, 0xf0, 0xb6, 0xee, 0x0a, 0xd5, 0xc5, 0xc8, 0xfd, 0x2c,
        0x31, 0x0a,
      ]),
    )
    render(<OfficePreviewContent kind="delimited" url="https://s/g" title="gbk.csv" />)

    await waitFor(() => expect(screen.getByText('姓名')).toBeInTheDocument())
    expect(screen.getByText('张三')).toBeInTheDocument()
  })

  it('strips the UTF-8 BOM from the first header cell', async () => {
    respondWith(new TextEncoder().encode('\uFEFF姓名,金额\n张三,1\n'))
    render(<OfficePreviewContent kind="delimited" url="https://s/b" title="bom.csv" />)

    await waitFor(() => expect(screen.getByText('姓名')).toBeInTheDocument())
    expect(screen.queryByText('\uFEFF姓名')).toBeNull()
  })

  it('renders an xlsm workbook as a table', async () => {
    const XLSX = await import('@e965/xlsx')
    const sheet = XLSX.utils.aoa_to_sheet([
      ['部门', '人数'],
      ['销售', 12],
    ])
    const book = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(book, sheet, 'Sheet1')
    const out = XLSX.write(book, { bookType: 'xlsm', type: 'array' })
    respondWith(new Uint8Array(out))
    render(<OfficePreviewContent kind="spreadsheet" url="https://s/m" title="macro.xlsm" />)

    await waitFor(() => expect(screen.getByText('部门')).toBeInTheDocument())
    expect(screen.getByText('销售')).toBeInTheDocument()
  })

  // 1500 行工作簿的生成 + 1000 行 DOM 渲染是纯 CPU 工作：并行门禁下实测 1.2–5.7s
  // （其中一次被默认 5s 用例超时截断），默认预算余量不足一半，单给这个用例放宽一档。
  it('only materialises the visible range for a large workbook', { timeout: 20_000 }, async () => {
    const XLSX = await import('@e965/xlsx')
    const rows = Array.from({ length: 1500 }, (_, i) => [`r${i}`, i])
    const sheet = XLSX.utils.aoa_to_sheet(rows)
    const book = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(book, sheet, 'Sheet1')
    const out = XLSX.write(book, { bookType: 'xlsx', type: 'array' })
    respondWith(new Uint8Array(out))
    render(<OfficePreviewContent kind="spreadsheet" url="https://s/big" title="big.xlsx" />)

    await waitFor(
      () =>
        expect(
          screen.getByText('仅显示前 1000 行、100 列；完整内容请下载查看'),
        ).toBeInTheDocument(),
      { timeout: 10_000 },
    )
    expect(screen.getByRole('rowheader', { name: '1000', exact: true })).toBeInTheDocument()
    expect(screen.queryByRole('rowheader', { name: '1001', exact: true })).toBeNull()
  })
})

describe('decodeDelimitedText', () => {
  it('decodes UTF-8 and strips BOM', () => {
    const encoded = new TextEncoder().encode('\uFEFF姓名,金额\n张三,1\n')
    expect(decodeDelimitedText(encoded.buffer as ArrayBuffer)).toBe('姓名,金额\n张三,1\n')
  })
})

describe('columnLabel', () => {
  it('maps 0-based column indexes to Excel labels up to MAX_COLS', () => {
    expect(columnLabel(0)).toBe('A')
    expect(columnLabel(25)).toBe('Z')
    expect(columnLabel(26)).toBe('AA')
    expect(columnLabel(27)).toBe('AB')
    expect(columnLabel(99)).toBe('CV')
  })
})
