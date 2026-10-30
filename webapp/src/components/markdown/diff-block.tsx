import { useMemo, useState } from 'react'
import { DiffReviewView } from '@/components/diff/diff-review-view'
import { DiffSourceView } from '@/components/diff/diff-source-view'
import { useClipboard } from '@/hooks/use-clipboard'
import { SHIKI_MAX_INPUT_LENGTH } from '@/lib/shiki'
import { cn } from '@/lib/utils'
import { type DiffDocument, parseDiffDocument } from '@/utils/diff-document'

function Notice({ children }: { children: React.ReactNode }) {
  return (
    <div className="border-b border-[#f0e2b6] bg-[#fff8e6] px-3 py-1.5 text-[11.5px] leading-[1.5] text-[#8a6d3b]">
      {children}
    </div>
  )
}

/**
 * Markdown 围栏里的 diff：默认阅读模式；块头 阅读/原文 切换。
 * 流式只渲染原文（不解析半截 diff）；parse-error/combined 只原文 + 提示；超长纯文本。
 */
export function DiffBlock({
  source,
  isStreaming = false,
}: {
  source: string
  isStreaming?: boolean
}) {
  const [mode, setMode] = useState<'review' | 'source'>('review')
  const { copy, copied } = useClipboard()
  const tooLarge = source.length > SHIKI_MAX_INPUT_LENGTH

  const document = useMemo<DiffDocument | null>(() => {
    if (isStreaming || tooLarge) return null
    try {
      return parseDiffDocument(source)
    } catch (error) {
      console.warn('[DiffBlock] parse failed:', error)
      return null
    }
  }, [source, isStreaming, tooLarge])

  const reviewable = document?.degraded === 'none'
  const notice = tooLarge
    ? '内容较大，已按纯文本显示'
    : isStreaming
      ? null
      : document === null
        ? '无法解析，按原文显示'
        : document.degraded === 'combined'
          ? '组合 diff，按原文显示'
          : document.degraded === 'parse-error'
            ? '无法解析，按原文显示'
            : null
  const showSource = isStreaming || tooLarge || !reviewable || mode === 'source'

  return (
    <div className="not-prose my-2 max-w-full overflow-hidden rounded-lg border border-border bg-background">
      <div className="flex items-center justify-between gap-2 bg-muted px-2.5 py-1.5">
        <span className="font-mono text-xs font-semibold text-muted-foreground">diff</span>
        <div className="flex items-center gap-2">
          {reviewable && !isStreaming && !tooLarge ? (
            <div className="print:hidden flex gap-1 rounded-md bg-[#eef1f4] p-0.5">
              <button
                type="button"
                aria-pressed={mode === 'review'}
                onClick={() => setMode('review')}
                className={cn(
                  'rounded px-2 py-0.5 text-[11.5px] leading-5 transition-colors',
                  mode === 'review'
                    ? 'bg-white font-semibold text-foreground shadow-sm'
                    : 'text-[#57606a]',
                )}
              >
                阅读
              </button>
              <button
                type="button"
                aria-pressed={mode === 'source'}
                onClick={() => setMode('source')}
                className={cn(
                  'rounded px-2 py-0.5 text-[11.5px] leading-5 transition-colors',
                  mode === 'source'
                    ? 'bg-white font-semibold text-foreground shadow-sm'
                    : 'text-[#57606a]',
                )}
              >
                原文
              </button>
            </div>
          ) : null}
          <button
            type="button"
            onClick={() => copy(source)}
            className="print:hidden text-[11.5px] text-[#6b7280] transition-colors hover:text-foreground"
          >
            {copied ? '已复制' : '复制源码'}
          </button>
        </div>
      </div>
      {notice ? <Notice>{notice}</Notice> : null}
      {tooLarge ? (
        <pre className="m-0 overflow-x-auto whitespace-pre p-3 font-mono text-[12px] leading-[1.65]">
          {source}
        </pre>
      ) : showSource ? (
        <DiffSourceView raw={source} />
      ) : document ? (
        <DiffReviewView document={document} variant="compact" />
      ) : null}
    </div>
  )
}
