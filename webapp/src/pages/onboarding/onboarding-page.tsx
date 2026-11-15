/**
 * 首跑 onboarding：一张引擎列表 → 选中后真实检测 → 建模型配置/助手/任务。
 *
 * 只消费现有接口；协议由 daemon 的 agent/modelOptions.defaultModelApi 提供。
 */
import { ChevronRight, Loader2 } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { BrandMark } from '@/components/brand-mark'
import { PageHeader } from '@/components/page-header'
import { RuntimeLogo } from '@/components/runtime-logo'
import { Button } from '@/components/ui/button'
import { Drawer, DrawerContent, DrawerTitle } from '@/components/ui/drawer'
import { Input } from '@/components/ui/input'
import { PasswordInput } from '@/components/ui/password-input'
import { getRuntimeLabel } from '@/lib/runtime-labels'
import type { EngineCredential } from '@/lib/schemas/computer-capabilities'
import type { Computer } from '@/lib/schemas/computers-api'
import type { ModelApi } from '@/lib/schemas/provider-api'
import type { AgentModelOptions } from '@/lib/schemas/runtime-api'
import { errorText, isSdkError } from '@/lib/sdk'
import { cn } from '@/lib/utils'
import { getClient } from '@/services/agent-client'
import { useAgentStore } from '@/services/agent-store'
import { useComputerStore } from '@/services/computer-store'
import { hasLocalRuntime } from '@/services/local-runtime'
import { useReadOnlyNoticeStore } from '@/services/read-only-notice-store'
import { useRepoStore } from '@/services/repo-store'

const DEEPSEEK_ANTHROPIC_URL = 'https://api.deepseek.com/anthropic'
const DEEPSEEK_OPENAI_URL = 'https://api.deepseek.com/v1'
const DEEPSEEK_MODEL = 'deepseek-flash'
const FIRST_TASK_TITLE = '欢迎使用艺爪编程！'
const FIRST_COMMENT = '你好，我是你的负责人。简单介绍一下你自己，再说说你能帮我做什么。'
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
  /** daemon 的不可用原因；只在内置引擎错误态展示。 */
  reason: string | null
}

/**
 * 状态分档：已配置 → 已登录 → 已安装 → 待安装。
 * 同档内保持接口返回顺序（引擎列表 / Agent 配置页下拉用的是同一份顺序），
 * 所以这里不写引擎名次——写了就会和下拉框对不上。
 */
function engineRank(row: EngineRow): number {
  if (row.credential?.state === 'configured') return 0
  if (row.credential?.state === 'logged-in') return 1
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
}

type SelfTestResult = { status: string; error?: { httpStatus?: number } }

function selfTestFailureReason(results: readonly SelfTestResult[]): string {
  const status = results.find((result) => result.status !== 'success')?.error?.httpStatus
  return status === undefined
    ? '模型不可用，检查 API Key、地址与模型 ID'
    : '模型不可用（HTTP ' + status + '），检查 API Key 与地址'
}

function probeFailureReason(label: string, code: string): string {
  if (code === 'AuthFailed') return label + ' 的 Key 不对，检查 Key 或地址'
  if (code === 'LoginExpired') return label + ' 的登录已过期，重新登录或配置 API Key'
  if (code === 'Network') return '连不上 ' + label + '，检查网络'
  if (code === 'ModelUnavailable') return '这个模型不可用，换一个'
  if (code === 'Timeout') return label + ' 检测超时，请重试'
  return label + ' 检测失败，请重试'
}

function urlsFor(api: ModelApi, baseUrl: string | null) {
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
  if (row.credential?.state === 'logged-in') return '已登录'
  return row.installed ? '已安装' : '待安装'
}

function subtitle(row: EngineRow): string {
  if (row.credential?.state === 'configured' || row.credential?.state === 'logged-in') {
    return row.credential.modelId || '默认模型'
  }
  return row.installed ? '选它后填 Key' : '选它后自动安装'
}

