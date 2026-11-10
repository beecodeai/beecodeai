/**
 * CodeBlock — 代码块组件
 *
 * 功能：
 * - Shiki 语法高亮
 * - 复制按钮
 * - 行数显示
 * - 语言标识
 */

import { useEffect, useRef, useState } from 'react'
import { highlightCode, SHIKI_MAX_INPUT_LENGTH } from '@/lib/shiki'
import { cn } from '@/lib/utils'
import { CopyButton } from './copy-button'
import { WrapToggle } from './wrap-toggle'

interface CodeBlockProps {
  className?: string
  children?: React.ReactNode
}

export function CodeBlock({ className, children }: CodeBlockProps) {
  const match = /language-(\w+)/.exec(className || '')
  const lang = match?.[1] || ''
  const rawCode = String(children || '').replace(/\n$/, '')

  const [html, setHtml] = useState<string>('')
  const [wrap, setWrap] = useState(false)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    // 超长代码块不做高亮：Shiki 会生成几十 MB HTML 并长时间占用主线程。
    if (rawCode.length > SHIKI_MAX_INPUT_LENGTH) {
      setHtml('')
      return () => {
        mountedRef.current = false
      }
    }
    highlightCode(rawCode, lang)
      .then((result) => {
        if (mountedRef.current) setHtml(result ?? '')
      })
      .catch((e) => {
        console.warn('[CodeBlock] highlighter failed:', e)
      })
    return () => {
      mountedRef.current = false
    }
  }, [rawCode, lang])

  const lineCount = rawCode.split('\n').length

  return (
    <div className="not-prose my-2 rounded-lg overflow-hidden border border-border max-w-full">
      {/* Header */}
      <div className="flex h-8 items-center justify-between gap-2 bg-muted px-3 text-xs">
        <span className="truncate text-muted-foreground font-medium">
          {lang || '代码'}
          {lineCount > 0 && (
            <span className="ml-2 text-muted-foreground/50 font-normal">{lineCount} 行</span>
          )}
        </span>
        <div className="flex shrink-0 items-center gap-2">
          <WrapToggle wrap={wrap} onToggle={() => setWrap((value) => !value)} />
          <CopyButton text={rawCode} />
        </div>
      </div>
      {/* Code content */}
      {html ? (
        // 底色必须画在这个滚动容器上：Shiki 的 pre 只有容器宽，横滚时会跟着内容移走，
        // 把底色留在 pre 上会露出父级（评论气泡）底色，右半段出现断层。
        <div
          className={cn(
            'bg-muted text-sm max-w-full [&>pre]:!p-3 [&>pre]:!m-0 [&>pre]:!bg-muted [&>pre]:!max-w-full [&_code]:!text-sm',
            wrap ? '[&>pre]:!whitespace-pre-wrap [&>pre]:break-words' : 'overflow-x-auto',
          )}
          // biome-ignore lint/security/noDangerouslySetInnerHtml: highlighted code HTML from shiki
          dangerouslySetInnerHTML={{ __html: html }}
        />
      ) : (
        <pre
          className={cn(
            'p-3 text-sm bg-muted max-w-full',
            wrap ? 'whitespace-pre-wrap break-words' : 'overflow-x-auto',
          )}
        >
          <code className="text-foreground">{rawCode}</code>
        </pre>
      )}
    </div>
  )
}
