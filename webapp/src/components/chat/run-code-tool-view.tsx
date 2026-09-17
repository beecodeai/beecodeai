/**
 * DSH `run_code` 工具专用视图。
 *
 * `run_code` 是 DeepSeek Harness PTC 模式的唯一工具：输入是一段 TypeScript
 * 程序体 + 一句 UI 摘要（description），结果是程序实际打印/返回的文本。
 * 展开态展示代码块与输出正文；描述作为折叠态标题由 getToolSummary 处理。
 */
import { parseRunCodeInput } from '@/utils/tool-result-parser'
import { ShikiCodeBlock } from './file-tool-views'

interface RunCodeToolViewProps {
  input: string
  result?: string
}

export function RunCodeToolView({ input, result }: RunCodeToolViewProps) {
  const parsed = parseRunCodeInput(input)
  if (!parsed) return null

  return (
    <div className="space-y-2">
      <ShikiCodeBlock code={parsed.code} lang="typescript" filename="run_code.ts" />
      {result === undefined ? null : result.trim().length > 0 ? (
        <ShikiCodeBlock code={result} lang="text" filename="输出" />
      ) : (
        <div className="text-xs text-muted-foreground">执行完成（无输出）</div>
      )}
    </div>
  )
}
