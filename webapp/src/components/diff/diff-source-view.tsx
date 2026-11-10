import { useEffect, useRef, useState } from 'react'
import { highlightCode, SHIKI_MAX_INPUT_LENGTH } from '@/lib/shiki'
import { cn } from '@/lib/utils'

/**
 * 原文模式：直接用现有 Shiki （lang: diff）上色，不依赖 DiffDocument。
 * 超长或 Shiki 返回 null 时回退纯文本。
 */
export function DiffSourceView({ raw, wrap = false }: { raw: string; wrap?: boolean }) {
  const [html, setHtml] = useState('')
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    if (raw.length > SHIKI_MAX_INPUT_LENGTH) {
      setHtml('')
      return () => {
        mountedRef.current = false
      }
    }
    highlightCode(raw, 'diff')
      .then((result) => {
        if (mountedRef.current) setHtml(result ?? '')
      })
      .catch((error) => {
        console.warn('[DiffSourceView] highlight failed:', error)
        if (mountedRef.current) setHtml('')
      })
    return () => {
      mountedRef.current = false
    }
  }, [raw])

  if (!html) {
    return (
      <pre
        className={cn(
          'diff-source-fallback m-0 bg-background p-3 font-mono text-[12px] leading-[1.65]',
          wrap ? 'whitespace-pre-wrap break-words' : 'overflow-x-auto whitespace-pre',
        )}
      >
        {raw}
      </pre>
    )
  }
  return (
    // 同 CodeBlock：底色画在滚动容器上，Shiki 的 pre 横滚时会移走，底色留在 pre 上会露底。
    <div
      className={cn(
        'diff-source bg-background [&>pre]:m-0 [&>pre]:p-3 [&>pre]:font-mono [&>pre]:text-[12px] [&>pre]:leading-[1.65]',
        wrap ? '[&>pre]:!whitespace-pre-wrap [&>pre]:break-words' : 'overflow-x-auto',
      )}
      // biome-ignore lint/security/noDangerouslySetInnerHtml: Shiki-generated HTML
      dangerouslySetInnerHTML={{ __html: html }}
    />
  )
}
