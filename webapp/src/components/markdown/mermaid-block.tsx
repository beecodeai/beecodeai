/**
 * MermaidBlock — Mermaid 图表渲染组件
 *
 * 设计要点：
 * - 挂载后尝试渲染图表，渲染失败降级为源码
 * - 渲染成功默认显示图表，可切换「渲染 / 原文」，与 SvgBlock 同一套切换
 * - 渲染态点图形进全屏预览（和图片预览同一套界面），不再单独放放大按钮
 */

import { createContext, useContext, useEffect, useId, useRef, useState } from 'react'
import type { AttachmentPreviewRequestHandler } from '@/components/attachment-preview/types'
import { renderMermaid } from '@/lib/mermaid'
import { errorText } from '@/lib/sdk'
import { CopyButton } from './copy-button'
import { SvgPreviewModal } from './svg-preview-modal'
import { ViewToggle } from './view-toggle'

// 仅任务列表在虚拟行重挂时复用已生成的图，避免先显示源码再缩短。
export type MermaidCache = Map<string, { definition: string; svg: string }>
export const MermaidCacheContext = createContext<MermaidCache | null>(null)

interface MermaidBlockProps {
  cacheKey?: string
  definition: string
  onPreviewRequest?: AttachmentPreviewRequestHandler
}

export function MermaidBlock({ cacheKey, definition, onPreviewRequest }: MermaidBlockProps) {
  const cache = useContext(MermaidCacheContext)
  const cached = cacheKey ? cache?.get(cacheKey) : undefined
  const [svg, setSvg] = useState<string | null>(() =>
    cached?.definition === definition ? cached.svg : null,
  )
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [mode, setMode] = useState<'rendered' | 'source'>('rendered')
  const [previewOpen, setPreviewOpen] = useState(false)
  const reactId = useId()
  const idRef = useRef(`mermaid-${reactId.replace(/:/g, '')}`)

  useEffect(() => {
    if (cached?.definition === definition) {
      setSvg(cached.svg)
      setError(null)
      setLoading(false)
      return
    }
    let active = true
    async function render() {
      setLoading(true)
      setError(null)
      try {
        const rendered = await renderMermaid(idRef.current, definition)
        if (!active) return
        if (cacheKey) cache?.set(cacheKey, { definition, svg: rendered })
        setSvg(rendered)
      } catch (err) {
        if (!active) return
        setError(errorText(err))
        setSvg(null)
      } finally {
        if (active) setLoading(false)
      }
    }
    void render()
    return () => {
      active = false
    }
  }, [cache, cacheKey, definition, cached])

  const canToggle = svg !== null
  const showSource = !canToggle || mode === 'source'

  const openFullscreen = () => {
    if (!svg) return
    if (onPreviewRequest) {
      onPreviewRequest({ kind: 'mermaid', svgContent: svg, title: 'Mermaid 图表' })
      return
    }
    setPreviewOpen(true)
  }

  return (
    <>
      <div className="not-prose my-2 overflow-hidden rounded-lg border border-border bg-background">
        <div className="flex h-8 items-center justify-between gap-2 bg-muted px-3">
          <span className="truncate text-[11.5px] font-medium text-muted-foreground">
            mermaid
            {loading && (
              <span className="ml-2 font-normal text-muted-foreground/50">渲染中...</span>
            )}
          </span>
          <div className="flex shrink-0 items-center gap-2">
            {canToggle ? (
              <ViewToggle
                options={[
                  { value: 'rendered', label: '渲染' },
                  { value: 'source', label: '原文' },
                ]}
                value={mode}
                onChange={setMode}
              />
            ) : null}
            <CopyButton text={definition} />
          </div>
        </div>
        {showSource ? (
          <pre className="m-0 overflow-x-auto bg-background p-3 text-sm">
            <code className="font-mono text-foreground">{definition}</code>
          </pre>
        ) : (
          <button
            type="button"
            onClick={openFullscreen}
            aria-label="全屏查看 Mermaid 图表"
            className="block w-full cursor-pointer overflow-x-auto bg-background p-3 text-left transition-colors hover:bg-[#f7f8fa] focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[#1976d2] [&>svg]:h-auto [&>svg]:max-w-none"
            // biome-ignore lint/security/noDangerouslySetInnerHtml: SVG from mermaid renderer
            dangerouslySetInnerHTML={{ __html: svg ?? '' }}
          />
        )}
        {error && (
          <div className="border-t border-destructive/30 bg-destructive/10 px-3 py-1.5 text-xs text-destructive">
            渲染失败: {error}
          </div>
        )}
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
