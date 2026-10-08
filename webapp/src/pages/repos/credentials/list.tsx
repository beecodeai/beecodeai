/**
 * RepoCredentialList — 代码库可用凭证
 *
 * 列出本库拥有的 + 其他库共享进来的凭证；每行一个「自动授权」开关（本库管理者可拨），
 * 共享进来的可移除（self-exit）。凭证内容/归属在详情页管理。
 *
 * 数据从 credential-store 的库维度投影读取，写操作经 store 更新；不再本地缓存。
 */
import { ChevronRight, Key, Loader2, Plus } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useNavigate, useParams } from 'react-router'
import { toast } from 'sonner'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { Button, Switch } from '@/components/ui'
import { errorText } from '@/lib/sdk'
import type { RepoCredentialSummary } from '@/lib/sdk/modules/credential.js'
import { useCredentialStore } from '@/services/credential-store'
import { useRepoStore } from '@/services/repo-store'
import { parsePositiveIdParam } from '@/utils/task-id'

export function RepoCredentialList() {
  const { repoId: repoIdParam } = useParams<{ repoId?: string }>()
  const repoId = parsePositiveIdParam(repoIdParam)
  const navigate = useNavigate()
  const repos = useRepoStore((state) => state.repos)
  const fetchRepos = useRepoStore((state) => state.fetchRepos)
  const repo = repos.find((item) => item.id === repoId)

  const entry = useCredentialStore((state) =>
    repoId === undefined ? undefined : state.repoCredentials[repoId],
  )
  const fetchRepoCredentials = useCredentialStore((state) => state.fetchRepoCredentials)
  const setCredentialAutoMaterialize = useCredentialStore(
    (state) => state.setCredentialAutoMaterialize,
  )
  const removeCredentialShare = useCredentialStore((state) => state.removeCredentialShare)

  const [busyId, setBusyId] = useState<number | null>(null)

  const items = entry?.items ?? []
  // 首次挂载 entry 尚未建立：按 loading 处理，避免先闪「还没有可用凭证」。
  const loading = entry ? entry.loading : repoId !== undefined
  const error = entry?.error ?? ''

  useEffect(() => {
    void fetchRepos()
  }, [fetchRepos])
  useEffect(() => {
    if (repoId === undefined) return
    void fetchRepoCredentials(repoId)
  }, [repoId, fetchRepoCredentials])

  async function toggleAuto(credential: RepoCredentialSummary, enabled: boolean) {
    if (repoId === undefined) return
    setBusyId(credential.id)
    try {
      await setCredentialAutoMaterialize({ repoId, credentialId: credential.id, enabled })
    } catch (e) {
      toast.error(errorText(e))
    } finally {
      setBusyId(null)
    }
  }

  async function removeShare(credential: RepoCredentialSummary) {
    if (repoId === undefined) return
    setBusyId(credential.id)
    try {
      await removeCredentialShare({ repoId, credentialId: credential.id })
      toast.success('已移除')
    } catch (e) {
      toast.error(errorText(e))
    } finally {
      setBusyId(null)
    }
  }

  if (repoId === undefined) {
    return (
      <PageLayout>
        <PageHeader title="凭证" backButton />
        <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6">
          <p className="text-sm text-muted-foreground">代码库不存在</p>
          <Button variant="ghost" size="sm" onClick={() => navigate('/repos')}>
            返回代码库列表
          </Button>
        </div>
      </PageLayout>
    )
  }

  return (
    <PageLayout>
      <PageHeader
        title="凭证"
        backButton
        rightAction={
          <Button
            variant="primary"
            size="icon"
            className="rounded-full"
            aria-label="创建凭证"
            onClick={() => navigate('/credentials/create?repoId=' + String(repoId))}
          >
            <Plus size={20} />
          </Button>
        }
      />
      <div className="flex-1 overflow-auto" style={{ paddingBottom: 'var(--safe-area-bottom)' }}>
        {repo && <p className="px-4 pt-3 text-xs text-muted-foreground">代码库：{repo.name}</p>}
        <p className="px-4 pt-1 text-xs leading-5 text-muted-foreground">
          开启后，新建任务会自动加入该凭证；已有任务不受影响。Agent
          需要时才取用，不会预先下发到设备。需要给已有任务补授权时，在任务对话里引用凭证或 🎫
          添加临时凭证。
        </p>

        {loading && items.length === 0 ? (
          <div className="flex min-h-[50vh] items-center justify-center text-muted-foreground">
            <Loader2 size={20} className="animate-spin" />
          </div>
        ) : error ? (
          <div className="flex min-h-[60vh] flex-col items-center justify-center gap-4 px-6 text-muted-foreground">
            <p className="text-sm">{error}</p>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => void fetchRepoCredentials(repoId, { force: true })}
            >
              重试
            </Button>
          </div>
        ) : items.length === 0 ? (
          <div className="flex min-h-[60vh] flex-col items-center justify-center gap-4 px-6 text-muted-foreground">
            <div className="flex h-16 w-16 items-center justify-center rounded-2xl bg-muted">
              <Key size={32} />
            </div>
            <p className="text-sm">该代码库还没有可用凭证</p>
            <Button
              variant="primary"
              size="default"
              onClick={() => navigate('/credentials/create?repoId=' + String(repoId))}
            >
              新建凭证
            </Button>
          </div>
        ) : (
          <div className="mt-2 animate-page-enter">
            {items.map((credential) => (
              <div
                key={credential.id}
                className="flex w-full items-center gap-2 px-4 py-3 transition-colors"
              >
                <button
                  type="button"
                  onClick={() => navigate('/credentials/' + String(credential.id) + '/detail')}
                  className="flex min-w-0 flex-1 items-center gap-3 text-left"
                >
                  <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-accent">
                    <Key size={18} className="text-accent-foreground" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="text-scroll text-[17px] font-medium text-foreground">
                      {credential.name}
                    </div>
                    <div className="mt-0.5 truncate text-xs text-muted-foreground">
                      {credential.shared
                        ? '来自 ' + (credential.ownerRepoName ?? '其他代码库')
                        : '本库'}
                      {credential.frozen ? ' · 已冻结' : ''}
                    </div>
                  </div>
                </button>
                <div className="flex shrink-0 items-center gap-2">
                  <span className="text-xs text-muted-foreground">自动授权</span>
                  <Switch
                    checked={credential.autoMaterialize}
                    disabled={
                      !credential.canManage || busyId === credential.id || credential.frozen
                    }
                    onCheckedChange={(checked) => void toggleAuto(credential, checked)}
                  />
                  {credential.shared && credential.canManage && (
                    <button
                      type="button"
                      aria-label="移除共享"
                      className="text-xs text-muted-foreground disabled:opacity-50"
                      disabled={busyId === credential.id}
                      onClick={() => void removeShare(credential)}
                    >
                      移除
                    </button>
                  )}
                  <ChevronRight size={16} className="text-muted-foreground" />
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </PageLayout>
  )
}
