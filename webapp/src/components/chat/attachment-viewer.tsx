/**
 * AttachmentViewer — 全屏附件预览覆盖层
 *
 * 文本/代码/Markdown 文件在 APP 内全屏预览，支持：
 * - 语法高亮（代码）/ Markdown 渲染 / 纯文本
 * - 阅读 / 原文视图切换
 * - Android 返回键关闭（pushState/popstate）
 * - 大文件/加载失败自动降级到 InAppBrowser WebView
 * - 加载中 spinner + 超时自动降级
 */

import * as DialogPrimitive from '@radix-ui/react-dialog'
import * as PopoverPrimitive from '@radix-ui/react-popover'
import { ArrowLeft, Download, ExternalLink, MoreHorizontal } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkBreaks from 'remark-breaks'
import remarkGfm from 'remark-gfm'
import { getHighlighter, guessLangFromPath } from '@/lib/shiki'
import { buildAttachmentUrl, withExtensionFallback } from '@/utils/attachment-url'
import { getPreviewType, type PreviewType } from '@/utils/file-type'
import { openAttachment, openLinkInBrowser } from '@/utils/open-link'
import { isCapacitor } from '@/utils/platform'
import { CodeBlock } from '../markdown/code-block'
import { InlineCode } from '../markdown/inline-code'

/** 预览内容最大字节数（100KB） */
const MAX_PREVIEW_SIZE = 100 * 1024

/** fetch 超时毫秒 */
const FETCH_TIMEOUT_MS = 5_000

interface AttachmentViewerProps {
  /** 文件完整 HTTP URL（已解析 attachment:// → http://） */
  url: string
  /** 展示用文件名（来自链接文本，可能不含正确扩展名） */
  filename: string
  /** 类型判断用文件名（来自存储 UUID 名，扩展名正确）。未传时回退到 filename */
  typeFilename?: string
  /** 关闭覆盖层回调 */
  onClose: () => void
}

/** 语法高亮代码块（纯内容，无工具栏） */
function HighlightedCode({ code, lang }: { code: string; lang: string }) {
  const [html, setHtml] = useState('')
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    getHighlighter()
      .then((hl) => {
        if (!mountedRef.current) return
        const resolved = hl.getLoadedLanguages().includes(lang) ? lang : 'text'
        const result = hl.codeToHtml(code, { lang: resolved, theme: 'github-light' })
        if (mountedRef.current) setHtml(result)
      })
      .catch((e) => {
        console.warn('[AttachmentViewer] highlight failed:', e)
      })
    return () => {
      mountedRef.current = false
    }
  }, [code, lang])

  if (!html) {
    return (
      <pre className="p-4 overflow-auto text-sm font-mono bg-background flex-1">
        <code>{code}</code>
      </pre>
    )
  }

  return (
    <div
      className="overflow-auto flex-1 text-sm [&>pre]:!p-4 [&>pre]:!m-0 [&>pre]:!bg-background [&_code]:!text-sm"
      // biome-ignore lint/security/noDangerouslySetInnerHtml: HTML from shiki highlighter
      dangerouslySetInnerHTML={{ __html: html }}
    />
  )
}

/** Loading 状态 */
function LoadingSpinner() {
  return (
    <div className="flex flex-col items-center justify-center flex-1 gap-3 text-muted-foreground">
      <svg
        className="animate-spin h-8 w-8"
        xmlns="http://www.w3.org/2000/svg"
        fill="none"
        viewBox="0 0 24 24"
        aria-label="加载中"
        role="img"
      >
        <circle
          className="opacity-25"
          cx="12"
          cy="12"
          r="10"
          stroke="currentColor"
          strokeWidth="4"
        />
        <path
          className="opacity-75"
          fill="currentColor"
          d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"
        />
      </svg>
      <span className="text-sm">加载中...</span>
    </div>
  )
}

