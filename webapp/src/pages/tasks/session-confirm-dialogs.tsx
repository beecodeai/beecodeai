/**
 * SessionConfirmDialogs — 中断/关闭确认对话框
 *
 * 从 session-detail.tsx 中提取，减少页面文件行数。
 */
import { Button } from '@/components/ui'
import { Modal } from '@/components/ui/modal'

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
      <Modal
        open={showInterruptDialog}
        onOpenChange={setShowInterruptDialog}
        variant="confirm"
        busy={isInterrupting}
        title="中断对话"
        description="确定要中断当前对话吗？中断后智能体将停止工作，但对话仍保持打开状态。"
        footer={
          <>
            <Button
              variant="ghost"
              size="lg"
              className="bg-blue-50 text-blue-600 hover:bg-blue-100"
              onClick={handleInterrupt}
              disabled={isInterrupting}
            >
              {isInterrupting ? '中断中...' : '确认中断'}
            </Button>
            <Button
              variant="outline"
              size="lg"
              onClick={() => setShowInterruptDialog(false)}
              disabled={isInterrupting}
            >
              取消
            </Button>
          </>
        }
      />

      <Modal
        open={showCloseDialog}
        onOpenChange={setShowCloseDialog}
        variant="confirm"
        busy={isClosing}
        title="关闭对话"
        description="确定要关闭当前对话吗？关闭后对话将结束，无法再发送消息。"
        footer={
          <>
            <Button
              variant="ghost"
              size="lg"
              className="bg-red-50 text-red-600 hover:bg-red-100"
              onClick={handleClose}
              disabled={isClosing}
            >
              {isClosing ? '关闭中...' : '确认关闭'}
            </Button>
            <Button
              variant="outline"
              size="lg"
              onClick={() => setShowCloseDialog(false)}
              disabled={isClosing}
            >
              取消
            </Button>
          </>
        }
      />

      <Modal
        open={showAbandonDialog}
        onOpenChange={setShowAbandonDialog}
        variant="confirm"
        busy={isAbandoning}
        title="重置对话"
        description="确定要重置此对话吗？重置将清除当前对话记录，后续投递消息时会自动创建新对话。此操作不可撤销。"
        footer={
          <>
            <Button
              variant="ghost"
              size="lg"
              className="bg-amber-50 text-amber-700 hover:bg-amber-100"
              onClick={handleAbandon}
              disabled={isAbandoning}
            >
              {isAbandoning ? '重置中...' : '确认重置'}
            </Button>
            <Button
              variant="outline"
              size="lg"
              onClick={() => setShowAbandonDialog(false)}
              disabled={isAbandoning}
            >
              取消
            </Button>
          </>
        }
      />
    </>
  )
}
