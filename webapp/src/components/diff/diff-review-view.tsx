import { Info } from 'lucide-react'
import type { ReactNode } from 'react'
import { cn } from '@/lib/utils'
import type {
  DiffDocument,
  DiffFile,
  DiffHunk,
  DiffLine,
  DiffNote,
  RawLine,
} from '@/utils/diff-document'

const FILE_HEADER_PREFIXES = [
  'diff --git ',
  'index ',
  '--- ',
  '+++ ',
  'old mode ',
  'new mode ',
  'new file mode ',
  'deleted file mode ',
  'similarity index ',
  'rename from ',
  'rename to ',
  'copy from ',
  'copy to ',
  'Binary files ',
  'GIT binary patch',
]

const CHANGE_LABEL: Record<DiffFile['change'], string> = {
  modified: '修改',
  added: '新增',
  deleted: '删除',
  renamed: '重命名',
  copied: '复制',
  unknown: '短 diff',
}

function isFileHeader(raw: string): boolean {
  return FILE_HEADER_PREFIXES.some((prefix) => raw.startsWith(prefix))
}

function firstTitle(file: DiffFile): string | null {
  for (const block of file.blocks) {
    if (block.type === 'raw' && (block.raw.startsWith('--- ') || block.raw.startsWith('+++ '))) {
      return block.raw
    }
  }
  return null
}

function pathLabel(file: DiffFile): string | null {
  if (file.oldPath && file.newPath) {
    return file.oldPath === file.newPath ? file.newPath : `${file.oldPath} → ${file.newPath}`
  }
  return file.newPath ?? file.oldPath ?? firstTitle(file)
}

function fileCounts(file: DiffFile): { added: number; removed: number; hunks: number } {
  let added = 0
  let removed = 0
  let hunks = 0
  const countLines = (lines: Array<DiffLine | DiffNote>) => {
    for (const line of lines) {
      if (line.type !== 'line') continue
      if (line.kind === 'added') added += 1
      else if (line.kind === 'removed') removed += 1
    }
  }
  for (const block of file.blocks) {
    if (block.type === 'hunk') {
      hunks += 1
      countLines(block.entries)
    } else if (block.type === 'line') {
      if (block.kind === 'added') added += 1
      else if (block.kind === 'removed') removed += 1
    }
  }
  return { added, removed, hunks }
}

function range(start: number, count: number): string {
  return count > 1 ? `${start}-${start + count - 1}` : String(start)
}

function modeLabel(file: DiffFile): string | null {
  if (!file.oldMode || !file.newMode || file.oldMode === file.newMode) return null
  return `${file.oldMode} → ${file.newMode}`
}

function NoteCard({ lines, wrap }: { lines: string[]; wrap: boolean }) {
  return (
    <div className="diff-review-note flex items-start bg-[#fff8e6]">
      <span className="flex w-9 flex-none justify-center pt-[9px] select-none max-[360px]:w-8">
        <Info className="size-3 text-[#9a6700]" role="img" aria-label="说明" />
      </span>
      <span
        className={cn(
          'diff-review-note-text min-w-0 flex-1 py-1.5 pl-[2px] pr-[10px] font-sans text-[11.5px] leading-[1.6] text-[#57606a] max-[360px]:pr-[9px]',
          wrap ? 'whitespace-pre-wrap break-words' : 'whitespace-pre',
        )}
      >
        {lines.join('\n')}
      </span>
    </div>
  )
}

function renderSegments(line: DiffLine): ReactNode {
  if (!line.segments?.length) return line.text
  let offset = 0
  return line.segments.map((segment) => {
    const key = `${segment.changed ? 'c' : 'u'}-${offset}`
    offset += segment.text.length
    if (!segment.changed) return <span key={key}>{segment.text}</span>
    return (
      <span
        key={key}
        className={
          line.kind === 'added' ? 'rounded-[3px] bg-[#aceebb]' : 'rounded-[3px] bg-[#ffcecb]'
        }
      >
        {segment.text}
      </span>
    )
  })
}

