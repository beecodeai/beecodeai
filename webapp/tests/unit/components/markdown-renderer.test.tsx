/**
 * markdown-renderer.test.ts — 统一 Markdown 渲染器单元测试 (TDD)
 *
 * 测试意图：验证 MarkdownRenderer 的核心功能
 * 1) 基本 Markdown 渲染
 * 2) 表格渲染（带边框和滚动）
 * 3) 代码块渲染（带语法高亮）
 * 4) 行内代码渲染
 * 5) Mermaid 图表渲染
 * 6) 图片预览
 * 7) mention://attachment/ 协议解析
 * 8) 链接点击处理（openLink）
 */

import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useActionSheetStore } from '@/components/attachment-preview/action-sheet-store'
import { ImageSizeContext, MarkdownContent } from '@/components/markdown/markdown-content'
import { MarkdownRenderer } from '@/components/markdown/markdown-renderer'
import { MermaidCacheContext } from '@/components/markdown/mermaid-block'
import { pullRequestProjectionKey } from '@/services/pull-request-projection'

const { mockCreateAccessUrl, mockFileRead, mockReadAccess, mockToastError } = vi.hoisted(() => ({
  mockCreateAccessUrl: vi.fn(),
  mockFileRead: vi.fn(),
  mockReadAccess: vi.fn(),
  mockToastError: vi.fn(),
}))
vi.mock('sonner', () => ({ toast: { error: mockToastError } }))
vi.mock('@/services/agent-client', () => ({
  getClient: () => ({
    file: { createAccessUrl: mockCreateAccessUrl, readAccess: mockReadAccess },
    attachment: { read: vi.fn() },
  }),
}))

// Mock openLink / openAttachment
const mockOpenLink = vi.fn()
const mockOpenAttachment = vi.fn()
const { mockRenderMermaid } = vi.hoisted(() => ({
  mockRenderMermaid: vi.fn(),
}))
vi.mock('@/utils/open-link', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/open-link')>()),
  openLink: (...args: unknown[]) => mockOpenLink(...args),
  openAttachment: (...args: unknown[]) => mockOpenAttachment(...args),
}))
vi.mock('@/lib/mermaid', () => ({
  renderMermaid: (...args: unknown[]) => mockRenderMermaid(...args),
}))

