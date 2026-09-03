import { Check, Copy, Loader2, XCircle } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import {
  Button,
  Drawer,
  DrawerContent,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
} from '@/components/ui'
import { useClipboard } from '@/hooks/use-clipboard'
import { formatModelApi } from '@/lib/model-api-labels'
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
  const { copy, copied } = useClipboard()

  useEffect(() => {
    if (!modelIds.includes(selectedModelId)) setSelectedModelId(modelIds[0] ?? '')
  }, [modelIds, selectedModelId])

  const missing = useMemo(() => {
    if (!selectedModelId) return '请先填写模型 ID'
    if (!config.apiKey.trim()) return '请先填写 API Key'
    if (!config.anthropicUrl?.trim() && !config.openaiUrl?.trim()) return '请先填写 API 地址'
    return ''
  }, [config.anthropicUrl, config.apiKey, config.openaiUrl, selectedModelId])

  async function runTest() {
    if (missing) return setError(missing)
    const client = getClient()
    if (!client) return setError('未连接 Server')
    setTesting(true)
    setError('')
    setResults([])
    try {
      const response = await client.modelProvider.selfTest({ ...config, modelId: selectedModelId })
      setResults(response.results)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '自检失败')
    } finally {
      setTesting(false)
    }
  }

  const copyText = [
    `模型自检\n模型 ID：${selectedModelId}`,
    ...results.map(resultText),
    ...(error ? [`错误：\n${error}`] : []),
  ].join('\n\n')

  return (
    <Drawer open={open} onOpenChange={onOpenChange}>
      <DrawerContent className="max-h-[85vh]">
        <DrawerHeader className="text-left">
          <DrawerTitle>模型自检</DrawerTitle>
        </DrawerHeader>
        <div className="min-h-0 flex-1 space-y-4 overflow-auto px-4 pb-2">
          <label className="block">
            <span className="mb-2 block text-xs text-muted-foreground">选择自检模型</span>
            <select
              aria-label="自检模型 ID"
              value={selectedModelId}
              onChange={(event) => {
                setSelectedModelId(event.target.value)
                setResults([])
                setError('')
              }}
              className="h-10 w-full rounded-[var(--radius)] border border-input bg-background px-3 text-base"
            >
              {modelIds.length === 0 && <option value="">暂无模型 ID</option>}
              {modelIds.map((modelId) => (
                <option key={modelId} value={modelId}>
                  {modelId}
                </option>
              ))}
            </select>
          </label>

          {missing && !error && (
            <div className="rounded-lg bg-muted px-3 py-2.5 text-sm text-muted-foreground">
              {missing}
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
        <DrawerFooter className="flex-row">
          {(results.length > 0 || error) && (
            <Button variant="outline" onClick={() => void copy(copyText)}>
              <Copy size={16} className="mr-1.5" />
              {copied ? '已复制' : '复制全部'}
            </Button>
          )}
          <Button
            className="ml-auto"
            onClick={() => void runTest()}
            disabled={testing || !!missing}
          >
            {testing && <Loader2 size={16} className="mr-1.5 animate-spin" />}
            {results.length > 0 ? '重新自检' : '开始自检'}
          </Button>
        </DrawerFooter>
      </DrawerContent>
    </Drawer>
  )
}
