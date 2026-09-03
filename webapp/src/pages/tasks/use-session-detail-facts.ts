import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ResourceFact } from '@/components/chat/session-info-fact-sections'
import type { GitStatusResult } from '@/lib/schemas/agents-api'
import type { SessionRuntimeInfoResponse } from '@/lib/sdk/modules/session'
import { getClient } from '@/services/agent-client'
import { useComputerStore } from '@/services/computer-store'
import { deriveResourceFact, deriveWorkdirFact } from '@/services/session-info-facts'
import { useSessionStatusStore } from '@/services/session-status-store'
import type { SessionConfig } from '@/services/session-store'

export function useSessionDetailFacts(
  sessionId: number | undefined,
  session: SessionConfig | undefined,
  open: boolean,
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
  const [runtimeInfo, setRuntimeInfo] = useState<SessionRuntimeInfoResponse | null>(null)
  const [runtimeInfoMessage, setRuntimeInfoMessage] = useState<string | null>(null)
  const [workdirSnapshot, setWorkdirSnapshot] = useState<{
    sessionId: number
    fact: ReturnType<typeof deriveWorkdirFact>
  } | null>(null)
  const [resourceSnapshot, setResourceSnapshot] = useState<{
    sessionId: number
    fact: ResourceFact
  } | null>(null)
  const generation = useRef(0)

  useEffect(() => {
    if (!open || !sessionId || !session?.computerId) return
    const client = getClient()
    if (!client) return
    const requestGeneration = ++generation.current
    const isCurrent = () => generation.current === requestGeneration

    void (async () => {
      try {
        const result = await client.session.gitStatus({
          sessionId,
          computerId: session.computerId,
        })
        if (!isCurrent()) return
        setGitInfo(result.status === 'git' ? result : null)
        setGitStatusMessage(result.status === 'error' ? result.message : null)
      } catch (error) {
        if (!isCurrent()) return
        console.error('[SessionDetail] Failed to load git status:', error)
        setGitStatusMessage(error instanceof Error ? error.message : 'Git 状态读取失败')
      }
    })()

    void (async () => {
      try {
        const result = await client.session.runtimeInfo({ sessionId })
        if (!isCurrent()) return
        setRuntimeInfo(result)
        setRuntimeInfoMessage(null)
      } catch (error) {
        if (!isCurrent()) return
        console.error('[SessionDetail] Failed to load runtime info:', error)
        setRuntimeInfoMessage(error instanceof Error ? error.message : 'Runtime 信息读取失败')
      }
    })()

    void refreshSessionStatus(sessionId)
    void refreshComputerHealth(session.computerId)
    return () => {
      generation.current += 1
    }
  }, [open, refreshComputerHealth, refreshSessionStatus, session?.computerId, sessionId])

  const currentWorkdirFact = useMemo(
    () => deriveWorkdirFact(sessionStatusEntry),
    [sessionStatusEntry],
  )
  const currentResourceFact: ResourceFact = useMemo(
    () => (sessionId ? deriveResourceFact(computerHealthEntry, sessionId) : { status: 'loading' }),
    [computerHealthEntry, sessionId],
  )
  useEffect(() => {
    if (sessionId && currentWorkdirFact.status !== 'loading') {
      setWorkdirSnapshot({ sessionId, fact: currentWorkdirFact })
    }
  }, [currentWorkdirFact, sessionId])
  useEffect(() => {
    if (sessionId && currentResourceFact.status !== 'loading') {
      setResourceSnapshot({ sessionId, fact: currentResourceFact })
    }
  }, [currentResourceFact, sessionId])
  const retainedWorkdir =
    workdirSnapshot && workdirSnapshot.sessionId === sessionId ? workdirSnapshot.fact : undefined
  const retainedResource =
    resourceSnapshot && resourceSnapshot.sessionId === sessionId ? resourceSnapshot.fact : undefined
  const workdirFact =
    currentWorkdirFact.status === 'loading' && retainedWorkdir
      ? retainedWorkdir
      : currentWorkdirFact
  const resourceFact =
    currentResourceFact.status === 'loading' && retainedResource
      ? retainedResource
      : currentResourceFact
  const retryWorkdir = useCallback(() => {
    if (session) void refreshSessionStatus(session.id)
  }, [refreshSessionStatus, session])
  const retryResource = useCallback(() => {
    if (session) void refreshComputerHealth(session.computerId)
  }, [refreshComputerHealth, session])

  return {
    gitInfo,
    gitStatusMessage,
    runtimeInfo,
    runtimeInfoMessage,
    workdirFact,
    resourceFact,
    retryWorkdir,
    retryResource,
  }
}
