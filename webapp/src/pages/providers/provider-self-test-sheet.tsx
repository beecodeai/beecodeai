import { Check, ChevronRight, Copy, Laptop, Loader2, XCircle } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { NoComputersState } from '@/components/no-computers-state'
import {
  Button,
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
} from '@/components/ui'
import { useClipboard } from '@/hooks/use-clipboard'
import { formatModelApi } from '@/lib/model-api-labels'
import type { Computer } from '@/lib/schemas/computers-api'
import { errorText } from '@/lib/sdk'
import type { ProviderSelfTestParams, ProviderSelfTestResult } from '@/lib/sdk/modules/provider'
import { getClient } from '@/services/agent-client'
import { useComputerStore } from '@/services/computer-store'

interface ProviderSelfTestSheetProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** computerId 由弹层内的电脑选择决定，不由调用方传入。 */
  config: Omit<ProviderSelfTestParams, 'modelId' | 'computerId'>
  modelIds: string[]
}

function resultText(result: ProviderSelfTestResult): string {
  const lines = [
    '接口：' + formatModelApi(result.modelApi),
    '模型 ID：' + result.modelId,
    '结果：' + (result.status === 'success' ? '通过' : '失败'),
    '耗时：' + result.latencyMs + 'ms',
  ]
  if (result.reply) lines.push('模型回复：\n' + result.reply)
  if (result.error) {
    lines.push('错误类型：' + result.error.code, '错误信息：\n' + result.error.message)
    if (result.error.httpStatus !== undefined) lines.push('HTTP 状态码：' + result.error.httpStatus)
    if (result.error.rawResponse !== undefined)
      lines.push('原始响应：\n' + result.error.rawResponse)
  }
  return lines.join('\n')
}

/** 与 PR「选择执行电脑」同款的一行状态：未上报过 = 尚未完成安装。 */
function computerStatusText(computer: Computer, online: boolean): string {
  if (computer.lastSeenAt === null) return '尚未完成安装'
  return online ? '在线' : '离线'
}