function sheetSource(row: EngineRow): string {
  return row.credential?.state === 'logged-in' ? row.label + ' 登录' : row.label + ' 配置里的 Key'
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

  const [engines, setEngines] = useState<EngineRow[] | null>(null)
  const [enginesError, setEnginesError] = useState('')
  const host = hasLocalRuntime()
  const [sheet, setSheet] = useState<SheetState | null>(null)
  const [phase, setPhase] = useState<Phase>('idle')
  const [failure, setFailure] = useState('')
  const [configRow, setConfigRow] = useState<EngineRow | null>(null)
  const [configOptions, setConfigOptions] = useState<AgentModelOptions | null>(null)
  const [configError, setConfigError] = useState('')
  const [tab, setTab] = useState<'deepseek' | 'other'>('deepseek')
  const [apiKey, setApiKey] = useState('')
  const [apiUrl, setApiUrl] = useState('')
  const [modelId, setModelId] = useState('')
  const [protocol, setProtocol] = useState<ModelApi>('anthropic.messages')
  const createdAgentRef = useRef<{ signature: string; id: number; runtimeType: string } | null>(
    null,
  )
  const taskIdRef = useRef<number | null>(null)
  const commentSentRef = useRef(false)
  const hostOpenedRef = useRef<string | null>(null)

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
    if (!computersLoaded) void fetchComputers()
  }, [computersLoaded, fetchComputers])
  useEffect(() => {
    if (!reposLoaded) void fetchRepos()
  }, [reposLoaded, fetchRepos])

  const loadEngines = useCallback(async (target: Computer) => {
    const client = getClient()
    if (!client) return
    hostOpenedRef.current = null
    setEngines(null)
    setEnginesError('')
    try {
      const info = await client.computer.runtimeInfo({ id: target.id, view: 'engines' })
      const list = info.items
        .filter((item) => item.included !== false)
        .map((item) => ({
          type: item.type,
          label: getRuntimeLabel(item.type),
          installed: item.availability === 'available',
          installing: Boolean(item.installing),
          credential: item.credential ?? null,
          reason: item.unavailableReason ?? item.error ?? null,
        }))
      setEngines(
        list
          .map((row, index) => ({ row, index }))
          .sort((a, b) => engineRank(a.row) - engineRank(b.row) || a.index - b.index)
          .map(({ row }) => row),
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

  useEffect(() => {
    if (!configRow || !computer) return
    const client = getClient()
    if (!client) return
    let cancelled = false
    setConfigOptions(null)
    setConfigError('')
    void client.agent
      .modelOptions({ computerId: computer.id, runtimeType: configRow.type })
      .then((options) => {
        if (cancelled) return
        setConfigOptions(options)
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
        if (!cancelled) setConfigError(errorText(error))
      })
    return () => {
      cancelled = true
    }
  }, [computer, configRow])

  const busy =
    phase === 'installing' || phase === 'checking' || phase === 'creating' || phase === 'success'

  const openConfig = useCallback((row: EngineRow) => {
    setSheet(null)
    setConfigRow(row)
    setConfigOptions(null)
    setConfigError('')
    setApiKey('')
    setApiUrl('')
    setModelId('')
    setPhase('idle')
    setFailure('')
  }, [])

  const openRow = useCallback(
    (row: EngineRow) => {
      if (row.credential?.state === 'configured' || row.credential?.state === 'logged-in') {
        setSheet({
          row,
          detail: {
            modelId: row.credential.modelId ?? '',
            source: sheetSource(row),
            modelApi: row.credential.modelApi ?? 'openai.chat',
            baseUrl: row.credential.baseUrl,
          },
          fromConfig: false,
        })
        setPhase('detail')
        setFailure('')
        return
      }
      openConfig(row)
    },
    [openConfig],
  )

  // 手机主机版只有 Pi：加载后复用 openRow 的分支自动进入（未配置→配置页，已配置→详情 sheet）。
  // ref 只触发一次，用户关掉 sheet 后不会再次自动弹开。
  useEffect(() => {
    if (!host || !hostRow?.installed) return
    const signature = hostRow.credential?.state ?? 'none'
    if (hostOpenedRef.current === signature) return
    hostOpenedRef.current = signature
    openRow(hostRow)
  }, [host, hostRow, openRow])

  const upsertProvider = useCallback(
    async (
      client: NonNullable<ReturnType<typeof getClient>>,
      name: string,
      key: string,
      urls: ReturnType<typeof urlsFor>,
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
          name: '助手',
          computerId: computer!.id,
          runtimeType: row.type,
          providerId: agentConfig.providerId ?? undefined,
          modelId: agentConfig.modelId ?? undefined,
          modelApi: agentConfig.modelApi ?? undefined,
          builtinModel: agentConfig.builtinModel,
        })
        agentId = agent.id
        createdAgentRef.current = { signature, id: agent.id, runtimeType: row.type }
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

      const page = await client.task.listPage({ status: 'open', limit: 1 })
      if (page.total > 0) {
        await fetchAgents()
        navigate('/home/tasks')
        return
      }
      if (!repo) throw new Error('缺少可用的代码库，去「我的 → 代码库」创建一个')
      if (taskIdRef.current === null) {
        const task = await client.task.create({ repoId: repo.id, title: FIRST_TASK_TITLE })
        taskIdRef.current = task.id
      }
      if (!commentSentRef.current) {
        await client.comment.create({
          taskId: taskIdRef.current,
          content: '[@助手](mention://agent/' + agentId + ') ' + FIRST_COMMENT,
        })
        commentSentRef.current = true
      }
      await fetchAgents()
      navigate('/home/tasks/' + taskIdRef.current)
    },
    [computer, fetchAgents, navigate, repo],
  )

  const fail = useCallback((error: unknown) => {
    if (isSdkError(error) && error.code === 'ReadOnlyAccount') {
      useReadOnlyNoticeStore.getState().show(error)
      setPhase('idle')
      return
    }
    setFailure(errorText(error))
    setPhase('error')
  }, [])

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
      setFailure('')
      setPhase('checking')
      const secret = await client.computer.runtimeCredential({
        id: computer!.id,
        runtimeType: row.type,
      })
      if (!secret.credential) throw new Error('读不到这个引擎的 Key，改用 API Key')
      const credential = secret.credential
      const modelApi = credential.modelApi as ModelApi
      const urls = urlsFor(modelApi, credential.baseUrl)
      const test = await client.modelProvider.selfTest({
        computerId: computer!.id,
        apiKey: credential.apiKey,
        anthropicUrl: urls.anthropicUrl,
        openaiUrl: urls.openaiUrl,
        isSupportResponsesApi: urls.isSupportResponsesApi,
        modelId: credential.modelId,
      })
      if (!test.results.some((result) => result.status === 'success')) {
        throw new Error(selfTestFailureReason(test.results))
      }
      setPhase('success')
      await new Promise((resolve) => setTimeout(resolve, 600))
      const name = row.label + ' · ' + credential.modelId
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
      setPhase('creating')
      await finish(client, row, {
        providerId,
        modelId: credential.modelId,
        modelApi: (recommended ?? modelApi) as ModelApi,
      })
    },
    [computer, finish, upsertProvider],
  )

  const startWithProbe = useCallback(
    async (client: NonNullable<ReturnType<typeof getClient>>, row: EngineRow) => {
      setFailure('')
      setPhase('checking')
      const result = await client.computer.runtimeProbe({
        id: computer!.id,
        runtimeType: row.type as 'codex' | 'claude',
      })
      if (!result.ok) throw new Error(probeFailureReason(row.label, result.code))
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
    [computer, finish],
  )

  const runRow = useCallback(
    async (row: EngineRow) => {
      const client = getClient()
      if (!client) return
      try {
        if (row.credential?.state === 'logged-in') await startWithProbe(client, row)
        else await startWithCredential(client, row)
      } catch (error) {
        fail(error)
      }
    },
    [fail, startWithCredential, startWithProbe],
  )

  const startFromConfig = useCallback(async () => {
    const client = getClient()
    if (!client || !configRow || !configOptions || !computer) return
    const nextProtocol = defaultProtocol(tab, configOptions)
    const nextUrl =
      tab === 'deepseek'
        ? nextProtocol === 'anthropic.messages'
          ? DEEPSEEK_ANTHROPIC_URL
          : DEEPSEEK_OPENAI_URL
        : apiUrl.trim()
    const nextModel = modelId.trim()
    setSheet({
      row: configRow,
      detail: {
        modelId: nextModel,
        source: '你填的 API Key',
        modelApi: nextProtocol,
        baseUrl: nextUrl || null,
      },
      fromConfig: true,
    })
    setFailure('')
    setPhase('idle')
    try {
      await install(client, configRow)
      setPhase('checking')
      const urls = urlsFor(nextProtocol, nextUrl || null)
      const test = await client.modelProvider.selfTest({
        computerId: computer.id,
        apiKey: apiKey.trim(),
        anthropicUrl: urls.anthropicUrl,
        openaiUrl: urls.openaiUrl,
        isSupportResponsesApi: urls.isSupportResponsesApi,
        modelId: nextModel,
      })
      if (!test.results.some((result) => result.status === 'success')) {
        throw new Error(selfTestFailureReason(test.results))
      }
      setPhase('success')
      await new Promise((resolve) => setTimeout(resolve, 600))
      const name = configRow.label + ' · ' + nextModel
      const providerId = await upsertProvider(client, name, apiKey.trim(), urls, nextModel)
      const options = await client.agent.modelOptions({
        computerId: computer.id,
        runtimeType: configRow.type,
      })
      const recommended = options.providerRecommendations?.find(
        (item) => item.providerId === providerId,
      )?.modelApi
      setPhase('creating')
      await finish(client, configRow, {
        providerId,
        modelId: nextModel,
        modelApi: (recommended ?? nextProtocol) as ModelApi,
      })
    } catch (error) {
      fail(error)
    }
  }, [
    apiKey,
    apiUrl,
    computer,
    configOptions,
    configRow,
    fail,
    finish,
    install,
    modelId,
    tab,
    upsertProvider,
  ])

  const onTab = (next: 'deepseek' | 'other') => {
    setTab(next)
    if (!configOptions) return
    const nextProtocol = defaultProtocol(next, configOptions)
    setProtocol(nextProtocol)
    setModelId(next === 'deepseek' ? DEEPSEEK_MODEL : '')
    setApiUrl(next === 'deepseek' ? DEEPSEEK_ANTHROPIC_URL : '')
  }

  const canStartConfig =
    phase === 'idle' &&
    Boolean(configOptions) &&
    apiKey.trim().length > 0 &&
    modelId.trim().length > 0 &&
    (tab === 'deepseek' || apiUrl.trim().length > 0)

  const pageReady = computersLoaded && reposLoaded && (engines !== null || enginesError.length > 0)
  // 列表加载失败与「真的没有电脑」是两件事：前者要如实报错，不能显示成空态。
  const computersFailed = computersLoaded && !computer && computersError !== null
  const noComputer = computersLoaded && !computersFailed && !computer
  const offline = computer !== undefined && computer.reachability !== 'online'
  const readError = enginesError.length > 0
  const noEngines = !host && engines !== null && engines.length === 0
  const hostUnavailable = host && engines !== null && !hostRow?.installed
  const visibleEngines = host ? engines?.filter((row) => row.type === 'pi') : engines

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
                      row.credential?.state === 'configured' ||
                        row.credential?.state === 'logged-in'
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

      <Drawer
        open={sheet !== null}
        onOpenChange={(open) => {
          if (!open && !busy) {
            setSheet(null)
            setPhase('idle')
          }
        }}
      >
        <DrawerContent data-testid="onboarding-sheet">
          {sheet && (
            <div className="mx-auto w-full max-w-[420px] px-4 pb-6">
              <div className="mx-auto mb-5 h-1 w-9 rounded-full bg-muted-foreground/20" />
              <div className="flex items-center justify-center gap-2.5">
                <RuntimeLogo runtimeType={sheet.row.type} className="size-6" />
                <DrawerTitle className="text-base font-semibold">{sheet.row.label}</DrawerTitle>
              </div>
              <div
                className={cn(
                  'mt-5 divide-y divide-border border-t border-border transition-opacity',
                  phase === 'installing' ||
                    phase === 'checking' ||
                    phase === 'creating' ||
                    phase === 'success'
                    ? 'opacity-60'
                    : '',
                )}
              >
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
              </div>

              {phase === 'error' && failure && (
                <p className="mt-3 text-sm text-destructive">{failure}</p>
              )}

              <Button
                variant="primary"
                size="lg"
                className="mt-5 w-full"
                disabled={busy}
                onClick={() => {
                  if (sheet.fromConfig) void startFromConfig()
                  else void runRow(sheet.row)
                }}
              >
                {phase === 'error'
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
                <p className="mt-2 text-center text-xs text-muted-foreground">
                  安装完成后会自动继续
                </p>
              )}
              {phase === 'success' && (
                <p className="mt-2 text-center text-xs text-muted-foreground">正在创建助手…</p>
              )}
              {(phase === 'detail' || phase === 'error') && !sheet.fromConfig && (
                <Button
                  variant="outline"
                  size="lg"
                  className="mt-3 w-full"
                  onClick={() => openConfig(sheet.row)}
                >
                  配置 API Key
                </Button>
              )}
            </div>
          )}
        </DrawerContent>
      </Drawer>
    </div>
  )
}
