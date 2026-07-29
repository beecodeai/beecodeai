/**
 * InlineCode — 行内代码组件
 */

interface InlineCodeProps {
  children?: React.ReactNode
}

export function InlineCode({ children }: InlineCodeProps) {
  return (
    <code className="not-prose bg-muted text-foreground px-1.5 py-0.5 rounded text-sm font-mono">
      {children}
    </code>
  )
}
