/**
 * InlineCode — 行内代码组件
 *
 * 行内代码里若是颜色模型（HEX / RGB / HSL），在文本后追加色块；点击色块复制颜色值。
 */

import { useClipboard } from '@/hooks/use-clipboard'
import { parseMarkdownColor } from '@/lib/markdown-color'

interface InlineCodeProps {
  children?: React.ReactNode
}

function ColorChip({ color }: { color: string }) {
  const { copy, copied } = useClipboard()
  return (
    <button
      type="button"
      className="md-color-chip"
      style={{ backgroundColor: color }}
      title={copied ? '已复制' : color}
      aria-label={`颜色 ${color}，点击复制`}
      onClick={() => void copy(color)}
    />
  )
}

export function InlineCode({ children }: InlineCodeProps) {
  const color = typeof children === 'string' ? parseMarkdownColor(children) : null
  return (
    <code className="not-prose bg-muted text-foreground px-1.5 py-0.5 rounded text-sm font-mono">
      {children}
      {color && <ColorChip color={color} />}
    </code>
  )
}
