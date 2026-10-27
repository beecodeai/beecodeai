/**
 * CodeBlock — 代码块组件
 *
 * 功能：
 * - Shiki 语法高亮
 * - 复制按钮
 * - 行数显示
 * - 语言标识
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import { DiffView } from '@/components/diff-view'
import { useClipboard } from '@/hooks/use-clipboard'
import { getHighlighter, resolveLang, SHIKI_MAX_INPUT_LENGTH } from '@/lib/shiki'
import { parseUnifiedDiff } from '@/utils/unified-diff'

interface CodeBlockProps {
  className?: string
  children?: React.ReactNode
}

export function CodeBlock({ className, children }: CodeBlockProps) {
  const match = /language-(\w+)/.exec(className || '')
  const lang = match?.[1] || ''
  const rawCode = String(children || '').replace(/\n$/, '')
  const resolvedLang = resolveLang(lang)
  const isDiff = resolvedLang === 'diff'
  const diffLines = useMemo(
    () => (isDiff && rawCode.length <= SHIKI_MAX_INPUT_LENGTH ? parseUnifiedDiff(rawCode) : null),
    [isDiff, rawCode],
  )

  const [html, setHtml] = useState<string>('')
  const { copy, copied } = useClipboard()
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    // diff 走 DiffView；超长代码块不做高亮：Shiki 会生成几十 MB HTML 并长时间占用主线程。
    if (isDiff || rawCode.length > SHIKI_MAX_INPUT_LENGTH) {
      setHtml('')
      return () => {
        mountedRef.current = false
      }
    }
    getHighlighter()
      .then((hl) => {
        if (!mountedRef.current) return
        const supported = hl.getLoadedLanguages()
        const targetLang = supported.includes(resolvedLang) ? resolvedLang : 'text'
        const result = hl.codeToHtml(rawCode, { lang: targetLang, theme: 'github-light' })
        if (mountedRef.current) setHtml(result)
      })
      .catch((e) => {
        console.warn('[CodeBlock] highlighter failed:', e)
      })
    return () => {
      mountedRef.current = false
    }
  }, [rawCode, resolvedLang, isDiff])

  const handleCopy = () => {
    copy(rawCode)
  }

  const lineCount = rawCode.split('\n').length

  return (
    <div className="not-prose my-2 rounded-lg overflow-hidden border border-border max-w-full">
      {/* Header */}
      <div className="flex items-center justify-between bg-muted px-3 py-1.5 text-xs">
        <span className="text-muted-foreground font-medium">
          {lang || '代码'}
          {lineCount > 0 && (
            <span className="ml-2 text-muted-foreground/50 font-normal">{lineCount} 行</span>
          )}
        </span>
        <button
          type="button"
          onClick={handleCopy}
          className="flex items-center gap-1 text-muted-foreground hover:text-foreground transition-colors min-h-[--touch-target-min] min-w-[--touch-target-min] print:hidden"
        >
          {copied ? '已复制' : '复制'}
        </button>
      </div>
      {/* Code content */}
      {diffLines ? (
        <div className="diff-scroll overflow-x-auto bg-background max-w-full">
          <DiffView lines={diffLines} />
        </div>
      ) : html ? (
        <div
          className="overflow-x-auto text-sm max-w-full [&>pre]:!p-3 [&>pre]:!m-0 [&>pre]:!bg-muted [&>pre]:!max-w-full [&_code]:!text-sm"
          // biome-ignore lint/security/noDangerouslySetInnerHtml: highlighted code HTML from shiki
          dangerouslySetInnerHTML={{ __html: html }}
        />
      ) : (
        <pre className="p-3 overflow-x-auto text-sm bg-muted max-w-full">
          <code className="text-foreground">{rawCode}</code>
        </pre>
      )}
    </div>
  )
}