/** 格式化文件大小 */
function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`
}

/** Markdown 渲染组件的简化版（不含 mention/attachment 拦截）。导出用于测试。 */
export function MarkdownBody({ content }: { content: string }) {
  const components = {
    code(props: React.HTMLAttributes<HTMLElement> & { children?: React.ReactNode }) {
      const { children, className, ...rest } = props
      const isBlock = /language-/.test(className || '') || String(children).includes('\n')
      if (isBlock) {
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
    img(props: React.ImgHTMLAttributes<HTMLImageElement>) {
      const displayName = props.alt || ''
      const src = props.src?.startsWith('attachment://')
        ? buildAttachmentUrl(props.src, displayName)
        : props.src
      if (!src) return null
      return (
        <img
          src={src}
          alt={props.alt}
          className="max-w-full h-auto rounded"
          style={{ maxHeight: '200px' }}
        />
      )
    },
    a(props: React.HTMLAttributes<HTMLAnchorElement> & { href?: string }) {
      const href = props.href
      if (!href) return <a {...props}>{props.children}</a>
      const linkText = typeof props.children === 'string' ? props.children : ''
      const displayName = href?.startsWith('attachment://')
        ? withExtensionFallback(linkText, href)
        : linkText
      const resolvedHref = href?.startsWith('attachment://')
        ? buildAttachmentUrl(href, displayName)
        : href
      return (
        <a
          href={resolvedHref}
          onClick={(e) => {
            if (resolvedHref.toLowerCase().startsWith('javascript:')) {
              e.preventDefault()
              return
            }
            e.preventDefault()
            openAttachment(resolvedHref)
          }}
          className="text-primary underline hover:opacity-80 cursor-pointer"
        >
          {props.children}
        </a>
      )
    },
  }

  return (
    <div className="markdown-body text-[16px] leading-[24px] min-w-0 p-4">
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
        {content}
      </ReactMarkdown>
    </div>
  )
}

export function AttachmentViewer({ url, filename, typeFilename, onClose }: AttachmentViewerProps) {
  const [loading, setLoading] = useState(true)
  const [content, setContent] = useState<string | null>(null)
  const [fileSize, setFileSize] = useState(0)
  const [viewRaw, setViewRaw] = useState(false)
  const hasPushedState = useRef(false)

  const previewType: PreviewType = getPreviewType(typeFilename ?? filename)

  // 关闭覆盖层并清理 history
  const handleClose = useCallback(() => {
    if (hasPushedState.current) {
      hasPushedState.current = false
      // 清理 pushState 添加的 history entry
      window.history.back()
    }
    onClose()
  }, [onClose])

  // fetch 内容（流式读取，累计字节数判断大小）
  useEffect(() => {
    const controller = new AbortController()
    const timeoutId = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
    let cancelled = false

    // 同步清理 pushState history 条目后降级到 WebView
    function fallbackToWebView() {
      if (hasPushedState.current) {
        hasPushedState.current = false
        window.history.back()
      }
      onClose()
      openAttachment(url)
    }

    async function loadContent() {
      try {
        const response = await fetch(url, { signal: controller.signal })
        clearTimeout(timeoutId)
        if (cancelled) return

        // 优先用 Content-Length 快速判断（daemon 始终返回该头）
        const contentLength = parseInt(response.headers.get('Content-Length') || '0', 10)
        if (contentLength > MAX_PREVIEW_SIZE) {
          controller.abort()
          fallbackToWebView()
          return
        }

        // 流式读取，累计字节数防止 Content-Length 缺失的情况
        const reader = response.body?.getReader()
        if (!reader) {
          // 无 streaming — 直接读 text（body 已就绪）
          const text = await response.text()
          if (cancelled) return
          const actualSize = new Blob([text]).size
          if (actualSize > MAX_PREVIEW_SIZE) {
            fallbackToWebView()
            return
          }
          setFileSize(actualSize)
          setContent(text)
          setLoading(false)
          return
        }

        const decoder = new TextDecoder()
        const chunks: string[] = []
        let totalBytes = 0

        while (true) {
          const { done, value } = await reader.read()
          if (cancelled) return
          if (done) break

          totalBytes += value.length
          if (totalBytes > MAX_PREVIEW_SIZE) {
            reader.cancel()
            fallbackToWebView()
            return
          }
          chunks.push(decoder.decode(value, { stream: true }))
        }

        // Flush decoder
        chunks.push(decoder.decode())

        const text = chunks.join('')
        if (cancelled) return
        setFileSize(totalBytes)
        setContent(text)
        setLoading(false)
      } catch {
        if (cancelled) return
        clearTimeout(timeoutId)
        // 加载失败 → 降级到 WebView
        fallbackToWebView()
      }
    }

    loadContent()

    return () => {
      cancelled = true
      clearTimeout(timeoutId)
      controller.abort()
    }
  }, [url, onClose])

  // Android 返回键支持：pushState + popstate 监听
  useEffect(() => {
    if (!isCapacitor()) return

    if (!hasPushedState.current) {
      window.history.pushState({ attachmentView: true }, '')
      hasPushedState.current = true
    }

    const handlePopState = () => {
      if (hasPushedState.current) {
        hasPushedState.current = false
        onClose()
      }
    }

    window.addEventListener('popstate', handlePopState)
    return () => {
      window.removeEventListener('popstate', handlePopState)
    }
  }, [onClose])

  // 清理残留 history entry：覆盖层被外部关闭时弹出 pushState 添加的条目
  useEffect(() => {
    if (!isCapacitor()) return
    // 只在组件卸载且 history entry 未被 popstate 消费时清理
    return () => {
      if (hasPushedState.current) {
        hasPushedState.current = false
        // 异步执行避免在 StrictMode 下干扰
        queueMicrotask(() => window.history.back())
      }
    }
  }, [])

  // 渲染内容区
  function renderBody() {
    if (loading) return <LoadingSpinner />

    if (!content) return null

    // 纯文本文件 或 手动切换为原始视图
    if (previewType === 'text' || viewRaw) {
      return (
        <pre className="p-4 overflow-auto flex-1 text-sm font-mono whitespace-pre-wrap break-words">
          {content}
        </pre>
      )
    }

    // Markdown 渲染
    if (previewType === 'md') {
      return (
        <div className="overflow-auto flex-1">
          <MarkdownBody content={content} />
        </div>
      )
    }

    // 代码语法高亮
    const lang = guessLangFromPath(typeFilename ?? filename)
    return <HighlightedCode code={content} lang={lang} />
  }

  return (
    <DialogPrimitive.Root open onOpenChange={(open) => !open && handleClose()}>
      <DialogPrimitive.Portal>
        {/* 黑色遮罩 */}
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-background data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0" />

        {/* 全屏内容 */}
        <DialogPrimitive.Content
          className="fixed inset-0 z-50 flex flex-col outline-none data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0"
          onPointerDownOutside={(e) => e.preventDefault()}
        >
          {/* 顶部操作栏 */}
          <div
            className="flex items-center gap-2 px-3 py-2 border-b border-border bg-background shrink-0"
            style={{ paddingTop: 'calc(12px + var(--safe-area-top))' }}
          >
            {/* ← 返回 — pill 风格 */}
            <button
              type="button"
              onClick={handleClose}
              className="rounded-full w-9 h-9 flex items-center justify-center bg-slate-100 hover:bg-slate-200 active:scale-95 transition-all shrink-0"
              aria-label="返回"
            >
              <ArrowLeft size={18} className="text-slate-700" />
            </button>

            {/* 文件名 + 大小 */}
            <span className="flex-1 text-sm font-medium truncate text-center min-w-0">
              {filename}
              {fileSize > 0 && (
                <span className="text-muted-foreground font-normal ml-1.5">
                  {formatSize(fileSize)}
                </span>
              )}
            </span>

            {/* ⋯ 下拉菜单 — Popover */}
            <PopoverPrimitive.Root>
              <PopoverPrimitive.Trigger asChild>
                <button
                  type="button"
                  className="rounded-full w-9 h-9 flex items-center justify-center bg-slate-100 hover:bg-slate-200 active:scale-95 transition-all shrink-0"
                  aria-label="更多操作"
                >
                  <MoreHorizontal size={18} className="text-slate-700" />
                </button>
              </PopoverPrimitive.Trigger>
              <PopoverPrimitive.Content
                align="end"
                sideOffset={8}
                className="z-[60] w-44 rounded-lg bg-white shadow-lg ring-1 ring-black/5 p-1.5 data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95"
              >
                {/* 用浏览器打开 */}
                <button
                  type="button"
                  onClick={() => {
                    handleClose()
                    openLinkInBrowser(url)
                  }}
                  className="flex items-center gap-2.5 w-full px-3 py-2.5 rounded-md text-sm text-slate-700 hover:bg-slate-50 active:scale-[0.98] transition-all"
                >
                  <ExternalLink size={16} className="text-slate-400 shrink-0" />
                  <span>用浏览器打开</span>
                </button>

                {/* 下载文件 */}
                <button
                  type="button"
                  onClick={() => {
                    const sep = url.includes('?') ? '&' : '?'
                    openLinkInBrowser(`${url}${sep}download=1`)
                  }}
                  className="flex items-center gap-2.5 w-full px-3 py-2.5 rounded-md text-sm text-slate-700 hover:bg-slate-50 active:scale-[0.98] transition-all"
                >
                  <Download size={16} className="text-slate-400 shrink-0" />
                  <span>下载文件</span>
                </button>
              </PopoverPrimitive.Content>
            </PopoverPrimitive.Root>
          </div>

          {/* [阅读] / [原文] 切换栏 — 仅 md 和代码文件显示 */}
          {(previewType === 'md' || previewType === 'code') && !loading && (
            <div className="flex border-b border-border bg-background shrink-0">
              <button
                type="button"
                onClick={() => setViewRaw(false)}
                className={`flex-1 py-2.5 text-sm font-medium transition-all ${
                  !viewRaw
                    ? 'text-slate-900 bg-amber-50 border-b-2 border-amber-500'
                    : 'text-slate-500 hover:text-slate-700'
                }`}
              >
                阅读
              </button>
              <button
                type="button"
                onClick={() => setViewRaw(true)}
                className={`flex-1 py-2.5 text-sm font-medium transition-all ${
                  viewRaw
                    ? 'text-slate-900 bg-amber-50 border-b-2 border-amber-500'
                    : 'text-slate-500 hover:text-slate-700'
                }`}
              >
                原文
              </button>
            </div>
          )}

          {/* 内容渲染区 */}
          {renderBody()}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  )
}
