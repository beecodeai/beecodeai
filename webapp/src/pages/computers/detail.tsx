/**
 * 电脑详情页（/computers/:computerId）
 *
 * 电脑身份的管理页：在线状态、名称、电脑 ID、安装/重装、
 * 运行环境与删除。运行观察信息（压力/磁盘/文件系统/会话/明细）
 * 一律在资源监控页，两页互不嵌套。返回键固定回电脑列表。
 */

import { Check, ChevronDown, Download, Loader2, Pencil, Sparkles } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useLocation, useNavigate, useParams } from 'react-router'
import { useOptionalAppRuntime } from '@/app/app-controller'
import { DeletionImpactList } from '@/components/deletion-impact-list'
import {
  Button,
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
  Input,
} from '@/components/ui'
import { errorText } from '@/lib/sdk'
import { cn } from '@/lib/utils'
import { useAgentStore } from '@/services/agent-store'
import { computerImpact } from '@/services/deletion-impact'
import { useRepoStore } from '@/services/repo-store'
import { useTaskStore } from '@/services/task-store'
import { parsePositiveIdParam } from '@/utils/task-id'
import { canUpgrade, useComputerDetailData } from './detail-data'
import type { ComputerPageState } from './detail-navigation'
import { ComputerPageGate, type ComputerReadyView } from './detail-state'
import { InstallPanel } from './install-panel'
import { RuntimeSection } from './runtime-section'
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

/** 名称行：展示态点击进入编辑，编辑态失焦/确认保存 */
function NameRow({
  name,
  saving,
  canManage,
  onCommit,
}: {
  name: string
  saving: boolean
  canManage: boolean
  onCommit(value: string): void
}) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(name)

  useEffect(() => setDraft(name), [name])

  if (editing) {
    const commit = () => {
      const trimmed = draft.trim()
      setEditing(false)
      if (trimmed && trimmed !== name) onCommit(trimmed)
    }
    return (
      <div className="flex items-center gap-2">
        <Input
          aria-label="显示名称"
          value={draft}
          autoFocus
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') commit()
            if (event.key === 'Escape') setEditing(false)
          }}
          className="h-9"
        />
        <Button
          size="icon"
          variant="primary"
          aria-label="确认名称"
          className="size-9 shrink-0 rounded-full"
          disabled={!draft.trim() || saving}
          onClick={commit}
        >
          {saving ? <Loader2 size={16} className="animate-spin" /> : <Check size={16} />}
        </Button>
      </div>
    )
  }

  return (
    <div className="flex items-center gap-2">
      <h2 className="min-w-0 truncate text-xl font-semibold">{name}</h2>
      {canManage && (
        <button
          type="button"
          aria-label="重命名"
          onClick={() => setEditing(true)}
          className="shrink-0 rounded-full p-1.5 text-muted-foreground transition-colors active:bg-muted"
        >
          <Pencil size={15} />
        </button>
      )}
    </div>
  )
}

