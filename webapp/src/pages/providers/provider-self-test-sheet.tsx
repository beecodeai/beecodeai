import { Check, ChevronRight, Copy, Loader2, XCircle } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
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
import { errorText } from '@/lib/sdk'
import type { ProviderSelfTestParams, ProviderSelfTestResult } from '@/lib/sdk/modules/provider'
import { getClient } from '@/services/agent-client'

interface ProviderSelfTestSheetProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  config: Omit<ProviderSelfTestParams, 'modelId'>
  modelIds: string[]
}

function resultText(result: ProviderSelfTestResult): string {
  const lines = [
    `接口：${formatModelApi(result.modelApi)}`,
    `模型 ID：${result.modelId}`,
    `结果：${result.status === 'success' ? '通过' : '失败'}`,
    `耗时：${result.latencyMs}ms`,
  ]
  if (result.reply) lines.push(`模型回复：\n${result.reply}`)
  if (result.error) {
    lines.push(`错误类型：${result.error.code}`, `错误信息：\n${result.error.message}`)
    if (result.error.httpStatus !== undefined) lines.push(`HTTP 状态码：${result.error.httpStatus}`)
    if (result.error.rawResponse !== undefined)
      lines.push(`原始响应：\n${result.error.rawResponse}`)
    if (result.error.stack) lines.push(`错误堆栈：\n${result.error.stack}`)
  }
  return lines.join('\n')
}

export function ProviderSelfTestSheet({
  open,
  onOpenChange,
  config,
  modelIds,
}: ProviderSelfTestSheetProps) {
  const [selectedModelId, setSelectedModelId] = useState(modelIds[0] ?? '')
  const [testing, setTesting] = useState(false)
  const [results, setResults] = useState<ProviderSelfTestResult[]>([])
  const [error, setError] = useState('')
  const openedRef = useRef(false)
  const { copy, copied } = useClipboard()
  const { apiKey, providerId, anthropicUrl, openaiUrl, isSupportResponsesApi } = config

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
    async (modelId: string) => {
      const missing = missingFor(modelId)
      setSelectedModelId(modelId)
      if (missing) return setError(missing)
      const client = getClient()
      if (!client) return setError('未连接 Server')
      setTesting(true)
      setError('')
      setResults([])
      try {
        const response = await client.modelProvider.selfTest({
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
    setSelectedModelId('')
    setResults([])
    setError('')
    if (modelIds.length === 1) void runTest(modelIds[0]!)
  }, [open, modelIds, runTest])

  const formMissing = missingFor(modelIds[0] ?? '')
  const choosing = !selectedModelId && !formMissing

  const copyText = [
    `模型自检\n模型 ID：${selectedModelId}`,
    ...results.map(resultText),
    ...(error ? [`错误：\n${error}`] : []),
  ].join('\n\n')

  return (
    <Drawer open={open} onOpenChange={onOpenChange}>
      <DrawerContent className="max-h-[85vh]">
        <DrawerHeader className="text-left">
          <DrawerTitle>{choosing ? '选择自检模型' : '模型自检'}</DrawerTitle>
          {choosing && (
            <DrawerDescription className="mt-2">使用当前尚未保存的配置进行自检</DrawerDescription>
          )}
        </DrawerHeader>
        <div className="min-h-0 flex-1 space-y-4 overflow-auto px-4 pb-2">
          {choosing && (
            <div className="divide-y divide-border" role="listbox" aria-label="自检模型">
              {modelIds.map((modelId) => (
                <button
                  key={modelId}
                  type="button"
                  role="option"
                  aria-selected={false}
                  className="flex min-h-12 w-full items-center gap-3 py-3 text-left active:bg-muted/50"
                  onClick={() => void runTest(modelId)}
                >
                  <span className="min-w-0 flex-1 break-words text-base">{modelId}</span>
                  <ChevronRight size={18} className="shrink-0 text-muted-foreground" />
                </button>
              ))}
            </div>
          )}

          {formMissing && !error && (
            <div className="rounded-lg bg-muted px-3 py-2.5 text-sm text-muted-foreground">
              {formMissing}
            </div>
          )}

          {selectedModelId && (
            <div className="flex items-center justify-between gap-3">
              <p className="min-w-0 break-words text-sm text-muted-foreground">{selectedModelId}</p>
              {modelIds.length > 1 && !testing && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="shrink-0 text-primary"
                  onClick={() => {
                    setSelectedModelId('')
                    setResults([])
                    setError('')
                  }}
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
            <Button className="ml-auto" onClick={() => void runTest(selectedModelId)}>
              重新自检
            </Button>
          </DrawerFooter>
        )}
      </DrawerContent>
    </Drawer>
  )
}
