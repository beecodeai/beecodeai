import { Loader2 } from 'lucide-react'
import type { ReactNode } from 'react'
import { BrandMark } from '@/components/brand-mark'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { PasswordInput } from '@/components/ui/password-input'
import { cn } from '@/lib/utils'
import type { HostOnboardingTab, HostProtocol } from './host-onboarding-draft'
import { GEMINI_API_URL } from './model-config'

export type HostPhase =
  | 'idle'
  | 'detail'
  | 'installing'
  | 'checking'
  | 'creating'
  | 'success'
  | 'error'

const BUSY_PHASES: HostPhase[] = ['installing', 'checking', 'creating', 'success']

function busyLabel(phase: HostPhase): string {
  if (phase === 'installing') return '正在准备…'
  if (phase === 'checking') return '正在检测模型…'
  if (phase === 'creating') return '正在创建智能体…'
  return '请稍候…'
}

function HostShell({ children }: { children: ReactNode }) {
  return (
    <div
      data-testid="host-onboarding"
      className="flex min-h-0 flex-1 flex-col overflow-y-auto bg-background"
    >
      <div className="mx-auto flex w-full max-w-[480px] flex-1 flex-col px-6 pb-10 pt-8">
        <BrandMark className="mx-auto size-12 text-brand" aria-hidden />
        <h1 className="mt-3 text-center text-2xl font-bold text-foreground">开始使用艺爪编程</h1>
        <p className="mt-1.5 text-center text-sm text-muted-foreground">
          配置模型服务，创建你的第一位智能体
        </p>
        {children}
      </div>
    </div>
  )
}

const sourceTabs: { value: HostOnboardingTab; label: string }[] = [
  { value: 'deepseek', label: 'DeepSeek' },
  { value: 'other', label: '其他' },
]

const protocolTabs: { value: HostProtocol; label: string }[] = [
  { value: 'anthropic.messages', label: 'Anthropic' },
  { value: 'openai.chat', label: 'OpenAI' },
  { value: 'google.generative-ai', label: 'Google Gemini' },
]

interface HostConfigPageProps {
  tab: HostOnboardingTab
  protocol: HostProtocol
  apiKey: string
  anthropicUrl: string
  openaiUrl: string
  geminiUrl: string
  modelId: string
  phase: HostPhase
  failure: string
  /** 接入器短暂不可达：显示可恢复的「接入中」而不是把失败永久写进表单。 */
  connecting: boolean
  canStart: boolean
  onRetry: () => void
  onTab: (value: HostOnboardingTab) => void
  onProtocol: (value: HostProtocol) => void
  onApiKey: (value: string) => void
  onAnthropicUrl: (value: string) => void
  onOpenaiUrl: (value: string) => void
  onGeminiUrl: (value: string) => void
  onModelId: (value: string) => void
  onStart: () => void
}

