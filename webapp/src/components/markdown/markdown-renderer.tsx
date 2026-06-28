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

import { memo, useCallback, useMemo, useState } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkBreaks from 'remark-breaks'
import remarkGfm from 'remark-gfm'
import { cn } from '@/lib/utils'
import { getDaemonUrl } from '@/services/agent-client.js'
import { openLink } from '@/utils/open-link'
import { ImagePreviewModal } from '../chat/image-preview-modal'
import { CodeBlock } from './code-block'
import { InlineCode } from './inline-code'
import { MermaidBlock } from './mermaid-block'

export interface MentionInfo {
  type: 'agent' | 'task'
  id: string
}

interface MarkdownRendererProps {
  content: string
  className?: string
  isStreaming?: boolean
  enableMermaid?: boolean
  enableImagePreview?: boolean
  resolveAttachmentUrls?: boolean
  onMentionClick?: (mention: MentionInfo) => void
}

/** 将 attachment:// scheme 替换为实际 URL（图片和通用文件链接） */
function resolveAttachmentUrls(content: string): string {
  const daemonUrl = getDaemonUrl()
  if (!daemonUrl) return content

  return (
    content
      // 图片: ![alt](attachment://path)
      .replace(
        /!\[([^\]]*)\]\(attachment:\/\/([^)\s]+)\)/g,
        (_match, alt, path) => `![${alt}](http://${daemonUrl}/uploads/${path})`,
      )
      // 通用文件链接: [text](attachment://path)
      .replace(
        /(?<!!)\[([^\]]*)\]\(attachment:\/\/([^)\s]+)\)/g,
        (_match, text, path) => `[${text}](http://${daemonUrl}/uploads/${path})`,
      )
  )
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
  resolveAttachmentUrls: enableAttachmentResolution = false,
  onMentionClick,
}: MarkdownRendererProps) {
  const [previewImage, setPreviewImage] = useState<string | null>(null)
  const handleClosePreview = useCallback(() => setPreviewImage(null), [])

  const processedContent = useMemo(() => {
    let result = content
    if (enableAttachmentResolution) {
      result = resolveAttachmentUrls(result)
    }
    if (isStreaming) {
      result = repairMarkdown(result)
    }
    return result
  }, [content, isStreaming, enableAttachmentResolution])

  const components = useMemo(
    () => ({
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
        const mentionMatch = href.match(/^mention:\/\/(agent|task)\/(.+)$/)
        if (mentionMatch) {
          const mentionType = mentionMatch[1] as 'agent' | 'task'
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

        return (
          <a
            href={href}
            onClick={(e) => {
              // 安全检查：阻止 javascript: 协议
              if (href.toLowerCase().startsWith('javascript:')) {
                e.preventDefault()
                return
              }

              e.preventDefault()
              openLink(href)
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
        ? (props: React.ImgHTMLAttributes<HTMLImageElement>) => (
            <button
              type="button"
              className="p-0 border-0 bg-transparent"
              onClick={() => props.src && setPreviewImage(props.src)}
            >
              <img
                src={props.src}
                alt={props.alt}
                className="max-w-full h-auto rounded cursor-pointer hover:opacity-80 transition-opacity"
                style={{ maxHeight: '200px' }}
              />
            </button>
          )
        : (props: React.ImgHTMLAttributes<HTMLImageElement>) => (
            <img
              src={props.src}
              alt={props.alt}
              className="max-w-full h-auto rounded"
              style={{ maxHeight: '200px' }}
            />
          ),
    }),
    [enableImagePreview, enableMermaid, isStreaming, onMentionClick],
  )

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
          {processedContent}
        </ReactMarkdown>
      </div>

      {/* 全屏图片预览（支持缩放/平移/捏合） */}
      {enableImagePreview && <ImagePreviewModal url={previewImage} onClose={handleClosePreview} />}
    </>
  )
})
