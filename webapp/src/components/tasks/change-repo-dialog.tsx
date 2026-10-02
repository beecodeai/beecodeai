import { useCallback, useEffect, useState } from 'react'
import { toast } from 'sonner'
import { RepoPickerSheet } from '@/components/repo-picker-sheet'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { errorText } from '@/lib/sdk'
import { useRepoStore } from '@/services/repo-store'
import { useTaskStore } from '@/services/task-store'

interface ChangeRepoDialogProps {
  open: boolean
  onClose: () => void
  taskId: number
  currentRepoId: number
}

type Step = 'select' | 'confirmReset'

export function ChangeRepoDialog({ open, onClose, taskId, currentRepoId }: ChangeRepoDialogProps) {
  const { repos, fetchRepos } = useRepoStore()
  const { changeRepo, loadTask } = useTaskStore()
  const [step, setStep] = useState<Step>('select')
  const [pendingRepoId, setPendingRepoId] = useState<number | null>(null)
  const [submitting, setSubmitting] = useState(false)

  useEffect(() => {
    if (!open) return
    void fetchRepos()
    setStep('select')
    setPendingRepoId(null)
    setSubmitting(false)
  }, [open, fetchRepos])

  const submit = useCallback(
    async (repoId: number, confirmReset: boolean) => {
      setSubmitting(true)
      try {
        const result = await changeRepo(taskId, repoId, confirmReset)
        if (result.resetRequired) {
          setPendingRepoId(repoId)
          setStep('confirmReset')
          return
        }
        toast.success('代码库已更换，请重新分配 Agent')
        onClose()
      } catch (error) {
        await loadTask(taskId)
        toast.error(errorText(error))
      } finally {
        setSubmitting(false)
      }
    },
    [changeRepo, loadTask, onClose, taskId],
  )

  if (!open) return null

  if (step === 'select') {
    return (
      <RepoPickerSheet
        visible
        title="更换代码库"
        repos={repos}
        disabledId={currentRepoId}
        showCurrent
        onSelect={(repoId) => void submit(repoId, false)}
        onClose={onClose}
      />
    )
  }

  return (
    <Dialog open onOpenChange={(nextOpen) => !nextOpen && !submitting && onClose()}>
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle>需要清理执行数据</DialogTitle>
          <DialogDescription>
            更换代码库前将停止并移除 Agent、关闭自动跟进和重复调度，并将现有 Session
            标记为废弃。消息、managed workdir
            及其中未提交的改动会随本地执行数据一起清理；任务状态仍保持 Open 或 Closed。
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="ghost" onClick={() => setStep('select')} disabled={submitting}>
            返回
          </Button>
          <Button
            variant="primary"
            onClick={() => pendingRepoId !== null && void submit(pendingRepoId, true)}
            disabled={submitting || pendingRepoId === null}
          >
            {submitting ? '清理中…' : '废弃会话并更换'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
