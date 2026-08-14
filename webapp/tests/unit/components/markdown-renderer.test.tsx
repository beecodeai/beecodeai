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
 * 7) attachment:// 协议解析
 * 8) 流式传输模式
 * 9) 链接点击处理（openLink）
 */

import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { downloadPreviewFile } from '@/components/attachment-preview/download-preview-file'
import { MarkdownRenderer } from '@/components/markdown/markdown-renderer'
import { pullRequestProjectionKey } from '@/services/pull-request-projection'

const readAttachment = vi.fn().mockResolvedValue({
  blob: new Blob(['image'], { type: 'image/png' }),
  filename: 'image.png',
  mediaType: 'image/png',
  sizeBytes: 5,
})
vi.mock('@/services/agent-client', () => ({
  getClient: () => ({ attachment: { read: readAttachment } }),
}))
vi.mock('@/components/attachment-preview/download-preview-file', () => ({
  downloadPreviewFile: vi.fn(),
}))

// Mock openLink / openAttachment
const mockOpenLink = vi.fn()
const mockOpenAttachment = vi.fn()
const { mockRenderMermaid } = vi.hoisted(() => ({
  mockRenderMermaid: vi.fn(),
}))
vi.mock('@/utils/open-link', () => ({
  openLink: (...args: unknown[]) => mockOpenLink(...args),
  openAttachment: (...args: unknown[]) => mockOpenAttachment(...args),
}))
vi.mock('@/lib/mermaid', () => ({
  renderMermaid: (...args: unknown[]) => mockRenderMermaid(...args),
}))

