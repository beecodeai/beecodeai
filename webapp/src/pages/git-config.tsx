import { Loader2, PlugZap } from 'lucide-react'
import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { useAppRuntime } from '@/app/app-controller'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { PermissionDeniedPage } from '@/components/permission-denied-page'
import { ServerConfigForm } from '@/components/server-config-form'
import { Button } from '@/components/ui'
import { cn } from '@/lib/utils'
import { GitConfigOrgCard } from '@/pages/git-config-org-card'
import { GitConfigSyncFailuresCard } from '@/pages/git-config-sync-failures-card'
import { getClient } from '@/services/agent-client'
import { useGitConfigStore } from '@/services/git-config-store'
import { refreshServerFeatures } from '@/services/server-features-store'

const GITEA_URL_KEY = 'BEECODEAI_SERVER_GITEA_URL'

/** issuer 是 loopback 时机可能手机打不开，给中性提示；两种 IPv6 写法都要匹配。 */
function isLoopbackIssuer(issuer: string): boolean {
  try {
    const hostname = new URL(issuer).hostname
    return (
      hostname === 'localhost' ||
      hostname === '127.0.0.1' ||
      hostname === '::1' ||
      hostname === '[::1]'
    )
  } catch {
    return false
  }
}

/** 每个配置项给用户看的一句说明：它是什么、什么时候需要改。 */
const fieldHints: Record<string, string> = {
  BEECODEAI_SERVER_GITEA_URL: 'Gitea 的访问地址，只填到域名和端口，不要带子路径。',
  BEECODEAI_SERVER_GITEA_SERVICE_TOKEN:
    'Gitea 管理员账号的访问令牌，建议 all scope；连接测试与代建设备身份都需要管理员权限。',
  BEECODEAI_SERVER_GITEA_SSO_SOURCE_NAME: 'Gitea 里的登录源名称，需与添加登录源时的名称一致。',
  BEECODEAI_SERVER_OIDC_CLIENT_ID: 'OIDC 客户端 ID，需与 Gitea 登录源的 key 一致。',
  BEECODEAI_SERVER_OIDC_CLIENT_SECRET: 'OIDC 客户端密钥，需与 Gitea 登录源的 secret 一致。',
}

function testStatus(input: {
  testing: boolean
  error: string | null
  version: string | null
  loading: boolean
  loadError: string | null
  configured: boolean
}): { text: string; className: string } {
  if (input.testing) return { text: '正在测试…', className: 'text-muted-foreground' }
  if (input.error) return { text: '连接失败：' + input.error, className: 'text-rose-700' }
  if (input.version)
    return { text: '连接正常 · Gitea ' + input.version, className: 'text-emerald-700' }
  if (input.loading) return { text: '正在读取配置…', className: 'text-muted-foreground' }
  if (input.loadError) return { text: '配置读取失败', className: 'text-rose-700' }
  if (!input.configured) return { text: '未配置', className: 'text-muted-foreground' }
  return { text: '未测试', className: 'text-muted-foreground' }
}

/**
 * 系统管理 → Git 配置（仅超管）。
 *
 * 保存型字段（Gitea 地址 / 服务令牌 / 登录源名 / OIDC 客户端 ID / 密钥）在表单卡片内提交；
 * 连接测试是即时动作，用已保存配置，独立成卡片。有未保存修改时禁用测试，避免测旧值。
 */
