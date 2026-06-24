/**
 * CopyTaskDialog — 复制任务到另一个代码库
 *
 * 两步流程：
 * 1. 选择目标 repo（排除当前任务所属 repo）
 * 2. 确认复制（说明将复制标题和评论，关闭旧任务）
 */
import { Copy, Loader2 } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { useNavigate } from 'react-router'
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
import { isSdkError } from '@/lib/sdk/errors'
import { cn } from '@/lib/utils'
import { useRepoStore } from '@/services/repo-store'
import { useTaskStore } from '@/services/task-store'

interface CopyTaskDialogProps {
  open: boolean
  onClose: () => void
  taskId: string
  /** 当前任务所属 repo id，用于排除 */
  currentRepoId: string
}

type Step = 'select' | 'confirm'

export function CopyTaskDialog({ open, onClose, taskId, currentRepoId }: CopyTaskDialogProps) {
  const navigate = useNavigate()
  const { repos, loading: reposLoading, fetchRepos } = useRepoStore()
  const { copyTask } = useTaskStore()

  const [step, setStep] = useState<Step>('select')
  const [selectedRepoId, setSelectedRepoId] = useState<string | null>(null)
  const [copying, setCopying] = useState(false)

  // 可选 repo 列表：排除当前 repo
  const availableRepos = repos.filter((r) => r.id !== currentRepoId)

  // 打开时加载 repo 列表并重置状态
  useEffect(() => {
    if (open) {
      fetchRepos()
      setStep('select')
      setSelectedRepoId(null)
      setCopying(false)
    }
  }, [open, fetchRepos])

  const handleSelectRepo = useCallback((repoId: string) => {
    setSelectedRepoId(repoId)
  }, [])

  const handleNext = useCallback(() => {
    if (!selectedRepoId) return
    setStep('confirm')
  }, [selectedRepoId])

  const handleBack = useCallback(() => {
    setStep('select')
  }, [])

  const handleCopy = useCallback(async () => {
    if (!selectedRepoId) return
    setCopying(true)
    try {
      const newTask = await copyTask(taskId, selectedRepoId)
      toast.success('任务已复制')
      onClose()
      // 跳转到新任务详情页
      navigate(`/home/tasks/${newTask.id}`)
    } catch (e) {
      if (isSdkError(e) && e.code === 'TaskHasActiveSessions') {
        toast.error('请先关闭 Agent 后再复制')
      } else {
        const message = e instanceof Error ? e.message : '复制失败'
        toast.error(message)
      }
    } finally {
      setCopying(false)
    }
  }, [selectedRepoId, taskId, copyTask, onClose, navigate])

  const handleClose = useCallback(() => {
    if (!copying) {
      onClose()
    }
  }, [copying, onClose])

  const selectedRepoId_display = selectedRepoId ?? '未知项目'

  return (
    <Dialog open={open} onOpenChange={(v) => !v && handleClose()}>
      <DialogContent className="max-w-sm">
        {step === 'select' ? (
          <>
            <DialogHeader>
              <DialogTitle>复制到...</DialogTitle>
              <DialogDescription>选择目标项目，将任务复制过去</DialogDescription>
            </DialogHeader>

            <div className="py-4">
              {reposLoading ? (
                <div className="flex items-center justify-center py-6">
                  <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
                </div>
              ) : availableRepos.length === 0 ? (
                <p className="text-sm text-muted-foreground text-center py-6">没有其他可用项目</p>
              ) : (
                <div className="flex flex-wrap gap-2">
                  {availableRepos.map((repo) => (
                    <button
                      key={repo.id}
                      type="button"
                      onClick={() => handleSelectRepo(repo.id)}
                      className={cn(
                        'px-3.5 py-1.5 rounded-full text-[14px] transition-colors shrink-0',
                        selectedRepoId === repo.id
                          ? 'bg-foreground text-background'
                          : 'border border-border text-foreground active:bg-muted/50',
                      )}
                    >
                      {repo.id}
                    </button>
                  ))}
                </div>
              )}
            </div>

            <DialogFooter>
              <Button variant="ghost" onClick={handleClose}>
                取消
              </Button>
              <Button variant="primary" onClick={handleNext} disabled={!selectedRepoId}>
                下一步
              </Button>
            </DialogFooter>
          </>
        ) : (
          <>
            <DialogHeader>
              <DialogTitle>确认复制</DialogTitle>
              <DialogDescription>将在 {selectedRepoId_display} 创建新任务</DialogDescription>
            </DialogHeader>

            <div className="py-3 text-sm text-muted-foreground space-y-1.5">
              <p>• 复制标题和所有评论</p>
              <p>• 原任务将被关闭</p>
            </div>

            <DialogFooter>
              <Button variant="ghost" onClick={handleBack} disabled={copying}>
                返回
              </Button>
              <Button variant="primary" onClick={handleCopy} disabled={copying}>
                {copying ? (
                  <>
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                    复制中...
                  </>
                ) : (
                  <>
                    <Copy className="mr-2 h-4 w-4" />
                    确认复制
                  </>
                )}
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}
