/**
 * 电脑详情页（/computers/:computerId）
 *
 * 电脑身份的管理页：在线状态、名称、电脑 ID、安装/重装、
 * 运行环境与删除。运行观察信息（压力/磁盘/文件系统/会话/明细）
 * 一律在资源监控页，两页互不嵌套。返回键固定回电脑列表。
 *
 * 未安装（presence === 'uninstalled'）时以安装为主：只保留状态卡、常驻展开的
 * 安装卡与删除入口，隐藏版本/技能/编程引擎；只读账号不渲染安装卡。
 */

import { ChevronDown, Download, Loader2, Pencil, Sparkles } from 'lucide-react'
import { useState } from 'react'
import { useNavigate, useParams } from 'react-router'
import { useOptionalAppRuntime } from '@/app/app-controller'
import { DeletionImpactList } from '@/components/deletion-impact-list'
import { Button } from '@/components/ui'
import { Modal } from '@/components/ui/modal'
import { errorText } from '@/lib/sdk'
import { cn } from '@/lib/utils'
import { useAgentStore } from '@/services/agent-store'
import { computerImpact } from '@/services/deletion-impact'
import { useRepoStore } from '@/services/repo-store'
import { useServerFeaturesStore } from '@/services/server-features-store'
import { useTaskStore } from '@/services/task-store'
import { parsePositiveIdParam } from '@/utils/task-id'
import { AntigravityAccountCard } from './antigravity-account-card'
import { CodeBuddyAccountCard } from './codebuddy-account-card'
import { computerPresence, computerPresenceLabel } from './computer-presence'
import { canUpgradeOnPlatform, shouldShowAppUpgradeNote } from './daemon-version'
import { useComputerDetailData } from './detail-data'
import { ComputerPageGate, type ComputerReadyView } from './detail-state'
import { GiteaSection } from './gitea-section'
import { InstallPanel } from './install-panel'
import { RenameDialog } from './rename-dialog'
import { RuntimeSection } from './runtime-section'
import { GitSection } from './ssh-key-row'
import { STATUS_TONE_STYLE, type StatusTone } from './status-summary'
import { UpgradeDrawer } from './upgrade-drawer'

export function ComputerDetail() {
  const { computerId: computerIdParam } = useParams()
  const data = useComputerDetailData(parsePositiveIdParam(computerIdParam))
  return (
    <ComputerPageGate controller={data} backTarget="/computers">
      {(view) => <ComputerDetailBody data={view} />}
    </ComputerPageGate>
  )
}

