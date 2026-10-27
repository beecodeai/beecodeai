// biome-ignore-all lint/suspicious/noArrayIndexKey: diff lines are immutable and reordered only by a new parse.
import type { UnifiedDiffLine } from '@/utils/unified-diff'

interface DiffViewProps {
  lines: UnifiedDiffLine[]
}

const ROW_CONTENT_CLASS = 'diff-row flex min-w-full'
const CODE_BASE_CLASS = 'diff-code whitespace-pre pr-3'

function markerFor(type: UnifiedDiffLine['type']): string {
  if (type === 'added') return '+'
  if (type === 'removed') return '-'
  return ' '
}

function markerClass(type: UnifiedDiffLine['type']): string {
  if (type === 'added') return 'text-[#22863a]'
  if (type === 'removed') return 'text-[#b31d28]'
  return 'text-muted-foreground/50'
}

/**
 * 只渲染 diff 行，不包含滚动容器/卡片头。
 * 宿主负责 overflow-x-auto（.diff-scroll），打印样式在 print-document.css 顶层覆盖折行。
 */
export function DiffView({ lines }: DiffViewProps) {
  return (
    <div className="diff-view bg-background font-mono text-sm leading-[1.5]">
      <div className="diff-inner w-max min-w-full">
        {lines.map((line, index) => {
          if (line.type === 'hunk') {
            return (
              <div
                key={index}
                className="diff-hunk whitespace-pre bg-[#ddf4ff] py-0 pr-3 pl-6 text-[#59636e]"
              >
                {line.text || ' '}
              </div>
            )
          }
          if (line.type === 'meta') {
            return (
              <div
                key={index}
                className="diff-meta whitespace-pre bg-[#f6f8fa] py-0 pr-3 pl-6 text-[#59636e]"
              >
                {line.text || ' '}
              </div>
            )
          }
          if (line.type === 'text') {
            const isComment = line.text.trimStart().startsWith('#')
            return (
              <div
                key={index}
                className={
                  isComment
                    ? 'diff-text diff-comment whitespace-pre bg-[#f6f8fa] py-0 pr-3 pl-6 text-[#59636e]'
                    : 'diff-text whitespace-pre py-0 pr-3 pl-6 text-foreground'
                }
              >
                {line.text || ' '}
              </div>
            )
          }

          const segments = line.segments?.length
            ? line.segments
            : [{ text: line.text, changed: false }]
          const rowTint =
            line.type === 'added' ? 'bg-[#dafbe1]' : line.type === 'removed' ? 'bg-[#ffebe9]' : ''

          return (
            <div key={index} className={`${ROW_CONTENT_CLASS} ${rowTint}`}>
              <span
                aria-hidden="true"
                className={`diff-marker w-6 shrink-0 select-none text-center ${markerClass(line.type)}`}
              >
                {markerFor(line.type)}
              </span>
              <code className={CODE_BASE_CLASS}>
                {segments.map((segment, segmentIndex) =>
                  segment.changed && line.type !== 'context' ? (
                    <span
                      key={segmentIndex}
                      className={
                        line.type === 'added'
                          ? 'rounded-[3px] bg-[#aceebb]'
                          : 'rounded-[3px] bg-[#ffcecb]'
                      }
                    >
                      {segment.text}
                    </span>
                  ) : (
                    <span key={segmentIndex}>{segment.text}</span>
                  ),
                )}
              </code>
            </div>
          )
        })}
      </div>
    </div>
  )
}
