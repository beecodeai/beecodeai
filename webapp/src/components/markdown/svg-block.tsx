/**
 * SvgBlock — ` ```svg ` 代码块与正文裸 `<svg>` 的渲染组件（参考 Mermaid 交互）。
 *
 * - 流式中 / 清洗失败 / 超过体积上限：显示原文；
 * - 渲染成功：默认显示图形，可切换「渲染 / 原文」、复制源码、全屏；
 * - 渲染前用 DOMPurify 清洗：禁 script/style/foreignObject/image/use/a 与外部 href；
 *   再做一次属性级过滤，丢弃非同文档的外部 url()/image-set()（防信标/追踪/客户端 SSRF）。
 */

import DOMPurify from 'dompurify'
import { Check, Copy, Maximize2 } from 'lucide-react'
import { useMemo, useState } from 'react'
import type { AttachmentPreviewRequestHandler } from '@/components/attachment-preview/types'
import { useClipboard } from '@/hooks/use-clipboard'
import { cn } from '@/lib/utils'
import { SvgPreviewModal } from './svg-preview-modal'

interface SvgBlockProps {
  source: string
  isStreaming?: boolean
  onPreviewRequest?: AttachmentPreviewRequestHandler
}

const MAX_INLINE_SVG_BYTES = 256 * 1024

const URL_FUNCTION_PATTERN = /url\(\s*(['"]?)([^'")]+)\1\s*\)/gi
/** 可能在 style 属性里加载外部资源的 CSS 函数/规则（url() 之外）。 */
const EXTERNAL_CSS_LOAD_PATTERN = /(?:@import|image-set\s*\(|-webkit-image-set\s*\(|\bimage\s*\()/i

/** 只保留同文档引用 url(#id)，其余 url(...) 一律替换为 none。 */
export function stripUnsafeUrlReferences(value: string): string {
  return value.replace(URL_FUNCTION_PATTERN, (match, _quote, target: string) =>
    target.trim().startsWith('#') ? match : 'none',
  )
}

function sanitizeStyleAttribute(value: string): string | null {
  const stripped = stripUnsafeUrlReferences(value)
  return EXTERNAL_CSS_LOAD_PATTERN.test(stripped) ? null : stripped
}

/**
 * DOMPurify 之后再做一次属性级过滤：外部 url()/image-set() 会让查看方客户端外发请求
 * （信标 / 追踪 / 客户端 SSRF）。DOMParser 文档不执行脚本，序列化前后都是已清洗的 DOM。
 */
function stripExternalReferences(html: string): string {
  const parsed = new DOMParser().parseFromString(html, 'text/html')
  for (const element of parsed.body.querySelectorAll('*')) {
    for (const attribute of Array.from(element.attributes)) {
      if (attribute.name === 'style') {
        const cleaned = sanitizeStyleAttribute(attribute.value)
        if (cleaned === null) element.removeAttribute('style')
        else element.setAttribute('style', cleaned)
        continue
      }
      if (attribute.value.toLowerCase().includes('url(')) {
        element.setAttribute(attribute.name, stripUnsafeUrlReferences(attribute.value))
      }
    }
  }
  return parsed.body.innerHTML
}

export function sanitizeSvgSource(source: string): string | null {
  if (new TextEncoder().encode(source).length > MAX_INLINE_SVG_BYTES) return null
  const sanitized = DOMPurify.sanitize(source, {
    USE_PROFILES: { svg: true, svgFilters: false },
    FORBID_TAGS: ['script', 'style', 'foreignObject', 'iframe', 'image', 'use', 'a'],
    FORBID_ATTR: ['href', 'xlink:href'],
  })
  if (!/<svg[\s>]/i.test(sanitized)) return null
  return stripExternalReferences(sanitized)
}

export function SvgBlock({ source, isStreaming = false, onPreviewRequest }: SvgBlockProps) {
  const [mode, setMode] = useState<'rendered' | 'source'>('rendered')
  const [previewOpen, setPreviewOpen] = useState(false)
  const { copy, copied } = useClipboard()
  const sanitized = useMemo(
    () => (isStreaming ? null : sanitizeSvgSource(source)),
    [isStreaming, source],
  )
  const showSource = isStreaming || sanitized === null || mode === 'source'

  const openFullscreen = () => {
    if (!sanitized) return
    if (onPreviewRequest) {
      onPreviewRequest({ kind: 'svg', svgContent: sanitized, title: 'SVG' })
      return
    }
    setPreviewOpen(true)
  }

  return (
    <>
      <div className="not-prose my-2 rounded-lg overflow-hidden border border-border">
        <div className="flex items-center justify-between bg-muted/70 px-3 py-1.5 text-xs">
          <span className="text-muted-foreground font-medium">svg</span>
          <div className="flex items-center gap-2">
            {sanitized !== null && !isStreaming && (
              <span className="flex overflow-hidden rounded-md border border-border">
                <button
                  type="button"
                  onClick={() => setMode('rendered')}
                  className={cn(
                    'px-2 py-0.5 transition-colors',
                    mode === 'rendered'
                      ? 'bg-primary text-primary-foreground'
                      : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  渲染
                </button>
                <button
                  type="button"
                  onClick={() => setMode('source')}
                  className={cn(
                    'px-2 py-0.5 transition-colors',
                    mode === 'source'
                      ? 'bg-primary text-primary-foreground'
                      : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  原文
                </button>
              </span>
            )}
            <button
              type="button"
              onClick={() => void copy(source)}
              className="flex items-center gap-1 text-muted-foreground hover:text-foreground transition-colors"
            >
              {copied ? <Check size={12} /> : <Copy size={12} />}
              {copied ? '已复制' : '复制源码'}
            </button>
            {!showSource && (
              <button
                type="button"
                onClick={openFullscreen}
                aria-label="全屏查看 SVG"
                className="flex items-center text-muted-foreground hover:text-foreground transition-colors"
              >
                <Maximize2 size={12} />
              </button>
            )}
          </div>
        </div>
        {showSource || sanitized === null ? (
          <pre className="p-3 overflow-x-auto text-sm bg-background">
            <code className="text-foreground font-mono">{source}</code>
          </pre>
        ) : (
          <div
            className="flex justify-center overflow-auto bg-background [&>svg]:h-auto [&>svg]:max-h-[360px] [&>svg]:max-w-full [&>svg]:w-auto"
            // biome-ignore lint/security/noDangerouslySetInnerHtml: SVG sanitized by DOMPurify
            dangerouslySetInnerHTML={{ __html: sanitized }}
          />
        )}
        {!isStreaming && sanitized === null && (
          <div className="px-3 py-1.5 text-xs text-destructive bg-destructive/10 border-t border-destructive/30">
            SVG 无法渲染，已显示原文
          </div>
        )}
      </div>
      {!onPreviewRequest && (
        <SvgPreviewModal
          svgContent={previewOpen ? sanitized : null}
          onClose={() => setPreviewOpen(false)}
        />
      )}
    </>
  )
}
