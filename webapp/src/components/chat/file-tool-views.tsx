/**
 * 文件工具专用视图（Read / Write / Edit）
 *
 * - 成功时展示语法高亮的文件内容或 diff
 * - 失败时由 ToolUseBlockView 回退到 JSON 展示
 */

import { FilePen, FilePlus, FileText } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { getHighlighter, guessLangFromPath } from '@/lib/shiki'
import { cn } from '@/lib/utils'
import { generateUnifiedDiff } from '@/utils/line-diff'
import {
  parseEditInput,
  parseReadInput,
  parseReadResult,
  parseWriteInput,
} from '@/utils/tool-result-parser'
import { ImagePreviewModal } from './image-preview-modal'

// ---------------------------------------------------------------------------
// Shared ShikiCodeBlock
// ---------------------------------------------------------------------------

interface ShikiCodeBlockProps {
  code: string
  lang: string
  filename?: string
  className?: string
}

export function ShikiCodeBlock({ code, lang, filename, className }: ShikiCodeBlockProps) {
  const [html, setHtml] = useState<string>('')
  const [copied, setCopied] = useState(false)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    getHighlighter()
      .then((hl) => {
        if (!mountedRef.current) return
        const resolved = hl.getLoadedLanguages().includes(lang) ? lang : 'text'
        const result = hl.codeToHtml(code, { lang: resolved, theme: 'github-light' })
        if (mountedRef.current) setHtml(result)
      })
      .catch((e) => {
        console.warn('[FileToolViews] highlighter failed:', e)
      })
    return () => {
      mountedRef.current = false
    }
  }, [code, lang])

  const handleCopy = () => {
    navigator.clipboard
      .writeText(code)
      .then(() => {
        setCopied(true)
        setTimeout(() => setCopied(false), 1500)
      })
      .catch((e) => {
        console.warn('[FileToolViews] clipboard write failed:', e)
        toast.error('复制失败')
      })
  }

  const lineCount = code.split('\n').length

  return (
    <div className={cn('rounded-lg overflow-hidden border border-border', className)}>
      <div className="flex items-center justify-between bg-muted/70 px-3 py-1.5 text-xs">
        <span className="text-muted-foreground font-medium truncate">
          {filename || lang || 'code'}
          {lineCount > 0 && (
            <span className="ml-2 text-muted-foreground/50 font-normal">{lineCount} ln</span>
          )}
        </span>
        <button
          type="button"
          onClick={handleCopy}
          className="flex items-center gap-1 text-muted-foreground hover:text-foreground transition-colors min-h-[--touch-target-min] min-w-[--touch-target-min] shrink-0"
        >
          {copied ? '已复制' : '复制'}
        </button>
      </div>
      {html ? (
        <div
          className="overflow-x-auto text-sm max-h-96 overflow-y-auto [&>pre]:!p-3 [&>pre]:!m-0 [&>pre]:!bg-background [&_code]:!text-sm"
          // biome-ignore lint/security/noDangerouslySetInnerHtml: HTML content from daemon rendered safely
          dangerouslySetInnerHTML={{ __html: html }}
        />
      ) : (
        <pre className="p-3 overflow-x-auto text-sm bg-background max-h-96 overflow-y-auto">
          <code className="text-foreground">{code}</code>
        </pre>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Path header
// ---------------------------------------------------------------------------

function FilePathHeader({
  icon: Icon,
  filePath,
  badge,
}: {
  icon: React.ElementType
  filePath: string
  badge?: string
}) {
  const [copied, setCopied] = useState(false)

  const handleCopy = () => {
    navigator.clipboard
      .writeText(filePath)
      .then(() => {
        setCopied(true)
        setTimeout(() => setCopied(false), 1500)
      })
      .catch((e) => {
        console.warn('[FilePathHeader] clipboard write failed:', e)
        toast.error('复制失败')
      })
  }

  return (
    <div className="mb-2">
      <div className="flex items-center gap-2 text-xs flex-wrap">
        <Icon size={14} className="text-muted-foreground shrink-0" />
        <code className="text-muted-foreground font-mono text-[12px] break-all min-w-0">
          {filePath}
        </code>
        {badge && (
          <span className="px-1.5 py-0.5 rounded bg-muted text-muted-foreground text-[12px] shrink-0">
            {badge}
          </span>
        )}
      </div>
      <button
        type="button"
        onClick={handleCopy}
        className="flex items-center gap-1 text-muted-foreground hover:text-foreground transition-colors text-[12px] mt-1 ml-[22px] min-h-[--touch-target-min]"
      >
        {copied ? '已复制' : '复制路径'}
      </button>
    </div>
  )
}

// ---------------------------------------------------------------------------
// ReadToolView
// ---------------------------------------------------------------------------

interface ReadToolViewProps {
  input: string
  result?: string
  imageUrls?: string[]
}

/** 从 data URL 提取 media type（如 "image/png"） */
function getMediaTypeFromDataUrl(dataUrl: string): string | null {
  const match = dataUrl.match(/^data:([^;]+);/)
  return match ? match[1] : null
}

export function ReadToolView({ input, result, imageUrls }: ReadToolViewProps) {
  const parsed = parseReadInput(input)
  const [previewUrl, setPreviewUrl] = useState<string | null>(null)
  const handleClosePreview = useCallback(() => setPreviewUrl(null), [])

  if (!parsed) return null

  // 图片文件：显示预览卡片
  if (imageUrls && imageUrls.length > 0) {
    const imageUrl = imageUrls[0]
    const mediaType = getMediaTypeFromDataUrl(imageUrl)
    const ext =
      parsed.filePath.split('.').pop()?.toUpperCase() ||
      mediaType?.split('/').pop()?.toUpperCase() ||
      'IMG'

    return (
      <div>
        <FilePathHeader icon={FileText} filePath={parsed.filePath} badge="Read" />
        <div className="rounded-lg overflow-hidden border border-border">
          <button
            type="button"
            onClick={() => setPreviewUrl(imageUrl)}
            className="p-0 border-0 bg-transparent w-full"
          >
            <img
              src={imageUrl}
              alt={parsed.filePath}
              className="w-full max-h-52 object-contain bg-muted/30 cursor-pointer active:scale-[1.02] transition-transform"
            />
          </button>
          <div className="flex items-center gap-2 px-3 py-1.5 bg-muted/50 text-[12px] text-muted-foreground">
            <span className="font-medium">{ext}</span>
            {mediaType && <span>·</span>}
            <span>{mediaType}</span>
          </div>
        </div>
        <ImagePreviewModal url={previewUrl} onClose={handleClosePreview} />
      </div>
    )
  }

  // 文本文件：显示语法高亮代码块
  const content = parseReadResult(result || '') || '(空文件)'
  const lang = guessLangFromPath(parsed.filePath)

  return (
    <div>
      <FilePathHeader icon={FileText} filePath={parsed.filePath} badge="Read" />
      <ShikiCodeBlock code={content} lang={lang} filename={parsed.filePath} />
    </div>
  )
}

// ---------------------------------------------------------------------------
// WriteToolView
// ---------------------------------------------------------------------------

interface WriteToolViewProps {
  input: string
}

export function WriteToolView({ input }: WriteToolViewProps) {
  const parsed = parseWriteInput(input)
  if (!parsed) return null
  const lang = guessLangFromPath(parsed.filePath)

  return (
    <div>
      <FilePathHeader icon={FilePlus} filePath={parsed.filePath} badge="Write" />
      <ShikiCodeBlock code={parsed.content} lang={lang} filename={parsed.filePath} />
    </div>
  )
}

// ---------------------------------------------------------------------------
// EditToolView
// ---------------------------------------------------------------------------

interface EditToolViewProps {
  input: string
}

export function EditToolView({ input }: EditToolViewProps) {
  const parsed = parseEditInput(input)
  if (!parsed) return null
  const diff = generateUnifiedDiff(parsed.oldString, parsed.newString, parsed.filePath)

  return (
    <div>
      <FilePathHeader icon={FilePen} filePath={parsed.filePath} badge="Edit" />
      <ShikiCodeBlock code={diff} lang="diff" filename={parsed.filePath} />
    </div>
  )
}
