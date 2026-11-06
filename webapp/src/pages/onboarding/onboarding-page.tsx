/**
 * 首跑 onboarding：选择编程引擎与模型，点一次完成「建模型配置 → 建助手 → 建任务 → @助手 发第一条评论」。
 *
 * 只消费现有接口（computer/runtimeInfo、computer/runtimeInstall、agent/modelOptions、
 * modelProvider/selfTest|create|update、agent/create、task/create、comment/create），
 * 不改服务端与 daemon 契约。
 */
import { Bot, Check, ChevronDown, ChevronRight, Loader2 } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { BrandMark } from '@/components/brand-mark'
import {
  Badge,
  Button,
  Drawer,
  DrawerContent,
  DrawerHeader,
  DrawerTitle,
  Input,
  Skeleton,
} from '@/components/ui'
import { PasswordInput } from '@/components/ui/password-input'
import { getRuntimeLabel } from '@/lib/runtime-labels'
import type { Computer } from '@/lib/schemas/computers-api'
import { errorText, isSdkError } from '@/lib/sdk'
import { cn } from '@/lib/utils'
import { getClient } from '@/services/agent-client'
import { useAgentStore } from '@/services/agent-store'
import { useComputerStore } from '@/services/computer-store'
import { useReadOnlyNoticeStore } from '@/services/read-only-notice-store'
import { useRepoStore } from '@/services/repo-store'

const DEEPSEEK_ANTHROPIC_URL = 'https://api.deepseek.com/anthropic'
const DEEPSEEK_OPENAI_URL = 'https://api.deepseek.com/v1'
const DEFAULT_DEEPSEEK_MODEL = 'deepseek-flash'
const FIRST_TASK_TITLE = '欢迎使用艺爪编程！'
const FIRST_COMMENT = '你好，我是你的负责人。简单介绍一下你自己，再说说你能帮我做什么。'
const BUILT_IN_COMPUTER_NAME = '管理员电脑'
const BUILT_IN_REPO_NAME = '临时目录'

/** DeepSeek 官方地址跟协议走。 */
function deepseekUrlFor(api: string) {
  return api === 'openai.chat' ? DEEPSEEK_OPENAI_URL : DEEPSEEK_ANTHROPIC_URL
}
const PROTOCOL_LABEL: Record<string, string> = {
  'openai.chat': 'OpenAI Chat Completions',
  'anthropic.messages': 'Anthropic Messages',
  'openai.responses': 'OpenAI Responses',
}

type Engine = {
  type: string
  label: string
  installed: boolean
  installing: boolean
}

type ModelTab = 'builtin' | 'deepseek' | 'other'

type SelfTestResult = {
  status: string
  error?: { httpStatus?: number }
}

/** 自检全失败时给一行原因：HTTP 错误带上状态码，其余统一指向要检查的三个字段。 */
function selfTestFailureReason(results: readonly SelfTestResult[]): string {
  const status = results.find((result) => result.status !== 'success')?.error?.httpStatus
  return status === undefined
    ? '模型不可用，检查 API Key、地址与模型 ID'
    : `模型不可用（HTTP ${status}），检查 API Key 与地址`
}

interface OnboardingPageProps {
  /** 卡片区域是整块业务区；手机是整屏 */
  className?: string
}

/** 在线的「管理员电脑」优先；否则第一台在线电脑；都离线时返回管理员电脑用于提示。 */
export function pickComputer(computers: Computer[]): Computer | undefined {
  const alive = computers.filter((c) => !c.deletedAt)
  const admin = alive.find((c) => c.name === BUILT_IN_COMPUTER_NAME)
  if (admin?.reachability === 'online') return admin
  return alive.find((c) => c.reachability === 'online') ?? admin
}