describe('MarkdownRenderer', () => {
  beforeEach(() => {
    useActionSheetStore.getState().close()
    mockOpenLink.mockClear()
    mockOpenAttachment.mockClear()
    mockCreateAccessUrl.mockReset()
    mockFileRead.mockReset()
    mockReadAccess.mockReset()
    mockToastError.mockReset()
    mockCreateAccessUrl.mockImplementation(async (ref: string) => ({
      accessPath: `/api/file/access/${encodeURIComponent(ref)}`,
    }))
    mockRenderMermaid.mockReset()
    mockRenderMermaid.mockResolvedValue('<svg data-testid="mermaid-diagram"></svg>')
  })

  describe('基本渲染', () => {
    it('临时凭证链接使用普通附件渲染，不推断删除状态', () => {
      render(<MarkdownRenderer content="[🎫 account.env](mention://attachment/1.env)" />)

      expect(screen.getByRole('link', { name: '🎫 account.env' })).toBeInTheDocument()
      expect(screen.queryByText('已随任务删除')).not.toBeInTheDocument()
    })

    it('渲染普通文本', () => {
      render(<MarkdownRenderer content="Hello World" />)
      expect(screen.getByText('Hello World')).toBeInTheDocument()
    })

    it('渲染标题', () => {
      const content = '# 一级\n\n正文\n\n## 二级\n\n正文\n\n### 三级\n\n正文\n\n###### 六级'
      const { container } = render(<MarkdownRenderer content={content} />)
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('一级')
      expect(screen.getByRole('heading', { level: 2 })).toHaveTextContent('二级')
      expect(screen.getByRole('heading', { level: 3 })).toHaveTextContent('三级')
      expect(screen.getByRole('heading', { level: 6 })).toHaveTextContent('六级')
      expect(container.querySelector('.markdown-body')).toHaveClass('prose', 'max-w-none')
    })

    it('渲染粗体和斜体', () => {
      render(<MarkdownRenderer content="**粗体** 和 *斜体*" />)
      expect(screen.getByText('粗体')).toHaveProperty('tagName', 'STRONG')
      expect(screen.getByText('斜体')).toHaveProperty('tagName', 'EM')
    })
  })

  describe('CJK 标点相邻的强调与删除线', () => {
    it('结束标记紧挨中文标点、外侧是汉字时仍渲染加粗', () => {
      render(<MarkdownRenderer content="记在**开机任务（计划任务）**里" />)
      expect(screen.getByText('开机任务（计划任务）')).toHaveProperty('tagName', 'STRONG')
    })

    it('开头标记后紧跟中文标点、外侧是汉字时仍渲染加粗', () => {
      render(<MarkdownRenderer content="这是**（重点）**事项" />)
      expect(screen.getByText('（重点）')).toHaveProperty('tagName', 'STRONG')
    })

    it('结束标记紧挨中文标点、外侧是汉字时仍渲染删除线', () => {
      render(<MarkdownRenderer content="中文~~（备注）~~后" />)
      expect(screen.getByText('（备注）')).toHaveProperty('tagName', 'DEL')
    })

    it('单个波浪号不渲染删除线', () => {
      render(<MarkdownRenderer content="中文~文字~中文 与 0.4~2.7s" />)
      expect(screen.queryByText('文字')).not.toBeInTheDocument()
      expect(screen.getByText('中文~文字~中文 与 0.4~2.7s')).toBeInTheDocument()
    })

    it('转义后的星号保持字面文本', () => {
      render(<MarkdownRenderer content={'中文\\*\\*（备注）\\*\\*后'} />)
      expect(screen.getByText('中文**（备注）**后')).toBeInTheDocument()
    })

    it('纯英文同类写法行为不变', () => {
      render(<MarkdownRenderer content={'a**"b"**c'} />)
      expect(screen.getByText('a**"b"**c')).toBeInTheDocument()
    })
  })

  describe('数学公式', () => {
    it('单个美元原样渲染，不再解析为行内公式', () => {
      const { container } = render(<MarkdownRenderer content="能量公式 $E = mc^2$ 很重要" />)

      expect(container.querySelector('.katex')).not.toBeInTheDocument()
      expect(screen.getByText('能量公式 $E = mc^2$ 很重要')).toBeInTheDocument()
    })

    it('美元变量不被解析为公式', () => {
      const { container } = render(<MarkdownRenderer content="变量 $HOME 和 $USER" />)

      expect(container.querySelector('.katex')).not.toBeInTheDocument()
      expect(screen.getByText('变量 $HOME 和 $USER')).toBeInTheDocument()
    })

    it('双美元渲染行内公式并保留前后正文', () => {
      const { container } = render(<MarkdownRenderer content="能量公式 $$E = mc^2$$ 很重要" />)

      expect(container.querySelector('p')).toHaveTextContent('能量公式')
      expect(container.querySelector('p')).toHaveTextContent('很重要')
      expect(container.querySelector('.katex')).toBeInTheDocument()
      expect(container.querySelector('annotation')).toHaveTextContent('E = mc^2')
    })

    it('渲染独立块级矩阵公式', () => {
      const { container } = render(
        <MarkdownRenderer content={'$$\n\\begin{matrix}a & b \\\\ c & d\\end{matrix}\n$$'} />,
      )

      expect(container.querySelector('.katex-display')).toBeInTheDocument()
      expect(container.querySelector('annotation')).toHaveTextContent(
        '\\begin{matrix}a & b \\\\ c & d\\end{matrix}',
      )
    })

    it('在 GFM 表格中渲染公式', () => {
      const { container } = render(<MarkdownRenderer content={'| 公式 |\n| --- |\n| $$x^2$$ |'} />)

      expect(screen.getByRole('table')).toBeInTheDocument()
      expect(container.querySelector('.katex')).toBeInTheDocument()
    })

    it('不解析行内代码和 fenced code 中的美元符号', () => {
      const { container } = render(<MarkdownRenderer content={'`$x$`\n\n```text\n$y$\n```'} />)

      expect(container.querySelector('.katex')).not.toBeInTheDocument()
      expect(screen.getByText('$x$')).toBeInTheDocument()
      expect(screen.getByText('$y$')).toBeInTheDocument()
    })

    it('保留转义的美元符号文本', () => {
      const { container } = render(<MarkdownRenderer content={'价格是 \\$20'} />)

      expect(container.querySelector('.katex')).not.toBeInTheDocument()
      expect(screen.getByText('价格是 $20')).toBeInTheDocument()
    })

    it('无效公式显示源码且不影响后续正文', () => {
      const { container } = render(<MarkdownRenderer content={'错误 $$\\frac{1}{$$ 后续正文'} />)

      expect(container.querySelector('.katex-error')).toHaveTextContent('\\frac{1}{')
      expect(container.querySelector('p')).toHaveTextContent('后续正文')
    })

    it('未闭合公式先显示原文，闭合后渲染公式', () => {
      const { container, rerender } = render(<MarkdownRenderer content="计算 $$x + 1" />)

      expect(container.querySelector('.katex')).not.toBeInTheDocument()
      expect(screen.getByText(/\$\$x \+ 1/)).toBeInTheDocument()

      rerender(<MarkdownRenderer content="计算 $$x + 1$$" />)
      expect(container.querySelector('.katex')).toBeInTheDocument()
    })
  })

  describe('表格渲染', () => {
    it('渲染带边框的表格', () => {
      const content = `
| 列1 | 列2 |
|-----|-----|
| A   | B   |
`
      render(<MarkdownRenderer content={content} />)
      const table = screen.getByRole('table')
      expect(table).toBeInTheDocument()
      expect(table).toHaveClass('border-collapse', 'border', 'border-border')
    })

    it('表格容器支持水平滚动', () => {
      const content = `
| 非常长的列名1 | 非常长的列名2 | 非常长的列名3 |
|---------------|---------------|---------------|
| A             | B             | C             |
`
      render(<MarkdownRenderer content={content} />)
      const tableContainer = screen.getByRole('table').parentElement
      expect(tableContainer).toHaveClass('overflow-x-auto', 'not-prose')
    })

    it('渲染表头和表体', () => {
      const content = `
| 姓名 | 年龄 |
|------|------|
| 张三 | 25   |
| 李四 | 30   |
`
      render(<MarkdownRenderer content={content} />)
      expect(screen.getByRole('columnheader', { name: '姓名' })).toBeInTheDocument()
      expect(screen.getByRole('columnheader', { name: '年龄' })).toBeInTheDocument()
      expect(screen.getByRole('cell', { name: '张三' })).toBeInTheDocument()
      expect(screen.getByRole('cell', { name: '李四' })).toBeInTheDocument()
    })
  })

  describe('代码块渲染', () => {
    it('渲染带语言标识的代码块', () => {
      const content = '```javascript\nconst x = 1;\n```'
      render(<MarkdownRenderer content={content} />)
      expect(screen.getByText('javascript')).toBeInTheDocument()
      expect(screen.getByText('const x = 1;')).toBeInTheDocument()
    })

    it('代码块支持复制功能', () => {
      const content = '```python\nprint("hello")\n```'
      render(<MarkdownRenderer content={content} />)
      expect(screen.getByText('复制')).toBeInTheDocument()
    })

    it('代码块显示行数', () => {
      const content = '```bash\nline1\nline2\nline3\n```'
      render(<MarkdownRenderer content={content} />)
      expect(screen.getByText('3 行')).toBeInTheDocument()
    })

    it('代码块主体使用 muted 背景', () => {
      const content = '```javascript\nconst x = 1;\n```'
      render(<MarkdownRenderer content={content} />)
      const pre = screen.getByText('const x = 1;').closest('pre')
      expect(pre).toHaveClass('bg-muted')
      expect(screen.getByText('const x = 1;').closest('.not-prose')).toBeInTheDocument()
    })
  })

  describe('行内代码渲染', () => {
    it('渲染行内代码', () => {
      render(<MarkdownRenderer content="使用 `console.log()` 调试" />)
      expect(screen.getByText('console.log()')).toHaveClass('font-mono', 'not-prose')
    })
  })

  it('附件图片重挂时用已加载的尺寸占位，仍重新解析访问地址', async () => {
    const sizes = new Map()
    const mount = () =>
      render(
        <ImageSizeContext.Provider value={sizes}>
          <MarkdownRenderer content="![图片](mention://attachment/5.png)" />
        </ImageSizeContext.Provider>,
      )
    const first = mount()
    const image = await screen.findByRole('img', { name: '图片' })
    Object.defineProperties(image, { naturalWidth: { value: 1080 }, naturalHeight: { value: 720 } })
    fireEvent.load(image)
    first.unmount()
    mockCreateAccessUrl.mockImplementationOnce(() => new Promise(() => {}))
    mount()
    const placeholder = screen.getByRole('img')
    expect(placeholder).toHaveAttribute('width', '1080')
    expect(placeholder).toHaveAttribute('height', '720')
    expect(placeholder).not.toHaveAttribute('src')
    expect(mockCreateAccessUrl).toHaveBeenCalledTimes(2)
  })

  describe('Mermaid 图表', () => {
    it('默认渲染 Mermaid 图表 SVG', async () => {
      const content = '```mermaid\ngraph TD\n  A-->B\n```'
      render(<MarkdownRenderer content={content} />)
      const diagram = await screen.findByTestId('mermaid-diagram')
      expect(diagram).toBeInTheDocument()
      expect(diagram.closest('.not-prose')).toBeInTheDocument()
      expect(mockRenderMermaid).toHaveBeenCalledOnce()
    })

    it('虚拟行重挂首帧直接显示图表，区分同文图块并在原文变化后重新渲染', async () => {
      const cache = new Map()
      const graph = '```mermaid\ngraph TD\n  A-->B\n```'
      const mount = (content: string) =>
        render(
          <MermaidCacheContext.Provider value={cache}>
            <MarkdownRenderer content={content} imagePreviewKeyPrefix="event-1" />
          </MermaidCacheContext.Provider>,
        )
      const content = [graph, graph].join('\n\n')
      const first = mount(content)
      await waitFor(() => expect(screen.getAllByTestId('mermaid-diagram')).toHaveLength(2))
      expect(cache.size).toBe(2)
      first.unmount()
      const second = mount(content)
      expect(screen.getAllByTestId('mermaid-diagram')).toHaveLength(2)
      expect(mockRenderMermaid).toHaveBeenCalledTimes(2)
      second.unmount()
      mount(graph.replace('A-->B', 'A-->C'))
      await screen.findByTestId('mermaid-diagram')
      expect(mockRenderMermaid).toHaveBeenCalledTimes(3)
    })

    it('禁用 Mermaid 时显示代码块', () => {
      const content = '```mermaid\ngraph TD\n  A-->B\n```'
      render(<MarkdownRenderer content={content} enableMermaid={false} />)
      expect(screen.getByText('mermaid')).toBeInTheDocument()
    })

    it('语言名大小写不敏感', async () => {
      const content = '```Mermaid\ngraph TD\n  A-->B\n```'
      render(<MarkdownRenderer content={content} />)
      expect(await screen.findByTestId('mermaid-diagram')).toBeInTheDocument()
    })
  })

  describe('默认全屏预览宿主', () => {
    it('没有宿主 onPreviewRequest 时图片不打开本地弹窗', () => {
      render(
        <MarkdownRenderer content="![图片](http://example.com/image.png)" enableImagePreview />,
      )

      expect(screen.queryByRole('button', { name: '图片' })).not.toBeInTheDocument()
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    })
  })

  describe('轻量只读模式', () => {
    it.each([
      ['外链', 'https://example.com'],
      ['附件', 'mention://attachment/2.pdf'],
      ['提及', 'mention://agent/1'],
    ])('只读下 %s 链接点击只弹复制链接 Sheet', (text, href) => {
      render(<MarkdownRenderer content={`[${text}](${href})`} readonly />)

      fireEvent.click(screen.getByText(text))

      expect(useActionSheetStore.getState().target).toEqual({
        kind: 'link',
        href,
        label: text,
        actions: ['copy-link'],
      })
    })

    it('只读下 mermaid / svg 按普通代码块渲染，不渲染图表', () => {
      render(
        <MarkdownRenderer
          content={'```mermaid\ngraph TD\n  A-->B\n```\n\n```svg\n<svg></svg>\n```'}
          readonly
        />,
      )

      expect(screen.getByText('mermaid')).toBeInTheDocument()
      expect(screen.getByText('svg')).toBeInTheDocument()
      expect(mockRenderMermaid).not.toHaveBeenCalled()
    })

    it('MarkdownContent readonly 直接使用时 mermaid / svg 也按普通代码块渲染（技能说明页路径）', () => {
      render(
        <MarkdownContent
          content={'```mermaid\ngraph TD\n  A-->B\n```\n\n```svg\n<svg></svg>\n```'}
          readonly
        />,
      )

      expect(screen.getByText('mermaid')).toBeInTheDocument()
      expect(screen.getByText('svg')).toBeInTheDocument()
      expect(mockRenderMermaid).not.toHaveBeenCalled()
    })
  })

  describe('统一附件预览请求', () => {
    it('将图片点击委托为 image target，而不是在 MarkdownRenderer 内打开弹窗', () => {
      const onPreviewRequest = vi.fn()
      render(
        <MarkdownRenderer
          content="![图片](http://example.com/image.png)"
          enableImagePreview
          onPreviewRequest={onPreviewRequest}
        />,
      )

      fireEvent.click(screen.getByRole('button', { name: '图片' }))

      expect(onPreviewRequest).toHaveBeenCalledWith({
        kind: 'image',
        url: 'http://example.com/image.png',
        alt: '图片',
      })
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    })

    it('为任务级图片预览提供稳定的 Markdown 位置标识', () => {
      const onPreviewRequest = vi.fn()
      render(
        <MarkdownRenderer
          content="前文 ![图片](http://example.com/image.png)"
          enableImagePreview
          imagePreviewKeyPrefix="event-8"
          onPreviewRequest={onPreviewRequest}
        />,
      )

      fireEvent.click(screen.getByRole('button', { name: '图片' }))

      expect(onPreviewRequest).toHaveBeenCalledWith(
        expect.objectContaining({ galleryKey: 'event-8:3' }),
      )
    })

    it('非下载扩展名的 Markdown 附件点击发出预览请求（MIME 由面板内判定）', () => {
      const onPreviewRequest = vi.fn()
      render(
        <MarkdownRenderer
          content="[笔记](mention://attachment/3.md)"
          onPreviewRequest={onPreviewRequest}
        />,
      )

      fireEvent.click(screen.getByText('笔记'))

      expect(onPreviewRequest).toHaveBeenCalledWith({
        kind: 'text',
        attachmentSrc: 'mention://attachment/3.md',
        filename: '笔记.md',
        typeFilename: '3.md',
      })
      expect(mockOpenAttachment).not.toHaveBeenCalled()
    })

    it('存储 .pdf 附件点击直接发出内嵌预览请求，链接文字后缀不影响', () => {
      const onPreviewRequest = vi.fn()
      render(
        <MarkdownRenderer
          content="[笔记.md](mention://attachment/2.pdf)"
          onPreviewRequest={onPreviewRequest}
        />,
      )

      fireEvent.click(screen.getByText('笔记.md'))

      expect(onPreviewRequest).toHaveBeenCalledWith({
        kind: 'text',
        attachmentSrc: 'mention://attachment/2.pdf',
        filename: '笔记.pdf',
        typeFilename: '2.pdf',
      })
      expect(mockOpenAttachment).not.toHaveBeenCalled()
    })

    it('binary extension attachments still route through the preview panel', () => {
      const onPreviewRequest = vi.fn()
      render(
        <MarkdownRenderer
          content="[二进制附件](mention://attachment/4.bin)"
          onPreviewRequest={onPreviewRequest}
        />,
      )

      fireEvent.click(screen.getByText('二进制附件'))

      expect(onPreviewRequest).toHaveBeenCalledWith({
        kind: 'text',
        attachmentSrc: 'mention://attachment/4.bin',
        filename: '二进制附件',
        typeFilename: '4.bin',
      })
      expect(mockOpenAttachment).not.toHaveBeenCalled()
    })
  })

  describe('mention://attachment/ 协议', () => {
    it('缺少批量映射时为图片按需换取 access URL', async () => {
      const content = '![图片](mention://attachment/5.png)'
      render(<MarkdownRenderer content={content} />)
      const img = await screen.findByRole('img', { name: '图片' })
      expect(img).toHaveAttribute('src', expect.stringContaining('/api/file/access/'))
      expect(mockCreateAccessUrl).toHaveBeenCalledWith('mention://attachment/5.png')
    })

    it('已有批量映射时图片直接消费映射且不逐图请求', () => {
      const ref = 'mention://attachment/5.png'
      render(
        <MarkdownRenderer
          content={`![图片](${ref})`}
          fileAccessPaths={{ [ref]: '/api/file/access/mapped-image' }}
        />,
      )

      expect(screen.getByRole('img', { name: '图片' })).toHaveAttribute(
        'src',
        expect.stringContaining('/api/file/access/mapped-image'),
      )
      expect(mockCreateAccessUrl).not.toHaveBeenCalled()
    })

    it('投影链接失效时内联图重签一次并重新加载', async () => {
      const ref = 'mention://attachment/5.png'
      mockCreateAccessUrl.mockResolvedValueOnce({
        accessPath:
          'https://server.test/api/file/access/resigned?accessToken=1.1700000000.TEST_ONLY_FAKE_token',
      })
      render(
        <MarkdownRenderer
          content={`![图片](${ref})`}
          fileAccessPaths={{
            [ref]: 'https://server.test/api/file/access/stale?accessToken=1.1.TEST_ONLY_FAKE_token',
          }}
        />,
      )

      const stale = screen.getByRole('img', { name: '图片' })
      expect(stale).toHaveAttribute('src', expect.stringContaining('stale'))
      fireEvent.error(stale)

      await waitFor(() =>
        expect(screen.getByRole('img', { name: '图片' })).toHaveAttribute(
          'src',
          expect.stringContaining('resigned'),
        ),
      )
      expect(mockCreateAccessUrl).toHaveBeenCalledWith(ref)

      // 同一次挂载只重签一次：重试后的图再失败就落到不可预览，不再请求。
      fireEvent.error(screen.getByRole('img', { name: '图片' }))
      expect(await screen.findByText('无法预览此图片')).toBeInTheDocument()
      expect(mockCreateAccessUrl).toHaveBeenCalledTimes(1)
    })

    it('图片 ref 变化后忽略旧 access URL 的迟到结果', async () => {
      let resolveA: ((value: { accessPath: string }) => void) | undefined
      let resolveB: ((value: { accessPath: string }) => void) | undefined
      mockCreateAccessUrl.mockImplementation(
        (ref: string) =>
          new Promise((resolve) => {
            if (ref.includes('11111111-1111-4111-8111-111111111111')) resolveA = resolve
            else resolveB = resolve
          }),
      )
      const { rerender } = render(
        <MarkdownRenderer content="![图片](mention://attachment/6.png)" />,
      )
      rerender(<MarkdownRenderer content="![图片](mention://attachment/7.png)" />)
      await waitFor(() => expect(mockCreateAccessUrl).toHaveBeenCalledTimes(2))

      resolveB?.({ accessPath: '/api/file/access/b' })
      await waitFor(() =>
        expect(screen.getByRole('img', { name: '图片' })).toHaveAttribute(
          'src',
          expect.stringContaining('/api/file/access/b'),
        ),
      )
      resolveA?.({ accessPath: '/api/file/access/a' })
      await waitFor(() =>
        expect(screen.getByRole('img', { name: '图片' })).toHaveAttribute(
          'src',
          expect.stringContaining('/api/file/access/b'),
        ),
      )
    })

    it('解析文件 mention://attachment/ 链接', () => {
      const content = '[查看结果](mention://attachment/8.json)'
      render(<MarkdownRenderer content={content} />)
      const link = screen.getByText('查看结果')
      expect(link).toHaveAttribute('href', expect.stringContaining('attachment/8.json'))
    })

    it('无宿主时预览类附件点击转交操作 Sheet，不直接取出外部 URL', () => {
      render(<MarkdownRenderer content="[下载文件](mention://attachment/9.bin)" />)

      fireEvent.click(screen.getByText('下载文件'))

      expect(useActionSheetStore.getState().target).toEqual({
        kind: 'file',
        attachmentSrc: 'mention://attachment/9.bin',
        filename: '下载文件',
        typeFilename: '9.bin',
        actions: ['preview', 'download', 'copy-link', 'copy-reference'],
      })
      expect(mockOpenAttachment).not.toHaveBeenCalled()
    })

    it('同时处理图片和文件链接', async () => {
      const content = '![截图](mention://attachment/10.png)  [报告](mention://attachment/11.md)'
      render(<MarkdownRenderer content={content} />)
      const img = await screen.findByAltText('截图')
      expect(img).toHaveAttribute('src', expect.stringContaining('/api/file/access/'))
      const link = screen.getByText('报告')
      expect(link).toHaveAttribute('href', expect.stringContaining('attachment/11.md'))
    })

    it('存储 .md 附件点击发出预览请求（链接文字扩展名不影响）', () => {
      // 链接文字 ".txt"，但存储文件是 .md → 点击不判定，MIME 由面板内响应决定
      const onPreviewRequest = vi.fn()
      const content = '[笔记.txt](mention://attachment/12.md)'
      render(<MarkdownRenderer content={content} onPreviewRequest={onPreviewRequest} />)
      const link = screen.getByText('笔记.txt')
      fireEvent.click(link)
      expect(onPreviewRequest).toHaveBeenCalledWith({
        kind: 'text',
        attachmentSrc: 'mention://attachment/12.md',
        filename: '笔记.md',
        typeFilename: '12.md',
      })
      expect(mockOpenAttachment).not.toHaveBeenCalled()
    })

    it('存储 .pdf 附件点击进入内嵌预览面板', () => {
      const onPreviewRequest = vi.fn()
      const content = '[报告.pdf](mention://attachment/13.pdf)'
      render(<MarkdownRenderer content={content} onPreviewRequest={onPreviewRequest} />)
      fireEvent.click(screen.getByText('报告.pdf'))
      expect(onPreviewRequest).toHaveBeenCalledWith({
        kind: 'text',
        attachmentSrc: 'mention://attachment/13.pdf',
        filename: '报告.pdf',
        typeFilename: '13.pdf',
      })
      expect(mockOpenAttachment).not.toHaveBeenCalled()
    })

    it('会话详情页 download 模式：媒体文件链接只给文件动作，不含预览', () => {
      render(
        <MarkdownRenderer
          content="[演示视频](mention://attachment/20.mp4)"
          fileAttachmentMode="download"
        />,
      )
      fireEvent.click(screen.getByText('演示视频'))
      expect(useActionSheetStore.getState().target).toEqual({
        kind: 'file',
        attachmentSrc: 'mention://attachment/20.mp4',
        filename: '演示视频.mp4',
        typeFilename: '20.mp4',
        actions: ['download', 'copy-link', 'copy-reference'],
      })
      expect(mockOpenAttachment).not.toHaveBeenCalled()
    })
  })

  describe('mention://taskevent/ 协议', () => {
    it('解析事件引用为结构化 taskId/eventId 并保留点击', () => {
      const onMentionClick = vi.fn()
      render(
        <MarkdownRenderer
          content="[子任务「权限校验接口实现」提交成果：实施 → 审查](mention://taskevent/43441/98765)"
          onMentionClick={onMentionClick}
        />,
      )

      fireEvent.click(
        screen.getByRole('link', { name: '子任务「权限校验接口实现」提交成果：实施 → 审查' }),
      )

      expect(onMentionClick).toHaveBeenCalledWith({
        type: 'taskevent',
        taskId: 43441,
        eventId: 98765,
      })
    })

    it.each([
      'mention://taskevent/12',
      'mention://taskevent/12/34/56',
      'mention://taskevent/a/34',
      'mention://taskevent/12/b',
      'mention://taskevent/0/1',
      'mention://taskevent/12/0',
    ])('非法事件引用 %s 不当作可点击 mention', (href) => {
      const onMentionClick = vi.fn()
      render(<MarkdownRenderer content={`[事件](${href})`} onMentionClick={onMentionClick} />)

      fireEvent.click(screen.getByText('事件'))

      expect(onMentionClick).not.toHaveBeenCalled()
    })

    it('既有四类 mention 的点击载荷形状不变', () => {
      const onMentionClick = vi.fn()
      render(
        <MarkdownRenderer content="[任务](mention://task/7)" onMentionClick={onMentionClick} />,
      )

      fireEvent.click(screen.getByRole('link', { name: '任务' }))

      expect(onMentionClick).toHaveBeenCalledWith({ type: 'task', id: '7' })
    })
  })
  describe('mention://user/ 协议', () => {
    it('有 onMentionClick 时用户 mention 可点并回传 user 载荷', () => {
      const onMentionClick = vi.fn()
      render(
        <MarkdownRenderer content="[@张三](mention://user/9)" onMentionClick={onMentionClick} />,
      )

      fireEvent.click(screen.getByRole('link', { name: '@张三' }))

      expect(onMentionClick).toHaveBeenCalledWith({ type: 'user', id: '9' })
    })

    it('没有 onMentionClick 时用户 mention 渲染为普通文本、不是链接', () => {
      render(<MarkdownRenderer content="[@张三](mention://user/9)" />)

      expect(screen.getByText('@张三')).toBeInTheDocument()
      expect(screen.queryByRole('link', { name: '@张三' })).not.toBeInTheDocument()
    })

    it('没有 onMentionClick 时智能体与任务 mention 也渲染为普通文本', () => {
      render(<MarkdownRenderer content="[@worker](mention://agent/2) [任务](mention://task/7)" />)

      expect(screen.queryByRole('link', { name: '@worker' })).not.toBeInTheDocument()
      expect(screen.queryByRole('link', { name: '任务' })).not.toBeInTheDocument()
    })
  })

  describe('mention://team/ 协议', () => {
    it('解析团队引用为可点的 team 载荷', () => {
      const onMentionClick = vi.fn()
      render(
        <MarkdownRenderer
          content="[beecodeai](mention://team/2)"
          onMentionClick={onMentionClick}
        />,
      )

      fireEvent.click(screen.getByRole('link', { name: 'beecodeai' }))

      expect(onMentionClick).toHaveBeenCalledWith({ type: 'team', id: '2' })
    })
  })

  describe('mention://memory/ 协议', () => {
    it('解析记忆引用为可点的 memory 载荷', () => {
      const onMentionClick = vi.fn()
      render(
        <MarkdownRenderer content="[记忆](mention://memory/88)" onMentionClick={onMentionClick} />,
      )

      fireEvent.click(screen.getByRole('link', { name: '记忆' }))

      expect(onMentionClick).toHaveBeenCalledWith({ type: 'memory', id: '88' })
    })
  })

  describe('链接渲染', () => {
    it('不将裸 URL 自动渲染为链接', () => {
      const url = 'https://example.com/docs'
      render(<MarkdownRenderer content={url} />)

      expect(screen.getByText(url)).toBeInTheDocument()
      expect(screen.queryByRole('link', { name: url })).not.toBeInTheDocument()
    })

    it('不将裸邮箱自动渲染为链接', () => {
      const email = 'hello@example.com'
      render(<MarkdownRenderer content={email} />)

      expect(screen.getByText(email)).toBeInTheDocument()
      expect(screen.queryByRole('link', { name: email })).not.toBeInTheDocument()
    })

    it('renders a supported PR link as a blue icon link and returns its exact identity', () => {
      const onPullRequestClick = vi.fn()
      const href = 'https://github.com/acme/app/pull/42?tab=files'
      const link = {
        href,
        canonicalUrl: 'https://github.com/acme/app/pull/42',
        platform: 'github',
        host: 'github.com',
        repositoryPath: 'acme/app',
        number: 42,
      }
      render(
        <MarkdownRenderer
          content={`[Fix login](${href})`}
          pullRequestLinks={[link]}
          onPullRequestClick={onPullRequestClick}
        />,
      )

      const button = screen.getByRole('button', {
        name: 'GitHub 变更 acme/app 42',
      })
      expect(button).toHaveClass('text-primary', 'font-medium')
      expect(button).toHaveTextContent('变更 #42')
      expect(button).not.toHaveTextContent('GitHub 变更')
      expect(screen.getByText('变更 #42')).toHaveClass('shrink-0', 'font-semibold')
      expect(screen.getByText('变更 #42').parentElement?.firstElementChild).toBe(
        screen.getByText('变更 #42'),
      )
      expect(button).not.toHaveClass('bg-muted/55', 'rounded-md')
      expect(button.querySelector('svg')).toBeInTheDocument()
      expect(button).not.toHaveTextContent('›')
      fireEvent.click(button)
      expect(onPullRequestClick).toHaveBeenCalledWith(link)
      expect(mockOpenLink).not.toHaveBeenCalled()
    })

    it('wraps a long repository path while keeping the PR number complete and prominent', () => {
      const href = 'https://gitee.com/acme/a-very-long-mobile-repository-name/pulls/987'
      render(
        <MarkdownRenderer
          content={`[Gitee PR](${href})`}
          pullRequestLinks={[
            {
              href,
              canonicalUrl: href,
              platform: 'gitee',
              host: 'gitee.com',
              repositoryPath: 'acme/a-very-long-mobile-repository-name',
              number: 987,
            },
          ]}
          onPullRequestClick={vi.fn()}
        />,
      )

      const button = screen.getByRole('button', {
        name: 'Gitee 变更 acme/a-very-long-mobile-repository-name 987',
      })
      expect(button).toHaveClass('max-w-full', 'items-start')
      expect(button).not.toHaveTextContent('Gitee 变更')
      expect(screen.getByText('变更 #987').parentElement?.firstElementChild).toBe(
        screen.getByText('变更 #987'),
      )
      const repository = screen.getByText('acme/a-very-long-mobile-repository-name')
      expect(repository.parentElement).toHaveClass('flex-wrap')
      expect(repository).toHaveClass('min-w-0', 'break-all')
      expect(repository).not.toHaveClass('truncate')
      expect(screen.getByText('变更 #987')).toHaveClass('shrink-0', 'font-semibold')
      expect(button).toHaveTextContent('变更 #987')
    })

    it('shows a GitLab MR number without its platform marker', () => {
      const href = 'https://gitlab.com/acme/app/-/merge_requests/17'
      render(
        <MarkdownRenderer
          content={`[GitLab MR](${href})`}
          pullRequestLinks={[
            {
              href,
              canonicalUrl: href,
              platform: 'gitlab',
              host: 'gitlab.com',
              repositoryPath: 'acme/app',
              number: 17,
            },
          ]}
          onPullRequestClick={vi.fn()}
        />,
      )

      const button = screen.getByRole('button', {
        name: 'GitLab 变更 acme/app 17',
      })
      expect(button).toHaveTextContent('变更 #17')
      expect(button).not.toHaveTextContent('!')
      expect(button).not.toHaveTextContent('GitLab 变更')
      expect(screen.getByText('变更 #17').parentElement?.firstElementChild).toBe(
        screen.getByText('变更 #17'),
      )
    })

    it.each([
      ['open', '进行中', 'text-emerald-600'],
      ['merged', '已合并', 'text-violet-600'],
      ['closed', '已关闭', 'text-muted-foreground'],
    ] as const)(
      'renders recorded %s state immediately after the PR number',
      (state, label, color) => {
        const href = 'https://github.com/acme/app/pull/42'
        render(
          <MarkdownRenderer
            content={`[PR](${href})`}
            pullRequestLinks={[
              {
                href,
                canonicalUrl: href,
                platform: 'github',
                host: 'github.com',
                repositoryPath: 'acme/app',
                number: 42,
                state,
                lastRefreshedAt: 1_700_000_000_000,
              },
            ]}
            onPullRequestClick={vi.fn()}
          />,
        )

        const number = screen.getByText('变更 #42')
        const status = screen.getByText(label)
        expect(status).toHaveClass(color)
        expect(number.nextElementSibling).toBe(status)
        expect(status.nextElementSibling).toHaveTextContent('·')
      },
    )

    it('derives status from the independent PR projection without changing the event link', () => {
      const href = 'https://github.com/acme/app/pull/42?tab=checks'
      const link = {
        href,
        canonicalUrl: 'https://github.com/acme/app/pull/42',
        platform: 'github',
        host: 'github.com',
        repositoryPath: 'acme/app',
        number: 42,
      } as const

      render(
        <MarkdownRenderer
          content={`[PR](${href})`}
          pullRequestLinks={[link]}
          pullRequestStates={{
            [pullRequestProjectionKey(link)]: {
              state: 'merged',
              lastRefreshedAt: 1_700_000_000_000,
            },
          }}
          onPullRequestClick={vi.fn()}
        />,
      )

      expect(screen.getByText('已合并')).toBeInTheDocument()
      expect(link).not.toHaveProperty('state')
    })

    it('shows a merging spinner and label ahead of the persistent state', () => {
      const href = 'https://github.com/acme/app/pull/42'
      const link = {
        href,
        canonicalUrl: href,
        platform: 'github',
        host: 'github.com',
        repositoryPath: 'acme/app',
        number: 42,
      } as const
      render(
        <MarkdownRenderer
          content={`[PR](${href})`}
          pullRequestLinks={[link]}
          pullRequestStates={{
            [pullRequestProjectionKey(link)]: {
              state: 'open',
              lastRefreshedAt: 1_700_000_000_000,
              merging: true,
            },
          }}
          onPullRequestClick={vi.fn()}
        />,
      )

      expect(screen.getByText('合并中')).toBeInTheDocument()
      expect(screen.queryByText('进行中')).not.toBeInTheDocument()
    })

    it('keeps an unmatched PR-shaped link as an ordinary link', () => {
      render(
        <MarkdownRenderer
          content="[PR](https://github.com/acme/app/pull/42)"
          pullRequestLinks={[]}
        />,
      )
      expect(screen.getByRole('link', { name: 'PR' })).toHaveAttribute(
        'href',
        'https://github.com/acme/app/pull/42',
      )
    })

    it('链接使用 openLink 工具函数处理点击', () => {
      render(<MarkdownRenderer content="[链接](https://example.com)" />)
      const link = screen.getByText('链接')
      expect(link).toHaveAttribute('href', 'https://example.com')
    })

    it('链接阻止默认导航并转交操作 Sheet', () => {
      render(<MarkdownRenderer content="[链接](https://example.com)" />)
      const link = screen.getByText('链接')

      const clickEvent = new MouseEvent('click', {
        bubbles: true,
        cancelable: true,
      })
      link.dispatchEvent(clickEvent)

      expect(useActionSheetStore.getState().target).toEqual({
        kind: 'link',
        href: 'https://example.com',
        label: '链接',
        actions: ['copy-link', 'open-in-browser'],
      })
      expect(mockOpenLink).not.toHaveBeenCalled()
    })

    it('有预览宿主时 http(s) 链接直接进预览（桌面 / 网页与手机同一行为）', () => {
      const onPreviewRequest = vi.fn()
      render(
        <MarkdownRenderer
          content="[产品页](https://example.com/product)"
          onPreviewRequest={onPreviewRequest}
        />,
      )

      fireEvent.click(screen.getByText('产品页'))

      expect(onPreviewRequest).toHaveBeenCalledWith({
        kind: 'url',
        url: 'https://example.com/product',
        label: '产品页',
      })
      expect(useActionSheetStore.getState().target).toBeNull()
    })

    it('有预览宿主时下载类链接不进 iframe，改给下载面板', () => {
      const onPreviewRequest = vi.fn()
      const href = 'https://files.example.test/dl/build/beecodeai-app-android.apk'
      render(
        <MarkdownRenderer
          content={`[Android 安装包](${href})`}
          onPreviewRequest={onPreviewRequest}
        />,
      )

      fireEvent.click(screen.getByText('Android 安装包'))

      expect(onPreviewRequest).not.toHaveBeenCalled()
      expect(useActionSheetStore.getState().target).toEqual({
        kind: 'link',
        href,
        label: 'Android 安装包',
        actions: ['download', 'copy-link'],
      })
    })

    it('无预览宿主时下载类链接给下载而不是访问网页', () => {
      const href = 'https://files.example.test/dl/build/setup.exe'
      render(<MarkdownRenderer content={`[安装程序](${href})`} />)

      fireEvent.click(screen.getByText('安装程序'))

      expect(useActionSheetStore.getState().target).toEqual({
        kind: 'link',
        href,
        label: '安装程序',
        actions: ['download', 'copy-link'],
      })
    })

    it('有预览宿主时 mailto 链接仍走操作面板', () => {
      const onPreviewRequest = vi.fn()
      render(
        <MarkdownRenderer
          content="[邮件](mailto:test@example.com)"
          onPreviewRequest={onPreviewRequest}
        />,
      )

      fireEvent.click(screen.getByText('邮件'))

      expect(onPreviewRequest).not.toHaveBeenCalled()
      expect(useActionSheetStore.getState().target).toEqual({
        kind: 'link',
        href: 'mailto:test@example.com',
        label: '邮件',
        actions: ['copy-email'],
      })
    })

    it('不处理 javascript: 协议链接', () => {
      render(<MarkdownRenderer content="[恶意链接](javascript:alert(1))" />)
      const link = screen.getByText('恶意链接')

      const clickEvent = new MouseEvent('click', {
        bubbles: true,
        cancelable: true,
      })
      link.dispatchEvent(clickEvent)

      // openLink 不应该被调用
      expect(mockOpenLink).not.toHaveBeenCalled()
    })

    it.each(['javascript:alert(1)', 'data:text/html,evil', 'vbscript:evil', 'blob:https://evil'])(
      '从 DOM 中移除非白名单协议 %s',
      (url) => {
        render(<MarkdownRenderer content={`[恶意链接](${url})`} />)
        expect(screen.getByText('恶意链接')).not.toHaveAttribute('href')
      },
    )

    it('mailto: 链接弹「复制链接 / 复制邮箱」Sheet', () => {
      render(<MarkdownRenderer content="[邮件](mailto:test@example.com)" />)
      const link = screen.getByText('邮件')

      const clickEvent = new MouseEvent('click', {
        bubbles: true,
        cancelable: true,
      })
      link.dispatchEvent(clickEvent)

      expect(useActionSheetStore.getState().target).toEqual({
        kind: 'link',
        href: 'mailto:test@example.com',
        label: '邮件',
        actions: ['copy-email'],
      })
      expect(mockOpenLink).not.toHaveBeenCalled()
    })
  })

  describe('链接右键菜单（桌面端）', () => {
    beforeEach(() => {
      useActionSheetStore.getState().close()
      ;(globalThis as { isTauri?: boolean }).isTauri = true
    })

    afterEach(() => {
      delete (globalThis as { isTauri?: boolean }).isTauri
      useActionSheetStore.getState().close()
    })

    it('桌面端右键外链阻止原生菜单并弹中文操作面板', () => {
      render(<MarkdownRenderer content="[链接](https://example.com)" />)
      const link = screen.getByText('链接')
      const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })

      link.dispatchEvent(event)

      expect(event.defaultPrevented).toBe(true)
      expect(useActionSheetStore.getState().target).toEqual({
        kind: 'link',
        href: 'https://example.com',
        label: '链接',
        actions: ['copy-link', 'open-in-browser'],
      })
    })

    it('Web/移动端右键不拦截原生菜单', () => {
      delete (globalThis as { isTauri?: boolean }).isTauri
      render(<MarkdownRenderer content="[链接](https://example.com)" />)
      const link = screen.getByText('链接')
      const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })

      link.dispatchEvent(event)

      expect(event.defaultPrevented).toBe(false)
      expect(useActionSheetStore.getState().target).toBeNull()
    })

    it('桌面端右键只读链接只给复制链接', () => {
      render(<MarkdownRenderer content="[链接](https://example.com)" readonly />)
      const link = screen.getByText('链接')
      const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })

      link.dispatchEvent(event)

      expect(event.defaultPrevented).toBe(true)
      expect(useActionSheetStore.getState().target).toEqual({
        kind: 'link',
        href: 'https://example.com',
        label: '链接',
        actions: ['copy-link'],
      })
    })

    it('桌面端右键文件引用给下载/复制动作', () => {
      render(<MarkdownRenderer content="[报告.pdf](mention://attachment/1.pdf)" />)
      const link = screen.getByText('报告.pdf')
      const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })

      link.dispatchEvent(event)

      expect(event.defaultPrevented).toBe(true)
      expect(useActionSheetStore.getState().target).toEqual({
        kind: 'file',
        attachmentSrc: 'mention://attachment/1.pdf',
        filename: '报告.pdf',
        typeFilename: '1.pdf',
        actions: ['download', 'copy-link', 'copy-reference'],
      })
    })
  })

  describe('GFM 扩展', () => {
    it('保留删除线渲染', () => {
      render(<MarkdownRenderer content="~~已完成~~" />)

      expect(screen.getByText('已完成').tagName).toBe('DEL')
    })

    it('单个波浪号不渲染为删除线，数值区间保持原样', () => {
      const { container } = render(
        <MarkdownRenderer content="四平台算完需要约 0.4~2.7s，而每次调平台 CLI/MCP 本身还要 0.3~1s。" />,
      )

      expect(container.querySelector('del')).not.toBeInTheDocument()
      expect(
        screen.getByText(/0\.4~2\.7s，而每次调平台 CLI\/MCP 本身还要 0\.3~1s/),
      ).toBeInTheDocument()
    })

    it('单个波浪号包裹文本不渲染为删除线', () => {
      const { container } = render(<MarkdownRenderer content="~there~ hello" />)

      expect(container.querySelector('del')).not.toBeInTheDocument()
      expect(screen.getByText('~there~ hello')).toBeInTheDocument()
    })

    it('保留任务列表渲染', () => {
      render(<MarkdownRenderer content="- [x] 已完成" />)

      expect(screen.getByRole('checkbox')).toBeChecked()
    })

    it('保留脚注渲染', () => {
      render(<MarkdownRenderer content={'说明[^1]\n\n[^1]: 脚注内容'} />)

      expect(screen.getByText('脚注内容')).toBeInTheDocument()
      expect(document.querySelector('[data-footnote-ref]')).toBeInTheDocument()
    })
  })

  describe('引用块渲染', () => {
    it('渲染引用块', () => {
      const content = '> 这是一段引用'
      render(<MarkdownRenderer content={content} />)
      const blockquote = screen.getByText('这是一段引用').closest('blockquote')
      expect(blockquote).toHaveClass('border-l-[3px]')
    })
  })

  describe('列表渲染', () => {
    it('渲染无序列表', () => {
      const content = '- 项目1\n- 项目2\n- 项目3'
      render(<MarkdownRenderer content={content} />)
      expect(screen.getByRole('list')).toHaveClass('list-disc')
    })

    it('渲染有序列表', () => {
      const content = '1. 第一项\n2. 第二项\n3. 第三项'
      render(<MarkdownRenderer content={content} />)
      expect(screen.getByRole('list')).toHaveClass('list-decimal')
    })
  })

  describe('内联 HTML 安全渲染', () => {
    it('渲染 <code> 而不是显示字面标签', () => {
      render(<MarkdownRenderer content="使用 <code>repo use</code> 命令" />)

      const code = screen.getByText('repo use')
      expect(code.tagName).toBe('CODE')
      expect(code).toHaveClass('font-mono')
    })

    it('渲染 kbd / sub / sup / br / strong', () => {
      const { container } = render(
        <MarkdownRenderer content="<kbd>Ctrl</kbd>H<sub>2</sub>O x<sup>2</sup><br><strong>粗</strong>" />,
      )

      expect(container.querySelector('kbd')).toHaveTextContent('Ctrl')
      expect(container.querySelector('sub')).toHaveTextContent('2')
      expect(container.querySelector('sup')).toHaveTextContent('2')
      expect(container.querySelector('br')).toBeInTheDocument()
      expect(screen.getByText('粗').tagName).toBe('STRONG')
    })

    it('script 按文字显示且不执行', () => {
      const { container } = render(<MarkdownRenderer content={'前 <script>alert(1)</script> 后'} />)

      expect(container.querySelector('script')).not.toBeInTheDocument()
      expect(container.textContent).toContain('<script>alert(1)</script>')
      expect(container.textContent).toContain('前')
      expect(container.textContent).toContain('后')
    })

    it('过滤 on* 事件属性', () => {
      const { container } = render(
        <MarkdownRenderer content={'<img src="https://example.com/x.png" onerror="alert(1)">'} />,
      )

      const img = container.querySelector('img')
      expect(img).not.toBeNull()
      expect(img?.getAttribute('onerror')).toBeNull()
    })

    it('a 的 href 缺失或协议不允许时按文字', () => {
      const unsafe = render(<MarkdownRenderer content={'<a href="javascript:alert(1)">点我</a>'} />)
      expect(unsafe.container.querySelector('a')).toBeNull()
      expect(unsafe.container.textContent).toContain('<a href="javascript:alert(1)">点我</a>')

      const noHref = render(<MarkdownRenderer content={'<a>无链接</a>'} />)
      expect(noHref.container.querySelector('a')).toBeNull()
      expect(noHref.container.textContent).toContain('<a>无链接</a>')
    })

    it('开启内联 HTML 后仍保留 mention 引用与 tel 链接', () => {
      const onMentionClick = vi.fn()
      render(
        <MarkdownRenderer
          content={'<code>repo use</code> [@A](mention://agent/1) [拨号](tel:10086)'}
          onMentionClick={onMentionClick}
        />,
      )

      expect(screen.getByText('repo use').tagName).toBe('CODE')
      fireEvent.click(screen.getByRole('link', { name: '@A' }))
      expect(onMentionClick).toHaveBeenCalledWith({ type: 'agent', id: '1' })

      fireEvent.click(screen.getByText('拨号'))
      expect(useActionSheetStore.getState().target).toEqual({
        kind: 'link',
        href: 'tel:10086',
        label: '拨号',
        actions: ['copy-phone'],
      })
    })

    it('块级 details / summary 可渲染', () => {
      const { container } = render(
        <MarkdownRenderer content={'<details><summary>展开</summary>内容</details>'} />,
      )

      expect(container.querySelector('details')).toBeInTheDocument()
      expect(container.querySelector('summary')).toHaveTextContent('展开')
      expect(container.querySelector('details')).toHaveTextContent('内容')
    })
  })

  describe('重渲染保持节点身份', () => {
    it('props 变化后表格与 PR chip 原地更新，不整类卸载重挂', () => {
      const href = 'https://github.com/acme/app/pull/42'
      const link = {
        href,
        canonicalUrl: href,
        platform: 'github',
        host: 'github.com',
        repositoryPath: 'acme/app',
        number: 42,
      }
      const content = [
        '| 列一 | 列二 |',
        '| --- | --- |',
        '| 1 | 2 |',
        '',
        `[Fix login](${href})`,
      ].join('\n')
      const { container, rerender } = render(
        <MarkdownRenderer content={content} pullRequestLinks={[link]} />,
      )
      const table = container.querySelector('table')
      const chip = screen.getByRole('button', { name: 'GitHub 变更 acme/app 42' })
      expect(table).not.toBeNull()

      rerender(
        <MarkdownRenderer content={content} pullRequestLinks={[{ ...link, state: 'merged' }]} />,
      )

      // 组件身份稳定时 React 原地更新节点；重挂会丢滚动锚点与焦点，是预览跳动的根因。
      expect(container.querySelector('table')).toBe(table)
      expect(screen.getByRole('button', { name: 'GitHub 变更 acme/app 42' })).toBe(chip)
      expect(chip).toHaveTextContent('已合并')
    })
  })
})