export function HostConfigPage({
  tab,
  protocol,
  apiKey,
  anthropicUrl,
  openaiUrl,
  geminiUrl,
  modelId,
  phase,
  failure,
  connecting,
  canStart,
  onRetry,
  onTab,
  onProtocol,
  onApiKey,
  onAnthropicUrl,
  onOpenaiUrl,
  onGeminiUrl,
  onModelId,
  onStart,
}: HostConfigPageProps) {
  const busy = BUSY_PHASES.includes(phase)
  const deepseek = tab === 'deepseek'
  const address =
    protocol === 'anthropic.messages'
      ? anthropicUrl
      : protocol === 'google.generative-ai'
        ? geminiUrl
        : openaiUrl
  const addressLabel =
    protocol === 'anthropic.messages'
      ? 'Anthropic API 地址'
      : protocol === 'google.generative-ai'
        ? 'Gemini API 地址'
        : 'OpenAI API 地址'
  const addressPlaceholder =
    protocol === 'anthropic.messages'
      ? 'https://api.anthropic.com'
      : protocol === 'google.generative-ai'
        ? GEMINI_API_URL
        : 'https://api.openai.com/v1'
  const actionLabel = busy ? busyLabel(phase) : phase === 'error' ? '重试' : '开始使用'

  return (
    <HostShell>
      <div className="mt-6">
        <p className="mb-2 text-xs text-muted-foreground">模型来源</p>
        <div className="flex rounded-[var(--radius)] bg-muted p-0.5">
          {sourceTabs.map((item) => (
            <button
              key={item.value}
              type="button"
              aria-pressed={tab === item.value}
              disabled={busy}
              onClick={() => onTab(item.value)}
              className={cn(
                'flex-1 rounded-md py-2 text-sm transition-colors disabled:opacity-60',
                tab === item.value
                  ? 'bg-background font-medium text-foreground shadow-sm'
                  : 'text-muted-foreground',
              )}
            >
              {item.label}
            </button>
          ))}
        </div>

        <div className="mt-5">
          <PasswordInput
            id="host-onboarding-api-key"
            label="API Key"
            value={apiKey}
            onChange={onApiKey}
            placeholder="填写模型服务商的 API Key"
            autoComplete="new-password"
            disabled={busy}
          />
        </div>

        {!deepseek && (
          <>
            <div className="mt-5">
              <p className="mb-2 text-xs text-muted-foreground">接口协议</p>
              <div className="flex w-full max-w-[285px] rounded-[var(--radius)] bg-muted p-0.5">
                {protocolTabs.map((item) => (
                  <button
                    key={item.value}
                    type="button"
                    aria-pressed={protocol === item.value}
                    disabled={busy}
                    onClick={() => onProtocol(item.value)}
                    className={cn(
                      'flex-1 rounded-md py-1.5 text-xs transition-colors disabled:opacity-60',
                      protocol === item.value
                        ? 'bg-background font-medium text-foreground shadow-sm'
                        : 'text-muted-foreground',
                    )}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            </div>
            <div className="mt-4">
              <label
                className="mb-2 block text-xs text-muted-foreground"
                htmlFor="host-onboarding-api-url"
              >
                {addressLabel}
              </label>
              <Input
                className="h-11"
                id="host-onboarding-api-url"
                value={address}
                onChange={(event) =>
                  protocol === 'anthropic.messages'
                    ? onAnthropicUrl(event.target.value)
                    : protocol === 'google.generative-ai'
                      ? onGeminiUrl(event.target.value)
                      : onOpenaiUrl(event.target.value)
                }
                placeholder={addressPlaceholder}
                disabled={busy}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
              />
            </div>
          </>
        )}

        <div className="mt-5">
          <label
            className="mb-2 block text-xs text-muted-foreground"
            htmlFor="host-onboarding-model-id"
          >
            模型 ID
          </label>
          <Input
            className="h-11"
            id="host-onboarding-model-id"
            value={modelId}
            onChange={(event) => onModelId(event.target.value)}
            placeholder="填这个模型服务商的模型 ID"
            disabled={busy}
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
          />
        </div>

        {failure ? (
          <p className="mt-4 text-sm text-destructive" role="alert">
            {failure}
          </p>
        ) : connecting ? (
          <div className="mt-4 flex items-center justify-between rounded-[var(--radius)] bg-muted px-3 py-2.5">
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="size-4 animate-spin" />
              <span>本机服务接入中…</span>
            </div>
            <Button variant="outline" size="sm" onClick={onRetry}>
              重试
            </Button>
          </div>
        ) : null}

        <Button
          variant="primary"
          size="lg"
          className="mt-5 w-full"
          disabled={!canStart || busy}
          onClick={onStart}
        >
          {actionLabel}
        </Button>
      </div>
    </HostShell>
  )
}

interface HostStartingPageProps {
  phase: HostPhase
  failure: string
  unavailable: boolean
  /** 正在检测接入器：首跑读引擎在飞，或主机版宽限期内。 */
  loading: boolean
  /** 宽限期过后仍未接入：显示中性态，不当作错误。 */
  offline: boolean
  onRetry: () => void
}

export function HostStartingPage({
  phase,
  failure,
  unavailable,
  loading,
  offline,
  onRetry,
}: HostStartingPageProps) {
  const busy = BUSY_PHASES.includes(phase)
  const showError = unavailable || phase === 'error' || Boolean(failure)
  return (
    <HostShell>
      <div className="mt-6 flex flex-col items-center px-5 py-10">
        {busy || loading ? (
          <>
            <Loader2 className="size-6 animate-spin text-muted-foreground" />
            <p className="mt-3 text-sm text-muted-foreground">
              {busy ? busyLabel(phase) : '正在检测接入器…'}
            </p>
          </>
        ) : (
          <>
            {failure ? (
              <p className="text-center text-sm text-foreground">{failure}</p>
            ) : offline ? (
              <>
                <p className="text-center text-sm text-foreground">接入器还没连上服务器</p>
                <p className="mt-1 text-center text-xs text-muted-foreground">
                  去「我的 → 本机」查看接入器状态
                </p>
              </>
            ) : (
              <p className="text-center text-sm text-foreground">
                {unavailable ? '内置模型暂时不可用' : '正在准备…'}
              </p>
            )}
            {!offline && unavailable && (
              <p className="mt-1 text-center text-xs text-muted-foreground">
                请稍后重试，或去「我的 → 本机」查看运行状态
              </p>
            )}
            {(showError || offline) && (
              <Button variant="outline" size="sm" className="mt-4" onClick={onRetry}>
                重新检测
              </Button>
            )}
          </>
        )}
      </div>
    </HostShell>
  )
}