function ComputerDetailBody({ data }: { data: ComputerReadyView }) {
  const navigate = useNavigate()
  const [renameOpen, setRenameOpen] = useState(false)
  const [deleteSheetOpen, setDeleteSheetOpen] = useState(false)
  const [upgradeOpen, setUpgradeOpen] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [impactLoading, setImpactLoading] = useState(false)
  const [impactError, setImpactError] = useState('')
  // 已安装态默认收起「重新安装」；未安装态常驻展开、无折叠
  const [installOpen, setInstallOpen] = useState(false)
  const agents = useAgentStore((state) => state.agents)
  const fetchAgents = useAgentStore((state) => state.fetchAgents)
  const repos = useRepoStore((state) => state.repos)
  const fetchRepos = useRepoStore((state) => state.fetchRepos)
  const taskById = useTaskStore((state) => state.taskById)
  const refreshTaskLists = useTaskStore((state) => state.refreshTaskLists)

  // 删除提交成功（含未知结果回读确认）后 replace 回列表，Back 不再进入已删除详情
  async function removeAndReturnToList() {
    setDeleting(true)
    try {
      const committed = await data.remove()
      if (committed) navigate('/computers', { replace: true })
    } finally {
      setDeleting(false)
    }
  }

  async function openDeleteSheet() {
    setDeleteSheetOpen(true)
    setImpactLoading(true)
    setImpactError('')
    try {
      await Promise.all([
        fetchAgents({ throwOnError: true }),
        fetchRepos({ throwOnError: true }),
        refreshTaskLists({ throwOnError: true }),
      ])
    } catch (cause) {
      setImpactError(errorText(cause))
    } finally {
      setImpactLoading(false)
    }
  }

  const appRuntime = useOptionalAppRuntime()
  const myUserId = appRuntime?.user?.id ?? null
  const isSuperAdmin = appRuntime?.user?.isSuperAdmin === true
  const isReadOnly = appRuntime?.user?.isReadOnly === true
  // 控制类操作 = owner + 超管；非 owner 只看身份事实，不出现管理入口
  const canManage =
    isSuperAdmin || (data.computer.ownerUserId !== null && data.computer.ownerUserId === myUserId)

  const presence = computerPresence(data.computer, data.daemonStatus)
  const presenceLabel = computerPresenceLabel(presence)
  const uninstalled = presence === 'uninstalled'
  // 与列表 pill 共用同一套状态色调，保证同一状态同色
  const presenceTone: StatusTone =
    presence === 'online' ? 'ok' : presence === 'uninstalled' ? 'attention' : 'offline'

  const giteaEnabled = useServerFeaturesStore((s) => s.giteaEnabled)

  // 账号行只在 daemon 给出 login 时出现：未安装、离线、老 daemon、非 manage 视图都没有这个字段。
  const codeBuddyRuntime = data.runtimeInfos?.find((info) => info.type === 'codebuddy')
  const codeBuddyLogin =
    codeBuddyRuntime?.availability === 'available' ? codeBuddyRuntime.login : undefined
  const antigravityRuntime = data.runtimeInfos?.find((info) => info.type === 'antigravity')
  const antigravityLogin =
    antigravityRuntime?.availability === 'available' ? antigravityRuntime.login : undefined

  if (data.deleted) {
    // 删除通知已由加载门展示，不再渲染管理操作
    return null
  }

  const impact = computerImpact(data.computerId, agents, repos, Object.values(taskById))

  const daemonStatus = data.daemonStatus
  // computer/status 的全局 store 是唯一权威，不用 computer/get 的旧字段兜底
  const installedBuildId = daemonStatus?.installedBuildId ?? null
  const latestBuildId = daemonStatus?.latestBuildId ?? null
  const versions = daemonStatus?.versions ?? []
  const platform = daemonStatus?.platform ?? null
  // Android 的接入器随 APK 升级，没有独立制品：可点升级和同步态只属于桌面平台。
  const isAndroid = platform === 'android'
  const canUpgradeNow = canUpgradeOnPlatform(platform, installedBuildId, latestBuildId)
  const showAppUpgradeNote = shouldShowAppUpgradeNote(
    platform,
    daemonStatus?.buildId,
    latestBuildId,
  )
  const serverFailed = !isAndroid && daemonStatus?.syncStatus === 'failed'
  const installing =
    !isAndroid && (data.upgrade.phase === 'pending' || daemonStatus?.syncStatus === 'installing')
  const upgradeDone = !isAndroid && data.upgrade.phase === 'done'
  const upgradeFailed = !isAndroid && (serverFailed || data.upgrade.phase === 'failed')
  const showUpgradeAction = canUpgradeNow || installing || upgradeFailed
  const currentBuildText = data.daemonStatusLoading
    ? '正在读取…'
    : data.daemonStatusUnavailable
      ? '暂不可获取'
      : (data.daemonCurrentBuildId ?? (presence === 'online' ? '开发构建' : '暂不可获取'))
  // Gitea 身份读取依赖 daemon：未知（读取中）与已确认离线要区分，不能把「还没读到」说成离线。
  const giteaOnline: boolean | null = daemonStatus
    ? daemonStatus.online
    : data.daemonStatusLoading
      ? null
      : false

  return (
    <>
      <div className="flex-1 overflow-auto bg-muted/70">
        <div
          className="space-y-3 px-3 py-3"
          style={{ paddingBottom: 'calc(var(--safe-area-bottom) + 0.75rem)' }}
        >
          {/* 状态卡：这台电脑是谁、在不在 —— 只承载身份事实，不放资源信息 */}
          <section className="rounded-2xl bg-background shadow-sm">
            <div className="p-4 pb-3">
              <div className="flex items-center gap-2">
                <h2 className="min-w-0 text-scroll text-xl font-semibold">{data.computer.name}</h2>
                {canManage && (
                  <button
                    type="button"
                    aria-label="重命名"
                    onClick={() => setRenameOpen(true)}
                    className="shrink-0 rounded-full p-1.5 text-muted-foreground transition-colors active:bg-muted"
                  >
                    <Pencil size={15} />
                  </button>
                )}
              </div>
              <div className="mt-3 flex flex-wrap items-center gap-1.5">
                <span
                  className={cn(
                    'inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-xs font-medium',
                    STATUS_TONE_STYLE[presenceTone].bg,
                    STATUS_TONE_STYLE[presenceTone].text,
                  )}
                >
                  <span className="h-1.5 w-1.5 rounded-full bg-current" />
                  {presenceLabel}
                </span>
                <span className="inline-flex items-center rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground">
                  ID {data.computerId}
                </span>
                <span className="inline-flex max-w-full items-center text-scroll rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground">
                  归属 {data.computer.ownerDisplayName ?? '未设置'}
                </span>
              </div>
            </div>
            {!uninstalled && (
              <>
                <div className="space-y-2 border-t border-border px-4 py-3 text-xs">
                  <div className="flex items-center justify-between gap-3">
                    <span className="shrink-0 text-muted-foreground">版本</span>
                    <span className="text-scroll font-mono" title={currentBuildText}>
                      {currentBuildText}
                    </span>
                  </div>
                </div>
                {canManage && showAppUpgradeNote && (
                  <div className="border-t border-border px-4 py-3 text-xs leading-relaxed text-muted-foreground">
                    <span className="font-medium text-foreground">随 App 升级：</span>
                    {'更新手机上的艺爪编程主机 App，再启动接入器后生效。'}
                  </div>
                )}
                {canManage && (showUpgradeAction || upgradeDone) && (
                  <div className="flex items-center justify-between gap-3 border-t border-border px-4 py-3 text-xs">
                    <span className="min-w-0">
                      {installing ? (
                        <span className="flex items-center gap-1.5 text-muted-foreground">
                          <Loader2 size={13} className="animate-spin" />
                          升级中…
                        </span>
                      ) : upgradeDone ? (
                        <span className="text-emerald-600">升级完成</span>
                      ) : upgradeFailed ? (
                        <span className="text-destructive">升级失败，请重试</span>
                      ) : (
                        <span className="text-muted-foreground">有新版本可用</span>
                      )}
                    </span>
                    {showUpgradeAction && (
                      <Button
                        variant="outline"
                        size="sm"
                        aria-label={
                          installing ? '查看升级进度' : upgradeFailed ? '重试升级' : '升级接入器'
                        }
                        onClick={() => setUpgradeOpen(true)}
                      >
                        {installing ? '查看' : upgradeFailed ? '重试' : '升级'}
                      </Button>
                    )}
                  </div>
                )}
              </>
            )}
          </section>

          {canManage && !uninstalled && (
            <section className="rounded-2xl bg-background shadow-sm">
              <button
                type="button"
                className="flex w-full items-center gap-3 px-4 py-3.5 text-left"
                onClick={() => navigate(`/computers/${data.computerId}/skills`)}
              >
                <Sparkles size={18} className="shrink-0 text-indigo-500" />
                <span className="flex-1 text-[15px]">技能</span>
                <span className="text-sm text-muted-foreground">查看这台电脑上的技能</span>
                <ChevronDown size={16} className="-rotate-90 text-muted-foreground" />
              </button>
            </section>
          )}

          {/* 未安装态的面板挂载即请求 installConfig（签发/续期注册码），只读账号不能走这条
              写路径，入口一并隐藏；已安装态的「重新安装」点击后才请求，保留入口交给全局
              只读弹窗提示。 */}
          {canManage && (!uninstalled || !isReadOnly) && (
            <section className="rounded-2xl bg-background shadow-sm">
              {uninstalled ? (
                <div className="flex items-center gap-3 px-4 pt-3.5">
                  <Download size={18} className="shrink-0 text-muted-foreground" />
                  <span className="flex-1 text-[15px]">在电脑上安装</span>
                </div>
              ) : (
                <button
                  type="button"
                  aria-expanded={installOpen}
                  onClick={() => setInstallOpen((value) => !value)}
                  className="flex w-full items-center gap-3 px-4 py-3.5 text-left transition-colors active:bg-muted/50"
                >
                  <Download size={18} className="shrink-0 text-muted-foreground" />
                  <span className="flex-1 text-[15px]">重新安装</span>
                  <ChevronDown
                    size={16}
                    className={cn(
                      'shrink-0 text-muted-foreground transition-transform',
                      installOpen && 'rotate-180',
                    )}
                  />
                </button>
              )}
              {(uninstalled || installOpen) && (
                <InstallPanel
                  computerId={data.computerId}
                  onOnline={() => void data.refreshAll()}
                />
              )}
            </section>
          )}

          {canManage && !uninstalled && (
            <section>
              <div className="rounded-2xl bg-background shadow-sm">
                <RuntimeSection
                  runtimeInfos={data.runtimeInfos ?? []}
                  dependencies={data.dependencies ?? []}
                  loading={Boolean(data.runtimeLoading)}
                  error={data.runtimeError ?? null}
                  onRetry={data.retryRuntime}
                  onInstall={(runtimeType) => void data.installRuntime(runtimeType)}
                  onInstallDependency={(dependencyId) => void data.installDependency(dependencyId)}
                />
              </div>
            </section>
          )}

          {canManage && !uninstalled && codeBuddyLogin && (
            <CodeBuddyAccountCard
              computerId={data.computerId}
              login={codeBuddyLogin}
              onChanged={data.retryRuntime}
            />
          )}

          {canManage && !uninstalled && antigravityLogin && (
            <AntigravityAccountCard
              computerId={data.computerId}
              login={antigravityLogin}
              onChanged={data.retryRuntime}
            />
          )}

          {canManage && !uninstalled && (
            <GitSection computerId={data.computerId} online={giteaOnline}>
              {giteaEnabled ? (
                <GiteaSection
                  computerId={data.computerId}
                  ownerUserId={data.computer.ownerUserId}
                  myUserId={myUserId}
                  isSuperAdmin={isSuperAdmin}
                  ownerDisplayName={data.computer.ownerDisplayName}
                  online={giteaOnline}
                />
              ) : null}
            </GitSection>
          )}

          {canManage && (
            <Button
              variant="outline"
              size="lg"
              className="w-full bg-background text-destructive"
              onClick={() => void openDeleteSheet()}
            >
              删除电脑
            </Button>
          )}
        </div>
      </div>
      <RenameDialog
        open={renameOpen}
        onOpenChange={setRenameOpen}
        name={data.computer.name}
        onSave={(value) => data.rename(value)}
      />
      <Modal
        open={deleteSheetOpen}
        onOpenChange={setDeleteSheetOpen}
        variant="confirm"
        busy={deleting}
        title={`删除「${data.computer.name}」`}
        description={
          <>
            删除后无法恢复，这台电脑上的智能体会一并删除；历史任务和对话
            保留，关联代码库仍保留原电脑配置。
            {giteaEnabled ? '若配置过 Gitea 身份，请先清除，否则旧访问令牌仍然有效。' : ''}
          </>
        }
        footer={
          <>
            <Button
              variant="destructive"
              size="lg"
              onClick={() => void removeAndReturnToList()}
              disabled={deleting || impactLoading || Boolean(impactError)}
            >
              {deleting && <Loader2 size={16} className="mr-1.5 animate-spin" />}
              {deleting ? '删除中…' : '删除'}
            </Button>
            <Button variant="outline" size="lg" onClick={() => setDeleteSheetOpen(false)}>
              取消
            </Button>
          </>
        }
      >
        <DeletionImpactList
          loading={impactLoading}
          error={impactError}
          sections={[
            { title: '将删除的智能体', items: impact.agents },
            { title: '保留原绑定的代码库', items: impact.repos },
            { title: '受影响的开放任务', items: impact.tasks },
          ]}
        />
      </Modal>
      <UpgradeDrawer
        open={upgradeOpen}
        onOpenChange={setUpgradeOpen}
        installedBuildId={installedBuildId}
        latestBuildId={latestBuildId}
        versions={versions}
        online={daemonStatus?.online ?? data.computer.reachability === 'online'}
        upgrade={data.upgrade}
        onStart={(id) => void data.startUpgrade(id)}
        onReset={data.resetUpgrade}
      />
    </>
  )
}
