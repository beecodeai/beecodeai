/**
 * Bash 工具专用视图
 *
 * - 成功时展示命令本身 + 命令输出
 * - 输出优先尝试解析 JSON stdout/stderr/return_code；失败时按纯文本展示
 */

import { Terminal } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { parseBashInput, parseBashResult } from '@/utils/tool-result-parser'
import { ShikiCodeBlock } from './file-tool-views'

function BashPathHeader({ command }: { command: string }) {
  const [copied, setCopied] = useState(false)

  const handleCopy = () => {
    navigator.clipboard
      .writeText(command)
      .then(() => {
        setCopied(true)
        setTimeout(() => setCopied(false), 1500)
      })
      .catch((e) => {
        console.warn('[BashPathHeader] clipboard write failed:', e)
        toast.error('复制失败')
      })
  }

  return (
    <div className="mb-2">
      <div className="flex items-center gap-2 text-xs">
        <Terminal size={14} className="text-muted-foreground shrink-0" />
        <code className="text-foreground font-mono text-[12px] break-all min-w-0">{command}</code>
      </div>
      <button
        type="button"
        onClick={handleCopy}
        className="flex items-center gap-1 text-muted-foreground hover:text-foreground transition-colors text-[12px] mt-1 ml-[22px] min-h-[--touch-target-min]"
      >
        {copied ? '已复制' : '复制命令'}
      </button>
    </div>
  )
}

interface BashToolViewProps {
  input: string
  result?: string
}

export function BashToolView({ input, result }: BashToolViewProps) {
  const parsed = parseBashInput(input)
  if (!parsed) return null

  const parsedResult = result ? parseBashResult(result) : null

  return (
    <div className="space-y-2">
      <BashPathHeader command={parsed.command} />
      {parsedResult ? (
        <>
          {parsedResult.stdout && <ShikiCodeBlock code={parsedResult.stdout} lang="bash" />}
          {parsedResult.stderr && <ShikiCodeBlock code={parsedResult.stderr} lang="bash" />}
          {!parsedResult.stdout && !parsedResult.stderr && (
            <div className="text-xs text-muted-foreground">命令执行完成（无输出）</div>
          )}
        </>
      ) : (
        result && <ShikiCodeBlock code={result} lang="bash" />
      )}
    </div>
  )
}
