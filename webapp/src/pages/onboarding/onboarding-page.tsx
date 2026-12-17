/**
 * 首跑 onboarding：一张引擎列表 → 选中后真实检测 → 建模型配置/助手/任务。
 *
 * 只消费现有接口；协议由 daemon 的 agent/modelOptions.defaultModelApi 提供。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { AntigravityLoginModal } from '@/components/antigravity-login-modal'
import { CodeBuddyLoginModal } from '@/components/codebuddy-login-modal'
import type { Computer } from '@/lib/schemas/computers-api'
import { errorText } from '@/lib/sdk'
import { cn } from '@/lib/utils'
import { getClient } from '@/services/agent-client'
import { useAgentStore } from '@/services/agent-store'
import { useComputerStore } from '@/services/computer-store'
import { hasLocalRuntime } from '@/services/local-runtime'
import { useRepoStore } from '@/services/repo-store'
import { EngineConfigForm } from './engine-config-form'
import { EngineDetailSheet } from './engine-detail-sheet'
import { EnginePicker } from './engine-picker'
import { type SheetState, sortEngineRows, toEngineRow } from './engine-rows'
import { HostConfigPage, HostStartingPage } from './host-config-page'
import {
  isHostProtocol,
  resetHostOnboardingRun,
  useHostOnboardingRun,
} from './host-onboarding-draft'
import { OFFLINE_GRACE_MS, useEngineRows } from './use-engine-rows'
import { useModelForm } from './use-model-form'
import { useOnboardingRun } from './use-onboarding-run'

const TEMP_REPO_NAME = '临时目录'
const ADMIN_COMPUTER_NAME = '管理员电脑'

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
  const [sheet, setSheet] = useState<SheetState | null>(null)
  const [loginOpen, setLoginOpen] = useState(false)
  const [antigravityLoginOpen, setAntigravityLoginOpen] = useState(false)
  const codeBuddyLoginSucceededRef = useRef(false)
  const antigravityLoginSucceededRef = useRef(false)
  const hostRun = useHostOnboardingRun()
  const hostRunStatus = hostRun.status

  const computer = useMemo(() => pickComputer(computers), [computers])
  const eng = useEngineRows({
    computer,
    computersLoaded,
    offlineGraceMs: host ? OFFLINE_GRACE_MS : 0,
  })
  const {
    engines,
    enginesError,
    enginesLoading,
    enginesOffline,
    setEngines,
    loadEngines,
    hostOpenedRef,
  } = eng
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

  const run = useOnboardingRun({
    host,
    computer,
    repo,
    navigate,
    setEngines,
    hostRowType: hostRow?.type,
    fetchAgents,
  })
  const { phase, failure, failureCode, setPhase, setFailure, fail, install, runRow } = run
  const form = useModelForm({ host, computer, setSheet, run })
  const { configRow, configOptions, configError, canStartConfig, startFromConfig } = form

  useEffect(() => {
    if (!computersLoaded) void fetchComputers()
  }, [computersLoaded, fetchComputers])
  useEffect(() => {
    if (!reposLoaded) void fetchRepos()
  }, [reposLoaded, fetchRepos])

  // 手机主机版只有 Pi：未配置→首跑配置页；已配置/已登录→直接创建智能体，不显示详情页。
  useEffect(() => {
    if (!host || !hostRow?.installed) return
    if (hostRunStatus !== 'idle' || hostRun.agentId !== null) return
    if (configRow?.type === hostRow.type) return
    const signature = hostRow.credential?.state ?? 'none'
    if (hostOpenedRef.current === signature) return
    hostOpenedRef.current = signature
    if (hostRow.credential?.state === 'configured' || hostRow.credential?.state === 'logged-in') {
      void runRow(hostRow, configOptions)
      return
    }
    form.openConfig(hostRow)
  }, [
    host,
    hostRow,
    runRow,
    form.openConfig,
    configRow?.type,
    configOptions,
    hostRunStatus,
    hostRun.agentId,
    hostOpenedRef.current,
    hostOpenedRef,
  ])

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

  const busy =
    phase === 'installing' || phase === 'checking' || phase === 'creating' || phase === 'success'

  const verifyRuntimeLogin = useCallback(
    async (runtimeType: string): Promise<boolean> => {
      const client = getClient()
      if (!client || !computer) return false
      const info = await client.computer.runtimeInfo({ id: computer.id, view: 'engines' })
      const rows = sortEngineRows(
        info.items.filter((item) => item.included !== false).map((item) => toEngineRow(item)),
      )
      setEngines(rows)
      return rows.find((row) => row.type === runtimeType)?.login?.state === 'logged-in'
    },
    [computer, setEngines],
  )

  const verifyCodeBuddyLogin = useCallback(
    () => verifyRuntimeLogin('codebuddy'),
    [verifyRuntimeLogin],
  )
  const onRuntimeLoginSucceeded = useCallback(
    (runtimeType: string) => {
      void (async () => {
        const client = getClient()
        if (!client || !computer) return
        const info = await client.computer.runtimeInfo({ id: computer.id, view: 'engines' })
        const rows = sortEngineRows(
          info.items.filter((item) => item.included !== false).map((item) => toEngineRow(item)),
        )
        setEngines(rows)
        const row = rows.find((item) => item.type === runtimeType)
        if (row) form.openRow(row)
      })()
    },
    [computer, setEngines, form.openRow],
  )

  const onCodeBuddyLoginSucceeded = useCallback(
    () => onRuntimeLoginSucceeded('codebuddy'),
    [onRuntimeLoginSucceeded],
  )
  const onAntigravityLoginSucceeded = useCallback(
    () => onRuntimeLoginSucceeded('antigravity'),
    [onRuntimeLoginSucceeded],
  )

  const onSheetPrimary = useCallback(() => {
    if (!sheet) return
    if (sheet.loginMode) {
      const row = sheet.row
      const client = getClient()
      if (!client) return
      const openLogin = () => {
        if (row.type === 'antigravity') {
          antigravityLoginSucceededRef.current = false
          setAntigravityLoginOpen(true)
        } else {
          codeBuddyLoginSucceededRef.current = false
          setLoginOpen(true)
        }
      }
      if (!row.installed) {
        setFailure('')
        void (async () => {
          try {
            await install(client, row)
            setSheet(null)
            setPhase('idle')
            openLogin()
          } catch (error) {
            setFailure(errorText(error))
            setPhase('error')
          }
        })()
        return
      }
      setSheet(null)
      setPhase('idle')
      openLogin()
      return
    }
    if (phase === 'error' && sheet.row.type === 'codebuddy' && failureCode === 'LoginExpired') {
      setSheet(null)
      setPhase('idle')
      setLoginOpen(true)
      return
    }
    if (sheet.fromConfig) void startFromConfig()
    else void runRow(sheet.row, configOptions)
  }, [
    sheet,
    install,
    setFailure,
    setPhase,
    phase,
    failureCode,
    startFromConfig,
    configOptions,
    runRow,
  ])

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
    const hostPhase = hostRunStatus === 'creating' && phase === 'idle' ? 'creating' : phase
    const retryHost = () => {
      if (configRow) {
        void startFromConfig().catch(fail)
        return
      }
      if (hostUnavailable) {
        if (computer) void loadEngines(computer, { grace: false })
        return
      }
      if (hostRow) {
        void runRow(hostRow, configOptions)
        return
      }
      if (computer) void loadEngines(computer, { grace: false })
      else void fetchComputers()
    }
    return (
      <div
        data-testid="onboarding-page"
        className={cn('flex min-h-0 flex-1 flex-col overflow-y-auto bg-background', className)}
      >
        {configRow ? (
          <HostConfigPage
            tab={form.tab}
            protocol={isHostProtocol(form.protocol) ? form.protocol : 'anthropic.messages'}
            apiKey={form.apiKey}
            anthropicUrl={form.anthropicUrl}
            openaiUrl={form.openaiUrl}
            geminiUrl={form.geminiUrl}
            modelId={form.modelId}
            phase={hostPhase}
            failure={failure || configError}
            connecting={form.configConnecting}
            canStart={canStartConfig}
            onRetry={form.retryOptions}
            onTab={(value) => form.onTab(value)}
            onProtocol={(value) => form.setProtocol(value)}
            onApiKey={form.setApiKey}
            onAnthropicUrl={form.setAnthropicUrl}
            onOpenaiUrl={form.setOpenaiUrl}
            onGeminiUrl={form.setGeminiUrl}
            onModelId={form.setModelId}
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
            loading={enginesLoading}
            offline={enginesOffline}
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
        <EngineConfigForm
          configRow={configRow}
          configError={configError}
          configOptions={configOptions}
          tab={form.tab}
          apiKey={form.apiKey}
          apiUrl={form.apiUrl}
          modelId={form.modelId}
          protocol={form.protocol}
          canStart={canStartConfig}
          backButton={!host || hostHasCredential}
          onTab={form.onTab}
          onApiKey={form.setApiKey}
          onApiUrl={form.setApiUrl}
          onModelId={form.setModelId}
          onStart={() => void startFromConfig()}
          onBack={() => form.setConfigRow(null)}
          beforeBack={async () => {
            form.setConfigRow(null)
            setPhase('idle')
            return false
          }}
        />
      ) : (
        <EnginePicker
          pageReady={pageReady}
          computersFailed={computersFailed}
          computersError={computersError}
          noComputer={noComputer}
          offline={offline}
          readError={readError}
          host={host}
          hostUnavailable={hostUnavailable}
          hostRow={hostRow}
          noEngines={noEngines}
          visibleEngines={visibleEngines}
          onOpenRow={form.openRow}
          onRetryComputers={() => void fetchComputers().catch(() => undefined)}
          onRetryEngines={() => computer && void loadEngines(computer)}
          onGoComputers={() => navigate('/computers')}
        />
      )}

      <EngineDetailSheet
        sheet={sheet}
        busy={busy}
        phase={phase}
        failure={failure}
        failureCode={failureCode}
        onDismiss={() => {
          setSheet(null)
          setPhase('idle')
        }}
        onPrimary={onSheetPrimary}
        onConfigure={() => sheet && form.openConfig(sheet.row)}
      />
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
              if (row) form.openRow(row)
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
      {computer && (
        <AntigravityLoginModal
          open={antigravityLoginOpen}
          onOpenChange={(next) => {
            setAntigravityLoginOpen(next)
            if (next) {
              antigravityLoginSucceededRef.current = false
              return
            }
            // 取消/失败关闭：回到 Antigravity 详情，不留在引擎列表。
            if (!antigravityLoginSucceededRef.current) {
              const row = engines?.find((item) => item.type === 'antigravity')
              if (row) form.openRow(row)
            }
          }}
          computerId={computer.id}
          onSucceeded={() => {
            antigravityLoginSucceededRef.current = true
            onAntigravityLoginSucceeded()
          }}
        />
      )}
    </div>
  )
}