function LineRow({ line, wrap }: { line: DiffLine; wrap: boolean }) {
  if (line.kind === 'noNewline') {
    return (
      <div className="flex items-start font-mono text-[11px] leading-[1.6]">
        <span className="w-9 flex-none max-[360px]:w-8" aria-hidden="true" />
        <span className="min-w-0 flex-1 whitespace-pre-wrap break-words pl-[2px] pr-[10px] text-[10.5px] text-[#9ca3af] italic max-[360px]:pr-[9px]">
          文件末尾无换行
        </span>
      </div>
    )
  }

  const marker = line.kind === 'added' ? '+' : line.kind === 'removed' ? '-' : ' '
  const number =
    line.kind === 'removed' ? line.oldLine : line.kind === 'added' ? line.newLine : line.newLine
  const markerClass =
    line.kind === 'added'
      ? 'font-bold text-[#1a7f37]'
      : line.kind === 'removed'
        ? 'font-bold text-[#b31d28]'
        : 'text-[#9ca3af]'

  return (
    <div
      className={cn(
        'diff-review-row flex items-start font-mono text-[11px] leading-[1.6]',
        line.kind === 'added' && 'bg-[#dafbe1]',
        line.kind === 'removed' && 'bg-[#ffebe9]',
      )}
    >
      <span
        className="flex w-9 flex-none justify-end pr-[3px] text-[9.5px] leading-[1.85] text-[#9ca3af] select-none max-[360px]:w-8 max-[360px]:pr-[2px]"
        aria-hidden="true"
      >
        <span className={markerClass}>{marker}</span>
        <span>{number ?? ''}</span>
      </span>
      <span
        className={cn(
          'diff-review-text min-w-0 flex-1 pl-[2px] pr-[10px] max-[360px]:pr-[9px]',
          wrap ? 'whitespace-pre-wrap break-words' : 'whitespace-pre',
          line.kind === 'context' && 'text-[#57606a]',
        )}
      >
        {renderSegments(line)}
      </span>
    </div>
  )
}

function HunkView({ hunk, wrap }: { hunk: DiffHunk; wrap: boolean }) {
  return (
    <div className="diff-review-hunk">
      <div className="diff-review-hunk-header flex items-baseline gap-2 border-y border-[#eef0f3] bg-[#fafbfc] px-3 py-1 text-[10.5px] text-[#6b7280]">
        {hunk.lineNumbersKnown ? (
          <>
            <b className="font-semibold text-[#57606a]">旧 {range(hunk.oldStart, hunk.oldCount)}</b>
            <span className="text-[#9ca3af]"> / </span>
            <b className="font-semibold text-[#57606a]">新 {range(hunk.newStart, hunk.newCount)}</b>
          </>
        ) : (
          <b className="font-semibold text-[#57606a]">片段</b>
        )}
        {hunk.section ? (
          <span className="min-w-0 flex-1 truncate text-[#9ca3af]">{hunk.section}</span>
        ) : null}
      </div>
      <div>{renderItems(hunk.entries, wrap)}</div>
    </div>
  )
}

function renderItems(
  items: Array<DiffLine | DiffNote | RawLine>,
  wrap: boolean,
  skipFileHeaders = true,
): ReactNode[] {
  const nodes: ReactNode[] = []
  let notes: string[] = []
  const flush = () => {
    if (notes.length === 0) return
    nodes.push(<NoteCard key={`note-${nodes.length}`} lines={notes} wrap={wrap} />)
    notes = []
  }
  for (const item of items) {
    if (item.type === 'note') {
      notes.push(item.text)
      continue
    }
    flush()
    if (item.type === 'line')
      nodes.push(<LineRow key={`line-${nodes.length}`} line={item} wrap={wrap} />)
    else if (!skipFileHeaders || !isFileHeader(item.raw)) {
      nodes.push(
        <div
          key={`raw-${nodes.length}`}
          className={cn(
            'diff-review-raw px-3 py-0.5 font-mono text-[11px] text-[#57606a]',
            wrap ? 'whitespace-pre-wrap break-words' : 'whitespace-pre',
          )}
        >
          {item.text || ' '}
        </div>,
      )
    }
  }
  flush()
  return nodes
}

