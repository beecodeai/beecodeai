/**
 * 内置 Gitea 状态：状态横幅、未就绪视图（创建中/创建失败）、重新创建确认弹层与重试。
 *
 * 「创建中 / 创建失败 / 不可用 / 可用但同步失败」四种状态来自 repo 字段，
 * 展示与重试逻辑与拆分前一致；provisioning / recreateConfirmOpen 由 useRepoGiteaProvision 持有。
 */
import { GitBranch, Loader2 } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { toast } from 'sonner'
import { Button, FormCard } from '@/components/ui'
import { Modal } from '@/components/ui/modal'
import { errorText } from '@/lib/sdk'
import { type RepoConfig, useRepoStore } from '@/services/repo-store'
import { CardDivider, InfoRow } from './repo-form-shared'

export type GiteaBuiltinState = 'creating' | 'failed' | 'unavailable' | 'sync-error' | 'ok'

interface GiteaStatusBannerProps {
  state: Exclude<GiteaBuiltinState, 'ok'>
  repo: RepoConfig
  interactive: boolean
  provisioning: boolean
  onRetry: () => void
}

/** 四种异常状态横幅；只读视图传 interactive=false（不显示重试按钮）。 */
export function GiteaStatusBanner({
  state,
  repo,
  interactive,
  provisioning,
  onRetry,
}: GiteaStatusBannerProps) {
  if (state === 'creating')
    return (
      <div className="mx-4 mt-4 rounded-xl bg-muted px-3.5 py-3 text-sm">
        <p className="font-medium text-foreground">正在创建 Gitea 仓库…</p>
        <p className="mt-1 leading-5 text-muted-foreground">
          通常几秒内完成；完成后刷新本页即可看到仓库地址。
        </p>
      </div>
    )
  if (state === 'failed')
    return (
      <div className="mx-4 mt-4 rounded-xl bg-destructive/10 px-3.5 py-3 text-sm">
        <p className="font-medium text-destructive">创建未完成</p>
        <p className="mt-1 leading-5 text-destructive">{repo.giteaSyncError}</p>
        {interactive && (
          <div className="mt-3">
            <Button size="sm" onClick={onRetry} disabled={provisioning}>
              {provisioning && <Loader2 size={14} className="mr-1 animate-spin" />}
              重试
            </Button>
          </div>
        )}
      </div>
    )
  if (state === 'unavailable')
    return (
      <div className="mx-4 mt-4 rounded-xl bg-destructive/10 px-3.5 py-3 text-sm">
        <p className="font-medium text-destructive">Gitea 仓库不可用</p>
        <p className="mt-1 leading-5 text-destructive">
          {repo.giteaSyncError ?? 'Gitea 仓库当前不可用，请重试。'}
        </p>
        <p className="mt-1 leading-5 text-muted-foreground">
          代码库暂时不可用。修复 Gitea 后可在本页重试；若仓库已被删除，重试时会提示重新创建。
        </p>
        {interactive && (
          <div className="mt-3">
            <Button size="sm" onClick={onRetry} disabled={provisioning}>
              {provisioning && <Loader2 size={14} className="mr-1 animate-spin" />}
              重试
            </Button>
          </div>
        )}
      </div>
    )
  return (
    <div className="mx-4 mt-4 rounded-xl bg-amber-50 px-3.5 py-3 text-sm text-amber-700">
      <p className="font-medium">代码库可用；Gitea 同步失败</p>
      <p className="mt-1 leading-5">{repo.giteaSyncError}</p>
      {interactive && (
        <div className="mt-3">
          <Button size="sm" onClick={onRetry} disabled={provisioning}>
            {provisioning && <Loader2 size={14} className="mr-1 animate-spin" />}
            重试
          </Button>
        </div>
      )}
    </div>
  )
}

interface RepoFormGiteaNotReadyProps {
  repo: RepoConfig
  state: 'creating' | 'failed'
  typeLabel: string
  canGovern: boolean
  statusBanner: ReactNode
  archiveSection: ReactNode
  deleteSection: ReactNode
}

