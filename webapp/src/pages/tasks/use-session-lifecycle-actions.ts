import { useCallback, useState } from 'react'
import { toast } from 'sonner'
import { errorText } from '@/lib/sdk'
import { getClient } from '@/services/agent-client'
import { useComputerStore } from '@/services/computer-store'
import {
  executeSessionLifecycleMutation,
  type SessionOperationResult,
} from '@/services/session-lifecycle'
import { useSessionStore } from '@/services/session-store'

export function useSessionLifecycleActions(
  sessionId: number | undefined,
  computerId: number | undefined,
) {
  const updateSessionFromApi = useSessionStore((state) => state.updateSessionFromApi)
  const refreshComputer = useComputerStore((state) => state.refreshComputer)
  const [isInterrupting, setIsInterrupting] = useState(false)
  const [isClosing, setIsClosing] = useState(false)
  const [isAbandoning, setIsAbandoning] = useState(false)
  const [showInterruptDialog, setShowInterruptDialog] = useState(false)
  const [showCloseDialog, setShowCloseDialog] = useState(false)
  const [showAbandonDialog, setShowAbandonDialog] = useState(false)
  const [operationResult, setOperationResult] = useState<SessionOperationResult | null>(null)

  const refreshSessionFacts = useCallback(async () => {
    if (!sessionId) return
    const client = getClient()
    if (!client) return
    updateSessionFromApi(await client.session.get({ sessionId }))
  }, [sessionId, updateSessionFromApi])

  const refreshReachability = useCallback(async () => {
    if (computerId) await refreshComputer(computerId)
  }, [computerId, refreshComputer])

  const handleSessionAction = useCallback(
    async (
      action: 'interrupt' | 'close' | 'abandon',
      setLoading: (value: boolean) => void,
      closeDialog: () => void,
    ) => {
      if (!sessionId) return
      setLoading(true)
      const client = getClient()
      if (!client) {
        toast.error('客户端未连接')
        setLoading(false)
        return
      }
      const result = await executeSessionLifecycleMutation({
        mutate: () => {
          if (action === 'interrupt') return client.session.interrupt({ sessionId })
          if (action === 'close') return client.session.close({ sessionId })
          return client.session.abandon({ sessionId })
        },
        refreshSession: refreshSessionFacts,
        refreshReachability,
      })
      setOperationResult(result)
      closeDialog()
      // accepted 的可见性由 Session 页常驻「同步操作」结果条承载，不再弹 toast
      if (result.kind === 'unknown') toast.error('操作结果未知；已读取中心状态，未自动重试')
      else if (result.kind === 'failed') toast.error(errorText(result))
      setLoading(false)
    },
    [refreshReachability, refreshSessionFacts, sessionId],
  )

  const handleInterrupt = useCallback(
    () => handleSessionAction('interrupt', setIsInterrupting, () => setShowInterruptDialog(false)),
    [handleSessionAction],
  )
  const handleClose = useCallback(
    () => handleSessionAction('close', setIsClosing, () => setShowCloseDialog(false)),
    [handleSessionAction],
  )
  const handleAbandon = useCallback(
    () => handleSessionAction('abandon', setIsAbandoning, () => setShowAbandonDialog(false)),
    [handleSessionAction],
  )

  return {
    isInterrupting,
    isClosing,
    isAbandoning,
    showInterruptDialog,
    setShowInterruptDialog,
    showCloseDialog,
    setShowCloseDialog,
    showAbandonDialog,
    setShowAbandonDialog,
    operationResult,
    handleInterrupt,
    handleClose,
    handleAbandon,
  }
}
