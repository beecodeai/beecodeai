/**
 * 桌面配置表单：模型来源、API Key、接口地址、模型 ID 与「开始使用」。只渲染，不取数。
 */
import { Loader2 } from 'lucide-react'
import { PageHeader } from '@/components/page-header'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { PasswordInput } from '@/components/ui/password-input'
import type { ModelApi } from '@/lib/schemas/provider-api'
import type { AgentModelOptions } from '@/lib/schemas/runtime-api'
import { cn } from '@/lib/utils'
import type { EngineRow } from './engine-rows'
import type { HostOnboardingTab } from './host-onboarding-draft'
import { DEEPSEEK_MODEL, PROTOCOL_LABEL } from './model-config'

interface EngineConfigFormProps {
  configRow: EngineRow
  configError: string
  configOptions: AgentModelOptions | null
  tab: HostOnboardingTab
  apiKey: string
  apiUrl: string
  modelId: string
  protocol: ModelApi
  canStart: boolean
  backButton: boolean
  onTab: (value: HostOnboardingTab) => void
  onApiKey: (value: string) => void
  onApiUrl: (value: string) => void
  onModelId: (value: string) => void
  onStart: () => void
  onBack: () => void
  beforeBack: () => Promise<boolean>
}

export function EngineConfigForm({
  configRow,
  configError,
  configOptions,
  tab,
  apiKey,
  apiUrl,
  modelId,
  protocol,
  canStart,
  backButton,
  onTab,
  onApiKey,
  onApiUrl,
  onModelId,
  onStart,
  onBack,
  beforeBack,
}: EngineConfigFormProps) {
  return (
    <>
      <PageHeader
        title={'配置 ' + configRow.label}
        backButton={backButton}
        beforeBack={beforeBack}
      />
      <div className="mx-auto flex w-full max-w-[480px] flex-1 flex-col px-4 pb-24 pt-6">
        {configError ? (
          <div className="flex flex-col items-center gap-2 py-16 text-center">
            <p className="text-sm text-foreground">读不到这个引擎的模型能力</p>
            <p className="text-xs text-muted-foreground">{configError}</p>
            <Button variant="outline" size="sm" onClick={onBack}>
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
                onChange={onApiKey}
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
                  onChange={(event) => onApiUrl(event.target.value)}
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
                  <p className="mt-1 text-xs text-muted-foreground">固定使用 {DEEPSEEK_MODEL}</p>
                </>
              ) : (
                <Input
                  className="h-11"
                  id="onboarding-model-id"
                  value={modelId}
                  onChange={(event) => onModelId(event.target.value)}
                  placeholder="填这个模型服务商的模型 ID"
                />
              )}
            </div>
            <Button
              variant="primary"
              size="lg"
              className="mt-2 w-full"
              disabled={!canStart}
              onClick={onStart}
            >
              开始使用
            </Button>
          </>
        )}
      </div>
    </>
  )
}