/** 内置 Gitea 尚未就绪时的整页内容（信息卡 + 后续操作提示 + 归档/删除）。 */
export function RepoFormGiteaNotReady({
  repo,
  state,
  typeLabel,
  canGovern,
  statusBanner,
  archiveSection,
  deleteSection,
}: RepoFormGiteaNotReadyProps) {
  return (
    <>
      {statusBanner}
      <FormCard className="mt-4">
        <InfoRow label="类型" value={typeLabel} valueIcon={GitBranch} />
        <CardDivider />
        <InfoRow label="Gitea 仓库" value="创建后自动生成" />
        <CardDivider />
        <InfoRow label="归属团队" value={repo.teamName ?? '—'} />
        <CardDivider />
        <InfoRow label="状态" value={state === 'creating' ? '创建中' : '创建失败'} />
      </FormCard>
      <p className="px-4 pt-3 text-xs leading-5 text-muted-foreground">
        {state === 'creating'
          ? canGovern
            ? '如长时间没有变化，可删除后重新创建。'
            : '如长时间没有变化，请联系团队负责人删除后重建。'
          : canGovern
            ? '重试不会重复创建仓库；上次已建好的部分会被复用。'
            : '重试不会重复创建仓库；如需放弃，请联系团队负责人删除。'}
      </p>
      {archiveSection}
      {deleteSection}
      <p className="px-4 pb-6 pt-2 text-center text-[11px] text-muted-foreground">ID {repo.id}</p>
    </>
  )
}

/** 「重新创建 Gitea 仓库」确认弹层。 */
export function RepoFormRecreateModal({
  open,
  busy,
  onOpenChange,
  onConfirm,
}: {
  open: boolean
  busy: boolean
  onOpenChange: (open: boolean) => void
  onConfirm: () => void
}) {
  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      variant="confirm"
      busy={busy}
      title="重新创建 Gitea 仓库"
      description="Gitea 仓库已被删除。重新创建会新建一个空仓库，原有提交无法恢复。"
      footer={
        <>
          <Button variant="primary" size="lg" onClick={onConfirm} disabled={busy}>
            {busy && <Loader2 size={16} className="mr-1.5 animate-spin" />}
            重新创建
          </Button>
          <Button variant="outline" size="lg" onClick={() => onOpenChange(false)}>
            取消
          </Button>
        </>
      }
    />
  )
}

interface UseRepoGiteaProvisionOptions {
  repo: RepoConfig | undefined
  builtinState: GiteaBuiltinState | null
  onErrorChange: (error: string) => void
  onSynced: (next: RepoConfig | undefined) => void
}

/** 内置 Gitea 的重试 / 重新创建：provisioning、确认弹层与两个入口都在此收口。 */
export function useRepoGiteaProvision({
  repo,
  builtinState,
  onErrorChange,
  onSynced,
}: UseRepoGiteaProvisionOptions) {
  const provisionRepo = useRepoStore((state) => state.provisionRepo)
  const [provisioning, setProvisioning] = useState(false)
  const [recreateConfirmOpen, setRecreateConfirmOpen] = useState(false)

  async function handleProvision(recreateMissing = false) {
    if (!repo) return
    setProvisioning(true)
    onErrorChange('')
    try {
      const result = await provisionRepo(repo.id, { recreateMissing })
      onSynced(useRepoStore.getState().getRepo(repo.id))
      if (result.giteaErrorCode === 'gitea_repo_missing' && !recreateMissing) {
        setRecreateConfirmOpen(true)
        return
      }
      if (result.giteaSyncError) {
        toast.error('同步失败：' + result.giteaSyncError)
      } else {
        toast.success('已同步')
      }
    } catch (e) {
      onErrorChange(errorText(e))
    } finally {
      setProvisioning(false)
    }
  }

  function confirmRecreate() {
    setRecreateConfirmOpen(false)
    void handleProvision(true)
  }

  function statusBanner(interactive: boolean) {
    if (!repo || builtinState === null || builtinState === 'ok') return null
    return (
      <GiteaStatusBanner
        state={builtinState}
        repo={repo}
        interactive={interactive}
        provisioning={provisioning}
        onRetry={() => void handleProvision()}
      />
    )
  }

  const recreateModal = (
    <RepoFormRecreateModal
      open={recreateConfirmOpen}
      busy={provisioning}
      onOpenChange={setRecreateConfirmOpen}
      onConfirm={confirmRecreate}
    />
  )

  return { provisioning, statusBanner, recreateModal }
}
