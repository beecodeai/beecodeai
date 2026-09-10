/**
 * MermaidBlock — Mermaid 图表渲染组件
 *
 * 设计要点：
 * - isStreaming=true 时显示代码块样式（语法可能不完整）
 * - isStreaming=false 后尝试渲染图表
 * - 渲染失败降级为代码块
 * - 支持复制源码和全屏查看
 */

import { Check, Copy, Maximize2 } from 'lucide-react'
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import type { AttachmentPreviewRequestHandler } from '@/components/attachment-preview/types'
import { useClipboard } from '@/hooks/use-clipboard'
import { renderMermaid } from '@/lib/mermaid'
import { SvgPreviewModal } from './svg-preview-modal'

interface MermaidBlockProps {
  definition: string
  isStreaming?: boolean
  onPreviewRequest?: AttachmentPreviewRequestHandler
}

export function MermaidBlock({ definition, isStreaming, onPreviewRequest }: MermaidBlockProps) {
  const [svg, setSvg] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const { copy, copied } = useClipboard()
  const [previewOpen, setPreviewOpen] = useState(false)
  const reactId = useId()
  const idRef = useRef(`mermaid-${reactId.replace(/:/g, '')}`)

  const doRender = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const rendered = await renderMermaid(idRef.current, definition)
      setSvg(rendered)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      setSvg(null)
    } finally {
      setLoading(false)
    }
  }, [definition])

  // 流式传输中不渲染，等流结束后再渲染
  useEffect(() => {
    if (isStreaming) return
    // eslint-disable-next-line react-hooks/set-state-in-effect -- 需要在 effect 中触发异步渲染
    doRender()
  }, [isStreaming, doRender])

  // 流式传输中或渲染失败：显示代码块
  if (isStreaming || (!svg && !loading)) {
    return (
      <div className="not-prose my-2 rounded-lg overflow-hidden border border-border">
        <div className="flex items-center justify-between bg-muted/70 px-3 py-1.5 text-xs">
          <span className="text-muted-foreground font-medium">
            mermaid
            {loading && (
              <span className="ml-2 text-muted-foreground/50 font-normal">渲染中...</span>
            )}
          </span>
          <button
            type="button"
            onClick={() => copy(definition)}
            className="flex items-center gap-1 text-muted-foreground hover:text-foreground transition-colors"
          >
            {copied ? '已复制' : '复制'}
          </button>
        </div>
        <pre className="p-3 overflow-x-auto text-sm bg-background">
          <code className="text-foreground font-mono">{definition}</code>
        </pre>
        {error && (
          <div className="px-3 py-1.5 text-xs text-destructive bg-destructive/10 border-t border-destructive/30">
            渲染失败: {error}
          </div>
        )}
      </div>
    )
  }

  // 渲染成功：显示图表
  return (
    <>
      <div className="not-prose my-2 rounded-lg overflow-hidden border border-border">
        <div className="flex items-center justify-between bg-muted/70 px-3 py-1.5 text-xs">
          <span className="text-muted-foreground font-medium">mermaid</span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => copy(definition)}
              className="flex items-center gap-1 text-muted-foreground hover:text-foreground transition-colors"
            >
              {copied ? (
                <>
                  <Check size={12} /> 已复制
                </>
              ) : (
                <>
                  <Copy size={12} /> 复制
                </>
              )}
            </button>
            <button
              type="button"
              onClick={() => {
                if (onPreviewRequest) {
                  onPreviewRequest({ kind: 'mermaid', svgContent: svg!, title: 'Mermaid 图表' })
                  return
                }
                setPreviewOpen(true)
              }}
              aria-label="全屏查看 Mermaid 图表"
              className="flex items-center gap-1 text-muted-foreground hover:text-foreground transition-colors"
            >
              <Maximize2 size={12} />
            </button>
          </div>
        </div>
        <div
          className="overflow-x-auto bg-background [&>svg]:max-w-none [&>svg]:h-auto"
          // biome-ignore lint/security/noDangerouslySetInnerHtml: SVG from mermaid renderer
          dangerouslySetInnerHTML={{ __html: svg! }}
        />
      </div>
      {!onPreviewRequest && (
        <SvgPreviewModal
          svgContent={previewOpen ? svg : null}
          onClose={() => setPreviewOpen(false)}
        />
      )}
    </>
  )
}
