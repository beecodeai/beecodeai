import { useCallback, useEffect, useMemo, useState } from 'react'
import type { ResourceFact } from '@/components/chat/session-info-fact-sections'
import type { GitStatusResult } from '@/lib/schemas/agents-api'
import { getClient } from '@/services/agent-client'
import { useComputerStore } from '@/services/computer-store'
import { deriveResourceFact, deriveWorkdirFact } from '@/services/session-info-facts'
import { useSessionStatusStore } from '@/services/session-status-store'
import type { SessionConfig } from '@/services/session-store'

export function useSessionDetailFacts(
  sessionId: number | undefined,
  session: SessionConfig | undefined,
) {
  const refreshComputerHealth = useComputerStore((state) => state.refreshComputerHealth)
  const refreshSessionStatus = useSessionStatusStore((state) => state.refreshSessionStatus)
  const sessionStatusEntry = useSessionStatusStore((state) =>
    session ? state.statusBySessionId[session.id] : undefined,
  )
  const computerHealthEntry = useComputerStore((state) =>
    session?.computerId ? state.healthByComputerId[session.computerId] : undefined,
  )
  const [gitInfo, setGitInfo] = useState<Extract<GitStatusResult, { status: 'git' }> | null>(null)
  const [gitStatusMessage, setGitStatusMessage] = useState<string | null>(null)
  const [contextUsage, setContextUsage] = useState<{ used: number; total: number } | null>(null)
  const [contextUsageMessage, setContextUsageMessage] = useState<string | null>(null)

  useEffect(() => {
    if (!sessionId || !session?.computerId) return
    const client = getClient()
    if (!client) return

    void (async () => {
      try {
        const result = await client.session.gitStatus({
          sessionId,
          computerId: session.computerId,
        })
        setGitInfo(result.status === 'git' ? result : null)
        setGitStatusMessage(result.status === 'error' ? result.message : null)
      } catch (error) {
        console.error('[SessionDetail] Failed to load git status:', error)
      }
    })()

    void (async () => {
      try {
        const result = await client.session.getContextUsage({
          sessionId,
          computerId: session.computerId,
        })
        if (result.status === 'available' && result.usage) {
          setContextUsage({ used: result.usage.totalTokens, total: result.usage.maxTokens })
          setContextUsageMessage(null)
        } else if (result.status === 'unavailable' && result.message) {
          setContextUsage(null)
          setContextUsageMessage(result.message)
        }
      } catch (error) {
        console.error('[SessionDetail] Failed to load context usage:', error)
      }
    })()
  }, [session?.computerId, sessionId])

  useEffect(() => {
    if (!session) return
    void refreshSessionStatus(session.id)
    void refreshComputerHealth(session.computerId)
  }, [refreshComputerHealth, refreshSessionStatus, session])

  const workdirFact = useMemo(() => deriveWorkdirFact(sessionStatusEntry), [sessionStatusEntry])
  const resourceFact: ResourceFact = session
    ? deriveResourceFact(computerHealthEntry, session.id)
    : { status: 'loading' }
  const retryWorkdir = useCallback(() => {
    if (session) void refreshSessionStatus(session.id)
  }, [refreshSessionStatus, session])
  const retryResource = useCallback(() => {
    if (session) void refreshComputerHealth(session.computerId)
  }, [refreshComputerHealth, session])

  return {
    gitInfo,
    gitStatusMessage,
    contextUsage,
    contextUsageMessage,
    workdirFact,
    resourceFact,
    retryWorkdir,
    retryResource,
  }
}
