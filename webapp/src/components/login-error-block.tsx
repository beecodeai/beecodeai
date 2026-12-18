import { Check, Copy } from 'lucide-react'
import { useClipboard } from '@/hooks/use-clipboard'

/**
 * 登录失败的就地错误块：原始错误直接展开（超长限高滚动），右侧一个复制图标。
 *
 * 不做「查看详情」二级弹层：失败只有这一个状态，中文原因在弹层说明里，
 * 原始错误在这里；复制内容 = 中文原因 + 原始错误。
 */
export function LoginErrorBlock({
  error,
  errorDetail,
  runtimeLabel,
  runtimeType,
}: {
  error: string | null
  errorDetail: string | null
  runtimeLabel: string
  runtimeType: string
}) {
  const { copy, copied } = useClipboard()
  const detail = errorDetail?.trim()
  if (!detail) return null
  const reason = error ?? `${runtimeLabel} 登录未完成，请重试`
  return (
    <div className="mt-3 flex items-start gap-2 rounded-[var(--radius)] border border-border bg-muted/40 p-3">
      <pre className="max-h-32 min-w-0 flex-1 overflow-auto whitespace-pre-wrap break-all font-mono text-xs leading-5 text-muted-foreground">
        {detail}
      </pre>
      <button
        type="button"
        aria-label={copied ? '已复制' : '复制错误信息'}
        title={copied ? '已复制' : '复制错误信息'}
        onClick={() =>
          void copy(
            `【艺爪编程 登录失败】\n软件: ${runtimeLabel} (${runtimeType})\n原因: ${reason}\n— 详情 —\n${detail}`,
          )
        }
        className="flex size-8 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
      >
        {copied ? <Check size={15} /> : <Copy size={15} />}
      </button>
    </div>
  )
}
