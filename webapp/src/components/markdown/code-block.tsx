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
import { toast } from 'sonner'
import { getHighlighter, resolveLang } from '@/lib/shiki'

interface CodeBlockProps {
  className?: string
  children?: React.ReactNode
}

export function CodeBlock({ className, children }: CodeBlockProps) {
  const match = /language-(\w+)/.exec(className || '')
  const lang = match?.[1] || ''
  const rawCode = String(children || '').replace(/\n$/, '')

  const [html, setHtml] = useState<string>('')
  const [copied, setCopied] = useState(false)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    getHighlighter()
      .then((hl) => {
        if (!mountedRef.current) return
        const resolved = resolveLang(lang)
        const supported = hl.getLoadedLanguages()
        const targetLang = supported.includes(resolved) ? resolved : 'text'
        const result = hl.codeToHtml(rawCode, { lang: targetLang, theme: 'github-light' })
        if (mountedRef.current) setHtml(result)
      })
      .catch((e) => {
        console.warn('[CodeBlock] highlighter failed:', e)
      })
    return () => {
      mountedRef.current = false
    }
  }, [rawCode, lang])

  const handleCopy = () => {
    navigator.clipboard
      .writeText(rawCode)
      .then(() => {
        setCopied(true)
        setTimeout(() => setCopied(false), 1500)
      })
      .catch((e) => {
        console.warn('[CodeBlock] clipboard write failed:', e)
        toast.error('复制失败')
      })
  }

  const lineCount = rawCode.split('\n').length

  return (
    <div className="my-2 rounded-lg overflow-hidden border border-border max-w-full">
      {/* Header */}
      <div className="flex items-center justify-between bg-muted px-3 py-1.5 text-xs">
        <span className="text-muted-foreground font-medium">
          {lang || 'code'}
          {lineCount > 0 && (
            <span className="ml-2 text-muted-foreground/50 font-normal">{lineCount} 行</span>
          )}
        </span>
        <button
          type="button"
          onClick={handleCopy}
          className="flex items-center gap-1 text-muted-foreground hover:text-foreground transition-colors min-h-[--touch-target-min] min-w-[--touch-target-min]"
        >
          {copied ? '已复制' : '复制'}
        </button>
      </div>
      {/* Code content */}
      {html ? (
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
