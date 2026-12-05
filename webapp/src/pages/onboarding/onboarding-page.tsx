/**
 * 首跑 onboarding：一张引擎列表 → 选中后真实检测 → 建模型配置/助手/任务。
 *
 * 只消费现有接口；协议由 daemon 的 agent/modelOptions.defaultModelApi 提供。
 */
import { ChevronRight, Loader2 } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { BrandMark } from '@/components/brand-mark'
import { CodeBuddyLoginModal } from '@/components/codebuddy-login-modal'
import { PageHeader } from '@/components/page-header'
import { RuntimeLogo } from '@/components/runtime-logo'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Modal } from '@/components/ui/modal'
import { PasswordInput } from '@/components/ui/password-input'
import { getRuntimeLabel } from '@/lib/runtime-labels'
import type { EngineCredential, RuntimeInfo } from '@/lib/schemas/computer-capabilities'
import type { Computer } from '@/lib/schemas/computers-api'
import type { ModelApi } from '@/lib/schemas/provider-api'
import type { AgentModelOptions } from '@/lib/schemas/runtime-api'
import { errorText, isSdkError } from '@/lib/sdk'
import { requireDeviceTimeZone } from '@/lib/timezone'
import { cn } from '@/lib/utils'
import { getClient } from '@/services/agent-client'
import { fromApi, useAgentStore } from '@/services/agent-store'
import { useComputerStore } from '@/services/computer-store'
import { hasLocalRuntime } from '@/services/local-runtime'
import { useProviderStore } from '@/services/provider-store'
import { useReadOnlyNoticeStore } from '@/services/read-only-notice-store'
import { useRepoStore } from '@/services/repo-store'
import { useTaskStore } from '@/services/task-store'
import { firstComment } from './first-comment'
import { HostConfigPage, HostStartingPage } from './host-config-page'
import {
  beginHostOnboardingHandoff,
  beginHostOnboardingRun,
  completeHostOnboardingRun,
  endHostOnboardingHandoff,
  failHostOnboardingRun,
  type HostOnboardingTab,
  hostOnboardingDraft,
  isHostProtocol,
  resetHostOnboardingDraft,
  resetHostOnboardingRun,
  useHostOnboardingRun,
} from './host-onboarding-draft'
import { providerNameForUrls } from './provider-name'

const DEEPSEEK_ANTHROPIC_URL = 'https://api.deepseek.com/anthropic'
const DEEPSEEK_OPENAI_URL = 'https://api.deepseek.com'
/** DeepSeek 官方模型上下文 1M；[1m] 是产品对窗口的声明，各引擎据此统一使用。 */
const DEEPSEEK_MODEL = 'deepseek-flash[1m]'
const FIRST_TASK_TITLE = '欢迎使用艺爪编程！'
const ADMIN_COMPUTER_NAME = '管理员电脑'
const TEMP_REPO_NAME = '临时目录'

const PROTOCOL_LABEL: Record<ModelApi, string> = {
  'anthropic.messages': 'Anthropic Messages',
  'openai.chat': 'OpenAI Chat Completions',
  'openai.responses': 'OpenAI Responses',
}

type EngineRow = {
  type: string
  label: string
  installed: boolean
  installing: boolean
  credential: EngineCredential | null
  /** 只在 CodeBuddy 可用时下发；已登录即可直接用内置模型。 */
  login: RuntimeInfo['login']
  /** daemon 的不可用原因；只在内置引擎错误态展示。 */
  reason: string | null
}

function isLoggedIn(row: EngineRow): boolean {
  return row.credential?.state === 'logged-in' || row.login?.state === 'logged-in'
}

function toEngineRow(item: RuntimeInfo): EngineRow {
  return {
    type: item.type,
    label: getRuntimeLabel(item.type),
    installed: item.availability === 'available',
    installing: Boolean(item.installing),
    credential: item.credential ?? null,
    login: item.login,
    reason: item.unavailableReason ?? item.error ?? null,
  }
}

function sortEngineRows(rows: EngineRow[]): EngineRow[] {
  return rows
    .map((row, index) => ({ row, index }))
    .sort((a, b) => engineRank(a.row) - engineRank(b.row) || a.index - b.index)
    .map(({ row }) => row)
}

/**
 * 状态分档：已配置 → 已登录 → 已安装 → 待安装。
 * 同档内保持接口返回顺序（引擎列表 / Agent 配置页下拉用的是同一份顺序），
 * 所以这里不写引擎名次——写了就会和下拉框对不上。
 */
function engineRank(row: EngineRow): number {
  if (row.credential?.state === 'configured') return 0
  if (isLoggedIn(row)) return 1
  return row.installed ? 2 : 3
}

type Phase = 'idle' | 'detail' | 'installing' | 'checking' | 'creating' | 'success' | 'error'

type SheetDetail = {
  modelId: string
  source: string
  modelApi: ModelApi
  baseUrl: string | null
}

type SheetState = {
  row: EngineRow
  detail: SheetDetail
  fromConfig: boolean
  /** CodeBuddy 未登录：只显示账号状态与登录/配置入口。 */
  loginMode?: boolean
}

type SelfTestResult = {
  modelApi: ModelApi
  status: string
  error?: { httpStatus?: number }
}

function selfTestFailureReason(results: readonly SelfTestResult[]): string {
  const status = results.find((result) => result.status !== 'success')?.error?.httpStatus
  return status === undefined
    ? '模型不可用，检查 API Key、地址与模型 ID'
    : '模型不可用（HTTP ' + status + '），检查 API Key 与地址'
}

function successfulAllowedApis(
  results: readonly SelfTestResult[],
  allowed: readonly ModelApi[],
): ModelApi[] {
  const succeeded = new Set(
    results.filter((result) => result.status === 'success').map((result) => result.modelApi),
  )
  return allowed.filter((api) => succeeded.has(api))
}