export function ProviderSelfTestSheet({
  open,
  onOpenChange,
  config,
  modelIds,
}: ProviderSelfTestSheetProps) {
  const [selectedComputerId, setSelectedComputerId] = useState<number | null>(null)
  const [selectedModelId, setSelectedModelId] = useState('')
  const [testing, setTesting] = useState(false)
  const [results, setResults] = useState<ProviderSelfTestResult[]>([])
  const [error, setError] = useState('')
  const openedRef = useRef(false)
  const { copy, copied } = useClipboard()
  const { apiKey, providerId, anthropicUrl, openaiUrl, isSupportResponsesApi } = config

  const computers = useComputerStore((state) => state.computers)
  const computersLoaded = useComputerStore((state) => state.loaded)
  const computersLoading = useComputerStore((state) => state.loading)
  const computersError = useComputerStore((state) => state.error)
  const fetchComputers = useComputerStore((state) => state.fetchComputers)
  const healthByComputerId = useComputerStore((state) => state.healthByComputerId)

  const missingFor = useCallback(
    (modelId: string) => {
      if (!modelId) return '请先填写模型 ID'
      if (!apiKey?.trim() && providerId === undefined) return '请先填写 API Key'
      if (!anthropicUrl?.trim() && !openaiUrl?.trim()) return '请先填写 API 地址'
      return ''
    },
    [anthropicUrl, apiKey, openaiUrl, providerId],
  )

  const runTest = useCallback(
    async (modelId: string, computerId: number) => {
      const missing = missingFor(modelId)
      setSelectedModelId(modelId)
      if (missing) return setError(missing)
      const client = getClient()
      if (!client) return setError('未连接服务器')
      setTesting(true)
      setError('')
      setResults([])
      try {
        const response = await client.modelProvider.selfTest({
          computerId,
          ...(apiKey ? { apiKey } : {}),
          ...(providerId === undefined ? {} : { providerId }),
          anthropicUrl,
          openaiUrl,
          isSupportResponsesApi,
          modelId,
        })
        setResults(response.results)
      } catch (cause) {
        setError(errorText(cause))
      } finally {
        setTesting(false)
      }
    },
    [anthropicUrl, apiKey, isSupportResponsesApi, missingFor, openaiUrl, providerId],
  )

  useEffect(() => {
    if (!open) {
      openedRef.current = false
      return
    }
    if (openedRef.current) return
    openedRef.current = true
    setSelectedComputerId(null)
    setSelectedModelId('')
    setResults([])
    setError('')
    if (!computersLoaded && !computersLoading) void fetchComputers()
  }, [open, computersLoaded, computersLoading, fetchComputers])

  // 只有一台在线电脑时自动选中，不显示列表。
  useEffect(() => {
    if (!open || selectedComputerId !== null || !computersLoaded) return
    const online = computers.filter(
      (computer) =>
        computer.lastSeenAt !== null &&
        (healthByComputerId[computer.id]?.reachability ?? computer.reachability) === 'online',
    )
    if (online.length === 1) setSelectedComputerId(online[0]!.id)
  }, [open, selectedComputerId, computersLoaded, computers, healthByComputerId])

  const configMissing = missingFor(modelIds[0] ?? '')
  const computersReady = computersLoaded && !computersLoading
  const choosingComputer =
    !configMissing && computersReady && computers.length > 0 && selectedComputerId === null
  const choosingModel =
    !configMissing && selectedComputerId !== null && !selectedModelId && modelIds.length > 0
  const selectedComputer = computers.find((computer) => computer.id === selectedComputerId) ?? null
  const isOnline = (computer: Computer) =>
    computer.lastSeenAt !== null &&
    (healthByComputerId[computer.id]?.reachability ?? computer.reachability) === 'online'
  const onlineCount = computers.filter(isOnline).length
  const anyOnline = onlineCount > 0

  // 选好电脑后，只有一台模型时自动开始自检。
  useEffect(() => {
    if (!open || configMissing || selectedComputerId === null || selectedModelId || testing) return
    if (modelIds.length === 1) void runTest(modelIds[0]!, selectedComputerId)
  }, [open, configMissing, selectedComputerId, selectedModelId, testing, modelIds, runTest])

  const resetResults = () => {
    setSelectedModelId('')
    setResults([])
    setError('')
  }

  const copyText = [
    '模型自检\n模型 ID：' + selectedModelId,
    ...results.map(resultText),
    ...(error ? ['错误：\n' + error] : []),
  ].join('\n\n')

  const title = choosingComputer ? '选择自检电脑' : choosingModel ? '选择自检模型' : '模型自检'

  return (
    <Drawer open={open} onOpenChange={onOpenChange}>
      <DrawerContent className="max-h-[85vh]">
        <DrawerHeader className="text-left">
          <DrawerTitle>{title}</DrawerTitle>
          {choosingModel && (
            <DrawerDescription className="mt-2">使用当前尚未保存的配置进行自检</DrawerDescription>
          )}
        </DrawerHeader>
        <div className="min-h-0 flex-1 space-y-4 overflow-auto px-4 pb-2">
          {configMissing && !error && (
            <div className="rounded-lg bg-muted px-3 py-2.5 text-sm text-muted-foreground">
              {configMissing}
            </div>
          )}

          {!configMissing && !computersReady && computersError && (
            <div className="space-y-3 rounded-lg bg-destructive/10 px-3 py-2.5 text-sm text-destructive">
              <p className="break-words">{computersError}</p>
              <Button size="sm" variant="outline" onClick={() => void fetchComputers()}>
                重试
              </Button>
            </div>
          )}

          {!configMissing && !computersReady && !computersError && (
            <div className="flex items-center gap-2 rounded-lg bg-muted px-3 py-3 text-sm text-muted-foreground">
              <Loader2 size={16} className="animate-spin" />
              正在获取你的电脑…
            </div>
          )}

          {!configMissing && computersReady && computers.length === 0 && <NoComputersState />}

          {choosingComputer && (
            <>
              <div className="space-y-1.5">
                {computers.map((computer) => {
                  const available = isOnline(computer)
                  return (
                    <button
                      key={computer.id}
                      type="button"
                      disabled={!available || testing}
                      onClick={() => {
                        setSelectedComputerId(computer.id)
                        resetResults()
                      }}
                      className={
                        'flex min-h-14 w-full items-center gap-3 rounded-xl border px-3.5 text-left transition-colors ' +
                        (available
                          ? 'border-border bg-background enabled:active:bg-muted/50'
                          : 'border-transparent bg-muted/40 opacity-60')
                      }
                    >
                      <Laptop
                        className="size-4 shrink-0 text-muted-foreground"
                        aria-hidden="true"
                      />
                      <span className="min-w-0 flex-1">
                        <span className="block text-scroll text-[17px] font-semibold leading-6">
                          {computer.name}
                        </span>
                        <span className="mt-0.5 block text-xs leading-4 text-muted-foreground">
                          {computerStatusText(computer, available)}
                        </span>
                      </span>
                    </button>
                  )
                })}
              </div>
              {!anyOnline && (
                <p className="text-sm text-muted-foreground">你的电脑都不在线，去启动或添加</p>
              )}
            </>
          )}

          {!configMissing && selectedComputer && (
            <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <Laptop className="size-3.5 shrink-0" aria-hidden="true" />
              <span className="min-w-0 text-scroll">自检电脑 {selectedComputer.name}</span>
              {!testing && onlineCount > 1 && (
                <button
                  type="button"
                  className="shrink-0 text-primary"
                  onClick={() => {
                    setSelectedComputerId(null)
                    resetResults()
                  }}
                >
                  更换
                </button>
              )}
            </div>
          )}

          {choosingModel && (
            <div className="divide-y divide-border" role="listbox" aria-label="自检模型">
              {modelIds.map((modelId) => (
                <button
                  key={modelId}
                  type="button"
                  role="option"
                  aria-selected={false}
                  className="flex min-h-12 w-full items-center gap-3 py-3 text-left active:bg-muted/50"
                  onClick={() =>
                    selectedComputerId !== null && void runTest(modelId, selectedComputerId)
                  }
                >
                  <span className="min-w-0 flex-1 break-words text-base">{modelId}</span>
                  <ChevronRight size={18} className="shrink-0 text-muted-foreground" />
                </button>
              ))}
            </div>
          )}

          {!configMissing && selectedModelId && (
            <div className="flex items-center justify-between gap-3">
              <p className="min-w-0 break-words text-sm text-muted-foreground">{selectedModelId}</p>
              {modelIds.length > 1 && !testing && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="shrink-0 text-primary"
                  onClick={resetResults}
                >
                  更换模型
                </Button>
              )}
            </div>
          )}

          {testing && (
            <div className="flex items-center gap-2 rounded-lg bg-muted px-3 py-3 text-sm text-muted-foreground">
              <Loader2 size={16} className="animate-spin" />
              正在自检 {selectedModelId}…
            </div>
          )}

          {error && (
            <div className="select-text whitespace-pre-wrap rounded-lg bg-destructive/10 px-3 py-2.5 text-sm text-destructive">
              {error}
            </div>
          )}

          {results.map((result) => (
            <section key={result.modelApi} className="rounded-xl border border-border p-3">
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-2 font-medium">
                  {result.status === 'success' ? (
                    <Check size={17} className="text-success" />
                  ) : (
                    <XCircle size={17} className="text-destructive" />
                  )}
                  {formatModelApi(result.modelApi)}
                </div>
                <span className="text-xs text-muted-foreground">{result.latencyMs}ms</span>
              </div>
              <pre className="mt-3 select-text whitespace-pre-wrap break-words font-sans text-sm leading-6">
                {resultText(result)}
              </pre>
            </section>
          ))}
        </div>
        {selectedModelId && !testing && (results.length > 0 || error) && (
          <DrawerFooter className="flex-row">
            <Button variant="outline" onClick={() => void copy(copyText)}>
              <Copy size={16} className="mr-1.5" />
              {copied ? '已复制' : '复制全部'}
            </Button>
            <Button
              className="ml-auto"
              onClick={() =>
                selectedComputerId !== null && void runTest(selectedModelId, selectedComputerId)
              }
            >
              重新自检
            </Button>
          </DrawerFooter>
        )}
      </DrawerContent>
    </Drawer>
  )
}
