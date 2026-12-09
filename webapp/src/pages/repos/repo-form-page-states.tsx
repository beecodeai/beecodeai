/**
 * RepoForm 页面级状态：加载中 / 无权限 / 不存在 / 加载失败
 *
 * 只在「没有可渲染的代码库」时由 form.tsx 接管整页；四态的单测未覆盖，
 * 行为由 impl 前/后同路由同尺寸截图对照锁定。
 */
import { Lock } from 'lucide-react'
import { useNavigate } from 'react-router'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { Button } from '@/components/ui'

export type RepoFormPageState = 'loading' | 'denied' | 'missing' | 'error'

interface RepoFormPageStatesProps {
  state: RepoFormPageState
  /** 加载失败时的服务端错误文案；为空时回落「加载失败」。 */
  loadError: string
  onRetry: () => void
}

export function RepoFormPageStates({ state, loadError, onRetry }: RepoFormPageStatesProps) {
  const navigate = useNavigate()

  if (state === 'denied') {
    return (
      <PageLayout>
        <PageHeader title="代码库" backButton />
        <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
          <div className="flex h-16 w-16 items-center justify-center rounded-2xl bg-background text-muted-foreground">
            <Lock size={28} />
          </div>
          <p className="text-sm text-foreground">你没有访问这个代码库的权限</p>
          <p className="text-xs text-muted-foreground">
            它可能仅对成员开放；需要访问请联系库负责人
          </p>
        </div>
      </PageLayout>
    )
  }

  if (state === 'missing') {
    return (
      <PageLayout>
        <PageHeader title="代码库" backButton />
        <div className="flex flex-1 flex-col items-center justify-center px-6 gap-3">
          <p className="text-muted-foreground text-sm">代码库不存在</p>
          <Button variant="ghost" size="sm" onClick={() => navigate('/repos')}>
            返回列表
          </Button>
        </div>
      </PageLayout>
    )
  }

  if (state === 'loading') {
    return (
      <PageLayout>
        <PageHeader title="代码库" backButton />
        <div className="flex flex-1 items-center justify-center px-6 text-sm text-muted-foreground">
          加载中…
        </div>
      </PageLayout>
    )
  }

  return (
    <PageLayout>
      <PageHeader title="代码库" backButton />
      <div className="flex flex-1 flex-col items-center justify-center px-6 gap-3">
        <p className="text-muted-foreground text-sm">{loadError || '加载失败'}</p>
        <Button variant="ghost" size="sm" onClick={onRetry}>
          重试
        </Button>
      </div>
    </PageLayout>
  )
}
