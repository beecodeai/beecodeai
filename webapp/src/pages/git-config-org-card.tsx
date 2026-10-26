import { FolderGit2, Loader2 } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui'
import type { GiteaOrgState, GiteaOrgStatus } from '@/lib/schemas/gitea-api'
import { cn } from '@/lib/utils'
import { useGitConfigStore } from '@/services/git-config-store'

const STATE_PRESENTATION: Record<GiteaOrgState, { label: string; tone: string }> = {
  'not-configured': { label: '未配置', tone: 'text-muted-foreground' },
  'config-invalid': { label: '配置有误', tone: 'text-rose-700' },
  'org-missing': { label: '组织不存在', tone: 'text-amber-700' },
  ready: { label: '正常 · 管理员令牌', tone: 'text-emerald-700' },
  'no-permission': { label: '令牌无效或权限不足', tone: 'text-rose-700' },
  unreachable: { label: '无法连接', tone: 'text-rose-700' },
}

export function orgStateLabel(state: GiteaOrgState): string {
  return STATE_PRESENTATION[state].label
}

export function orgStateTone(state: GiteaOrgState): string {
  return STATE_PRESENTATION[state].tone
}

/**
 * 受控文案：只按 reason 映射固定句子，绝不拼接 detail。
 * HTTP 状态 / required scope / 错误码只允许出现在「查看详情」。
 */
export function orgReasonText(status: GiteaOrgStatus): string | null {
  switch (status.reason) {
    case 'missing-config': {
      const labels = status.missing.map((label) => `「${label}」`).join('')
      const parts = [`缺少${labels}。`]
      if (status.missing.includes('归属组织'))
        parts.push(
          '归属组织在部署配置中设置（BEECODEAI_SERVER_GITEA_ORG），重跑 Server 安装后生效。',
        )
      const others = status.missing.filter((label) => label !== '归属组织')
      if (others.length > 0)
        parts.push(`${others.map((label) => `「${label}」`).join('')}在上方 Git 配置中填写保存。`)
      return parts.join('')
    }
    case 'invalid-url':
      return 'Gitea 地址格式不正确，请在上方 Git 配置中修正后保存。'
    case 'unreachable':
      return '无法连接 Gitea，请检查上方 Gitea 地址与网络后重试。'
    case 'not-gitea':
      return '该地址不是 Gitea 服务，请检查上方 Gitea 地址。'
    case 'http-error':
      return 'Gitea 返回异常响应，请检查上方 Gitea 地址与网络后重试。'
    case 'token-rejected':
      return '服务令牌被 Gitea 拒绝，请换成 Gitea 管理员令牌后保存。'
    case 'not-admin':
      return '服务令牌不是 Gitea 管理员，请换成 Gitea 管理员令牌后保存。'
    case 'org-scope':
      return '服务令牌缺少组织读写权限，请换成有组织权限的管理员令牌，或给现有令牌补上组织权限（建议 all scope）。'
    case null:
      return status.state === 'ready'
        ? '组织已就绪，可以创建内置代码库；创建时会校验令牌的组织写权限。'
        : '点「初始化」创建私有组织。如果这个名称已被个人用户或其它组织占用，需要先在 Gitea 中处理，或改部署配置里的组织名后重跑 Server 安装。'
    default:
      return null
  }
}

/**
 * 「Git 配置」页的「内置仓库」卡。
 *
 * - 组织名与来源来自服务端状态，只读展示；
 * - 状态文案只由 state / reason 决定（不解析 detail）；
 * - dirty 时禁用检查 / 初始化，避免用旧令牌检查、或在旧令牌身份下初始化；
 * - 保存成功后由页面触发重新检查，store 会清掉上一次的初始化失败。
 */