function pickSuccessfulModelApi(
  results: readonly SelfTestResult[],
  allowed: readonly ModelApi[],
  preferred: ModelApi | null | undefined,
): ModelApi | null {
  const successful = successfulAllowedApis(results, allowed)
  if (successful.length === 0) return null
  if (preferred && successful.includes(preferred)) return preferred
  return successful[0]
}

function probeFailureReason(label: string, code: string): string {
  if (code === 'AuthFailed') return label + ' 的 Key 不对，检查 Key 或地址'
  if (code === 'LoginExpired') return label + ' 的登录已过期，重新登录或配置 API Key'
  if (code === 'Network') return '连不上 ' + label + '，检查网络'
  if (code === 'ModelUnavailable') return '这个模型不可用，换一个'
  if (code === 'Timeout') return label + ' 检测超时，请重试'
  return label + ' 检测失败，请重试'
}

type ProviderUrls = {
  anthropicUrl: string | null
  openaiUrl: string | null
  isSupportResponsesApi: boolean
}

function urlsFor(api: ModelApi, baseUrl: string | null): ProviderUrls {
  if (api === 'anthropic.messages') {
    return {
      anthropicUrl: baseUrl ?? 'https://api.anthropic.com',
      openaiUrl: null,
      isSupportResponsesApi: false,
    }
  }
  return {
    anthropicUrl: null,
    openaiUrl: baseUrl ?? 'https://api.openai.com/v1',
    isSupportResponsesApi: api === 'openai.responses',
  }
}

function defaultProtocol(tab: 'deepseek' | 'other', options: AgentModelOptions): ModelApi {
  if (tab === 'deepseek') {
    if (options.modelApis.includes('anthropic.messages')) return 'anthropic.messages'
    if (options.modelApis.includes('openai.chat')) return 'openai.chat'
    return 'openai.responses'
  }
  return options.defaultModelApi ?? options.modelApis[0] ?? 'openai.chat'
}

function stateLabel(row: EngineRow): string {
  if (row.credential?.state === 'configured') return '已配置'
  if (isLoggedIn(row)) return '已登录'
  return row.installed ? '已安装' : '待安装'
}

function subtitle(row: EngineRow): string {
  if (row.credential?.state === 'configured' || row.credential?.state === 'logged-in') {
    return row.credential.modelId || '默认模型'
  }
  if (row.login?.state === 'logged-in') return '默认模型'
  if (row.installed && row.type === 'codebuddy') return '选它后登录或填 Key'
  return row.installed ? '选它后填 Key' : '选它后自动安装'
}

function sheetSource(row: EngineRow): string {
  return isLoggedIn(row) ? row.label + ' 登录' : row.label + ' 配置里的 Key'
}

/** 在线的「管理员电脑」优先；否则第一台在线电脑；都离线时返回管理员电脑用于提示。 */
export function pickComputer(computers: Computer[]): Computer | undefined {
  const alive = computers.filter((computer) => !computer.deletedAt)
  const admin = alive.find((computer) => computer.name === ADMIN_COMPUTER_NAME)
  if (admin?.reachability === 'online') return admin
  return alive.find((computer) => computer.reachability === 'online') ?? admin
}

