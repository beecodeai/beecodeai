/**
 * 首跑配置表单：来源 / Key / 地址 / 模型 ID / 协议、主机草稿、打开配置与详情、「开始使用」。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { Computer } from '@/lib/schemas/computers-api'
import type { ModelApi } from '@/lib/schemas/provider-api'
import type { AgentModelOptions } from '@/lib/schemas/runtime-api'
import { errorText, isSdkError } from '@/lib/sdk'
import { getClient } from '@/services/agent-client'
import { type EngineRow, isLoggedIn, type SheetState, sheetSource } from './engine-rows'
import {
  beginHostOnboardingRun,
  type HostOnboardingTab,
  hostOnboardingDraft,
  isHostProtocol,
  resetHostOnboardingDraft,
  resetHostOnboardingRun,
  useHostOnboardingRun,
} from './host-onboarding-draft'
import {
  DEEPSEEK_ANTHROPIC_URL,
  DEEPSEEK_MODEL,
  DEEPSEEK_OPENAI_URL,
  defaultProtocol,
  pickSuccessfulModelApi,
  selfTestFailureReason,
  upsertProvider,
  urlsFor,
} from './model-config'
import { providerNameForUrls } from './provider-name'
import type { useOnboardingRun } from './use-onboarding-run'

interface UseModelFormInput {
  host: boolean
  computer: Computer | undefined
  setSheet: (sheet: SheetState | null) => void
  run: ReturnType<typeof useOnboardingRun>
}

export function useModelForm(input: UseModelFormInput) {
  const { host, computer, setSheet, run } = input
  const { phase, install, finish, fail, setFailure, setPhase, setFailureCode } = run
  const hostRunStatus = useHostOnboardingRun().status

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
  const [geminiUrl, setGeminiUrl] = useState(host ? hostOnboardingDraft.geminiUrl : '')
  const [modelId, setModelId] = useState(host ? hostOnboardingDraft.modelId : '')
  const [protocol, setProtocol] = useState<ModelApi>(
    host ? hostOnboardingDraft.protocol : 'anthropic.messages',
  )
  const configRowTypeRef = useRef<string | null>(null)

  useEffect(() => {
    if (!host) return
    hostOnboardingDraft.tab = tab
    hostOnboardingDraft.apiKey = apiKey
    hostOnboardingDraft.anthropicUrl = anthropicUrl
    hostOnboardingDraft.openaiUrl = openaiUrl
    hostOnboardingDraft.geminiUrl = geminiUrl
    hostOnboardingDraft.modelId = modelId
    hostOnboardingDraft.protocol = isHostProtocol(protocol) ? protocol : 'anthropic.messages'
    hostOnboardingDraft.rowType = configRow?.type ?? hostOnboardingDraft.rowType
  }, [host, tab, apiKey, anthropicUrl, openaiUrl, geminiUrl, modelId, protocol, configRow?.type])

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
        setGeminiUrl(draft.geminiUrl)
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
      setGeminiUrl('')
      setModelId(DEEPSEEK_MODEL)
      setProtocol('anthropic.messages')
    },
    [host, setSheet, setFailureCode, setPhase, setFailure],
  )

  const openRow = useCallback(
    (row: EngineRow) => {
      if (row.credential?.state === 'configured' || isLoggedIn(row)) {
        setSheet({
          row,
          detail: {
            modelId: row.credential?.modelId ?? '',
            source: sheetSource(row),
            modelApi:
              row.credential?.modelApi ??
              (row.type === 'antigravity' ? 'google.generative-ai' : 'openai.chat'),
            baseUrl: row.credential?.baseUrl ?? null,
          },
          fromConfig: false,
        })
        setPhase('detail')
        setFailure('')
        setFailureCode(null)
        return
      }
      if (row.type === 'codebuddy' || row.type === 'antigravity') {
        setSheet({
          row,
          detail: {
            modelId: '',
            source: row.label + ' 登录',
            modelApi: row.type === 'antigravity' ? 'google.generative-ai' : 'openai.chat',
            baseUrl: null,
          },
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
    [openConfig, setSheet, setFailureCode, setPhase, setFailure],
  )

  const startFromConfig = useCallback(async () => {
    const client = getClient()
    if (!client || !configRow || !configOptions || !computer) return
    setFailureCode(null)
    const deepseek = tab === 'deepseek'
    const nextModel = modelId.trim()
    if (!nextModel) throw new Error('请填写模型 ID')
    if (host && !deepseek && !anthropicUrl.trim() && !openaiUrl.trim() && !geminiUrl.trim()) {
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
            geminiUrl: null,
            isSupportResponsesApi: true,
          }
        : {
            anthropicUrl: anthropicUrl.trim() || null,
            openaiUrl: openaiUrl.trim() || null,
            geminiUrl: geminiUrl.trim() || null,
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
    const nextUrl = urls.anthropicUrl ?? urls.openaiUrl ?? urls.geminiUrl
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
        geminiUrl: urls.geminiUrl,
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
    geminiUrl,
    host,
    install,
    modelId,
    openaiUrl,
    protocol,
    tab,
    setFailureCode,
    setSheet,
    setPhase,
    setFailure,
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
              : protocol === 'google.generative-ai'
                ? geminiUrl.trim().length > 0
                : openaiUrl.trim().length > 0))
      : tab === 'deepseek' || apiUrl.trim().length > 0)

  const retryOptions = useCallback(() => {
    setConfigConnecting(true)
    setConfigRetry((value) => value + 1)
  }, [])

  return {
    configRow,
    setConfigRow,
    configOptions,
    configError,
    configConnecting,
    configRetry,
    tab,
    setTab,
    apiKey,
    setApiKey,
    apiUrl,
    setApiUrl,
    anthropicUrl,
    setAnthropicUrl,
    openaiUrl,
    setOpenaiUrl,
    geminiUrl,
    setGeminiUrl,
    modelId,
    setModelId,
    protocol,
    setProtocol,
    openConfig,
    openRow,
    onTab,
    canStartConfig,
    startFromConfig,
    retryOptions,
  }
}