describe('MarkdownRenderer', () => {
  beforeEach(() => {
    mockOpenLink.mockClear()
    mockOpenAttachment.mockClear()
    mockRenderMermaid.mockReset()
    mockRenderMermaid.mockResolvedValue('<svg data-testid="mermaid-diagram"></svg>')
    vi.mocked(downloadPreviewFile).mockReset().mockResolvedValue(undefined)
    readAttachment.mockClear()
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:markdown-image')
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
  })

  describe('基本渲染', () => {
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

  describe('Mermaid 图表', () => {
    it('默认渲染 Mermaid 图表 SVG', async () => {
      const content = '```mermaid\ngraph TD\n  A-->B\n```'
      render(<MarkdownRenderer content={content} />)
      const diagram = await screen.findByTestId('mermaid-diagram')
      expect(diagram).toBeInTheDocument()
      expect(diagram.closest('.not-prose')).toBeInTheDocument()
      expect(mockRenderMermaid).toHaveBeenCalledOnce()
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
    it('为图片预览提供可访问的全屏对话框并可关闭', () => {
      render(
        <MarkdownRenderer content="![图片](http://example.com/image.png)" enableImagePreview />,
      )

      fireEvent.click(screen.getByRole('button', { name: '图片' }))
      expect(screen.getByRole('dialog', { name: '图片' })).toBeInTheDocument()

      fireEvent.click(screen.getByRole('button', { name: '关闭预览' }))
      expect(screen.queryByRole('dialog', { name: '图片' })).not.toBeInTheDocument()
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

    it('将可预览文本附件委托为 text target', () => {
      const onPreviewRequest = vi.fn()
      render(
        <MarkdownRenderer
          taskId="task-1"
          content="[笔记.md](attachment://att-note)"
          onPreviewRequest={onPreviewRequest}
        />,
      )

      fireEvent.click(screen.getByText('笔记.md'))

      expect(onPreviewRequest).toHaveBeenCalledWith({
        kind: 'text',
        attachmentSrc: 'attachment://att-note',
        taskId: 'task-1',
        filename: '笔记.md',
        typeFilename: '笔记.md',
      })
      expect(mockOpenAttachment).not.toHaveBeenCalled()
    })

    it('does not infer previewability from an extension-like canonical ID', () => {
      const onPreviewRequest = vi.fn()
      render(
        <MarkdownRenderer
          taskId="task-1"
          content="[二进制附件](attachment://opaque-id.txt)"
          onPreviewRequest={onPreviewRequest}
        />,
      )

      fireEvent.click(screen.getByText('二进制附件'))

      expect(onPreviewRequest).not.toHaveBeenCalled()
      expect(downloadPreviewFile).toHaveBeenCalledWith(
        'task-1',
        'attachment://opaque-id.txt',
        '二进制附件',
      )
    })
  })

  describe('attachment:// 协议', () => {
    it('POST-reads an inline image and never creates an attachment GET URL', async () => {
      render(<MarkdownRenderer taskId="task-1" content="![图片](attachment://att-test.png)" />)
      const img = await screen.findByRole('img', { name: '图片' })
      expect(img).toHaveAttribute('src', 'blob:markdown-image')
      expect(readAttachment).toHaveBeenCalledWith(
        'task-1',
        'attachment://att-test.png',
        expect.any(AbortSignal),
      )
      expect(document.querySelector('a[href*="attachment/download"]')).toBeNull()
    })

    it('uses a Task-bound button for file refs', () => {
      render(
        <MarkdownRenderer taskId="task-1" content="[查看结果](attachment://att-result.json)" />,
      )
      fireEvent.click(screen.getByRole('button', { name: '查看结果' }))
      expect(downloadPreviewFile).toHaveBeenCalledWith(
        'task-1',
        'attachment://att-result.json',
        '查看结果',
      )
    })

    it('renders deterministic no-request state without Task context', () => {
      render(<MarkdownRenderer content="[报告](attachment://att-b.md)" />)
      expect(screen.getByText('报告')).toHaveAttribute('title', '缺少 Task 上下文，无法读取附件')
      expect(readAttachment).not.toHaveBeenCalled()
      expect(downloadPreviewFile).not.toHaveBeenCalled()
    })

    it('previews text by display filename and downloads non-previewable files', () => {
      render(<MarkdownRenderer taskId="task-1" content="[笔记.txt](attachment://att-uuid.md)" />)
      fireEvent.click(screen.getByRole('button', { name: '笔记.txt' }))
      expect(downloadPreviewFile).not.toHaveBeenCalled()

      render(<MarkdownRenderer taskId="task-1" content="[报告.pdf](attachment://att-uuid.pdf)" />)
      fireEvent.click(screen.getByRole('button', { name: '报告.pdf' }))
      expect(downloadPreviewFile).toHaveBeenCalledWith(
        'task-1',
        'attachment://att-uuid.pdf',
        '报告.pdf',
      )
    })
  })

  describe('流式传输模式', () => {
    it('流式传输时修复未闭合的代码块', () => {
      const content = '```javascript\nconst x = 1;'
      render(<MarkdownRenderer content={content} isStreaming={true} />)
      expect(screen.getByText('javascript')).toBeInTheDocument()
    })

    it('非流式传输时显示原始内容', () => {
      const content = '```javascript\nconst x = 1;'
      render(<MarkdownRenderer content={content} isStreaming={false} />)
      expect(screen.getByText('javascript')).toBeInTheDocument()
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

      const button = screen.getByRole('button', { name: 'GitHub PR acme/app 42' })
      expect(button).toHaveClass('text-primary', 'font-medium')
      expect(button).not.toHaveTextContent('#')
      expect(button).not.toHaveTextContent('GitHub PR')
      expect(screen.getByText('42')).toHaveClass('shrink-0', 'font-semibold')
      expect(screen.getByText('42').parentElement?.firstElementChild).toBe(screen.getByText('42'))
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
        name: 'Gitee PR acme/a-very-long-mobile-repository-name 987',
      })
      expect(button).toHaveClass('max-w-full', 'items-start')
      expect(button).not.toHaveTextContent('Gitee PR')
      expect(screen.getByText('987').parentElement?.firstElementChild).toBe(screen.getByText('987'))
      const repository = screen.getByText('acme/a-very-long-mobile-repository-name')
      expect(repository.parentElement).toHaveClass('flex-wrap')
      expect(repository).toHaveClass('min-w-0', 'break-all')
      expect(repository).not.toHaveClass('truncate')
      expect(screen.getByText('987')).toHaveClass('shrink-0', 'font-semibold')
      expect(button).not.toHaveTextContent('#')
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

      const button = screen.getByRole('button', { name: 'GitLab MR acme/app 17' })
      expect(button).toHaveTextContent('17')
      expect(button).not.toHaveTextContent('!')
      expect(button).not.toHaveTextContent('GitLab MR')
      expect(screen.getByText('17').parentElement?.firstElementChild).toBe(screen.getByText('17'))
    })

    it.each([
      ['open', 'Open', 'text-emerald-600'],
      ['merged', '已合并', 'text-violet-600'],
      ['closed', '已关闭', 'text-muted-foreground'],
    ] as const)('renders recorded %s state immediately after the PR number', (state, label, color) => {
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

      const number = screen.getByText('42')
      const status = screen.getByText(label)
      expect(status).toHaveClass(color)
      expect(number.nextElementSibling).toBe(status)
      expect(status.nextElementSibling).toHaveTextContent('·')
    })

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

    it('链接阻止默认导航行为并调用 openLink', () => {
      render(<MarkdownRenderer content="[链接](https://example.com)" />)
      const link = screen.getByText('链接')

      // 模拟点击事件
      const clickEvent = new MouseEvent('click', { bubbles: true, cancelable: true })
      link.dispatchEvent(clickEvent)

      // openLink 应该被调用
      expect(mockOpenLink).toHaveBeenCalledWith('https://example.com')
    })

    it('不处理 javascript: 协议链接', () => {
      render(<MarkdownRenderer content="[恶意链接](javascript:alert(1))" />)
      const link = screen.getByText('恶意链接')

      const clickEvent = new MouseEvent('click', { bubbles: true, cancelable: true })
      link.dispatchEvent(clickEvent)

      // openLink 不应该被调用
      expect(mockOpenLink).not.toHaveBeenCalled()
    })

    it.each([
      'javascript:alert(1)',
      'data:text/html,evil',
      'vbscript:evil',
      'blob:https://evil',
    ])('从 DOM 中移除非白名单协议 %s', (url) => {
      render(<MarkdownRenderer content={`[恶意链接](${url})`} />)
      expect(screen.getByText('恶意链接')).not.toHaveAttribute('href')
    })

    it('处理 mailto: 协议链接', () => {
      render(<MarkdownRenderer content="[邮件](mailto:test@example.com)" />)
      const link = screen.getByText('邮件')

      const clickEvent = new MouseEvent('click', { bubbles: true, cancelable: true })
      link.dispatchEvent(clickEvent)

      expect(mockOpenLink).toHaveBeenCalledWith('mailto:test@example.com')
    })
  })

  describe('GFM 扩展', () => {
    it('保留删除线渲染', () => {
      render(<MarkdownRenderer content="~~已完成~~" />)

      expect(screen.getByText('已完成').tagName).toBe('DEL')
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
})