export function OnboardingPage({ className }: { className?: string }) {
  const navigate = useNavigate()
  const computers = useComputerStore((s) => s.computers)
  const computersLoaded = useComputerStore((s) => s.loaded)
  const computersError = useComputerStore((s) => s.error)
  const fetchComputers = useComputerStore((s) => s.fetchComputers)
  const repos = useRepoStore((s) => s.repos)
  const reposLoaded = useRepoStore((s) => s.loaded)
  const fetchRepos = useRepoStore((s) => s.fetchRepos)
  const fetchAgents = useAgentStore((s) => s.fetchAgents)
  const agents = useAgentStore((s) => s.agents)
  const agentsLoaded = useAgentStore((s) => s.loaded)

  const host = hasLocalRuntime()
  const [engines, setEngines] = useState<EngineRow[] | null>(null)
  const [enginesError, setEnginesError] = useState('')
  const [sheet, setSheet] = useState<SheetState | null>(null)
  const [loginOpen, setLoginOpen] = useState(false)
  const codeBuddyLoginSucceededRef = useRef(false)
  const [phase, setPhase] = useState<Phase>('idle')
  const [failure, setFailure] = useState('')
  const [failureCode, setFailureCode] = useState<string | null>(null)
  const [configRow, setConfigRow] = useState<EngineRow | null>(null)
  const [configOptions, setConfigOptions] = useState<AgentModelOptions | null>(null)
  const [configError, setConfigError] = useState('')
  const [configConnecting, setConfigConnecting] = useState(false)
  const [configRetry, setConfigRetry] = useState(0)
  const [tab, setTab] = useState<HostOnboardingTab>(host ? hostOnboardingDraft.tab : 'deepseek')
  const [apiKey, setApiKey] = useState(host ? hostOnboardingDraft.apiKey : '')
  const [apiUrl, setApiUrl] = useState('')
  const [anthropicUrl, setAnthropicUrl] = useState(host ? hostOnboardingDraft.anthropicUrl : '')
  const [openaiUrl, setOpenaiUrl] = useState(host ? hostOnboardingDraft.openaiUrl : '')
  const [modelId, setModelId] = useState(host ? hostOnboardingDraft.modelId : '')
  const [protocol, setProtocol] = useState<ModelApi>(
    host ? hostOnboardingDraft.protocol : 'anthropic.messages',
  )
  const hostRun = useHostOnboardingRun()
  const hostRunStatus = hostRun.status
  const createdAgentRef = useRef<{ signature: string; id: number; runtimeType: string } | null>(
    null,
  )
  const taskIdRef = useRef<number | null>(null)
  const commentSentRef = useRef(false)
  const hostOpenedRef = useRef<string | null>(null)
  const enginesComputerIdRef = useRef<number | null>(null)
  const configRowTypeRef = useRef<string | null>(null)
  const creatingStartedAtRef = useRef(0)
  const aliveRef = useRef(true)

  const computer = useMemo(() => pickComputer(computers), [computers])
  const hostRow = useMemo(
    () => (host ? engines?.find((row) => row.type === 'pi') : undefined),
    [host, engines],
  )
  const hostHasCredential =
    hostRow?.credential?.state === 'configured' || hostRow?.credential?.state === 'logged-in'
  const repo = useMemo(() => {
    const usable = repos.filter((item) => !item.archivedAt)
    return (
      usable.find((item) => item.name === TEMP_REPO_NAME) ??
      usable.find((item) => item.repoType === 'empty')
    )
  }, [repos])

  useEffect(() => {
    if (!host) return
    hostOnboardingDraft.tab = tab
    hostOnboardingDraft.apiKey = apiKey
    hostOnboardingDraft.anthropicUrl = anthropicUrl
    hostOnboardingDraft.openaiUrl = openaiUrl
    hostOnboardingDraft.modelId = modelId
    hostOnboardingDraft.protocol = isHostProtocol(protocol) ? protocol : 'anthropic.messages'
    hostOnboardingDraft.rowType = configRow?.type ?? hostOnboardingDraft.rowType
  }, [host, tab, apiKey, anthropicUrl, openaiUrl, modelId, protocol, configRow?.type])

  useEffect(() => {
    if (!computersLoaded) void fetchComputers()
  }, [computersLoaded, fetchComputers])
  useEffect(() => {
    if (!reposLoaded) void fetchRepos()
  }, [reposLoaded, fetchRepos])

  const loadEngines = useCallback(async (target: Computer) => {
    const client = getClient()
    if (!client) return
    if (enginesComputerIdRef.current !== target.id) {
      enginesComputerIdRef.current = target.id
      hostOpenedRef.current = null
    }
    setEngines(null)
    setEnginesError('')
    try {
      const info = await client.computer.runtimeInfo({ id: target.id, view: 'engines' })
      setEngines(
        sortEngineRows(
          info.items.filter((item) => item.included !== false).map((item) => toEngineRow(item)),
        ),
      )
    } catch (error) {
      setEngines([])
      setEnginesError(errorText(error))
    }
  }, [])

  useEffect(() => {
    if (!computersLoaded) return
    if (!computer) {
      setEngines([])
      setEnginesError('')
      return
    }
    void loadEngines(computer)
  }, [computer, computersLoaded, loadEngines])

  // biome-ignore lint/correctness/useExhaustiveDependencies: configRetry 只是手动「重试」的触发键，不参与 effect 逻辑
  useEffect(() => {
    if (!configRow || !computer) return
    const client = getClient()
    if (!client) return
    const rowChanged = configRowTypeRef.current !== configRow.type
    if (rowChanged) configRowTypeRef.current = configRow.type
    let cancelled = false
    if (rowChanged) {
      setConfigOptions(null)
      setConfigError('')
      setConfigConnecting(false)
    }
    void client.agent
      .modelOptions({ computerId: computer.id, runtimeType: configRow.type })
      .then((options) => {
        if (cancelled) return
        setConfigOptions(options)
        // 成功即清掉上一次失败：连接类错误不写死、可恢复。
        setConfigError('')
        setConfigConnecting(false)
        if (host || !rowChanged) return
        const usable =
          options.modelApis.includes('anthropic.messages') ||
          options.modelApis.includes('openai.chat')
        const nextTab = usable ? 'deepseek' : 'other'
        setTab(nextTab)
        const nextProtocol = defaultProtocol(nextTab, options)
        setProtocol(nextProtocol)
        setModelId(nextTab === 'deepseek' ? DEEPSEEK_MODEL : '')
        setApiUrl(nextTab === 'deepseek' ? DEEPSEEK_ANTHROPIC_URL : '')
      })
      .catch((error) => {
        if (cancelled) return
        // 接入器短暂不可达是可恢复状态：不写表单红字，显示「接入中」+ 重试。
        if (isSdkError(error) && error.code === 'ComputerOffline') {
          setConfigConnecting(true)
          setConfigError('')
          return
        }
        // 非连接类错误（Key/模型等）必须清掉「接入中」，否则会被它永久盖住。
        setConfigConnecting(false)
        setConfigError(errorText(error))
      })
    return () => {
      cancelled = true
    }
  }, [computer, configRow, host, configRetry])

  const busy =
    phase === 'installing' || phase === 'checking' || phase === 'creating' || phase === 'success'

  const openConfig = useCallback(
    (row: EngineRow) => {
      setSheet(null)
      setConfigRow(row)
      setConfigOptions(null)
      setConfigError('')
      setConfigConnecting(false)
      setPhase('idle')
      setFailure('')
      setFailureCode(null)
      setApiUrl('')
      if (!host) {
        setApiKey('')
        setModelId('')
        return
      }
      const draft = hostOnboardingDraft
      if (draft.rowType === row.type) {
        setTab(draft.tab)
        setApiKey(draft.apiKey)
        setAnthropicUrl(draft.anthropicUrl)
        setOpenaiUrl(draft.openaiUrl)
        setModelId(draft.tab === 'deepseek' ? draft.modelId || DEEPSEEK_MODEL : draft.modelId)
        setProtocol(isHostProtocol(draft.protocol) ? draft.protocol : 'anthropic.messages')
        return
      }
      resetHostOnboardingDraft()
      resetHostOnboardingRun()
      hostOnboardingDraft.rowType = row.type
      setTab('deepseek')
      setApiKey('')
      setAnthropicUrl('')
      setOpenaiUrl('')
      setModelId(DEEPSEEK_MODEL)
      setProtocol('anthropic.messages')
    },
    [host],
  )

  const openRow = useCallback(
    (row: EngineRow) => {
      if (row.credential?.state === 'configured' || isLoggedIn(row)) {
        setSheet({
          row,
          detail: {
            modelId: row.credential?.modelId ?? '',
            source: sheetSource(row),
            modelApi: row.credential?.modelApi ?? 'openai.chat',
            baseUrl: row.credential?.baseUrl ?? null,
          },
          fromConfig: false,
        })
        setPhase('detail')
        setFailure('')
        setFailureCode(null)
        return
      }
      if (row.type === 'codebuddy') {
        setSheet({
          row,
          detail: { modelId: '', source: 'CodeBuddy 登录', modelApi: 'openai.chat', baseUrl: null },
          fromConfig: false,
          loginMode: true,
        })
        setPhase('detail')
        setFailure('')
        setFailureCode(null)
        return
      }
      openConfig(row)
    },
    [openConfig],
  )

  const verifyCodeBuddyLogin = useCallback(async (): Promise<boolean> => {
    const client = getClient()
    if (!client || !computer) return false
    const info = await client.computer.runtimeInfo({ id: computer.id, view: 'engines' })
    const rows = sortEngineRows(
      info.items.filter((item) => item.included !== false).map((item) => toEngineRow(item)),
    )
    setEngines(rows)
    return rows.find((row) => row.type === 'codebuddy')?.login?.state === 'logged-in'
  }, [computer])

  const onCodeBuddyLoginSucceeded = useCallback(() => {
    void (async () => {
      const client = getClient()
      if (!client || !computer) return
      const info = await client.computer.runtimeInfo({ id: computer.id, view: 'engines' })
      const rows = sortEngineRows(
        info.items.filter((item) => item.included !== false).map((item) => toEngineRow(item)),
      )
      setEngines(rows)
      const row = rows.find((item) => item.type === 'codebuddy')
      if (row) openRow(row)
    })()
  }, [computer, openRow])

  const upsertProvider = useCallback(
    async (
      client: NonNullable<ReturnType<typeof getClient>>,
      name: string,
      key: string,
      urls: ProviderUrls,
      model: string,
    ) => {
      const existing = await client.modelProvider.list()
      const same = existing.find((provider) => provider.name === name)
      const payload = {
        name,
        apiKey: key,
        anthropicUrl: urls.anthropicUrl,
        openaiUrl: urls.openaiUrl,
        isSupportResponsesApi: urls.isSupportResponsesApi,
        models: [{ id: model }],
      }
      if (same) {
        const merged = [
          ...new Map(
            [...(same.models ?? []), { id: model }].map((item) => [item.id, item]),
          ).values(),
        ]
        await client.modelProvider.update({ id: same.id, ...payload, models: merged })
        return same.id
      }
      const created = await client.modelProvider.create(payload)
      return created.id
    },
    [],
  )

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
    [computer],
  )

  const startWithCredential = useCallback(
    async (client: NonNullable<ReturnType<typeof getClient>>, row: EngineRow) => {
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
      const runtimeOptions =
        configOptions ??
        (await client.agent.modelOptions({ computerId: computer!.id, runtimeType: row.type }))
      const test = await client.modelProvider.selfTest({
        computerId: computer!.id,
        apiKey: credential.apiKey,
        anthropicUrl: urls.anthropicUrl,
        openaiUrl: urls.openaiUrl,
        isSupportResponsesApi: urls.isSupportResponsesApi,
        modelId: credential.modelId,
      })
      const firstPick = pickSuccessfulModelApi(test.results, runtimeOptions.modelApis, preferred)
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
    [computer, configOptions, finish, host, upsertProvider],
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
        runtimeType: row.type as 'codex' | 'claude' | 'codebuddy',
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
    async (row: EngineRow) => {
      const client = getClient()
      if (!client) return
      setFailureCode(null)
      try {
        if (isLoggedIn(row)) await startWithProbe(client, row)
        else await startWithCredential(client, row)
      } catch (error) {
        fail(error)
      }
    },
    [fail, startWithCredential, startWithProbe],
  )

  // 手机主机版只有 Pi：未配置→首跑配置页；已配置/已登录→直接创建智能体，不显示详情页。
  useEffect(() => {
    if (!host || !hostRow?.installed) return
    if (hostRunStatus !== 'idle' || hostRun.agentId !== null) return
    if (configRow?.type === hostRow.type) return
    const signature = hostRow.credential?.state ?? 'none'
    if (hostOpenedRef.current === signature) return
    hostOpenedRef.current = signature
    if (hostRow.credential?.state === 'configured' || hostRow.credential?.state === 'logged-in') {
      void runRow(hostRow)
      return
    }
    openConfig(hostRow)
  }, [host, hostRow, runRow, openConfig, configRow?.type, hostRunStatus, hostRun.agentId])

  useEffect(() => {
    if (!host || hostRun.agentId === null || !agentsLoaded) return
    // 收尾交接期间不抢导航：由 finish 统一切到对话。
    if (hostRun.handoff) return
    // 只有「上一轮已完成创建」才恢复导航；本轮收尾失败（idle）不能抢走错误页/重试。
    if (hostRun.status !== 'created') return
    if (agents.length > 0) {
      navigate('/home/tasks')
      return
    }
    // 已完成创建但 agent 被删除：回到首跑；重置锁。
    resetHostOnboardingRun()
  }, [
    host,
    hostRun.agentId,
    hostRun.handoff,
    hostRun.status,
    agentsLoaded,
    agents.length,
    navigate,
  ])

  // 首跑页卸载（已切到对话或用户离开）时结束交接；同时标记实例失效，
  // 让还在等待的异步流程不再改动共享运行态或触发导航。
  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
      if (host) endHostOnboardingHandoff()
    }
  }, [host])

  // 重挂后把组件外已创建的 agent 接回 ref，后续重试只 update，不再 create。
  useEffect(() => {
    if (!host || hostRun.agentId === null || createdAgentRef.current !== null) return
    createdAgentRef.current = {
      signature: '',
      id: hostRun.agentId,
      runtimeType: hostRow?.type ?? 'pi',
    }
  }, [host, hostRow?.type, hostRun.agentId])

  const startFromConfig = useCallback(async () => {
    const client = getClient()
    if (!client || !configRow || !configOptions || !computer) return
    setFailureCode(null)
    const deepseek = tab === 'deepseek'
    const nextModel = modelId.trim()
    if (!nextModel) throw new Error('请填写模型 ID')
    if (host && !deepseek && !anthropicUrl.trim() && !openaiUrl.trim()) {
      throw new Error('至少填写一个 API 地址')
    }
    if (host) {
      if (!beginHostOnboardingRun()) return
    }
    const preferred: ModelApi = host
      ? deepseek
        ? 'anthropic.messages'
        : isHostProtocol(protocol)
          ? protocol
          : 'anthropic.messages'
      : defaultProtocol(tab, configOptions)
    const urls = host
      ? deepseek
        ? {
            anthropicUrl: DEEPSEEK_ANTHROPIC_URL,
            openaiUrl: DEEPSEEK_OPENAI_URL,
            isSupportResponsesApi: true,
          }
        : {
            anthropicUrl: anthropicUrl.trim() || null,
            openaiUrl: openaiUrl.trim() || null,
            isSupportResponsesApi: false,
          }
      : urlsFor(
          preferred,
          tab === 'deepseek'
            ? preferred === 'anthropic.messages'
              ? DEEPSEEK_ANTHROPIC_URL
              : DEEPSEEK_OPENAI_URL
            : apiUrl.trim(),
        )
    const nextUrl = urls.anthropicUrl ?? urls.openaiUrl
    if (!host) {
      setSheet({
        row: configRow,
        detail: {
          modelId: nextModel,
          source: '你填的 API Key',
          modelApi: preferred,
          baseUrl: nextUrl || null,
        },
        fromConfig: true,
      })
    }
    setFailure('')
    setPhase('idle')
    try {
      await install(client, configRow)
      setPhase('checking')
      const test = await client.modelProvider.selfTest({
        computerId: computer.id,
        apiKey: apiKey.trim(),
        anthropicUrl: urls.anthropicUrl,
        openaiUrl: urls.openaiUrl,
        isSupportResponsesApi: urls.isSupportResponsesApi,
        modelId: nextModel,
      })
      const firstPick = pickSuccessfulModelApi(test.results, configOptions.modelApis, preferred)
      if (!firstPick) throw new Error(selfTestFailureReason(test.results))
      setPhase('success')
      await new Promise((resolve) => setTimeout(resolve, 600))
      const name = providerNameForUrls(urls, nextModel)
      const providerId = await upsertProvider(client, name, apiKey.trim(), urls, nextModel)
      const options = await client.agent.modelOptions({
        computerId: computer.id,
        runtimeType: configRow.type,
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
      await finish(client, configRow, {
        providerId,
        modelId: nextModel,
        modelApi: chosen,
      })
    } catch (error) {
      fail(error)
    }
  }, [
    anthropicUrl,
    apiKey,
    apiUrl,
    computer,
    configOptions,
    configRow,
    fail,
    finish,
    host,
    install,
    modelId,
    openaiUrl,
    protocol,
    tab,
    upsertProvider,
  ])

  const onTab = (next: 'deepseek' | 'other') => {
    setTab(next)
    if (host) {
      if (next === 'deepseek') {
        setModelId(DEEPSEEK_MODEL)
        setProtocol('anthropic.messages')
      } else if (modelId === DEEPSEEK_MODEL) {
        setModelId('')
      }
      return
    }
    if (!configOptions) return
    const nextProtocol = defaultProtocol(next, configOptions)
    setProtocol(nextProtocol)
    setModelId(next === 'deepseek' ? DEEPSEEK_MODEL : '')
    setApiUrl(next === 'deepseek' ? DEEPSEEK_ANTHROPIC_URL : '')
  }

  const canStartConfig =
    (phase === 'idle' || phase === 'error') &&
    Boolean(configOptions) &&
    apiKey.trim().length > 0 &&
    modelId.trim().length > 0 &&
    (host
      ? hostRunStatus === 'idle' &&
        (tab === 'deepseek'
          ? true
          : isHostProtocol(protocol) &&
            (protocol === 'anthropic.messages'
              ? anthropicUrl.trim().length > 0
              : openaiUrl.trim().length > 0))
      : tab === 'deepseek' || apiUrl.trim().length > 0)

  const pageReady = computersLoaded && reposLoaded && (engines !== null || enginesError.length > 0)
  // 列表加载失败与「真的没有电脑」是两件事：前者要如实报错，不能显示成空态。
  const computersFailed = computersLoaded && !computer && computersError !== null
  const noComputer = computersLoaded && !computersFailed && !computer
  const offline = computer !== undefined && computer.reachability !== 'online'
  const readError = enginesError.length > 0
  const noEngines = !host && engines !== null && engines.length === 0
  const hostUnavailable = host && engines !== null && !hostRow?.installed
  const visibleEngines = host ? engines?.filter((row) => row.type === 'pi') : engines

  if (host) {
    const hostPhase: Phase = hostRunStatus === 'creating' && phase === 'idle' ? 'creating' : phase
    const retryHost = () => {
      if (configRow) {
        void startFromConfig().catch(fail)
        return
      }
      if (hostUnavailable) {
        if (computer) void loadEngines(computer)
        return
      }
      if (hostRow) {
        void runRow(hostRow)
        return
      }
      if (computer) void loadEngines(computer)
      else void fetchComputers()
    }
    return (
      <div
        data-testid="onboarding-page"
        className={cn('flex min-h-0 flex-1 flex-col overflow-y-auto bg-background', className)}
      >
        {configRow ? (
          <HostConfigPage
            tab={tab}
            protocol={isHostProtocol(protocol) ? protocol : 'anthropic.messages'}
            apiKey={apiKey}
            anthropicUrl={anthropicUrl}
            openaiUrl={openaiUrl}
            modelId={modelId}
            phase={hostPhase}
            failure={failure || configError}
            connecting={configConnecting}
            canStart={canStartConfig}
            onRetry={() => {
              setConfigConnecting(true)
              setConfigRetry((value) => value + 1)
            }}
            onTab={(value) => onTab(value)}
            onProtocol={(value) => setProtocol(value)}
            onApiKey={setApiKey}
            onAnthropicUrl={setAnthropicUrl}
            onOpenaiUrl={setOpenaiUrl}
            onModelId={setModelId}
            onStart={() => void startFromConfig().catch(fail)}
          />
        ) : (
          <HostStartingPage
            phase={hostPhase}
            failure={
              failure ||
              enginesError ||
              computersError ||
              (computersLoaded && !computer ? '还没有连接电脑' : '')
            }
            unavailable={hostUnavailable}
            onRetry={retryHost}
          />
        )}
      </div>
    )
  }

  return (
    <div
      data-testid="onboarding-page"
      className={cn('flex min-h-0 flex-1 flex-col overflow-y-auto bg-background', className)}
    >
      {configRow ? (
        <>
          <PageHeader
            title={'配置 ' + configRow.label}
            backButton={!host || hostHasCredential}
            beforeBack={async () => {
              setConfigRow(null)
              setPhase('idle')
              return false
            }}
          />
          <div className="mx-auto flex w-full max-w-[480px] flex-1 flex-col px-4 pb-24 pt-6">
            {configError ? (
              <div className="flex flex-col items-center gap-2 py-16 text-center">
                <p className="text-sm text-foreground">读不到这个引擎的模型能力</p>
                <p className="text-xs text-muted-foreground">{configError}</p>
                <Button variant="outline" size="sm" onClick={() => setConfigRow(null)}>
                  返回
                </Button>
              </div>
            ) : !configOptions ? (
              <div className="flex items-center justify-center py-16">
                <Loader2 className="size-5 animate-spin text-muted-foreground" />
              </div>
            ) : (
              <>
                {configOptions.modelApis.some(
                  (api) => api === 'anthropic.messages' || api === 'openai.chat',
                ) && (
                  <div className="py-3">
                    <p className="mb-2 text-xs text-muted-foreground">模型来源</p>
                    <div className="flex rounded-[var(--radius)] bg-muted p-0.5">
                      {(['deepseek', 'other'] as const).map((value) => (
                        <button
                          type="button"
                          key={value}
                          onClick={() => onTab(value)}
                          className={cn(
                            'flex-1 rounded-md py-2 text-sm transition-colors',
                            tab === value
                              ? 'bg-background font-medium text-foreground shadow-sm'
                              : 'text-muted-foreground',
                          )}
                        >
                          {value === 'deepseek' ? 'DeepSeek' : '其他'}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
                <div className="py-3">
                  <PasswordInput
                    id="onboarding-api-key"
                    label="API Key"
                    value={apiKey}
                    onChange={setApiKey}
                    placeholder="填写模型服务商的 API Key"
                    autoComplete="new-password"
                  />
                </div>
                {tab === 'other' && (
                  <div className="py-3">
                    <label
                      className="mb-2 block text-xs text-muted-foreground"
                      htmlFor="onboarding-api-url"
                    >
                      {PROTOCOL_LABEL[protocol]} 接口地址
                    </label>
                    <Input
                      className="h-11"
                      id="onboarding-api-url"
                      value={apiUrl}
                      onChange={(event) => setApiUrl(event.target.value)}
                      placeholder="填写模型服务商的接口地址"
                    />
                  </div>
                )}
                <div className="py-3">
                  <label
                    className="mb-2 block text-xs text-muted-foreground"
                    htmlFor="onboarding-model-id"
                  >
                    模型 ID
                  </label>
                  {tab === 'deepseek' ? (
                    <>
                      <div className="flex h-11 items-center rounded-[var(--radius)] border border-input bg-muted/40 px-3 text-sm text-muted-foreground">
                        {DEEPSEEK_MODEL}
                      </div>
                      <p className="mt-1 text-xs text-muted-foreground">
                        固定使用 {DEEPSEEK_MODEL}
                      </p>
                    </>
                  ) : (
                    <Input
                      className="h-11"
                      id="onboarding-model-id"
                      value={modelId}
                      onChange={(event) => setModelId(event.target.value)}
                      placeholder="填这个模型服务商的模型 ID"
                    />
                  )}
                </div>
                <Button
                  variant="primary"
                  size="lg"
                  className="mt-2 w-full"
                  disabled={!canStartConfig}
                  onClick={() => void startFromConfig()}
                >
                  开始使用
                </Button>
              </>
            )}
          </div>
        </>
      ) : (
        <div className="mx-auto flex w-full max-w-[880px] flex-1 flex-col px-4 pb-16 pt-4 md:pt-10">
          <div className="text-center">
            <div className="flex items-center justify-center gap-2">
              <BrandMark className="size-8 text-brand" aria-hidden />
              <h1 className="text-lg font-semibold text-foreground">艺爪编程</h1>
            </div>
            {!host && <p className="mt-3 text-sm text-muted-foreground">选择一个编程引擎开始</p>}
          </div>

          {!pageReady ? (
            <div className="flex flex-1 items-center justify-center py-20">
              <Loader2 className="size-5 animate-spin text-muted-foreground" />
            </div>
          ) : computersFailed ? (
            <div className="flex flex-col items-center gap-2 py-20 text-center">
              <p className="text-sm text-foreground">读不到电脑列表</p>
              <p className="text-xs text-muted-foreground">{computersError}</p>
              <Button
                variant="outline"
                size="sm"
                className="mt-2"
                onClick={() => void fetchComputers().catch(() => undefined)}
              >
                重新检测
              </Button>
            </div>
          ) : noComputer ? (
            <div className="flex flex-col items-center gap-2 py-20 text-center">
              <p className="text-sm text-foreground">还没有连接电脑</p>
              <p className="text-xs text-muted-foreground">去「我的 → 本机」添加这台电脑</p>
              <div className="mt-2 flex items-center gap-2">
                <Button variant="outline" size="sm" onClick={() => navigate('/computers')}>
                  去本机
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => void fetchComputers().catch(() => undefined)}
                >
                  重新检测
                </Button>
              </div>
            </div>
          ) : offline || readError ? (
            <div className="flex flex-col items-center gap-2 py-20 text-center">
              <p className="text-sm text-foreground">
                {host ? '读不到本机的编程引擎信息' : '读不到这台电脑上的引擎配置'}
              </p>
              <p className="text-xs text-muted-foreground">
                {host ? '确认本机服务在运行，然后重新检测' : '检查电脑是否开机、艺爪编程是否在运行'}
              </p>
              <Button
                variant="outline"
                size="sm"
                className="mt-2"
                onClick={() => computer && void loadEngines(computer)}
              >
                重新检测
              </Button>
            </div>
          ) : hostUnavailable ? (
            <div className="flex flex-col items-center gap-2 py-20 text-center">
              <p className="text-sm text-foreground">内置编程引擎不可用</p>
              <p className="text-xs text-muted-foreground">
                {hostRow ? (hostRow.reason ?? '状态不可用') : '没有读到这台设备的编程引擎'}
              </p>
              <p className="text-xs text-muted-foreground">请重新安装 App，或点下面重新检测。</p>
              <Button
                variant="outline"
                size="sm"
                className="mt-2"
                onClick={() => computer && void loadEngines(computer)}
              >
                重新检测
              </Button>
            </div>
          ) : noEngines ? (
            <div className="flex flex-col items-center gap-2 py-20 text-center">
              <p className="text-sm text-foreground">这台电脑上没有可用的编程引擎</p>
              <div className="mt-2 flex items-center gap-2">
                <Button variant="outline" size="sm" onClick={() => navigate('/computers')}>
                  去本机查看
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => computer && void loadEngines(computer)}
                >
                  重新检测
                </Button>
              </div>
            </div>
          ) : (
            <div className="mt-5 grid grid-cols-1 gap-x-12 md:mt-10 md:grid-cols-2">
              {visibleEngines?.map((row) => (
                <button
                  type="button"
                  key={row.type}
                  data-testid={'onboarding-row-' + row.type}
                  onClick={() => openRow(row)}
                  className="flex w-full items-center gap-3 border-b border-border px-1 py-2.5 text-left transition-colors md:py-3.5 last:border-b-0 hover:bg-accent/60 md:[&:nth-last-child(-n+2)]:border-b-0"
                >
                  <RuntimeLogo runtimeType={row.type} className="size-5" />
                  <span className="min-w-0 flex-1">
                    <span className="block text-sm font-medium text-foreground">{row.label}</span>
                    <span className="mt-0.5 block text-scroll whitespace-nowrap text-xs text-muted-foreground">
                      {subtitle(row)}
                    </span>
                  </span>
                  <span
                    className={cn(
                      'flex shrink-0 items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium',
                      row.credential?.state === 'configured' || isLoggedIn(row)
                        ? 'bg-primary/10 text-primary'
                        : 'bg-muted text-muted-foreground',
                    )}
                  >
                    <span className="size-1.5 rounded-full bg-current opacity-70" />
                    {stateLabel(row)}
                  </span>
                  <ChevronRight className="size-4 shrink-0 text-muted-foreground/40" />
                </button>
              ))}
            </div>
          )}

          {!host && pageReady && !noComputer && !offline && !readError && !noEngines && (
            <p className="mt-5 text-center text-xs text-muted-foreground md:mt-10">
              会读取这台电脑上已配置的引擎凭据，只用于创建模型配置。
            </p>
          )}
        </div>
      )}

      <Modal
        open={sheet !== null}
        onOpenChange={(open) => {
          if (!open && !busy) {
            setSheet(null)
            setPhase('idle')
          }
        }}
        variant="content"
        busy={busy}
        className="max-w-lg"
        title={
          sheet ? (
            <span className="flex items-center gap-2.5">
              <RuntimeLogo runtimeType={sheet.row.type} className="size-6" />
              {sheet.row.label}
            </span>
          ) : (
            ''
          )
        }
      >
        {sheet && (
          <>
            <div
              className={cn(
                'divide-y divide-border border-t border-border transition-opacity',
                busy ? 'opacity-60' : '',
              )}
            >
              {sheet.loginMode ? (
                <div className="flex items-baseline justify-between gap-4 py-3">
                  <span className="shrink-0 text-xs text-muted-foreground">账号</span>
                  <span className="min-w-0 text-scroll text-right text-sm text-foreground">
                    未登录
                  </span>
                </div>
              ) : (
                <>
                  {sheet.row.type === 'codebuddy' && sheet.row.login && (
                    <div className="flex items-baseline justify-between gap-4 py-3">
                      <span className="shrink-0 text-xs text-muted-foreground">账号</span>
                      <span className="min-w-0 text-scroll text-right text-sm text-foreground">
                        {sheet.row.login.state === 'logged-in'
                          ? '已登录' +
                            (sheet.row.login.accountName ? ' · ' + sheet.row.login.accountName : '')
                          : '未登录'}
                      </span>
                    </div>
                  )}
                  <div className="flex items-baseline justify-between gap-4 py-3">
                    <span className="shrink-0 text-xs text-muted-foreground">模型</span>
                    <span className="min-w-0 text-scroll text-right text-sm text-foreground">
                      {sheet.detail.modelId || '默认模型'}
                    </span>
                  </div>
                  <div className="flex items-baseline justify-between gap-4 py-3">
                    <span className="shrink-0 text-xs text-muted-foreground">来源</span>
                    <span className="min-w-0 text-scroll text-right text-sm text-foreground">
                      {sheet.detail.source}
                    </span>
                  </div>
                  <div className="flex items-baseline justify-between gap-4 py-3">
                    <span className="shrink-0 text-xs text-muted-foreground">接口</span>
                    <span className="min-w-0 text-scroll text-right text-sm text-foreground">
                      {PROTOCOL_LABEL[sheet.detail.modelApi]}
                    </span>
                  </div>
                  {sheet.detail.baseUrl && (
                    <div className="flex items-baseline justify-between gap-4 py-3">
                      <span className="shrink-0 text-xs text-muted-foreground">地址</span>
                      <span className="min-w-0 text-scroll text-right text-sm text-foreground">
                        {sheet.detail.baseUrl}
                      </span>
                    </div>
                  )}
                </>
              )}
            </div>

            {sheet.loginMode && (
              <p className="mt-3 text-sm leading-6 text-muted-foreground">
                {sheet.row.installed
                  ? '登录后可以使用 CodeBuddy 的内置模型；也可以配置 API Key 用自己的模型。'
                  : 'CodeBuddy 还没有安装，安装后登录即可使用内置模型；也可以配置 API Key 用自己的模型。'}
              </p>
            )}

            {phase === 'error' && failure && (
              <p className="mt-3 text-sm text-destructive">{failure}</p>
            )}

            <Button
              variant="primary"
              size="lg"
              className="mt-5 w-full"
              disabled={busy}
              onClick={() => {
                if (sheet.loginMode) {
                  const row = sheet.row
                  const client = getClient()
                  if (!client) return
                  if (!row.installed) {
                    setFailure('')
                    void (async () => {
                      try {
                        await install(client, row)
                        setSheet(null)
                        setPhase('idle')
                        setLoginOpen(true)
                      } catch (error) {
                        setFailure(errorText(error))
                        setPhase('error')
                      }
                    })()
                    return
                  }
                  setSheet(null)
                  setPhase('idle')
                  setLoginOpen(true)
                  return
                }
                if (
                  phase === 'error' &&
                  sheet.row.type === 'codebuddy' &&
                  failureCode === 'LoginExpired'
                ) {
                  setSheet(null)
                  setPhase('idle')
                  setLoginOpen(true)
                  return
                }
                if (sheet.fromConfig) void startFromConfig()
                else void runRow(sheet.row)
              }}
            >
              {sheet.loginMode
                ? phase === 'error'
                  ? '重试'
                  : phase === 'installing'
                    ? '正在安装…'
                    : sheet.row.installed
                      ? '登录 CodeBuddy'
                      : '安装并登录'
                : phase === 'error' &&
                    sheet.row.type === 'codebuddy' &&
                    failureCode === 'LoginExpired'
                  ? '重新登录 CodeBuddy'
                  : phase === 'error'
                    ? '重试'
                    : phase === 'installing'
                      ? '正在安装…'
                      : phase === 'checking'
                        ? '正在检测…'
                        : phase === 'creating'
                          ? '正在创建助手…'
                          : phase === 'success'
                            ? '已连接'
                            : '开始使用'}
            </Button>
            {phase === 'installing' && (
              <p className="mt-2 text-center text-xs text-muted-foreground">安装完成后会自动继续</p>
            )}
            {phase === 'success' && (
              <p className="mt-2 text-center text-xs text-muted-foreground">正在创建助手…</p>
            )}
            {((phase === 'detail' || phase === 'error') && !sheet.fromConfig) ||
            (sheet.loginMode && phase !== 'installing') ? (
              <Button
                variant="outline"
                size="lg"
                className="mt-3 w-full"
                onClick={() => openConfig(sheet.row)}
              >
                配置 API Key
              </Button>
            ) : null}
          </>
        )}
      </Modal>
      {computer && (
        <CodeBuddyLoginModal
          open={loginOpen}
          onOpenChange={(next) => {
            setLoginOpen(next)
            if (next) {
              codeBuddyLoginSucceededRef.current = false
              return
            }
            // 取消/失败关闭：回到 CodeBuddy 详情，不留在引擎列表。
            if (!codeBuddyLoginSucceededRef.current) {
              const row = engines?.find((item) => item.type === 'codebuddy')
              if (row) openRow(row)
            }
          }}
          computerId={computer.id}
          onVerify={verifyCodeBuddyLogin}
          onSucceeded={() => {
            codeBuddyLoginSucceededRef.current = true
            onCodeBuddyLoginSucceeded()
          }}
        />
      )}
    </div>
  )
}
