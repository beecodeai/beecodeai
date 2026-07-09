/**
 * SessionConfirmDialogs — 中断/关闭确认对话框
 *
 * 从 session-detail.tsx 中提取，减少页面文件行数。
 */
import { Button } from '@/components/ui'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'

interface SessionConfirmDialogsProps {
  showInterruptDialog: boolean
  setShowInterruptDialog: (open: boolean) => void
  isInterrupting: boolean
  handleInterrupt: () => void
  showCloseDialog: boolean
  setShowCloseDialog: (open: boolean) => void
  isClosing: boolean
  handleClose: () => void
  showAbandonDialog: boolean
  setShowAbandonDialog: (open: boolean) => void
  isAbandoning: boolean
  handleAbandon: () => void
}

export function SessionConfirmDialogs({
  showInterruptDialog,
  setShowInterruptDialog,
  isInterrupting,
  handleInterrupt,
  showCloseDialog,
  setShowCloseDialog,
  isClosing,
  handleClose,
  showAbandonDialog,
  setShowAbandonDialog,
  isAbandoning,
  handleAbandon,
}: SessionConfirmDialogsProps) {
  return (
    <>
      <Dialog open={showInterruptDialog} onOpenChange={setShowInterruptDialog}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>中断会话</DialogTitle>
            <DialogDescription>
              确定要中断当前会话吗？中断后 Agent 将停止工作，但 Session 仍保持打开状态。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="flex flex-col-reverse sm:flex-row gap-3 mt-4">
            <Button
              variant="ghost"
              className="w-full sm:w-auto bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-full"
              onClick={() => setShowInterruptDialog(false)}
            >
              取消
            </Button>
            <Button
              variant="ghost"
              className="w-full sm:w-auto bg-blue-50 hover:bg-blue-100 text-blue-600 rounded-full"
              onClick={handleInterrupt}
              disabled={isInterrupting}
            >
              {isInterrupting ? '中断中...' : '确认中断'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={showCloseDialog} onOpenChange={setShowCloseDialog}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>关闭 Session</DialogTitle>
            <DialogDescription>
              确定要关闭当前 Session 吗？关闭后 Session 将结束，无法再发送消息。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="flex flex-col-reverse sm:flex-row gap-3 mt-4">
            <Button
              variant="ghost"
              className="w-full sm:w-auto bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-full"
              onClick={() => setShowCloseDialog(false)}
            >
              取消
            </Button>
            <Button
              variant="ghost"
              className="w-full sm:w-auto bg-red-50 hover:bg-red-100 text-red-600 rounded-full"
              onClick={handleClose}
              disabled={isClosing}
            >
              {isClosing ? '关闭中...' : '确认关闭'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={showAbandonDialog} onOpenChange={setShowAbandonDialog}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>废弃 Session</DialogTitle>
            <DialogDescription>
              确定要废弃此 Session
              吗？废弃后此会话将被永久丢弃，后续投递消息时将自动创建新会话。此操作不可撤销。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="flex flex-col-reverse sm:flex-row gap-3 mt-4">
            <Button
              variant="ghost"
              className="w-full sm:w-auto bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-full"
              onClick={() => setShowAbandonDialog(false)}
            >
              取消
            </Button>
            <Button
              variant="ghost"
              className="w-full sm:w-auto bg-amber-50 hover:bg-amber-100 text-amber-700 rounded-full"
              onClick={handleAbandon}
              disabled={isAbandoning}
            >
              {isAbandoning ? '废弃中...' : '确认废弃'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
