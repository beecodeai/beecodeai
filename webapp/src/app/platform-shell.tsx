import type { ReactNode } from 'react'
import { NativeBackCoordinator } from '@/app/native-back-coordinator'
import { ActionSheet } from '@/components/attachment-preview/action-sheet'
import { ErrorBoundary } from '@/components/error-boundary'
import { ReadOnlyNoticeDialog } from '@/components/read-only-notice-dialog'
import { ShareToTaskHost } from '@/components/share/share-to-task-host'
import { Toaster } from '@/components/ui/sonner'
import { UserCardSheet } from '@/components/user-card/user-card-sheet'
import { useVisualViewportHeight } from '@/hooks/use-visual-viewport-height'

interface PlatformShellProps {
  children: ReactNode
}

export function PlatformShell({ children }: PlatformShellProps) {
  useVisualViewportHeight()

  return (
    <div
      className="flex h-full flex-col overflow-hidden"
      style={{ paddingTop: 'var(--safe-area-top)' }}
    >
      <NativeBackCoordinator />
      <ActionSheet />
      <UserCardSheet />
      <ReadOnlyNoticeDialog />
      <ShareToTaskHost />
      <Toaster
        position="top-center"
        theme="system"
        richColors
        closeButton
        // 标题栏最高 69px（实测）：下移到标题栏下方，避免遮挡标题与返回
        style={{ top: 'calc(var(--safe-area-top) + 80px)' }}
      />
      <ErrorBoundary>{children}</ErrorBoundary>
    </div>
  )
}
