import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import OfficePreviewContent from '@/components/attachment-preview/office-preview-content'

const here = dirname(fileURLToPath(import.meta.url))
const fixturesDir = join(here, '..', 'fixtures', 'office')
const fixture = (name: string) => readFileSync(join(fixturesDir, name))

const { mockReadAccess } = vi.hoisted(() => ({ mockReadAccess: vi.fn() }))
vi.mock('@/services/agent-client', () => ({
  getClient: () => ({ file: { readAccess: mockReadAccess } }),
}))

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
})
