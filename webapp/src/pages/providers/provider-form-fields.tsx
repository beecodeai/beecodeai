import { Minus, Plus } from 'lucide-react'
import { Checkbox, Input, Switch, Textarea } from '@/components/ui'
import { PasswordInput } from '@/components/ui/password-input'

export interface ProviderFormValues {
  name: string
  apiKey: string
  anthropicUrl: string
  openaiUrl: string
  isSupportResponsesApi: boolean
  localGatewayEnabled: boolean
  modelsText: string
  order: string
}

/** 已有密钥的掩码态控制；无既有密钥（创建/未配置）时不传。 */
export interface ProviderSecretControls {
  hasApiKey: boolean
  revealed: boolean
  revealing: boolean
  onReveal: () => void
  onReplace: () => void
}

interface ProviderFormFieldsProps {
  values: ProviderFormValues
  onChange: <K extends keyof ProviderFormValues>(key: K, value: ProviderFormValues[K]) => void
  nameError?: string
  secret?: ProviderSecretControls
}

export function parseProviderModels(value: string): Array<{ id: string }> {
  return [
    ...new Set(
      value
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean),
    ),
  ].map((id) => ({ id }))
}

export function ProviderFormFields({
  values,
  onChange,
  nameError,
  secret,
}: ProviderFormFieldsProps) {
  function stepOrder(delta: number) {
    const current = values.order.trim() === '' ? 0 : Number(values.order)
    onChange('order', String((Number.isFinite(current) ? current : 0) + delta))
  }

  return (
    <div className="mt-2 divide-y divide-border">
      <div className="flex gap-3 px-4 py-3">
        <label htmlFor="provider-name" className="min-w-0 flex-1">
          <span className="mb-2 block text-xs text-muted-foreground">
            名称<span className="ml-0.5 text-destructive">*</span>
          </span>
          <Input
            id="provider-name"
            value={values.name}
            onChange={(event) => onChange('name', event.target.value)}
            error={nameError}
          />
        </label>
        <div className="w-32 shrink-0">
          <label htmlFor="provider-order" className="mb-2 block text-xs text-muted-foreground">
            排序
          </label>
          <span className="flex h-11 overflow-hidden rounded-[var(--radius)] border border-input bg-background focus-within:ring-2 focus-within:ring-ring">
            <button
              type="button"
              aria-label="排序减一"
              className="flex w-10 shrink-0 items-center justify-center border-r border-input text-muted-foreground active:bg-muted"
              onClick={() => stepOrder(-1)}
            >
              <Minus size={16} />
            </button>
            <input
              id="provider-order"
              type="number"
              step="1"
              value={values.order}
              onChange={(event) => onChange('order', event.target.value)}
              aria-label="排序"
              className="min-w-0 flex-1 bg-transparent px-1 text-center text-base outline-none [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
            />
            <button
              type="button"
              aria-label="排序加一"
              className="flex w-10 shrink-0 items-center justify-center border-l border-input text-muted-foreground active:bg-muted"
              onClick={() => stepOrder(1)}
            >
              <Plus size={16} />
            </button>
          </span>
        </div>
      </div>
      {secret?.hasApiKey && !secret.revealed ? (
        <div className="px-4 py-3">
          <span className="mb-2 block text-xs text-muted-foreground">
            API Key<span className="ml-0.5 text-destructive">*</span>
          </span>
          <div className="flex items-center justify-between gap-2 rounded-lg border border-input bg-background px-3 py-2.5">
            <span className="font-mono text-sm text-muted-foreground">••••••••</span>
            <span className="flex shrink-0 items-center gap-3">
              <button
                type="button"
                className="text-[13px] font-medium text-primary disabled:opacity-50"
                disabled={secret.revealing}
                onClick={secret.onReveal}
              >
                {secret.revealing ? '查看中…' : '查看'}
              </button>
              <button
                type="button"
                className="text-[13px] font-medium text-primary"
                onClick={secret.onReplace}
              >
                更换密钥
              </button>
            </span>
          </div>
        </div>
      ) : (
        <PasswordInput
          id="provider-api-key"
          label="API Key"
          value={values.apiKey}
          onChange={(value) => onChange('apiKey', value)}
          className="px-4 py-3"
          required
        />
      )}
      <label htmlFor="provider-openai-url" className="block px-4 py-3">
        <span className="mb-2 block text-xs text-muted-foreground">OpenAI API 地址</span>
        <Input
          id="provider-openai-url"
          value={values.openaiUrl}
          onChange={(event) => onChange('openaiUrl', event.target.value)}
          autoCapitalize="none"
          placeholder="https://..."
        />
      </label>
      <label htmlFor="provider-anthropic-url" className="block px-4 py-3">
        <span className="mb-2 block text-xs text-muted-foreground">Anthropic API 地址</span>
        <Input
          id="provider-anthropic-url"
          value={values.anthropicUrl}
          onChange={(event) => onChange('anthropicUrl', event.target.value)}
          autoCapitalize="none"
          placeholder="https://..."
        />
      </label>
      <div className="px-4 py-3">
        <label htmlFor="provider-responses-api" className="flex items-center gap-3 text-sm">
          <Checkbox
            id="provider-responses-api"
            checked={values.isSupportResponsesApi}
            onCheckedChange={(checked) => onChange('isSupportResponsesApi', checked === true)}
            disabled={!values.openaiUrl.trim()}
          />
          支持 OpenAI Responses API
        </label>
      </div>
      <div className="px-4 py-3">
        <label
          htmlFor="provider-local-gateway"
          className="flex items-start justify-between gap-3 text-sm"
        >
          <span className="min-w-0">
            使用本机模型网关
            <span className="mt-1 block text-xs leading-5 text-muted-foreground">
              开启后该 Provider
              的模型请求先经本机网关转发（当前用于性能/流量观测，后续能力复用同一网关）。默认关闭。
            </span>
          </span>
          <Switch
            id="provider-local-gateway"
            checked={values.localGatewayEnabled}
            onCheckedChange={(checked) => onChange('localGatewayEnabled', checked === true)}
          />
        </label>
      </div>
      <label htmlFor="provider-model-ids" className="block px-4 py-3">
        <span className="mb-2 block text-xs text-muted-foreground">
          模型 ID<span className="ml-0.5 text-destructive">*</span>
        </span>
        <Textarea
          id="provider-model-ids"
          value={values.modelsText}
          onChange={(event) => onChange('modelsText', event.target.value)}
          placeholder={'每行一个模型，例如：\nclaude-sonnet-4-5\ngpt-5.2[1m]'}
          autoCapitalize="none"
          className="min-h-40"
        />
        <p className="mt-1 text-xs text-muted-foreground">
          每行填写一个具体模型 ID；上下文窗口可写在模型 ID 后，如 [1m]。
        </p>
      </label>
    </div>
  )
}
