/**
 * 电脑详情页（/computers/:computerId）
 *
 * 电脑身份的管理页：在线状态、名称、电脑 ID、安装/重装、
 * 运行环境与删除。运行观察信息（压力/磁盘/文件系统/会话/明细）
 * 一律在资源监控页，两页互不嵌套。返回键固定回电脑列表。
 */

import { Check, ChevronDown, Download, Loader2, Pencil } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useLocation, useNavigate, useParams } from 'react-router'
import { Button, Input } from '@/components/ui'
import { cn } from '@/lib/utils'
import { parsePositiveIdParam } from '@/utils/task-id'
import { useComputerDetailData } from './detail-data'
import type { ComputerPageState } from './detail-navigation'
import { ComputerPageGate, type ComputerReadyView } from './detail-state'
import { InstallPanel } from './install-panel'
import { RuntimeSection } from './runtime-section'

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
  onCommit,
}: {
  name: string
  saving: boolean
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
      <button
        type="button"
        aria-label="重命名"
        onClick={() => setEditing(true)}
        className="shrink-0 rounded-full p-1.5 text-muted-foreground transition-colors active:bg-muted"
      >
        <Pencil size={15} />
      </button>
    </div>
  )
}

function ComputerDetailBody({ data }: { data: ComputerReadyView }) {
  const location = useLocation()
  const navigate = useNavigate()
  const [renaming, setRenaming] = useState(false)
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
    const committed = await data.remove()
    if (committed) navigate('/computers', { replace: true })
  }

  const reachability = data.computer.reachability
  const online =
    reachability === 'online' ||
    (reachability !== 'offline' && data.connectionStatus === 'connected')

  if (data.deleted) {
    // 删除通知已由加载门展示，不再渲染管理操作
    return null
  }

  return (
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
              <span className="shrink-0 text-muted-foreground">版本</span>
              <span className="truncate font-mono" title={data.daemonBuildTextValue}>
                {data.daemonBuildTextValue}
              </span>
            </div>
            <div className="flex items-center justify-between gap-3">
              <span className="shrink-0 text-muted-foreground">电脑 ID</span>
              <span className="font-mono">{data.computerId}</span>
            </div>
          </div>
        </section>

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

        <Button
          variant="outline"
          size="lg"
          className="w-full bg-background text-destructive"
          onClick={() => void removeAndReturnToList()}
        >
          删除电脑
        </Button>
      </div>
    </div>
  )
}
