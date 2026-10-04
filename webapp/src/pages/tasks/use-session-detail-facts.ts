import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ResourceFact } from '@/components/chat/session-info-fact-sections'
import type { GitStatusResult } from '@/lib/schemas/agents-api'
import { errorText } from '@/lib/sdk'
import type { SessionRuntimeInfoResponse } from '@/lib/sdk/modules/session'
import { getClient } from '@/services/agent-client'
import { useComputerStore } from '@/services/computer-store'
import { deriveResourceFact, deriveWorkdirFact } from '@/services/session-info-facts'
import { useSessionStatusStore } from '@/services/session-status-store'
import type { SessionConfig } from '@/services/session-store'

const GIT_STATUS_ERROR_TEXT: Record<string, string> = {
  timeout: '读取 Git 状态超时，请稍后重试',
  output_limit: 'Git 状态输出过大，无法完整读取',
  git_not_found: '目标电脑未安装 Git',
  command_failed: 'Git 状态读取失败',
}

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
  const [workdirSnapshot, setWorkdirSnapshot] = useState<{
    sessionId: number
    fact: ReturnType<typeof deriveWorkdirFact>
  } | null>(null)
  const [resourceSnapshot, setResourceSnapshot] = useState<{
    sessionId: number
    fact: ResourceFact
  } | null>(null)
  const generation = useRef(0)
  const runtimeGeneration = useRef(0)

  const loadRuntimeInfo = useCallback(() => {
    if (!sessionId) return
    const client = getClient()
    if (!client) return
    const requestGeneration = ++runtimeGeneration.current
    const isCurrent = () => runtimeGeneration.current === requestGeneration
    void (async () => {
      try {
        const result = await client.session.runtimeInfo({ sessionId })
        if (!isCurrent()) return
        setRuntimeInfo(result)
      } catch (error) {
        if (!isCurrent()) return
        console.error('[SessionDetail] Failed to load runtime info:', error)
      }
    })()
  }, [sessionId])

  // 进入会话详情页时读取一次 Runtime 上下文，供标题栏环形用量展示
  useEffect(() => {
    if (!session?.computerId) return
    loadRuntimeInfo()
    return () => {
      runtimeGeneration.current += 1
    }
  }, [loadRuntimeInfo, session?.computerId])

  // 打开会话详情 Sheet 时刷新运行事实；关闭期间不请求
  useEffect(() => {
    if (!open || !sessionId || !session?.computerId) return
    const client = getClient()
    if (!client) return
    const requestGeneration = ++generation.current
    const isCurrent = () => generation.current === requestGeneration

    loadRuntimeInfo()

    void (async () => {
      try {
        const result = await client.session.gitStatus({
          sessionId,
          computerId: session.computerId,
        })
        if (!isCurrent()) return
        setGitInfo(result.status === 'git' ? result : null)
        if (result.status === 'error') {
          console.error('[SessionDetail] git status error:', result.reason, result.message)
          setGitStatusMessage(GIT_STATUS_ERROR_TEXT[result.reason] ?? 'Git 状态读取失败')
        } else {
          setGitStatusMessage(null)
        }
      } catch (error) {
        if (!isCurrent()) return
        console.error('[SessionDetail] Failed to load git status:', error)
        setGitStatusMessage(errorText(error))
      }
    })()

    void refreshSessionStatus(sessionId)
    void refreshComputerHealth(session.computerId)
    return () => {
      generation.current += 1
    }
  }, [
    open,
    loadRuntimeInfo,
    refreshComputerHealth,
    refreshSessionStatus,
    session?.computerId,
    sessionId,
  ])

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
    workdirFact,
    resourceFact,
    retryWorkdir,
    retryResource,
  }
}
