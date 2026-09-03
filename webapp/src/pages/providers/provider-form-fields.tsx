import { Checkbox, Input, Textarea } from '@/components/ui'
import { PasswordInput } from '@/components/ui/password-input'

export interface ProviderFormValues {
  name: string
  apiKey: string
  anthropicUrl: string
  openaiUrl: string
  isSupportResponsesApi: boolean
  modelsText: string
  order: string
}

interface ProviderFormFieldsProps {
  values: ProviderFormValues
  onChange: <K extends keyof ProviderFormValues>(key: K, value: ProviderFormValues[K]) => void
  nameError?: string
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

export function ProviderFormFields({ values, onChange, nameError }: ProviderFormFieldsProps) {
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
        <label htmlFor="provider-order" className="w-24 shrink-0">
          <span className="mb-2 block text-xs text-muted-foreground">排序</span>
          <Input
            id="provider-order"
            type="number"
            step="1"
            value={values.order}
            onChange={(event) => onChange('order', event.target.value)}
            aria-label="排序"
          />
        </label>
      </div>
      <PasswordInput
        id="provider-api-key"
        label="API Key"
        value={values.apiKey}
        onChange={(value) => onChange('apiKey', value)}
        className="px-4 py-3"
        required
      />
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
        <label htmlFor="provider-openai-url">
          <span className="mb-2 block text-xs text-muted-foreground">OpenAI API 地址</span>
          <Input
            id="provider-openai-url"
            value={values.openaiUrl}
            onChange={(event) => onChange('openaiUrl', event.target.value)}
            autoCapitalize="none"
            placeholder="https://..."
          />
        </label>
        <label htmlFor="provider-responses-api" className="mt-3 flex items-center gap-3 text-sm">
          <Checkbox
            id="provider-responses-api"
            checked={values.isSupportResponsesApi}
            onCheckedChange={(checked) => onChange('isSupportResponsesApi', checked === true)}
            disabled={!values.openaiUrl.trim()}
          />
          支持 OpenAI Responses API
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