export function GitConfigOrgCard({ dirty }: { dirty: boolean }) {
  const org = useGitConfigStore((state) => state.org)
  const loading = useGitConfigStore((state) => state.orgLoading)
  const error = useGitConfigStore((state) => state.orgError)
  const errorDetail = useGitConfigStore((state) => state.orgErrorDetail)
  const ensuring = useGitConfigStore((state) => state.orgEnsuring)
  const ensureError = useGitConfigStore((state) => state.orgEnsureError)
  const ensureDetail = useGitConfigStore((state) => state.orgEnsureDetail)
  const loadOrgStatus = useGitConfigStore((state) => state.loadOrgStatus)
  const ensureOrg = useGitConfigStore((state) => state.ensureOrg)

  const busy = loading || ensuring
  const pendingFirstCheck = org === null && error === null
  const state = org?.state ?? null

  const label = error
    ? '检查失败'
    : ensuring
      ? '正在初始化…'
      : loading
        ? '正在检查…'
        : state
          ? orgStateLabel(state)
          : '正在检查…'
  const tone = error
    ? 'text-rose-700'
    : loading || state === null
      ? 'text-muted-foreground'
      : orgStateTone(state)
  const hint = error ?? (ensuring || org === null ? null : orgReasonText(org))
  const diagnostic = error
    ? errorDetail
    : org?.detail
      ? org.code
        ? `[code=${org.code}] ${org.detail}`
        : org.detail
      : null

  let buttonLabel: string | null = null
  let primary = false
  if (error) {
    // 检查请求本身失败：与旧 state 无关，一律给重试入口（not-configured / config-invalid 也不例外）。
    buttonLabel = '重试'
  } else if (org === null) {
    buttonLabel = '检查'
  } else if (state === 'org-missing') {
    buttonLabel = ensuring ? '正在初始化' : '初始化'
    primary = true
  } else if (state !== 'not-configured' && state !== 'config-invalid') {
    buttonLabel = '重新检查'
  }

  const actionDisabled = busy || dirty || pendingFirstCheck
  const showFooter = buttonLabel !== null || ensureError !== null || dirty

  function handleAction(): void {
    if (error) {
      void loadOrgStatus()
      return
    }
    if (org?.state === 'org-missing') {
      void (async () => {
        const created = await ensureOrg()
        if (created === true) toast.success('组织已创建')
        if (created === false) toast.success('组织已就绪')
      })()
      return
    }
    void loadOrgStatus()
  }

  return (
    <section className="overflow-hidden rounded-2xl bg-background shadow-sm">
      <div className="flex items-center gap-2 px-4 pb-2 pt-4">
        <FolderGit2 size={18} className="text-muted-foreground" />
        <h2 className="font-semibold">内置仓库</h2>
      </div>
      <p className="px-4 pb-3 text-sm leading-5 text-muted-foreground">
        内置仓库会放在这个 Gitea 组织下；组织不存在时，首次创建会自动创建。
      </p>

      <div className="border-t border-border px-4 py-3">
        <div className="flex items-baseline justify-between gap-2">
          <span className="text-sm font-medium">Gitea 组织</span>
          {org?.orgName ? (
            <span className="text-xs text-muted-foreground">来自部署配置</span>
          ) : null}
        </div>
        <p className="mt-1 break-all text-sm">{org?.orgName ?? '—'}</p>
      </div>

      <div className="border-t border-border px-4 py-3">
        <div className="flex items-baseline justify-between gap-2">
          <span className="text-sm font-medium">状态</span>
          <span className={cn('text-sm', tone)}>{label}</span>
        </div>
        {hint ? <p className="mt-1 text-xs leading-5 text-muted-foreground">{hint}</p> : null}
        {diagnostic ? (
          <details className="mt-2">
            <summary className="cursor-pointer text-xs text-muted-foreground">查看详情</summary>
            <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-all font-mono text-xs leading-5 text-muted-foreground">
              {diagnostic}
            </pre>
          </details>
        ) : null}
      </div>

      {showFooter ? (
        <div className="border-t border-border p-4">
          {ensureError ? (
            <div className="mb-3 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2">
              <p className="text-sm leading-5 text-rose-800">{ensureError}</p>
              {ensureDetail ? (
                <details className="mt-1">
                  <summary className="cursor-pointer text-xs text-rose-800">查看详情</summary>
                  <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-all font-mono text-xs leading-5 text-rose-800">
                    {ensureDetail}
                  </pre>
                </details>
              ) : null}
            </div>
          ) : null}
          {buttonLabel ? (
            <Button
              className="w-full"
              variant={primary ? 'primary' : 'outline'}
              disabled={actionDisabled}
              onClick={handleAction}
            >
              {busy ? <Loader2 size={16} className="mr-2 animate-spin" /> : null}
              {buttonLabel}
            </Button>
          ) : null}
          {dirty ? (
            <p className="mt-2 text-center text-xs leading-5 text-muted-foreground">
              有未保存的修改，请先保存再检查
            </p>
          ) : null}
        </div>
      ) : null}
    </section>
  )
}