function renderBlocks(blocks: DiffFile['blocks'], wrap: boolean): ReactNode[] {
  const nodes: ReactNode[] = []
  let notes: string[] = []
  const flush = () => {
    if (notes.length === 0) return
    nodes.push(<NoteCard key={`note-${nodes.length}`} lines={notes} wrap={wrap} />)
    notes = []
  }
  for (const block of blocks) {
    if (block.type === 'note') {
      notes.push(block.text)
      continue
    }
    flush()
    if (block.type === 'hunk')
      nodes.push(<HunkView key={`hunk-${nodes.length}`} hunk={block} wrap={wrap} />)
    else if (block.type === 'line')
      nodes.push(<LineRow key={`line-${nodes.length}`} line={block} wrap={wrap} />)
    else if (!isFileHeader(block.raw)) {
      nodes.push(
        <div
          key={`raw-${nodes.length}`}
          className={cn(
            'diff-review-raw px-3 py-0.5 font-mono text-[11px] text-[#57606a]',
            wrap ? 'whitespace-pre-wrap break-words' : 'whitespace-pre',
          )}
        >
          {block.text || ' '}
        </div>,
      )
    }
  }
  flush()
  return nodes
}

function FileHeader({ file, variant }: { file: DiffFile; variant: 'full' | 'compact' }) {
  const path = pathLabel(file)
  const counts = fileCounts(file)
  const mode = modeLabel(file)
  // 没有路径也没有标题（短 diff）时不渲染文件头，不再兜底出 "diff"。
  if (!path) return null
  if (variant === 'compact') {
    return (
      <div className="diff-review-file px-3 pb-1 pt-2">
        <div className="diff-review-file-path break-words font-mono text-[11px] text-[#57606a]">
          {path}
          {mode ? <span className="text-[#8c959f]"> · {mode}</span> : null}
          {file.isBinary ? <span className="text-[#8c959f]"> · 二进制</span> : null}
        </div>
      </div>
    )
  }
  return (
    <div className="diff-review-file px-3 pb-2 pt-3">
      <div className="diff-review-file-path break-words text-[12.5px] font-semibold">{path}</div>
      <div className="diff-review-file-meta mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] text-[#8c959f]">
        <span className="rounded-[3px] bg-[#ddf4ff] px-[5px] py-px text-[10px] text-[#0969da]">
          {CHANGE_LABEL[file.change]}
        </span>
        {mode ? <span className="diff-review-file-mode">{mode}</span> : null}
        {file.isBinary ? <span>二进制</span> : null}
        {file.isBinary ? null : (
          <>
            <span className="text-[#1a7f37]">+{counts.added}</span>
            <span className="text-[#b31d28]">-{counts.removed}</span>
            {counts.hunks > 0 ? <span>{counts.hunks} 个片段</span> : null}
          </>
        )}
      </div>
    </div>
  )
}

export function DiffReviewView({
  document,
  variant = 'full',
  wrap = false,
}: {
  document: DiffDocument
  variant?: 'full' | 'compact'
  wrap?: boolean
}) {
  if (document.degraded !== 'none') return null
  // 不变量：开启换行时根容器不可横滚（overflow-x-hidden），所有可能溢出的文本节点
  // （行文本、说明卡、raw 行）都必须跟随 wrap 切到 pre-wrap，否则超宽内容会被永久裁掉。
  // 新增文本节点时要一并覆盖，并保留对应的 wrap 断言。
  return (
    <div
      className={cn(
        'diff-review bg-background font-mono text-[11px] text-foreground',
        wrap ? 'overflow-x-hidden' : 'overflow-x-auto',
      )}
    >
      <div className={cn('diff-review-content min-w-full', wrap ? 'w-full' : 'w-max')}>
        {document.preamble.length > 0 ? (
          <div className="diff-review-preamble">{renderItems(document.preamble, wrap, false)}</div>
        ) : null}
        {(() => {
          let fileOffset = 0
          return document.files.map((file) => {
            const key = `${file.oldPath ?? ''}->${file.newPath ?? ''}-${fileOffset}`
            fileOffset += 1
            return (
              <section key={key} className="diff-review-file-block">
                <FileHeader file={file} variant={variant} />
                {renderBlocks(file.blocks, wrap)}
              </section>
            )
          })
        })()}
      </div>
    </div>
  )
}
