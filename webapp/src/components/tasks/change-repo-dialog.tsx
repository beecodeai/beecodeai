import { Loader2 } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { cn } from '@/lib/utils'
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
  const { repos, loading: reposLoading, fetchRepos } = useRepoStore()
  const { changeRepo, loadTask } = useTaskStore()
  const [step, setStep] = useState<Step>('select')
  const [selectedRepoId, setSelectedRepoId] = useState<number | null>(null)
  const [submitting, setSubmitting] = useState(false)

  useEffect(() => {
    if (!open) return
    void fetchRepos()
    setStep('select')
    setSelectedRepoId(null)
    setSubmitting(false)
  }, [open, fetchRepos])

  const availableRepos = repos.filter((repo) => repo.id !== currentRepoId)

  const submit = useCallback(
    async (confirmReset: boolean) => {
      if (selectedRepoId === null) return
      setSubmitting(true)
      try {
        const result = await changeRepo(taskId, selectedRepoId, confirmReset)
        if (result.resetRequired) {
          setStep('confirmReset')
          return
        }
        toast.success('代码库已更换，请重新分配 Agent')
        onClose()
      } catch (error) {
        await loadTask(taskId)
        toast.error(error instanceof Error ? error.message : '更换代码库失败')
      } finally {
        setSubmitting(false)
      }
    },
    [changeRepo, loadTask, onClose, selectedRepoId, taskId],
  )

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => !nextOpen && !submitting && onClose()}>
      <DialogContent className="max-w-sm">
        {step === 'select' ? (
          <>
            <DialogHeader>
              <DialogTitle>更换代码库</DialogTitle>
              <DialogDescription>选择此任务接下来使用的代码库</DialogDescription>
            </DialogHeader>
            <div className="py-4">
              {reposLoading ? (
                <div className="flex items-center justify-center py-6">
                  <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
                </div>
              ) : availableRepos.length === 0 ? (
                <p className="py-6 text-center text-sm text-muted-foreground">没有其他可用代码库</p>
              ) : (
                <div className="flex flex-wrap gap-2">
                  {availableRepos.map((repo) => (
                    <button
                      key={repo.id}
                      type="button"
                      onClick={() => setSelectedRepoId(repo.id)}
                      className={cn(
                        'shrink-0 rounded-full px-3.5 py-1.5 text-[14px] transition-colors',
                        selectedRepoId === repo.id
                          ? 'bg-foreground text-background'
                          : 'border border-border text-foreground active:bg-muted/50',
                      )}
                    >
                      {repo.name}
                    </button>
                  ))}
                </div>
              )}
            </div>
            <DialogFooter>
              <Button variant="ghost" onClick={onClose} disabled={submitting}>
                取消
              </Button>
              <Button
                variant="primary"
                onClick={() => void submit(false)}
                disabled={selectedRepoId === null || submitting}
              >
                {submitting ? '处理中…' : '更换'}
              </Button>
            </DialogFooter>
          </>
        ) : (
          <>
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
              <Button variant="primary" onClick={() => void submit(true)} disabled={submitting}>
                {submitting ? '清理中…' : '废弃会话并更换'}
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}
