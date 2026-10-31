import { useMemo, useState } from 'react'
import { DiffReviewView } from '@/components/diff/diff-review-view'
import { DiffSourceView } from '@/components/diff/diff-source-view'
import { SHIKI_MAX_INPUT_LENGTH } from '@/lib/shiki'
import { type DiffDocument, parseDiffDocument } from '@/utils/diff-document'
import { CopyButton } from './copy-button'
import { ViewToggle } from './view-toggle'

function Notice({ children }: { children: React.ReactNode }) {
  return (
    <div className="border-b border-[#f0e2b6] bg-[#fff8e6] px-3 py-1.5 text-[11.5px] leading-[1.5] text-[#8a6d3b]">
      {children}
    </div>
  )
}

/**
 * Markdown 围栏里的 diff：默认阅读模式；块头 阅读/原文 切换。
 * parse-error/combined 只原文 + 提示；超长纯文本。
 * 无法阅读时切换组仍在，但「阅读」置灰、固定停在原文。
 */
export function DiffBlock({ source }: { source: string }) {
  const [mode, setMode] = useState<'review' | 'source'>('review')
  const tooLarge = source.length > SHIKI_MAX_INPUT_LENGTH

  const document = useMemo<DiffDocument | null>(() => {
    if (tooLarge) return null
    try {
      return parseDiffDocument(source)
    } catch (error) {
      console.warn('[DiffBlock] parse failed:', error)
      return null
    }
  }, [source, tooLarge])

  const reviewable = document?.degraded === 'none'
  const notice = tooLarge
    ? '内容较大，已按纯文本显示'
    : document === null
      ? '无法解析，按原文显示'
      : document.degraded === 'combined'
        ? '组合 diff，按原文显示'
        : document.degraded === 'parse-error'
          ? '无法解析，按原文显示'
          : null
  const showSource = tooLarge || !reviewable || mode === 'source'

  return (
    <div className="not-prose my-2 max-w-full overflow-hidden rounded-lg border border-border bg-background">
      <div className="flex h-8 items-center justify-between gap-2 bg-muted px-3">
        <ViewToggle
          options={[
            { value: 'review', label: '阅读', disabled: !reviewable || tooLarge },
            { value: 'source', label: '原文' },
          ]}
          value={showSource ? 'source' : 'review'}
          onChange={setMode}
        />
        <CopyButton text={source} className="ml-auto" />
      </div>
      {notice ? <Notice>{notice}</Notice> : null}
      {tooLarge ? (
        <pre className="m-0 overflow-x-auto whitespace-pre bg-background p-3 font-mono text-[12px] leading-[1.65]">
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