export function GitConfigPage() {
  const runtime = useAppRuntime()
  const isSuperAdmin = runtime.user?.isSuperAdmin === true
  const config = useGitConfigStore((state) => state.config)
  const configLoading = useGitConfigStore((state) => state.configLoading)
  const configError = useGitConfigStore((state) => state.configError)
  const saving = useGitConfigStore((state) => state.saving)
  const saveError = useGitConfigStore((state) => state.saveError)
  const saveNotice = useGitConfigStore((state) => state.saveNotice)
  const testing = useGitConfigStore((state) => state.testing)
  const testError = useGitConfigStore((state) => state.testError)
  const testVersion = useGitConfigStore((state) => state.testVersion)
  const loadConfig = useGitConfigStore((state) => state.loadConfig)
  const saveConfig = useGitConfigStore((state) => state.saveConfig)
  const testConnection = useGitConfigStore((state) => state.testConnection)
  const loadOrgStatus = useGitConfigStore((state) => state.loadOrgStatus)
  const loadFailures = useGitConfigStore((state) => state.loadFailures)
  const [dirty, setDirty] = useState(false)

  useEffect(() => {
    if (!isSuperAdmin) return
    void loadConfig()
    void loadOrgStatus()
    void loadFailures()
  }, [isSuperAdmin, loadConfig, loadOrgStatus, loadFailures])

  if (!isSuperAdmin)
    return <PermissionDeniedPage title="Git 配置" hint="Git 配置仅超级管理员可查看" />

  const urlValue = config?.items.find((item) => item.key === GITEA_URL_KEY)?.value ?? ''
  const status = testStatus({
    testing,
    error: testError,
    version: testVersion,
    // 首帧 effect 还没跑：config/error 都为空也算「加载中」，不能当成未配置/读取失败。
    loading: config === null && configError === null,
    loadError: config === null ? configError : null,
    configured: urlValue !== '',
  })
  // 配置还没读到（加载中或读取失败）时不能测——否则测的是空配置。
  const testDisabled = dirty || testing || config === null

  return (
    <PageLayout className="bg-muted/40">
      <PageHeader title="Git 配置" backButton="/home?tab=profile" />

      <div
        className="flex-1 overflow-auto px-4 py-4"
        style={{ paddingBottom: 'var(--safe-area-bottom)' }}
      >
        <div className="space-y-4">
          <ServerConfigForm
            title="Git 配置"
            description="填写 Gitea 地址、服务令牌与 OIDC 客户端凭据，保存后立即生效。"
            items={config?.items}
            hints={fieldHints}
            loading={configLoading && !config}
            loadError={configError}
            saving={saving}
            saveError={saveError}
            notice={saveNotice}
            onSave={async (entries) => {
              const ok = await saveConfig(entries)
              if (ok) {
                toast.success('已保存')
                // 地址 / 令牌可能刚改：保存成功后立刻重查组织，避免旧状态误导。
                void loadOrgStatus()
                const client = getClient()
                if (client) {
                  // 入口开关随配置即时生效，不让用户重启 App 才能看到 Gitea 入口 / 内置 Gitea 代码库类型。
                  void refreshServerFeatures(client).catch((error) => {
                    console.warn('[git-config] feature refresh failed:', error)
                  })
                }
              }
              return ok
            }}
            onReload={loadConfig}
            onDirtyChange={setDirty}
          />

          <section className="overflow-hidden rounded-2xl bg-background shadow-sm">
            <div className="space-y-1 px-4 py-4">
              <h2 className="font-semibold">服务端公开地址（Gitea 登录用）</h2>
              <p className="break-all font-mono text-xs leading-5">{config?.issuer || '—'}</p>
              {config?.issuer && isLoopbackIssuer(config.issuer) && (
                <p className="text-xs leading-5 text-amber-700">
                  当前是回环地址（localhost / 127.0.0.1 / ::1），手机 App 可能无法打开；如需手机
                  访问，请把服务端 PUBLIC_URL 配成手机可达的地址。
                </p>
              )}
            </div>
          </section>

          <section className="overflow-hidden rounded-2xl bg-background shadow-sm">
            <div className="flex items-center gap-2 px-4 pb-2 pt-4">
              <PlugZap size={18} className="text-muted-foreground" />
              <h2 className="font-semibold">连接测试</h2>
            </div>
            <p className={cn('px-4 pb-3 text-sm leading-5', status.className)}>{status.text}</p>
            <div className="border-t border-border p-4">
              <Button
                className="w-full"
                variant="outline"
                disabled={testDisabled}
                onClick={() => void testConnection()}
              >
                {testing ? <Loader2 size={16} className="mr-2 animate-spin" /> : null}
                {testing ? '正在测试' : '连接测试'}
              </Button>
              {config === null && configError !== null && (
                <p className="mt-2 text-center text-xs leading-5 text-muted-foreground">
                  配置读取失败，请先在上方重新读取
                </p>
              )}
              {dirty && (
                <p className="mt-2 text-center text-xs leading-5 text-muted-foreground">
                  有未保存的修改，请先保存再测试
                </p>
              )}
            </div>
          </section>

          <GitConfigOrgCard dirty={dirty} />

          <GitConfigSyncFailuresCard />
        </div>
      </div>
    </PageLayout>
  )
}
