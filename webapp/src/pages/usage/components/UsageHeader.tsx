import { Loader2, RefreshCw } from 'lucide-react'
import type { FC } from 'react'
import { PageHeader } from '@/components/page-header'
import { Button } from '@/components/ui'
import { useUsageStore } from '@/services/usage-store'

interface UsageHeaderProps {
  onRefresh: () => void
}

/** 页面标题栏：唯一固定区，只保留返回与刷新。 */
export const UsageHeader: FC<UsageHeaderProps> = ({ onRefresh }) => {
  const computerId = useUsageStore((state) => state.computerId)
  const loading = useUsageStore((state) => state.loading)
  const report = useUsageStore((state) => state.report)
  const error = useUsageStore((state) => state.error)

  const isGenerating = loading || (!!computerId && !report && !error)

  return (
    <PageHeader
      title="用量概览"
      backButton="/home?tab=profile"
      rightAction={
        computerId !== 0 ? (
          <Button size="sm" variant="ghost" disabled={isGenerating} onClick={onRefresh}>
            {isGenerating ? (
              <Loader2 size={15} className="mr-1.5 animate-spin" />
            ) : (
              <RefreshCw size={15} className="mr-1.5" />
            )}
            {report ? '刷新' : isGenerating ? '生成中' : '生成'}
          </Button>
        ) : undefined
      }
    />
  )
}
