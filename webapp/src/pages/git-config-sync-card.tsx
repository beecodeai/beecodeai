import { GitBranch, Loader2, Monitor, RefreshCw, User, Users } from 'lucide-react'
import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui'
import type { GiteaSyncKind } from '@/lib/schemas/gitea-api'
import { useGitConfigStore } from '@/services/git-config-store'

function kindLabel(kind: GiteaSyncKind): string {
  if (kind === 'user') return '用户'
  if (kind === 'computer') return '电脑'
  if (kind === 'team') return '团队'
  return '代码库'
}

function KindIcon({ kind }: { kind: GiteaSyncKind }) {
  if (kind === 'user') return <User size={16} className="mt-0.5 shrink-0 text-muted-foreground" />
  if (kind === 'computer')
    return <Monitor size={16} className="mt-0.5 shrink-0 text-muted-foreground" />
  if (kind === 'team') return <Users size={16} className="mt-0.5 shrink-0 text-muted-foreground" />
  return <GitBranch size={16} className="mt-0.5 shrink-0 text-muted-foreground" />
}

function statusText(
  sync: {
    configured: boolean
    pendingCount: number
    retryingCount: number
  } | null,
): string {
  if (!sync) return '正在读取…'
  if (!sync.configured)
    return '未配置' + (sync.pendingCount > 0 ? ' · ' + String(sync.pendingCount) + ' 项待同步' : '')
  if (sync.pendingCount === 0) return '已同步'
  const base = '同步中 · 自动处理 ' + String(sync.pendingCount) + ' 条'
  return sync.retryingCount > 0 ? base + ' · ' + String(sync.retryingCount) + ' 项重试中' : base
}

/**
 * Git 配置页「代码托管同步」卡。
 *
 * 只讲自动能收敛的工作；Gitea 仓库被删的错误不在卡里，留在代码库详情页。
 * 没有卡 B、没有逐条重试：撤权/建仓失败由 worker 自动补，重建只走详情页。
 */
export function GitConfigSyncCard() {
  const sync = useGitConfigStore((state) => state.sync)
  const syncError = useGitConfigStore((state) => state.syncError)
  const syncLoading = useGitConfigStore((state) => state.syncLoading)
  const syncing = useGitConfigStore((state) => state.syncing)
  const syncAllError = useGitConfigStore((state) => state.syncAllError)
  const loadSyncStatus = useGitConfigStore((state) => state.loadSyncStatus)
  const syncAll = useGitConfigStore((state) => state.syncAll)
  const [confirmOpen, setConfirmOpen] = useState(false)

  useEffect(() => {
    void loadSyncStatus()
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void loadSyncStatus()
    }, 10_000)
    const onVisible = () => {
      if (document.visibilityState === 'visible') void loadSyncStatus()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [loadSyncStatus])

  async function runSyncAll(): Promise<void> {
    const result = await syncAll()
    if (!result) {
      toast.error('登记失败，请查看页面提示')
      return
    }
    const total = result.users + result.computers + result.teams + result.repos
    toast.success('已登记 ' + String(total) + ' 条，后台处理中')
  }

  const configured = sync?.configured ?? false
  const recentErrors = sync?.recentErrors ?? []

  return (
    <>
      <section className="overflow-hidden rounded-2xl bg-background shadow-sm">
        <div className="flex items-center gap-2 px-4 pb-2 pt-4">
          <RefreshCw size={18} className="text-muted-foreground" />
          <h2 className="font-semibold">代码托管同步</h2>
        </div>
        <p className="px-4 pb-3 text-sm leading-5 text-muted-foreground">
          产品与代码托管的状态同步。撤权失败和建仓失败会自动重试。
        </p>

        {sync === null && syncLoading ? (
          <div className="flex items-center gap-2 border-t border-border px-4 py-4 text-sm text-muted-foreground">
            <Loader2 size={14} className="animate-spin" />
            正在读取…
          </div>
        ) : sync === null && syncError ? (
          <div className="border-t border-border p-4">
            <p className="text-sm leading-5 text-destructive">{syncError}</p>
            <Button className="mt-3 w-full" variant="outline" onClick={() => void loadSyncStatus()}>
              重试
            </Button>
          </div>
        ) : (
          <>
            <div className="flex items-center gap-3 border-t border-border px-4 py-3">
              <p className="min-w-0 flex-1 text-sm leading-5">{statusText(sync)}</p>
              <Button
                size="sm"
                variant="outline"
                className="shrink-0"
                disabled={!configured || syncing}
                onClick={() => setConfirmOpen(true)}
              >
                {syncing ? <Loader2 size={14} className="animate-spin" /> : '全部同步'}
              </Button>
            </div>
            {!configured ? (
              <p className="px-4 pb-3 text-xs leading-5 text-muted-foreground">
                先在页面上方完成 Gitea 配置
              </p>
            ) : null}
            {syncError ? (
              <p className="px-4 pb-3 text-xs leading-5 text-muted-foreground">
                更新失败，稍后自动重试
              </p>
            ) : null}
            {syncAllError ? (
              <p className="px-4 pb-3 text-[13px] leading-5 text-destructive">{syncAllError}</p>
            ) : null}

            {recentErrors.length > 0 ? (
              <div className="divide-y divide-border border-t border-border">
                {recentErrors.map((item, index) => (
                  <div
                    key={item.kind + ':' + item.name + ':' + String(index)}
                    className="px-4 py-3"
                  >
                    <div className="flex items-start gap-2">
                      <KindIcon kind={item.kind} />
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-[15px] font-medium">
                          {kindLabel(item.kind)}「{item.name}」
                        </p>
                        <p className="mt-1 text-[13px] leading-5 text-destructive">{item.error}</p>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            ) : null}
          </>
        )}
      </section>
      <Dialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>同步全部数据？</DialogTitle>
            <DialogDescription>
              将同步全部用户、设备、团队和代码库，并归档已删除的代码库。确定继续？
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="mt-4 gap-2">
            <Button variant="outline" onClick={() => setConfirmOpen(false)}>
              取消
            </Button>
            <Button
              onClick={() => {
                setConfirmOpen(false)
                void runSyncAll()
              }}
            >
              确定同步
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
