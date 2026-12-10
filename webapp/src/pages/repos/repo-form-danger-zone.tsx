/**
 * 归档与删除（危险操作）
 *
 * 归档/恢复/删除三段按钮、删除确认弹层（含影响清单），以及它们的忙碌态。
 * 这些区块会出现在基本信息、只读、内置 Gitea 未就绪三种视图里，所以用 hook 收口状态与节点。
 */
import { Archive, Loader2, RotateCcw, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { DeletionImpactList } from '@/components/deletion-impact-list'
import { Button } from '@/components/ui'
import { Modal } from '@/components/ui/modal'
import { errorText } from '@/lib/sdk'
import { getClient } from '@/services/agent-client'
import { tasksAffectedByRepo } from '@/services/deletion-impact'
import { type RepoConfig, useRepoStore } from '@/services/repo-store'
import { useTaskStore } from '@/services/task-store'
import { SectionLabel } from './repo-form-shared'

interface UseRepoDangerZoneOptions {
  repo: RepoConfig | undefined
  isBuiltin: boolean
  canGovern: boolean
  onErrorChange: (error: string) => void
}

/** 归档 / 恢复 / 删除的状态与渲染节点；所有状态都只在危险操作区内读写。 */
export function useRepoDangerZone({
  repo,
  isBuiltin,
  canGovern,
  onErrorChange,
}: UseRepoDangerZoneOptions) {
  const setArchived = useRepoStore((state) => state.setArchived)
  const removeRepo = useRepoStore((state) => state.removeRepo)
  const taskById = useTaskStore((state) => state.taskById)
  const refreshTaskLists = useTaskStore((state) => state.refreshTaskLists)
  const navigate = useNavigate()

  const [archiveBusy, setArchiveBusy] = useState(false)
  const [deleteSheetOpen, setDeleteSheetOpen] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [impactLoading, setImpactLoading] = useState(false)
  const [impactError, setImpactError] = useState('')
  const [syncTargetCount, setSyncTargetCount] = useState<number | null>(null)

  async function handleSetArchived(next: boolean) {
    if (!repo || archiveBusy) return
    setArchiveBusy(true)
    onErrorChange('')
    try {
      await setArchived(repo.id, next)
      toast.success(next ? '代码库已归档' : '代码库已恢复')
    } catch (e) {
      onErrorChange(errorText(e))
    } finally {
      setArchiveBusy(false)
    }
  }

  function handleDelete() {
    if (!repo) return
    setDeleting(true)
    onErrorChange('')
    removeRepo(repo.id)
      .then(() => {
        toast.success('代码库已删除')
        navigate('/repos', { replace: true })
      })
      .catch((e) => {
        onErrorChange(errorText(e))
      })
      .finally(() => {
        setDeleting(false)
      })
  }

  async function openDeleteSheet() {
    setDeleteSheetOpen(true)
    setImpactLoading(true)
    setImpactError('')
    setSyncTargetCount(null)
    // 删除代码库会先停全部同步目标；数量读不到时退回通用文案，不阻塞删除。
    if (isBuiltin && repo) {
      const client = getClient()
      if (client) {
        void client.repo
          .pushMirrorGet({ repoId: repo.id })
          .then((view) => setSyncTargetCount(view.mirrors.length))
          .catch(() => setSyncTargetCount(null))
      }
    }
    try {
      await refreshTaskLists({ throwOnError: true })
    } catch (cause) {
      setImpactError(errorText(cause))
    } finally {
      setImpactLoading(false)
    }
  }

  const archiveSection = canGovern ? (
    <>
      <SectionLabel>归档</SectionLabel>
      <div className="px-4">
        <Button
          variant="outline"
          size="lg"
          className="w-full"
          onClick={() => void handleSetArchived(true)}
          disabled={archiveBusy}
        >
          {archiveBusy ? (
            <Loader2 size={16} className="mr-1.5 animate-spin" />
          ) : (
            <Archive size={16} className="mr-1.5" />
          )}
          归档代码库
        </Button>
        <p className="mt-2 text-xs leading-5 text-muted-foreground">
          归档后不能再新建任务；历史任务和对话仍可查看，可随时恢复。
        </p>
      </div>
    </>
  ) : null

  const restoreSection = canGovern ? (
    <>
      <SectionLabel>归档</SectionLabel>
      <div className="px-4">
        <Button
          variant="primary"
          size="lg"
          className="w-full"
          onClick={() => void handleSetArchived(false)}
          disabled={archiveBusy}
        >
          {archiveBusy ? (
            <Loader2 size={16} className="mr-1.5 animate-spin" />
          ) : (
            <RotateCcw size={16} className="mr-1.5" />
          )}
          恢复代码库
        </Button>
        <p className="mt-2 text-xs leading-5 text-muted-foreground">恢复后可继续新建任务。</p>
      </div>
    </>
  ) : null

  const deleteSection = canGovern ? (
    <>
      <SectionLabel>危险操作</SectionLabel>
      <div className="px-4 pb-6">
        <Button
          variant="outline"
          size="lg"
          className="w-full border-destructive/30 text-destructive"
          onClick={() => void openDeleteSheet()}
          disabled={deleting}
        >
          {deleting && <Loader2 size={16} className="mr-1.5 animate-spin" />}
          <Trash2 size={16} className="mr-1.5" />
          删除代码库
        </Button>
      </div>
    </>
  ) : null

  const deleteModal = repo ? (
    <Modal
      open={deleteSheetOpen}
      onOpenChange={setDeleteSheetOpen}
      variant="confirm"
      busy={deleting}
      title={`删除「${repo.name}」`}
      description={
        isBuiltin ? (
          syncTargetCount !== null && syncTargetCount > 0 ? (
            <>
              删除后无法恢复，以下开放任务会一并关闭；将停止该库全部 {syncTargetCount}{' '}
              个同步目标。目标平台上的旧令牌不会自动清除；在途的一次同步可能完成；停止失败则代码库不删除。
            </>
          ) : syncTargetCount === 0 ? (
            <>删除后无法恢复，以下开放任务会一并关闭；该库当前没有同步目标。</>
          ) : (
            <>
              删除后无法恢复，以下开放任务会一并关闭；删除时会先停止该库的全部同步目标，停止失败则代码库不删除。目标平台上的旧令牌不会自动清除。
            </>
          )
        ) : (
          <>删除后无法恢复，以下开放任务会一并关闭；历史记录仍会保留。</>
        )
      }
      bodyClassName="px-0 pb-0"
      footer={
        <>
          <Button
            variant="destructive"
            size="lg"
            onClick={handleDelete}
            disabled={deleting || impactLoading || Boolean(impactError)}
          >
            {deleting && <Loader2 size={16} className="mr-1.5 animate-spin" />}
            {deleting ? '删除中…' : '删除'}
          </Button>
          <Button
            variant="outline"
            size="lg"
            onClick={() => setDeleteSheetOpen(false)}
            disabled={deleting}
          >
            取消
          </Button>
        </>
      }
    >
      <DeletionImpactList
        loading={impactLoading}
        error={impactError}
        sections={[
          {
            title: '将关闭的开放任务',
            items: tasksAffectedByRepo(repo.id, Object.values(taskById)),
          },
        ]}
      />
    </Modal>
  ) : null

  return { archiveSection, restoreSection, deleteSection, deleteModal }
}
