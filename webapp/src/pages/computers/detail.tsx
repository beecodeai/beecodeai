/**
 * 电脑详情页（/computers/:computerId）
 *
 * 只负责电脑本身的管理：状态摘要、名称、安装/重装、技术信息、
 * 运行环境与删除。资源监控由电脑列表卡片的独立操作进入，
 * 不在本页嵌套。返回键固定回电脑列表。
 */

import { ChevronDown, Loader2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useLocation, useNavigate, useParams } from 'react-router'
import { PageFooter } from '@/components/page-footer'
import { Button, FormField, Input } from '@/components/ui'
import { cn } from '@/lib/utils'
import { parsePositiveIdParam } from '@/utils/task-id'
import { useComputerDetailData } from './detail-data'
import type { ComputerPageState } from './detail-navigation'
import { ComputerPageGate, type ComputerReadyView } from './detail-state'
import { InstallPanel } from './install-panel'
import { STATUS_DOT_CLASS } from './overview'
import { RuntimeSection } from './runtime-section'
import { listRowStatusText } from './status-summary'
import { TechInfo } from './tech-info'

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
  const location = useLocation()
  const navigate = useNavigate()
  const [name, setName] = useState(data.computer.name)
  const [renaming, setRenaming] = useState(false)
  // 从创建页 replace 过来时默认展开安装指引
  const [installOpen, setInstallOpen] = useState(() =>
    Boolean((location.state as ComputerPageState | null)?.justCreated),
  )

  // 重命名成功后中心事实回流，输入框跟随最新名称
  useEffect(() => setName(data.computer.name), [data.computer.name])

  async function saveName() {
    const trimmed = name.trim()
    if (!trimmed || renaming) return
    setRenaming(true)
    try {
      await data.rename(trimmed)
    } finally {
      setRenaming(false)
    }
  }

  // 删除提交成功（含未知结果回读确认）后 replace 回列表，Back 不再进入已删除详情
  async function removeAndReturnToList() {
    const committed = await data.remove()
    if (committed) navigate('/computers', { replace: true })
  }

  const status = listRowStatusText(data.computer, data.health, Date.now())

  if (data.deleted) {
    // 删除通知已由加载门展示，不再渲染管理操作
    return null
  }

  return (
    <>
      <div className="flex-1 overflow-auto">
        <div className="flex items-center gap-2.5 px-4 py-3">
          <span
            className={cn('h-2.5 w-2.5 shrink-0 rounded-full', STATUS_DOT_CLASS[status.tone])}
          />
          <p className="truncate text-sm text-muted-foreground">{status.text}</p>
        </div>

        <h2 className="px-4 pt-3 pb-1 text-sm font-medium text-muted-foreground">设置</h2>
        <div className="divide-y divide-border">
          <FormField label="显示名称">
            <Input
              aria-label="显示名称"
              value={name}
              onChange={(event) => setName(event.target.value)}
              autoComplete="off"
            />
          </FormField>
          <button
            type="button"
            aria-expanded={installOpen}
            onClick={() => setInstallOpen((value) => !value)}
            className="flex w-full items-center justify-between px-4 py-3 text-left transition-colors active:bg-muted/50"
          >
            <span className="text-[15px]">安装 / 重新安装</span>
            <ChevronDown
              size={16}
              className={cn(
                'text-muted-foreground transition-transform',
                installOpen && 'rotate-180',
              )}
            />
          </button>
          {installOpen && <InstallPanel computerId={data.computerId} />}
          <TechInfo
            computerId={data.computerId}
            daemonBuildText={data.daemonBuildTextValue}
            entry={data.health}
          />
        </div>

        <RuntimeSection
          runtimeInfos={data.runtimeInfos ?? []}
          loading={Boolean(data.runtimeLoading)}
          error={data.runtimeError ?? null}
          onRetry={data.retryRuntime}
          onInstall={(runtimeType) => void data.installRuntime(runtimeType)}
        />

        <div className="px-4 py-4" style={{ paddingBottom: 'var(--safe-area-bottom)' }}>
          <Button
            variant="outline"
            size="lg"
            className="w-full text-destructive"
            onClick={() => void removeAndReturnToList()}
          >
            删除电脑
          </Button>
        </div>
      </div>
      <PageFooter>
        <Button
          variant="primary"
          size="lg"
          className="w-full"
          disabled={!name.trim() || renaming}
          onClick={() => void saveName()}
        >
          {renaming && <Loader2 size={16} className="mr-1.5 animate-spin" />}
          保存
        </Button>
      </PageFooter>
    </>
  )
}
