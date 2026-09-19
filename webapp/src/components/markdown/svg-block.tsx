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

const SVG_NAMESPACE = 'http://www.w3.org/2000/svg'
/** SVG 里可携带 <url> 的绘制/引用类 presentation attribute。 */
const URL_CAPABLE_ATTRIBUTES = new Set([
  'fill',
  'stroke',
  'filter',
  'clip-path',
  'mask',
  'marker-start',
  'marker-mid',
  'marker-end',
  'cursor',
  'color-profile',
])
/** 浏览器规范化后的 url() 一定带引号，这里三种形态都接受。 */
const NORMALIZED_URL_PATTERN = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)/gi
const SUSPICIOUS_VALUE_PATTERN = /[\\/*(]/
const UNRESOLVED_SUSPICIOUS_PATTERN = /\\|\/\*|url|image/i
const EXTERNAL_IMAGE_FUNCTION_PATTERN = /image-set\s*\(|-webkit-image-set\s*\(|\bimage\s*\(/i

let cssProbe: SVGElement | null = null
function getCssProbe(): SVGElement {
  cssProbe ??= document.createElementNS(SVG_NAMESPACE, 'rect')
  return cssProbe
}

/**
 * 借浏览器 CSS parser 规范化：解码转义、去掉注释、把 url() 统一成带引号形态。
 * 手写正则无法正确处理带引号 URL 里的 `)` 与转义引号，所以不手写 tokenizer。
 */
function normalizeCssValue(raw: string): string {
  const probe = getCssProbe()
  probe.removeAttribute('style')
  // presentation attribute 是单个值，不能按声明列表解析（`;` 多声明会只读到最后一条）
  probe.style.setProperty('fill', raw)
  const value = probe.style.getPropertyValue('fill')
  probe.removeAttribute('style')
  return value
}

/** 判定一个已规范化的 CSS 值是否引用外部资源（url() / image-set()）。 */
function isExternalCssValue(value: string): boolean {
  if (EXTERNAL_IMAGE_FUNCTION_PATTERN.test(value)) return true
  for (const match of value.matchAll(NORMALIZED_URL_PATTERN)) {
    const target = match[1] ?? match[2] ?? match[3] ?? ''
    if (!target.trim().startsWith('#')) return true
  }
  return false
}

function sanitizeStyleAttribute(element: Element): void {
  const style = (element as HTMLElement | SVGElement).style
  if (!style) {
    element.removeAttribute('style')
    return
  }
  const unsafe: string[] = []
  for (let index = 0; index < style.length; index += 1) {
    const property = style.item(index)
    if (property && isExternalCssValue(style.getPropertyValue(property))) unsafe.push(property)
  }
  for (const property of unsafe) style.removeProperty(property)
  if (style.length === 0) element.removeAttribute('style')
}

function sanitizePresentationAttribute(element: Element, attribute: Attr): void {
  if (!URL_CAPABLE_ATTRIBUTES.has(attribute.name.toLowerCase())) return
  const raw = attribute.value
  if (!SUSPICIOUS_VALUE_PATTERN.test(raw)) return
  const normalized = normalizeCssValue(raw)
  if (normalized === '') {
    // 解析失败但含转义/注释/url 等可疑片段：无法证明安全，丢弃
    if (UNRESOLVED_SUSPICIOUS_PATTERN.test(raw)) element.removeAttribute(attribute.name)
    return
  }
  if (isExternalCssValue(normalized)) element.removeAttribute(attribute.name)
}

/**
 * DOMPurify 之后再做一次属性级过滤：外部 url()/image-set() 会让查看方客户端外发请求
 * （信标 / 追踪 / 客户端 SSRF）。DOMParser 文档不执行脚本，序列化前后都是已清洗的 DOM。
 * 转义/注释等混淆由浏览器 CSS parser 规范化，解析不出且含可疑片段的属性一律丢弃。
 */
function stripExternalReferences(html: string): string {
  const parsed = new DOMParser().parseFromString(html, 'text/html')
  for (const element of parsed.body.querySelectorAll('*')) {
    for (const attribute of Array.from(element.attributes)) {
      if (attribute.name === 'style') sanitizeStyleAttribute(element)
      else sanitizePresentationAttribute(element, attribute)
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
