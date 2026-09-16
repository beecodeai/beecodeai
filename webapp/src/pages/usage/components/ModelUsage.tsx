import type { FC } from 'react'
import type { UsageModelRow, UsageSource } from '@/lib/sdk/modules/usage'
import { formatPercent, formatTokens } from '../usage-format'

interface ModelUsageProps {
  models: (UsageModelRow & { source: UsageSource })[]
}

const EmptyRow: FC<{ text: string }> = ({ text }) => (
  <p className="bg-background px-4 py-8 text-center text-sm text-muted-foreground">{text}</p>
)

const ModelRow: FC<{ model: UsageModelRow & { source: UsageSource } }> = ({ model }) => (
  <div className="flex items-center gap-3 px-4 py-3">
    <div className="min-w-0 flex-1">
      <div className="truncate text-sm font-medium text-foreground">{model.model}</div>
      <div className="mt-0.5 text-xs text-muted-foreground">
        {
          (
            {
              claude: 'Claude Code',
              codex: 'Codex',
              opencode: 'OpenCode',
              goose: 'Goose',
              pi: 'Pi',
              qwen: 'Qwen Code',
              kimi: 'Kimi Code',
              deepseekharness: 'DeepSeek Harness',
            } as Record<UsageSource, string>
          )[model.source]
        }{' '}
        · 缓存命中 {formatPercent(model.cacheHitRate)}
      </div>
    </div>
    <div className="text-right">
      <div className="text-sm tabular-nums text-foreground">{formatTokens(model.totalTokens)}</div>
      <div className="text-[11px] text-muted-foreground">总 Token</div>
    </div>
  </div>
)

export const ModelUsage: FC<ModelUsageProps> = ({ models }) => {
  if (models.length === 0) return <EmptyRow text="没有可用的模型数据" />

  return (
    <div className="divide-y divide-border bg-background">
      {models.map((model) => (
        <ModelRow key={`${model.source}:${model.model}`} model={model} />
      ))}
    </div>
  )
}
