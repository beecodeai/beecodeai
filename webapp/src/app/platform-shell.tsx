import type { ReactNode } from 'react'
import { NativeBackCoordinator } from '@/app/native-back-coordinator'
import { DownloadConfirmSheet } from '@/components/attachment-preview/download-confirm-sheet'
import { ErrorBoundary } from '@/components/error-boundary'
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
      <DownloadConfirmSheet />
      <UserCardSheet />
      <Toaster
        position="top-center"
        theme="system"
        richColors
        closeButton
        style={{ top: 'calc(16px + var(--safe-area-top))' }}
      />
      <ErrorBoundary>{children}</ErrorBoundary>
    </div>
  )
}
