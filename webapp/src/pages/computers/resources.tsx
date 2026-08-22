/**
 * 资源监控页（/resources/:computerId）
 *
 * 独立于电脑详情的运行观察页：人话结论横幅 + 单次刷新 +
 * 关键指标 / 会话 / 重负载任务 / 温度明细。
 * 返回键按来源回任务首页或监控列表，冷启动回退监控列表。
 */

import { Loader2, RefreshCw } from 'lucide-react'
import { useLocation, useNavigate, useParams } from 'react-router'
import { Button } from '@/components/ui'
import { parsePositiveIdParam } from '@/utils/task-id'
import { useComputerDetailData } from './detail-data'
import { resolveBackTarget } from './detail-navigation'
import { ComputerPageGate, type ComputerReadyView } from './detail-state'
import { StatusBanner } from './overview'
import { formatAgo } from './resource-format'
import { ResourceSection } from './resource-section'
import { summarizeStatus } from './status-summary'
import { ThermalSection } from './thermal-section'

const RESOURCES_HOME = '/resources'

export function ComputerResourcesPage() {
  const { computerId: computerIdParam } = useParams()
  const data = useComputerDetailData(parsePositiveIdParam(computerIdParam))
  const location = useLocation()
  const backTarget = resolveBackTarget(location.state, RESOURCES_HOME)
  return (
    <ComputerPageGate controller={data} backTarget={backTarget}>
      {(view) => <ComputerResourcesBody data={view} />}
    </ComputerPageGate>
  )
}

function ComputerResourcesBody({ data }: { data: ComputerReadyView }) {
  const navigate = useNavigate()
  const summary = summarizeStatus(data.health)
  const resource = data.health?.resource ?? null
  const sensors = resource?.thermal.sensors ?? []

  return (
    <div className="flex-1 overflow-auto" style={{ paddingBottom: 'var(--safe-area-bottom)' }}>
      {!data.deleted && <StatusBanner summary={summary} lastKnown={data.lastKnown} />}

      {resource && !data.deleted && (
        <>
          <div className="flex items-center justify-between px-4 pt-3 pb-1">
            <h2 className="text-sm font-medium text-muted-foreground">
              资源状态
              {data.health?.fetchedAt != null && (
                <span className="ml-2 text-xs text-muted-foreground">
                  更新于 {formatAgo(Date.now() - data.health.fetchedAt)}
                </span>
              )}
            </h2>
            <Button
              variant="ghost"
              size="sm"
              aria-label="刷新实时资源"
              disabled={data.health?.loading}
              onClick={() => void data.refreshAll()}
            >
              {data.health?.loading ? (
                <Loader2 size={14} className="animate-spin" />
              ) : (
                <RefreshCw size={14} />
              )}
            </Button>
          </div>
          {data.health?.error && (
            <p className="px-4 pb-2 text-sm text-destructive">{data.health.error}</p>
          )}
          <ResourceSection
            resource={resource}
            closingSessionId={data.closingSessionId}
            runtimeInfos={data.runtimeInfos}
            onOpenSession={(taskId, sessionId) =>
              navigate(`/home/tasks/${taskId}/sessions/${sessionId}`)
            }
            onCloseSession={(sessionId) => void data.closeSession(sessionId)}
          />
        </>
      )}
      {!resource && !data.deleted && (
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
    </div>
  )
}
