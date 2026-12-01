/**
 * 脚本工具专用视图（DSH `run_code` / Pi `codemode`）。
 *
 * 两者输入都是一段程序体 + 可选的 UI 摘要（description），结果是程序实际打印/返回的文本。
 * 展开态展示代码块与输出正文；描述作为折叠态标题由 getToolSummary 处理。
 */
import { parseRunCodeInput } from '@/utils/tool-result-parser'
import { ShikiCodeBlock } from './file-tool-views'

interface RunCodeToolViewProps {
  input: string
  result?: string
  /** 卡片里的文件名与语言：DSH run_code 是 TypeScript，Pi codemode 是 JavaScript。 */
  filename?: string
  lang?: string
}

export function RunCodeToolView({
  input,
  result,
  filename = 'run_code.ts',
  lang = 'typescript',
}: RunCodeToolViewProps) {
  const parsed = parseRunCodeInput(input)
  if (!parsed) return null

  return (
    <div className="space-y-2">
      <ShikiCodeBlock code={parsed.code} lang={lang} filename={filename} />
      {result === undefined ? null : result.trim().length > 0 ? (
        <ShikiCodeBlock code={result} lang="text" filename="输出" />
      ) : (
        <div className="text-xs text-muted-foreground">执行完成（无输出）</div>
      )}
    </div>
  )
}
