/**
 * 首跑执行链：安装 → 检测 → 建/更新智能体 → 建首条任务 → 导航，含主机运行态与失败重试。
 *
 * 收尾顺序与幂等（先写 agent store 再刷新 provider、同一 agent 只 create 一次）都在这里，
 * 拆文件时不改顺序。
 */

import type { Dispatch, SetStateAction } from 'react'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { useNavigate } from 'react-router'
import type { Computer } from '@/lib/schemas/computers-api'
import type { ModelApi } from '@/lib/schemas/provider-api'
import type { AgentModelOptions } from '@/lib/schemas/runtime-api'
import { errorText, isSdkError } from '@/lib/sdk'
import { requireDeviceTimeZone } from '@/lib/timezone'
import { getClient } from '@/services/agent-client'
import { fromApi, useAgentStore } from '@/services/agent-store'
import { useProviderStore } from '@/services/provider-store'
import { useReadOnlyNoticeStore } from '@/services/read-only-notice-store'
import type { RepoConfig } from '@/services/repo-store'
import { useTaskStore } from '@/services/task-store'
import { type EngineRow, isLoggedIn } from './engine-rows'
import { firstComment } from './first-comment'
import {
  beginHostOnboardingHandoff,
  beginHostOnboardingRun,
  completeHostOnboardingRun,
  endHostOnboardingHandoff,
  failHostOnboardingRun,
  resetHostOnboardingDraft,
  useHostOnboardingRun,
} from './host-onboarding-draft'
import {
  pickSuccessfulModelApi,
  probeFailureReason,
  selfTestFailureReason,
  upsertProvider,
  urlsFor,
} from './model-config'
import { providerNameForUrls } from './provider-name'

const FIRST_TASK_TITLE = '欢迎使用艺爪编程！'

export type Phase = 'idle' | 'detail' | 'installing' | 'checking' | 'creating' | 'success' | 'error'

interface UseOnboardingRunInput {
  host: boolean
  computer: Computer | undefined
  repo: RepoConfig | undefined
  navigate: ReturnType<typeof useNavigate>
  setEngines: Dispatch<SetStateAction<EngineRow[] | null>>
  hostRowType: string | undefined
  fetchAgents: () => Promise<void>
}