export function OnboardingPage({ className }: OnboardingPageProps) {
  const navigate = useNavigate()
  const computers = useComputerStore((s) => s.computers)
  const computersLoaded = useComputerStore((s) => s.loaded)
  const fetchComputers = useComputerStore((s) => s.fetchComputers)
  const repos = useRepoStore((s) => s.repos)
  const fetchRepos = useRepoStore((s) => s.fetchRepos)
  const fetchAgents = useAgentStore((s) => s.fetchAgents)
  const agentsLoaded = useAgentStore((s) => s.loaded)

  const [engines, setEngines] = useState<Engine[] | null>(null)
  const [enginesError, setEnginesError] = useState('')
  const [engine, setEngine] = useState<Engine | null>(null)
  const [engineOpen, setEngineOpen] = useState(false)
  const [modelOpen, setModelOpen] = useState(false)

  const [tab, setTab] = useState<ModelTab>('builtin')
  const [builtinModels, setBuiltinModels] = useState<
    Array<{ value: string; displayName: string; description: string }>
  >([])
  const [builtinLoggedIn, setBuiltinLoggedIn] = useState(false)
  const [modelApis, setModelApis] = useState<string[]>([])
  const [builtinModel, setBuiltinModel] = useState('')

  const [apiKey, setApiKey] = useState('')
  const [apiUrl, setApiUrl] = useState(DEEPSEEK_ANTHROPIC_URL)
  const [modelId, setModelId] = useState(DEFAULT_DEEPSEEK_MODEL)
  const [protocol, setProtocol] = useState('anthropic.messages')

  const [busy, setBusy] = useState<'idle' | 'installing' | 'checking' | 'creating'>('idle')
  const [error, setError] = useState('')
  const mounted = useRef(true)

  useEffect(
    () => () => {
      mounted.current = false
    },
    [],
  )

  const computer = useMemo(() => pickComputer(computers), [computers])
  const computerOnline = computer?.reachability === 'online'
  const repo = useMemo(() => {
    const usable = repos.filter((r) => !r.archivedAt)
    return (
      usable.find((r) => r.name === BUILT_IN_REPO_NAME) ??
      usable.find((r) => r.repoType === 'empty')
    )
  }, [repos])

  // 数据前置：电脑、代码库、智能体都要就位（判据在布局层，这里只保证首跑需要的资源已加载）
  useEffect(() => {
    if (!computersLoaded) void fetchComputers()
  }, [computersLoaded, fetchComputers])
  useEffect(() => {
    if (!repo) void fetchRepos()
  }, [repo, fetchRepos])
  useEffect(() => {
    if (!agentsLoaded) void fetchAgents()
  }, [agentsLoaded, fetchAgents])

  const loadEnginesFor = useCallback(async (target: Computer) => {
    const client = getClient()
    if (!client) return
    setEnginesError('')
    try {
      const info = await client.computer.runtimeInfo({ id: target.id, view: 'manage' })
      const list = info.items
        .filter((item) => item.included !== false)
        .map((item) => ({
          type: item.type,
          label: getRuntimeLabel(item.type),
          installed: item.availability === 'available',
          installing: Boolean(item.installing),
        }))
      if (!mounted.current) return
      setEngines(list)
      const firstInstalled = list.find((e) => e.installed) ?? list[0]
      setEngine((prev) => prev ?? firstInstalled ?? null)
    } catch (e) {
      if (!mounted.current) return
      setEngines([])
      setEnginesError(errorText(e))
    }
  }, [])

  useEffect(() => {
    if (!computer) return
    void loadEnginesFor(computer)
  }, [computer, loadEnginesFor])

  const tabRef = useRef<ModelTab>(tab)
  tabRef.current = tab
  /** 助手已建好但后续步骤失败时复用它；配置变了就 update，避免重试多建一个或沿用旧配置。 */
  const createdAgentRef = useRef<{ signature: string; id: number; runtimeType: string } | null>(
    null,
  )

  // 选中引擎后查它的内置模型与协议（都来自既有 agent/modelOptions）
  useEffect(() => {
    const client = getClient()
    if (!client || !computer || !engine) return
    let cancelled = false
    setBuiltinModels([])
    setModelApis([])
    void (async () => {
      try {
        const options = await client.agent.modelOptions({
          computerId: computer.id,
          runtimeType: engine.type,
        })
        if (cancelled) return
        setModelApis(options.modelApis)
        setBuiltinLoggedIn(options.builtinModels.loggedIn)
        setBuiltinModels(options.builtinModels.items)
        // 换引擎必须重置上一个引擎的模型 ID（prev || … 会把旧值带过来）
        setBuiltinModel(options.builtinModels.items[0]?.value ?? '')
        const firstApi = options.modelApis[0] ?? 'openai.chat'
        // DeepSeek 走官方 anthropic 地址；引擎不支持 anthropic 时退到它支持的第一个协议
        const deepseekApi = options.modelApis.includes('anthropic.messages')
          ? 'anthropic.messages'
          : options.modelApis.includes('openai.chat')
            ? 'openai.chat'
            : null
        const nextProtocol = deepseekApi ?? firstApi
        setProtocol(nextProtocol)
        // 「其他」是用户自己的地址；引擎用不了 DeepSeek 时也不能带 DeepSeek 的值
        const usesOwnAddress = tabRef.current === 'other' || deepseekApi === null
        if (usesOwnAddress) {
          setApiUrl('')
          setModelId('')
        } else {
          setApiUrl(deepseekUrlFor(nextProtocol))
          setModelId(DEFAULT_DEEPSEEK_MODEL)
        }
        if (options.builtinModels.loggedIn) setTab('builtin')
        else if (usesOwnAddress) setTab('other')
        else setTab('deepseek')
      } catch (e) {
        if (!cancelled && mounted.current) setError(errorText(e))
      }
    })()
    return () => {
      cancelled = true
    }
  }, [computer, engine])

  const deepseekUsable =
    modelApis.includes('anthropic.messages') || modelApis.includes('openai.chat')
  const useBuiltin = tab === 'builtin'
  const providerReady =
    apiKey.trim().length > 0 &&
    apiUrl.trim().length > 0 &&
    modelId.trim().length > 0 &&
    (tab !== 'deepseek' || deepseekUsable)
  const canStart =
    busy === 'idle' && !!computer && !!repo && !!engine && (useBuiltin ? true : providerReady)

  /** 建模型配置：同名就更新，避免 (owner, name) 唯一索引冲突。 */
  const upsertProvider = useCallback(
    async (client: NonNullable<ReturnType<typeof getClient>>, name: string) => {
      const existing = await client.modelProvider.list()
      const same = existing.find((p: { name: string }) => p.name === name)
      const urls =
        tab === 'other'
          ? {
              anthropicUrl: protocol === 'anthropic.messages' ? apiUrl : null,
              openaiUrl:
                protocol === 'openai.chat' || protocol === 'openai.responses' ? apiUrl : null,
            }
          : { anthropicUrl: DEEPSEEK_ANTHROPIC_URL, openaiUrl: DEEPSEEK_OPENAI_URL }
      const payload = {
        name,
        apiKey,
        ...urls,
        isSupportResponsesApi: protocol === 'openai.responses',
        models: [{ id: modelId }],
      }
      if (same) {
        // 合并 models：同名命中时不能把用户已有 provider 的模型列表替换掉
        const merged = [
          ...new Map([...(same.models ?? []), { id: modelId }].map((m) => [m.id, m])).values(),
        ]
        await client.modelProvider.update({ id: same.id, ...payload, models: merged })
        return same.id
      }
      const created = await client.modelProvider.create(payload)
      return created.id
    },
    [apiKey, apiUrl, modelId, protocol, tab],
  )

  const handleStart = useCallback(async () => {
    const client = getClient()
    if (!client || !computer || !repo || !engine) return
    setError('')

    try {
      // 1) 未安装先装
      if (!engine.installed) {
        setBusy('installing')
        await client.computer.runtimeInstall({ id: computer.id, runtimeType: engine.type })
        const deadline = Date.now() + 5 * 60_000
        for (;;) {
          await new Promise((resolve) => setTimeout(resolve, 3000))
          const info = await client.computer.runtimeInfo({ id: computer.id, view: 'manage' })
          const current = info.items.find((item) => item.type === engine.type)
          if (current?.availability === 'available') break
          if (current?.error) throw new Error(current.error)
          if (Date.now() > deadline) throw new Error('安装超时，去「本机」看看进度')
        }
        // 装好了：后续步骤失败再重试时不要再走一遍安装
        setEngine((prev) => (prev ? { ...prev, installed: true } : prev))
        setEngines(
          (prev) =>
            prev?.map((item) =>
              item.type === engine.type ? { ...item, installed: true } : item,
            ) ?? prev,
        )
      }

      // 2) 自配模型：先真检查，再建/更新 provider
      let providerId: number | null = null
      let modelApi: string | null = null
      if (!useBuiltin) {
        setBusy('checking')
        const name = tab === 'deepseek' ? `DeepSeek ${modelId}` : `${modelId}`
        const isOther = tab === 'other'
        const test = await client.modelProvider.selfTest({
          computerId: computer.id,
          apiKey,
          anthropicUrl: isOther
            ? protocol === 'anthropic.messages'
              ? apiUrl
              : null
            : DEEPSEEK_ANTHROPIC_URL,
          openaiUrl: isOther
            ? protocol === 'openai.chat' || protocol === 'openai.responses'
              ? apiUrl
              : null
            : DEEPSEEK_OPENAI_URL,
          isSupportResponsesApi: protocol === 'openai.responses',
          modelId,
        })
        // selfTest 按协议逐个试，全失败也返回 200：必须自己看 results，否则会拿坏 Key 建出配置
        if (!test.results.some((result) => result.status === 'success')) {
          throw new Error(selfTestFailureReason(test.results))
        }
        setBusy('creating')
        providerId = await upsertProvider(client, name)
        const options = await client.agent.modelOptions({
          computerId: computer.id,
          runtimeType: engine.type,
        })
        modelApi =
          options.providerRecommendations?.find((r) => r.providerId === providerId)?.modelApi ??
          protocol
      } else {
        setBusy('creating')
      }

      // 3) 助手 → 4) 任务 → 5) 第一条评论（@助手 会拉起会话）
      // 助手建好之后 task/comment 失败再重试：配置没变就复用，配置变了就改这个助手，不重复创建
      const agentConfig = useBuiltin
        ? { builtinModel, providerId: null, modelId: null, modelApi: null }
        : {
            builtinModel: undefined,
            providerId: providerId as number,
            modelId,
            modelApi: modelApi as never,
          }
      const signature = [
        engine.type,
        useBuiltin ? `builtin:${builtinModel}` : `provider:${providerId}:${modelId}:${modelApi}`,
      ].join('|')
      const existing = createdAgentRef.current
      // agent 的 runtimeType 创建后不可改：引擎变了只能新建，其余配置变化走 update。
      // 换引擎时先删掉这次首跑刚建、还没跑起来的旧助手，避免库里留下一个用不上的助手。
      if (existing !== null && existing.runtimeType !== engine.type) {
        await client.agent.delete({ id: existing.id })
        createdAgentRef.current = null
      }
      let agentId: number
      if (createdAgentRef.current === null) {
        const agent = await client.agent.create({
          name: '助手',
          computerId: computer.id,
          runtimeType: engine.type,
          ...agentConfig,
        })
        agentId = agent.id
        createdAgentRef.current = { signature, id: agent.id, runtimeType: engine.type }
      } else {
        const keep = createdAgentRef.current
        agentId = keep.id
        if (keep.signature !== signature) {
          await client.agent.update({ id: keep.id, ...agentConfig })
          createdAgentRef.current = { ...keep, signature }
        }
      }
      const task = await client.task.create({ repoId: repo.id, title: FIRST_TASK_TITLE })
      await client.comment.create({
        taskId: task.id,
        content: `[@助手](mention://agent/${agentId}) ${FIRST_COMMENT}`,
      })
      void fetchAgents()
      navigate(`/home/tasks/${task.id}`)
    } catch (e) {
      if (isSdkError(e) && e.code === 'ReadOnlyAccount') {
        // 只读账号由全局弹窗解释一次，页面上不再叠一条错误
        useReadOnlyNoticeStore.getState().show(e)
        setBusy('idle')
        return
      }
      setError(errorText(e))
      setBusy('idle')
    }
  }, [
    apiKey,
    apiUrl,
    builtinModel,
    computer,
    engine,
    fetchAgents,
    modelId,
    navigate,
    protocol,
    repo,
    tab,
    upsertProvider,
    useBuiltin,
  ])

  const retry = useCallback(async () => {
    setError('')
    await fetchComputers()
    const next = pickComputer(useComputerStore.getState().computers)
    if (next) await loadEnginesFor(next)
  }, [fetchComputers, loadEnginesFor])

  const busyLabel =
    busy === 'installing'
      ? `正在安装…`
      : busy === 'checking'
        ? '正在检查模型…'
        : busy === 'creating'
          ? '正在创建助手…'
          : '开始使用'

  return (
    <div
      data-testid="onboarding-page"
      className={cn('flex min-h-0 flex-1 flex-col overflow-auto bg-background', className)}
    >
      <div className="flex flex-1 justify-center px-4 py-10">
        <div className="w-full max-w-[420px]">
          <div className="mb-6 text-center">
            <BrandMark className="mx-auto mb-3 size-10 text-brand" aria-hidden />
            <h1 className="text-lg font-semibold text-foreground">开始使用</h1>
            <p className="mt-2 text-sm text-muted-foreground">选择用来运行任务的编程引擎和模型。</p>
          </div>

          {!computerOnline || (engines && engines.length === 0) ? (
            <div data-testid="onboarding-empty" className="space-y-3">
              <p className="text-sm font-medium text-foreground">
                {computerOnline ? '没有可用的编程引擎' : '电脑未连接'}
              </p>
              <div className="rounded-lg border border-border bg-muted/50 px-3 py-2 text-xs leading-5 text-muted-foreground">
                {computerOnline && enginesError
                  ? enginesError
                  : '可以先去「我的 → 本机」查看连接；连上后回来点「重新检测」。'}
              </div>
              <Button variant="primary" size="lg" className="w-full" onClick={retry}>
                重新检测
              </Button>
            </div>
          ) : (
            <>
              <div className="mb-4">
                <div className="mb-2 text-xs text-muted-foreground">编程引擎</div>
                <button
                  type="button"
                  data-testid="onboarding-engine-trigger"
                  disabled={!engines}
                  onClick={() => setEngineOpen(true)}
                  className="flex w-full items-center gap-3 rounded-lg border border-input px-3 py-2.5 text-left disabled:opacity-50"
                >
                  <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
                    <Bot size={16} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm text-foreground">
                      {!engines
                        ? '正在检测…'
                        : engine
                          ? engine.label
                          : computer
                            ? '没有可用的引擎'
                            : '电脑未连接'}
                    </span>
                    <span className="block truncate text-xs text-muted-foreground">
                      {!engines
                        ? '读取这台电脑的编程引擎'
                        : enginesError
                          ? enginesError
                          : engine
                            ? engine.installed
                              ? '已安装'
                              : '未安装'
                            : '去「本机」看看'}
                    </span>
                  </span>
                  <ChevronDown size={16} className="shrink-0 text-muted-foreground" />
                </button>
              </div>

              <div className="mb-4">
                <div className="mb-2 text-xs text-muted-foreground">模型</div>
                <div className="mb-3 flex rounded-lg bg-muted p-0.5">
                  {(
                    [
                      ['builtin', '引擎内置'],
                      ['deepseek', 'DeepSeek'],
                      ['other', '其他'],
                    ] as const
                  ).map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      data-testid={`onboarding-tab-${key}`}
                      disabled={key === 'deepseek' && !deepseekUsable}
                      onClick={() => {
                        setTab(key)
                        if (key === 'other') {
                          // 「其他」是用户自己的地址与模型 ID，不能继承 DeepSeek 的值
                          setApiUrl('')
                          setModelId('')
                        } else if (key === 'deepseek') {
                          setApiUrl(deepseekUrlFor(protocol))
                          setModelId(DEFAULT_DEEPSEEK_MODEL)
                        }
                      }}
                      className={cn(
                        'flex-1 rounded-md py-2 text-sm font-medium',
                        tab === key
                          ? 'bg-background text-foreground shadow-sm'
                          : 'text-muted-foreground',
                        key === 'deepseek' && !deepseekUsable && 'cursor-not-allowed opacity-40',
                      )}
                    >
                      {label}
                    </button>
                  ))}
                </div>

                {!engines ? (
                  <div className="space-y-2">
                    <Skeleton className="h-11 w-full" />
                    <Skeleton className="h-11 w-full" />
                  </div>
                ) : tab === 'builtin' ? (
                  <div className="space-y-2">
                    <button
                      type="button"
                      disabled={builtinModels.length === 0}
                      onClick={() => setModelOpen(true)}
                      className="flex w-full items-center gap-2 rounded-lg border border-input px-3 py-2.5 text-left disabled:opacity-50"
                    >
                      <Badge className="shrink-0 px-2 py-0.5 text-[11px] font-medium">内置</Badge>
                      <span className="min-w-0 flex-1 truncate text-sm">
                        {builtinModels.find((m) => m.value === builtinModel)?.displayName ??
                          '选择模型'}
                      </span>
                      <ChevronRight size={16} className="shrink-0 text-muted-foreground" />
                    </button>
                    <p className="text-xs leading-5 text-muted-foreground">
                      {builtinLoggedIn
                        ? '用这个引擎已登录的账号，不用填 Key。'
                        : '用这个引擎自己的登录，不需要 Key。'}
                    </p>
                  </div>
                ) : tab === 'deepseek' && !deepseekUsable ? (
                  <div className="space-y-2">
                    <p className="text-xs leading-5 text-muted-foreground">
                      这个引擎用不了 DeepSeek，请选「其他」。
                    </p>
                    <Button variant="outline" size="sm" onClick={() => setTab('other')}>
                      改用其他模型
                    </Button>
                  </div>
                ) : (
                  <div className="space-y-3">
                    <PasswordInput
                      id="onboarding-api-key"
                      label="API Key"
                      placeholder="sk-..."
                      value={apiKey}
                      onChange={setApiKey}
                    />
                    {tab === 'other' ? (
                      <div>
                        <div className="mb-2 text-xs text-muted-foreground">API 地址</div>
                        <Input
                          aria-label="API 地址"
                          value={apiUrl}
                          onChange={(e) => setApiUrl(e.target.value)}
                        />
                      </div>
                    ) : null}
                    <div>
                      <div className="mb-2 text-xs text-muted-foreground">模型 ID</div>
                      <Input
                        aria-label="模型 ID"
                        value={modelId}
                        onChange={(e) => setModelId(e.target.value)}
                      />
                    </div>
                    {tab === 'other' && modelApis.length > 1 ? (
                      <div>
                        <div className="mb-2 text-xs text-muted-foreground">接口协议</div>
                        <select
                          aria-label="接口协议"
                          value={protocol}
                          onChange={(e) => setProtocol(e.target.value)}
                          className="h-11 w-full rounded-[var(--radius)] border border-input bg-background px-3 text-sm"
                        >
                          {modelApis.map((api) => (
                            <option key={api} value={api}>
                              {PROTOCOL_LABEL[api] ?? api}
                            </option>
                          ))}
                        </select>
                      </div>
                    ) : (
                      <p className="text-xs leading-5 text-muted-foreground">
                        接口协议 {PROTOCOL_LABEL[protocol] ?? protocol}
                      </p>
                    )}
                    {tab === 'deepseek' ? (
                      <p className="text-xs leading-5 text-muted-foreground">API 地址 {apiUrl}</p>
                    ) : null}
                  </div>
                )}
              </div>

              {error ? (
                <p
                  data-testid="onboarding-error"
                  className="mb-3 text-xs leading-5 text-destructive"
                >
                  {error}
                </p>
              ) : null}

              <Button
                data-testid="onboarding-start"
                variant="primary"
                size="lg"
                className="w-full"
                disabled={!canStart}
                onClick={() => void handleStart()}
              >
                {busy === 'idle' ? (
                  '开始使用'
                ) : (
                  <span className="flex items-center gap-2">
                    <Loader2 size={16} className="animate-spin" />
                    {busyLabel}
                  </span>
                )}
              </Button>
            </>
          )}
        </div>
      </div>

      <Drawer open={engineOpen} onOpenChange={setEngineOpen}>
        <DrawerContent>
          <DrawerHeader className="text-left">
            <DrawerTitle>编程引擎</DrawerTitle>
          </DrawerHeader>
          <div className="space-y-2 px-4 pb-6">
            {(engines ?? []).map((item) => (
              <button
                key={item.type}
                type="button"
                data-testid={`onboarding-engine-${item.type}`}
                onClick={() => {
                  setEngine(item)
                  setEngineOpen(false)
                }}
                className={cn(
                  'flex w-full items-center gap-3 rounded-lg border px-3 py-2.5 text-left',
                  item.type === engine?.type ? 'border-primary/40 bg-accent' : 'border-border',
                )}
              >
                <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
                  <Bot size={16} />
                </span>
                <span className="min-w-0 flex-1">
                  <b className="block text-sm">{item.label}</b>
                  <small className="block text-xs text-muted-foreground">
                    {item.installed ? '已安装' : '未安装，开始时会先安装'}
                  </small>
                </span>
                {item.type === engine?.type ? (
                  <Check size={16} className="shrink-0 text-primary" />
                ) : null}
              </button>
            ))}
          </div>
        </DrawerContent>
      </Drawer>

      <Drawer open={modelOpen} onOpenChange={setModelOpen}>
        <DrawerContent>
          <DrawerHeader className="text-left">
            <DrawerTitle>选择模型</DrawerTitle>
          </DrawerHeader>
          <div className="px-0 pb-6">
            {builtinModels.map((item) => (
              <button
                key={item.value || 'default'}
                type="button"
                onClick={() => {
                  setBuiltinModel(item.value)
                  setModelOpen(false)
                }}
                className={cn(
                  'flex w-full items-center gap-3 px-4 py-3 text-left',
                  item.value === builtinModel && 'bg-accent/50',
                )}
              >
                <span className="min-w-0 flex-1">
                  <b className="block text-sm">{item.displayName}</b>
                  <small className="block text-xs text-muted-foreground">
                    {[item.displayName === item.value ? '' : item.value, item.description]
                      .filter(Boolean)
                      .join(' · ') || ' '}
                  </small>
                </span>
                {item.value === builtinModel ? (
                  <Check size={16} className="shrink-0 text-primary" />
                ) : null}
              </button>
            ))}
          </div>
        </DrawerContent>
      </Drawer>
    </div>
  )
}
