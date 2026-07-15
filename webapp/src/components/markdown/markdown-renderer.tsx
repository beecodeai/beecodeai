/**
 * MarkdownRenderer — 统一的 Markdown 渲染组件
 *
 * 功能：
 * - 渲染标准 Markdown（GFM 表格、列表、引用等）
 * - 代码块语法高亮（Shiki）
 * - Mermaid 图表渲染
 * - 图片点击预览
 * - attachment:// 协议解析
 * - 流式传输模式支持
 */

import { memo, useCallback, useState } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkBreaks from 'remark-breaks'
import remarkGfm from 'remark-gfm'
import { cn } from '@/lib/utils'
import {
  buildAttachmentUrl,
  extractStoredFilename,
  isAttachmentUrl,
  resolveAttachmentSrc,
  withExtensionFallback,
} from '@/utils/attachment-url'
import { isTextPreviewable } from '@/utils/file-type'
import { openAttachment, openLink } from '@/utils/open-link'
import { AttachmentViewer } from '../chat/attachment-viewer'
import { ImagePreviewModal } from '../chat/image-preview-modal'
import { CodeBlock } from './code-block'
import { InlineCode } from './inline-code'
import { MermaidBlock } from './mermaid-block'

export interface MentionInfo {
  type: 'agent' | 'task' | 'data-source' | 'repo'
  id: string
}

interface MarkdownRendererProps {
  content: string
  className?: string
  isStreaming?: boolean
  enableMermaid?: boolean
  enableImagePreview?: boolean
  onMentionClick?: (mention: MentionInfo) => void
}