function ComputerDetailBody({ data }: { data: ComputerReadyView }) {
  const location = useLocation()
  const navigate = useNavigate()
  const [renaming, setRenaming] = useState(false)
  const [deleteSheetOpen, setDeleteSheetOpen] = useState(false)
  const [upgradeOpen, setUpgradeOpen] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [impactLoading, setImpactLoading] = useState(false)
  const [impactError, setImpactError] = useState('')
  const agents = useAgentStore((state) => state.agents)
  const fetchAgents = useAgentStore((state) => state.fetchAgents)
  const repos = useRepoStore((state) => state.repos)
  const fetchRepos = useRepoStore((state) => state.fetchRepos)
  const taskById = useTaskStore((state) => state.taskById)
  const refreshTaskLists = useTaskStore((state) => state.refreshTaskLists)
  // 从创建页 replace 过来时默认展开安装指引
  const [installOpen, setInstallOpen] = useState(() =>
    Boolean((location.state as ComputerPageState | null)?.justCreated),
  )

  async function rename(value: string) {
    setRenaming(true)
    try {
      await data.rename(value)
    } finally {
      setRenaming(false)
    }
  }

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
  // 控制类操作 = owner + 超管；非 owner 只看身份事实，不出现管理入口
  const canManage =
    isSuperAdmin || (data.computer.ownerUserId !== null && data.computer.ownerUserId === myUserId)

  const reachability = data.computer.reachability
  const online =
    reachability === 'online' ||
    (reachability !== 'offline' && data.connectionStatus === 'connected')

  if (data.deleted) {
    // 删除通知已由加载门展示，不再渲染管理操作
    return null
  }

  const impact = computerImpact(data.computerId, agents, repos, Object.values(taskById))

  const daemonStatus = data.daemonStatus
  // computer/status 是实时权威：升级完成后 get 的旧字段可能还没回读
  const installedBuildId = daemonStatus?.installedBuildId ?? data.computer.daemonInstalledBuildId
  const latestBuildId = daemonStatus?.latestBuildId ?? data.computer.daemonLatestBuildId
  const versions = daemonStatus?.versions ?? []
  const canUpgradeNow = canUpgrade(installedBuildId, latestBuildId)
  const serverFailed = daemonStatus?.syncStatus === 'failed'
  const installing = data.upgrade.phase === 'pending' || daemonStatus?.syncStatus === 'installing'
  const upgradeDone = data.upgrade.phase === 'done'
  const upgradeFailed = serverFailed || data.upgrade.phase === 'failed'
  const showUpgradeAction = canUpgradeNow || installing || upgradeFailed
  const currentBuildText = data.daemonStatusLoading
    ? '正在读取…'
    : data.daemonStatusUnavailable
      ? '暂不可获取'
      : (data.daemonCurrentBuildId ?? '未安装')
  const latestBuildText = daemonStatus
    ? (latestBuildId ?? '暂无可用版本')
    : data.daemonStatusLoading
      ? '正在读取…'
      : (latestBuildId ?? '暂无可用版本')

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
              <NameRow
                name={data.computer.name}
                saving={renaming}
                canManage={canManage}
                onCommit={(value) => void rename(value)}
              />
              <span
                className={cn(
                  'mt-2 inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-xs font-medium',
                  online ? 'bg-emerald-500/10 text-emerald-600' : 'bg-muted text-muted-foreground',
                )}
              >
                <span
                  className={cn(
                    'h-1.5 w-1.5 rounded-full',
                    online ? 'bg-emerald-500' : 'bg-muted-foreground/40',
                  )}
                />
                {data.computer.reachability === 'offline' ? '离线' : online ? '在线' : '状态未知'}
              </span>
            </div>
            <div className="space-y-2 border-t border-border px-4 py-3 text-xs">
              <div className="flex items-center justify-between gap-3">
                <span className="shrink-0 text-muted-foreground">当前版本</span>
                <span className="truncate font-mono" title={currentBuildText}>
                  {currentBuildText}
                </span>
              </div>
              <div className="flex items-center justify-between gap-3">
                <span className="shrink-0 text-muted-foreground">最新版本</span>
                <span className="truncate font-mono" title={latestBuildText}>
                  {latestBuildText}
                </span>
              </div>
              <div className="flex items-center justify-between gap-3">
                <span className="shrink-0 text-muted-foreground">电脑 ID</span>
                <span className="font-mono">{data.computerId}</span>
              </div>
              <div className="flex items-center justify-between gap-3">
                <span className="shrink-0 text-muted-foreground">归属</span>
                <span className="truncate">{data.computer.ownerDisplayName ?? '未设置'}</span>
              </div>
            </div>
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
                      installing ? '查看升级进度' : upgradeFailed ? '重试升级' : '升级 daemon'
                    }
                    onClick={() => setUpgradeOpen(true)}
                  >
                    {installing ? '查看' : upgradeFailed ? '重试' : '升级'}
                  </Button>
                )}
              </div>
            )}
          </section>

          {canManage && (
            <section className="rounded-2xl bg-background shadow-sm">
              <button
                type="button"
                className="flex w-full items-center gap-3 px-4 py-3.5 text-left"
                onClick={() => navigate(`/computers/${data.computerId}/skills`)}
              >
                <Sparkles size={18} className="shrink-0 text-indigo-500" />
                <span className="flex-1 text-[15px]">Skills</span>
                <span className="text-sm text-muted-foreground">查看这台电脑上的 Skill</span>
                <ChevronDown size={16} className="-rotate-90 text-muted-foreground" />
              </button>
            </section>
          )}

          {canManage && (
            <section className="rounded-2xl bg-background shadow-sm">
              <button
                type="button"
                aria-expanded={installOpen}
                onClick={() => setInstallOpen((value) => !value)}
                className="flex w-full items-center gap-3 px-4 py-3.5 text-left transition-colors active:bg-muted/50"
              >
                <Download size={18} className="shrink-0 text-muted-foreground" />
                <span className="flex-1 text-[15px]">安装 / 重新安装</span>
                <ChevronDown
                  size={16}
                  className={cn(
                    'shrink-0 text-muted-foreground transition-transform',
                    installOpen && 'rotate-180',
                  )}
                />
              </button>
              {installOpen && <InstallPanel computerId={data.computerId} />}
            </section>
          )}

          {canManage && (
            <section>
              <div className="rounded-2xl bg-background shadow-sm">
                <RuntimeSection
                  runtimeInfos={data.runtimeInfos ?? []}
                  loading={Boolean(data.runtimeLoading)}
                  error={data.runtimeError ?? null}
                  onRetry={data.retryRuntime}
                  onInstall={(runtimeType) => void data.installRuntime(runtimeType)}
                />
              </div>
            </section>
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
      <Drawer open={deleteSheetOpen} onOpenChange={setDeleteSheetOpen}>
        <DrawerContent>
          <DrawerHeader className="text-left">
            <DrawerTitle className="break-words leading-snug">
              删除「{data.computer.name}」
            </DrawerTitle>
            <DrawerDescription className="mt-2 leading-6">
              删除后无法恢复，这台电脑上的 Agent 会一并删除；历史任务和 Session
              保留，关联代码库仍保留原 Computer 配置。
            </DrawerDescription>
          </DrawerHeader>
          <div className="px-4">
            <DeletionImpactList
              loading={impactLoading}
              error={impactError}
              sections={[
                { title: '将删除的 Agent', items: impact.agents },
                { title: '保留原绑定的代码库', items: impact.repos },
                { title: '受影响的开放任务', items: impact.tasks },
              ]}
            />
          </div>
          <DrawerFooter>
            <Button
              variant="destructive"
              size="lg"
              onClick={() => void removeAndReturnToList()}
              disabled={deleting || impactLoading || Boolean(impactError)}
            >
              {deleting && <Loader2 size={16} className="mr-1.5 animate-spin" />}
              {deleting ? '删除中…' : '删除'}
            </Button>
          </DrawerFooter>
        </DrawerContent>
      </Drawer>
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
