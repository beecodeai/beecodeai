/**
 * 资源监控页（/resources/:computerId）
 *
 * 独立于电脑详情的运行观察页：人话结论横幅 + 关键指标 /
 * 会话 / 重负载任务 / 温度。刷新按钮在标题栏右上角。
 * 返回键按来源回任务首页或电脑列表，冷启动回退电脑列表。
 */

import { Loader2, RefreshCw } from 'lucide-react'
import { useState } from 'react'
import { useLocation, useNavigate, useParams } from 'react-router'
import { useOptionalAppRuntime } from '@/app/app-controller'
import { Button } from '@/components/ui'
import { Modal } from '@/components/ui/modal'
import { parsePositiveIdParam } from '@/utils/task-id'
import { useComputerDetailData } from './detail-data'
import { resolveBackTarget } from './detail-navigation'
import { ComputerPageGate, type ComputerReadyView } from './detail-state'
import { StatusBanner } from './overview'
import { formatAgo } from './resource-format'
import { ResourceSection } from './resource-section'
import { summarizeStatus } from './status-summary'
import { ThermalSection } from './thermal-section'

const COMPUTERS_HOME = '/computers'

export function ComputerResourcesPage() {
  const { computerId: computerIdParam } = useParams()
  const data = useComputerDetailData(parsePositiveIdParam(computerIdParam))
  const location = useLocation()
  const backTarget = resolveBackTarget(location.state, COMPUTERS_HOME)
  const refreshing = Boolean(data.health?.loading)
  return (
    <ComputerPageGate
      controller={data}
      backTarget={backTarget}
      headerAction={
        <Button
          variant="ghost"
          size="icon"
          className="rounded-full"
          aria-label="刷新实时资源"
          disabled={refreshing}
          onClick={() => void data.refreshAll()}
        >
          {refreshing ? <Loader2 size={18} className="animate-spin" /> : <RefreshCw size={18} />}
        </Button>
      }
    >
      {(view) => <ComputerResourcesBody data={view} />}
    </ComputerPageGate>
  )
}

function ComputerResourcesBody({ data }: { data: ComputerReadyView }) {
  const navigate = useNavigate()
  const appRuntime = useOptionalAppRuntime()
  const myUserId = appRuntime?.user?.id ?? null
  const isSuperAdmin = appRuntime?.user?.isSuperAdmin === true
  const canManage =
    isSuperAdmin || (data.computer.ownerUserId !== null && data.computer.ownerUserId === myUserId)
  const [pendingCloseSessionId, setPendingCloseSessionId] = useState<number | null>(null)
  const summary = summarizeStatus(data.health)
  const resource = data.health?.resource ?? null
  const sensors = resource?.thermal.sensors ?? []

  // 资源详情 = 设备内省读（owner + 超管）；非 owner 只给可读文案，不展示指标
  if (!canManage && !data.deleted)
    return (
      <div className="flex-1 overflow-auto" style={{ paddingBottom: 'var(--safe-area-bottom)' }}>
        <p className="px-4 py-10 text-center text-sm text-muted-foreground">资源详情仅负责人可见</p>
      </div>
    )

  return (
    <div className="flex-1 overflow-auto" style={{ paddingBottom: 'var(--safe-area-bottom)' }}>
      {!data.deleted && <StatusBanner summary={summary} lastKnown={data.lastKnown} />}

      {/* 失败文案必须在无 resource 的冷打开路径也可见：请求失败时 store 不保留 resource。 */}
      {!data.deleted && data.health?.error && (
        <p className="text-scroll px-4 pt-2 pb-2 text-sm text-destructive">{data.health.error}</p>
      )}
      {resource && !data.deleted && (
        <>
          {data.health?.fetchedAt != null && (
            <p className="px-4 pt-2 text-xs text-muted-foreground">
              更新于 {formatAgo(Date.now() - data.health.fetchedAt)}
            </p>
          )}
          <ResourceSection
            resource={resource}
            closingSessionId={data.closingSessionId}
            onOpenSession={(taskId, sessionId) =>
              navigate(`/home/tasks/${taskId}/sessions/${sessionId}`)
            }
            onCloseSession={setPendingCloseSessionId}
          />
        </>
      )}
      {!resource && !data.deleted && !data.health?.error && (
        <p className="px-4 py-6 text-center text-sm text-muted-foreground">
          {data.health?.loading ? '正在刷新…' : '暂无资源数据'}
        </p>
      )}

      {sensors.length > 0 && !data.deleted && (
        <>
          <h2 className="px-4 pt-5 pb-1 text-sm font-medium text-muted-foreground">
            温度 · {sensors.length} 个
          </h2>
          <ThermalSection sensors={sensors} />
        </>
      )}

      <Modal
        open={pendingCloseSessionId !== null}
        onOpenChange={(open) => {
          if (!open) setPendingCloseSessionId(null)
        }}
        variant="confirm"
        busy={data.closingSessionId !== null}
        title="关闭对话并释放资源？"
        description="关闭后对话结束，占用的资源会释放。"
        footer={
          <>
            <Button
              variant="destructive"
              size="lg"
              disabled={data.closingSessionId !== null}
              onClick={() => {
                if (pendingCloseSessionId === null) return
                void data.closeSession(pendingCloseSessionId)
                setPendingCloseSessionId(null)
              }}
            >
              关闭对话
            </Button>
            <Button
              variant="outline"
              size="lg"
              disabled={data.closingSessionId !== null}
              onClick={() => setPendingCloseSessionId(null)}
            >
              取消
            </Button>
          </>
        }
      />
    </div>
  )
}