export function useOnboardingRun(input: UseOnboardingRunInput) {
  const { host, computer, repo, navigate, setEngines, hostRowType, fetchAgents } = input
  const [phase, setPhase] = useState<Phase>('idle')
  const [failure, setFailure] = useState('')
  const [failureCode, setFailureCode] = useState<string | null>(null)
  const hostRun = useHostOnboardingRun()
  const createdAgentRef = useRef<{ signature: string; id: number; runtimeType: string } | null>(
    null,
  )
  const taskIdRef = useRef<number | null>(null)
  const commentSentRef = useRef(false)
  const creatingStartedAtRef = useRef(0)
  const aliveRef = useRef(true)

  // 首跑问候的唯一发送入口：两处分支都调它，正文与成员指令由 firstComment 一次生成。
  const sendFirstComment = useCallback(
    async (client: NonNullable<ReturnType<typeof getClient>>, taskId: number, agentId: number) => {
      if (commentSentRef.current) return
      await client.comment.create({ taskId, ...firstComment(agentId) })
      commentSentRef.current = true
    },
    [],
  )

  const finish = useCallback(
    async (
      client: NonNullable<ReturnType<typeof getClient>>,
      row: EngineRow,
      agentConfig: {
        providerId: number | null
        modelId: string | null
        modelApi: ModelApi | null
        builtinModel?: string
      },
    ) => {
      // 最终阶段（正在创建智能体…）从这一刻起算，进入对话前保证可见 ≥800ms。
      creatingStartedAtRef.current = Date.now()
      const signature = [
        row.type,
        agentConfig.providerId === null
          ? 'builtin:' + (agentConfig.builtinModel ?? '')
          : 'provider:' +
            agentConfig.providerId +
            ':' +
            agentConfig.modelId +
            ':' +
            agentConfig.modelApi,
      ].join('|')
      if (createdAgentRef.current && createdAgentRef.current.runtimeType !== row.type) {
        await client.agent.delete({ id: createdAgentRef.current.id })
        createdAgentRef.current = null
        taskIdRef.current = null
        commentSentRef.current = false
      }
      let agentId: number
      if (createdAgentRef.current === null) {
        const agent = await client.agent.create({
          name: '小爪',
          computerId: computer!.id,
          runtimeType: row.type,
          providerId: agentConfig.providerId ?? undefined,
          modelId: agentConfig.modelId ?? undefined,
          modelApi: agentConfig.modelApi ?? undefined,
          builtinModel: agentConfig.builtinModel,
        })
        agentId = agent.id
        createdAgentRef.current = { signature, id: agent.id, runtimeType: row.type }
        // 先把新 Agent 写进 store：随后 fetchAgents 万一失败，首跑门也不会卸成“0 个 Agent + 添加智能体”。
        useAgentStore.setState((state) => ({
          agents: [...state.agents.filter((item) => item.id !== agent.id), fromApi(agent)],
          loaded: true,
          loading: false,
          error: null,
        }))
      } else {
        const keep = createdAgentRef.current
        agentId = keep.id
        if (keep.signature !== signature) {
          await client.agent.update({
            id: keep.id,
            providerId: agentConfig.providerId ?? undefined,
            modelId: agentConfig.modelId ?? undefined,
            modelApi: agentConfig.modelApi ?? undefined,
            builtinModel: agentConfig.builtinModel,
          })
          createdAgentRef.current = { ...keep, signature }
        }
      }

      if (host) {
        // 智能体一建出来就标记「已创建 + 交接中」：翻新页面不会重跑自动创建，也不会闪出任务列表。
        completeHostOnboardingRun(agentId)
        beginHostOnboardingHandoff()
      }
      // 先把新 Agent 写进 agent store，再刷新 provider store：首跑门同时看这两个计数，
      // 谁先变成“非首跑”都会卸页；顺序反了会短暂出现 0 个 Agent 的任务页，
      // 用户这时点“添加智能体”就可能重复创建。
      await fetchAgents()
      await useProviderStore.getState().fetchProviders()
      const page = await client.task.listPage({ status: 'open', limit: 1 })
      if (host) {
        const elapsed = Date.now() - creatingStartedAtRef.current
        if (elapsed < 800) await new Promise((resolve) => setTimeout(resolve, 800 - elapsed))
        // 页面已卸载（用户离开/测试清理）：不再继续建任务与导航，也不要改动共享运行态。
        if (!aliveRef.current) return
        // 主机首跑只切一次到对话：有任务就打开最近一条，没有就建首条并预置进 store。
        let targetId: number
        const latest = page.items[0]
        if (latest) {
          targetId = latest.id
          useTaskStore.getState().addTaskFromApi(latest)
        } else {
          if (!repo) throw new Error('缺少可用的代码库，去「我的 → 代码库」创建一个')
          if (taskIdRef.current === null) {
            const task = await client.task.create({
              repoId: repo.id,
              title: FIRST_TASK_TITLE,
              timezone: requireDeviceTimeZone(),
            })
            taskIdRef.current = task.id
            useTaskStore.getState().addTaskFromApi(task)
          }
          await sendFirstComment(client, taskIdRef.current, agentId)
          targetId = taskIdRef.current
        }
        resetHostOnboardingDraft()
        navigate('/home/tasks/' + targetId)
        return
      }
      if (page.total > 0) {
        navigate('/home/tasks')
        return
      }
      if (!repo) throw new Error('缺少可用的代码库，去「我的 → 代码库」创建一个')
      if (taskIdRef.current === null) {
        const task = await client.task.create({
          repoId: repo.id,
          title: FIRST_TASK_TITLE,
          timezone: requireDeviceTimeZone(),
        })
        taskIdRef.current = task.id
      }
      await sendFirstComment(client, taskIdRef.current, agentId)
      navigate('/home/tasks/' + taskIdRef.current)
    },
    [computer, fetchAgents, host, navigate, repo, sendFirstComment],
  )

  const fail = useCallback(
    (error: unknown) => {
      if (host) {
        failHostOnboardingRun()
        endHostOnboardingHandoff()
      }
      if (isSdkError(error) && error.code === 'ReadOnlyAccount') {
        useReadOnlyNoticeStore.getState().show(error)
        setPhase('idle')
        return
      }
      setFailure(errorText(error))
      setPhase('error')
    },
    [host],
  )

  const install = useCallback(
    async (client: NonNullable<ReturnType<typeof getClient>>, row: EngineRow) => {
      if (row.installed) return
      setPhase('installing')
      await client.computer.runtimeInstall({ id: computer!.id, runtimeType: row.type })
      const deadline = Date.now() + 5 * 60_000
      for (;;) {
        await new Promise((resolve) => setTimeout(resolve, 3000))
        const info = await client.computer.runtimeInfo({ id: computer!.id, view: 'manage' })
        const current = info.items.find((item) => item.type === row.type)
        if (current?.availability === 'available') {
          setEngines(
            (previous) =>
              previous?.map((item) =>
                item.type === row.type ? { ...item, installed: true, installing: false } : item,
              ) ?? previous,
          )
          return
        }
        if (current?.error) throw new Error(current.error)
        if (Date.now() > deadline) throw new Error('安装超时，去「本机」看看进度')
      }
    },
    [computer, setEngines],
  )

  const startWithCredential = useCallback(
    async (
      client: NonNullable<ReturnType<typeof getClient>>,
      row: EngineRow,
      runtimeOptions: AgentModelOptions | null,
    ) => {
      if (host) {
        if (!beginHostOnboardingRun()) return
      }
      setFailure('')
      setFailureCode(null)
      setPhase('checking')
      const secret = await client.computer.runtimeCredential({
        id: computer!.id,
        runtimeType: row.type,
      })
      if (!secret?.credential) throw new Error('读不到这个引擎的 Key，改用 API Key')
      const credential = secret.credential
      const preferred = credential.modelApi as ModelApi
      const urls = urlsFor(preferred, credential.baseUrl)
      const resolvedOptions =
        runtimeOptions ??
        (await client.agent.modelOptions({ computerId: computer!.id, runtimeType: row.type }))
      const test = await client.modelProvider.selfTest({
        computerId: computer!.id,
        apiKey: credential.apiKey,
        anthropicUrl: urls.anthropicUrl,
        openaiUrl: urls.openaiUrl,
        geminiUrl: urls.geminiUrl,
        isSupportResponsesApi: urls.isSupportResponsesApi,
        modelId: credential.modelId,
      })
      const firstPick = pickSuccessfulModelApi(test.results, resolvedOptions.modelApis, preferred)
      if (!firstPick) throw new Error(selfTestFailureReason(test.results))
      setPhase('success')
      await new Promise((resolve) => setTimeout(resolve, 600))
      const name = providerNameForUrls(urls, credential.modelId)
      const providerId = await upsertProvider(
        client,
        name,
        credential.apiKey,
        urls,
        credential.modelId,
      )
      const options = await client.agent.modelOptions({
        computerId: computer!.id,
        runtimeType: row.type,
      })
      const recommended = options.providerRecommendations?.find(
        (item) => item.providerId === providerId,
      )?.modelApi
      const chosen = pickSuccessfulModelApi(
        test.results,
        options.modelApis,
        recommended ?? firstPick,
      )
      if (!chosen) throw new Error(selfTestFailureReason(test.results))
      setPhase('creating')
      await finish(client, row, {
        providerId,
        modelId: credential.modelId,
        modelApi: chosen,
      })
    },
    [computer, finish, host],
  )

  const startWithProbe = useCallback(
    async (client: NonNullable<ReturnType<typeof getClient>>, row: EngineRow) => {
      if (host) {
        if (!beginHostOnboardingRun()) return
      }
      setFailure('')
      setPhase('checking')
      const result = await client.computer.runtimeProbe({
        id: computer!.id,
        runtimeType: row.type as 'codex' | 'claude' | 'codebuddy' | 'antigravity',
      })
      if (!result.ok) {
        setFailureCode(result.code)
        throw new Error(probeFailureReason(row.label, result.code))
      }
      setPhase('success')
      await new Promise((resolve) => setTimeout(resolve, 600))
      setPhase('creating')
      await finish(client, row, {
        providerId: null,
        modelId: null,
        modelApi: null,
        builtinModel: row.credential?.modelId ?? '',
      })
    },
    [computer, finish, host],
  )

  const runRow = useCallback(
    async (row: EngineRow, runtimeOptions: AgentModelOptions | null) => {
      const client = getClient()
      if (!client) return
      setFailureCode(null)
      try {
        if (isLoggedIn(row)) await startWithProbe(client, row)
        else await startWithCredential(client, row, runtimeOptions)
      } catch (error) {
        fail(error)
      }
    },
    [fail, startWithCredential, startWithProbe],
  )

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
      if (host) endHostOnboardingHandoff()
    }
  }, [host])

  useEffect(() => {
    if (!host || hostRun.agentId === null || createdAgentRef.current !== null) return
    createdAgentRef.current = {
      signature: '',
      id: hostRun.agentId,
      runtimeType: hostRowType ?? 'pi',
    }
  }, [host, hostRowType, hostRun.agentId])

  return {
    phase,
    failure,
    failureCode,
    setPhase,
    setFailure,
    setFailureCode,
    install,
    runRow,
    finish,
    fail,
  }
}