/** 修复流式传输中未闭合的代码块 */
function repairMarkdown(md: string): string {
  const fenceCount = (md.match(/^```/gm) || []).length
  if (fenceCount % 2 !== 0) md += '\n```'
  return md
}

export const MarkdownRenderer = memo(function MarkdownRenderer({
  content,
  className,
  isStreaming = false,
  enableMermaid = false,
  enableImagePreview = false,
  onMentionClick,
}: MarkdownRendererProps) {
  const [previewImage, setPreviewImage] = useState<string | null>(null)
  const handleClosePreview = useCallback(() => setPreviewImage(null), [])

  const [attachmentView, setAttachmentView] = useState<{
    url: string
    filename: string
    typeFilename?: string
  } | null>(null)
  const handleCloseAttachmentView = useCallback(() => setAttachmentView(null), [])

  const displayContent = isStreaming ? repairMarkdown(content) : content

  const components = {
    code(props: React.HTMLAttributes<HTMLElement> & { children?: React.ReactNode }) {
      const { children, className, ...rest } = props
      const match = /language-(\w+)/.exec(className || '')
      const lang = match?.[1] || ''
      const rawCode = String(children || '').replace(/\n$/, '')
      const isBlock = /language-/.test(className || '') || String(children).includes('\n')

      if (isBlock) {
        // Mermaid 拦截
        if (enableMermaid && lang === 'mermaid') {
          return <MermaidBlock definition={rawCode} isStreaming={isStreaming} />
        }
        return (
          <CodeBlock className={className} {...rest}>
            {children}
          </CodeBlock>
        )
      }
      return <InlineCode {...rest}>{children}</InlineCode>
    },
    pre(props: React.HTMLAttributes<HTMLElement>) {
      return <>{props.children}</>
    },
    a(props: React.HTMLAttributes<HTMLAnchorElement> & { href?: string }) {
      const href = props.href
      if (!href) return <a {...props}>{props.children}</a>

      // mention:// 协议拦截
      const mentionMatch = href.match(/^mention:\/\/(agent|task|data-source|repo)\/(.+)$/)
      if (mentionMatch) {
        const mentionType = mentionMatch[1] as 'agent' | 'task' | 'data-source' | 'repo'
        const mentionId = decodeURIComponent(mentionMatch[2])
        return (
          <span
            role="link"
            tabIndex={0}
            onClick={(e) => {
              e.preventDefault()
              onMentionClick?.({ type: mentionType, id: mentionId })
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault()
                onMentionClick?.({ type: mentionType, id: mentionId })
              }
            }}
            className="text-primary cursor-pointer align-baseline"
          >
            {props.children}
          </span>
        )
      }

      // attachment:// — 提取链接文本作为文件名，构造带 ?name= 的 URL
      if (isAttachmentUrl(href)) {
        const linkText = typeof props.children === 'string' ? props.children : ''
        // 展示/下载名：链接文本无扩展名时从存储名兜底
        const displayName = withExtensionFallback(linkText, href)
        // 类型判断：始终用存储 UUID 的文件名（扩展名可靠）
        const storedName = extractStoredFilename(href)
        const url = buildAttachmentUrl(href, displayName)

        if (isTextPreviewable(storedName)) {
          return (
            <a
              href={url}
              onClick={(e) => {
                e.preventDefault()
                setAttachmentView({
                  url,
                  filename: displayName,
                  typeFilename: storedName,
                })
              }}
              className="text-primary underline hover:opacity-80 cursor-pointer"
            >
              {props.children}
            </a>
          )
        }
        // 非文本文件 → WebView 打开（带 ?name= 保证下载文件名正确）
        return (
          <a
            href={url}
            onClick={(e) => {
              e.preventDefault()
              openAttachment(url)
            }}
            className="text-primary underline hover:opacity-80 cursor-pointer"
          >
            {props.children}
          </a>
        )
      }

      // 非 attachment 的普通链接
      const resolvedHref = resolveAttachmentSrc(href) ?? href
      return (
        <a
          href={resolvedHref}
          onClick={(e) => {
            // 安全检查：阻止 javascript: 协议
            if (resolvedHref.toLowerCase().startsWith('javascript:')) {
              e.preventDefault()
              return
            }

            e.preventDefault()
            openLink(resolvedHref)
          }}
          className="text-primary underline hover:opacity-80 cursor-pointer"
        >
          {props.children}
        </a>
      )
    },
    table(props: React.HTMLAttributes<HTMLTableElement>) {
      return (
        <div className="overflow-x-auto my-2 max-w-full">
          <table className="min-w-full border-collapse border border-border text-sm">
            {props.children}
          </table>
        </div>
      )
    },
    th(props: React.HTMLAttributes<HTMLTableCellElement>) {
      return (
        <th className="border border-border px-3 py-1.5 bg-muted/50 text-left font-semibold">
          {props.children}
        </th>
      )
    },
    td(props: React.HTMLAttributes<HTMLTableCellElement>) {
      return <td className="border border-border px-3 py-1.5">{props.children}</td>
    },
    blockquote(props: React.HTMLAttributes<HTMLQuoteElement>) {
      return (
        <blockquote className="border-l-[3px] border-border pl-3 text-muted-foreground my-2">
          {props.children}
        </blockquote>
      )
    },
    ul(props: React.HTMLAttributes<HTMLUListElement>) {
      return <ul className="list-disc pl-5 my-1 space-y-0.5">{props.children}</ul>
    },
    ol(props: React.HTMLAttributes<HTMLOListElement>) {
      return <ol className="list-decimal pl-5 my-1 space-y-0.5">{props.children}</ol>
    },
    img: enableImagePreview
      ? (props: React.ImgHTMLAttributes<HTMLImageElement>) => {
          const imgSrc = isAttachmentUrl(props.src)
            ? buildAttachmentUrl(props.src, props.alt || '')
            : props.src
          const previewSrc = resolveAttachmentSrc(props.src) ?? props.src
          return (
            <button
              type="button"
              className="p-0 border-0 bg-transparent"
              onClick={() => {
                if (previewSrc) setPreviewImage(previewSrc)
              }}
            >
              <img
                src={imgSrc}
                alt={props.alt}
                className="max-w-full h-auto rounded cursor-pointer hover:opacity-80 transition-opacity"
                style={{ maxHeight: '200px' }}
              />
            </button>
          )
        }
      : (props: React.ImgHTMLAttributes<HTMLImageElement>) => {
          const imgSrc = isAttachmentUrl(props.src)
            ? buildAttachmentUrl(props.src, props.alt || '')
            : props.src
          return (
            <img
              src={imgSrc}
              alt={props.alt}
              className="max-w-full h-auto rounded"
              style={{ maxHeight: '200px' }}
            />
          )
        },
  }

  return (
    <>
      <div
        className={cn(
          'markdown-body text-[16px] leading-[24px] min-w-0 overflow-hidden',
          className,
        )}
      >
        <ReactMarkdown
          remarkPlugins={[remarkGfm, remarkBreaks]}
          components={components}
          urlTransform={(url) => {
            if (url.startsWith('mention://')) return url
            if (url.startsWith('attachment://')) return url
            if (/^(https?|mailto|tel):/.test(url)) return url
            return url
          }}
        >
          {displayContent}
        </ReactMarkdown>
      </div>

      {/* 全屏图片预览（支持缩放/平移/捏合） */}
      {enableImagePreview && <ImagePreviewModal url={previewImage} onClose={handleClosePreview} />}

      {/* 全屏附件预览（文本/代码/Markdown） */}
      {attachmentView && (
        <AttachmentViewer
          url={attachmentView.url}
          filename={attachmentView.filename}
          typeFilename={attachmentView.typeFilename}
          onClose={handleCloseAttachmentView}
        />
      )}
    </>
  )
})
