/**
 * Agent 表单的电脑与编程引擎行。
 *
 * 编辑态只能看到已保存的目标与引擎状态；创建态在本页选择电脑与编程引擎（选择器在 form.tsx）。
 */
import { Button } from '@/components/ui'
import { getRuntimeLabel } from '@/lib/runtime-labels'
import type { AgentConfig } from '@/services/agent-store'
import { getComputerLabel } from '@/services/computer-ownership'
import type { AgentFormTarget } from './use-agent-form-target'

interface AgentEditTargetFieldsProps {
  agent: AgentConfig
  target: AgentFormTarget
}

export function AgentEditTargetFields({ agent, target }: AgentEditTargetFieldsProps) {
  const runtimeInfo = target.editRuntimeInfo
  return (
    <div className="flex gap-3 px-4 py-3">
      <div className="min-w-0 flex-1">
        <span className="mb-2 block text-xs text-muted-foreground">电脑</span>
        <div className="flex h-11 items-center rounded-[var(--radius)] bg-muted/30 px-3 text-sm">
          <span className="min-w-0 truncate">
            {getComputerLabel(agent.computerId, target.computers)}
          </span>
        </div>
      </div>
      <div className="min-w-0 flex-1">
        <span className="mb-2 block text-xs text-muted-foreground">编程引擎</span>
        <div className="flex h-11 items-center truncate rounded-[var(--radius)] bg-muted/30 px-3 text-sm">
          {getRuntimeLabel(agent.runtimeType)}
        </div>
        {target.editRuntimeLoading && (
          <p className="mt-1 text-xs text-muted-foreground">编程引擎信息加载中</p>
        )}
        {runtimeInfo?.availability === 'unavailable' && (
          <p className="mt-1 text-xs text-destructive">
            {runtimeInfo.unavailableReason ?? '编程引擎不可用'}
          </p>
        )}
        {target.runtimeMetadataReady && runtimeInfo === undefined && (
          <p className="mt-1 text-xs text-destructive">此引擎在当前电脑上不可用</p>
        )}
        {target.editStoreError && (
          <div className="mt-1 flex items-center justify-between gap-2 text-xs text-destructive">
            <span>{target.editStoreError}</span>
            <Button
              variant="ghost"
              size="sm"
              onClick={() =>
                void target.fetchRuntimeInfos(agent.computerId, { force: true, view: 'status' })
              }
            >
              重试
            </Button>
          </div>
        )}
      </div>
    </div>
  )
}

interface AgentCreateTargetFieldsProps {
  target: AgentFormTarget
  onOpenComputerPicker: () => void
  onOpenRuntimePicker: () => void
}

export function AgentCreateTargetFields({
  target,
  onOpenComputerPicker,
  onOpenRuntimePicker,
}: AgentCreateTargetFieldsProps) {
  return (
    <>
      <div className="flex gap-3 px-4 py-3">
        <div className="min-w-0 flex-1">
          <span className="mb-2 block text-xs text-muted-foreground">
            电脑<span className="ml-0.5 text-destructive">*</span>
          </span>
          <button
            type="button"
            className="flex h-11 w-full items-center justify-between rounded-[var(--radius)] border border-input px-3 text-left text-sm"
            onClick={onOpenComputerPicker}
          >
            <span className="truncate">
              {target.availableComputers.find((computer) => computer.id === target.createComputerId)
                ?.name || '选择电脑'}
            </span>
            <span aria-hidden="true">›</span>
          </button>
        </div>
        <div className="min-w-0 flex-1">
          <span className="mb-2 block text-xs text-muted-foreground">
            编程引擎<span className="ml-0.5 text-destructive">*</span>
          </span>
          <button
            type="button"
            disabled={!target.createComputerId || target.loadingRuntimes}
            onClick={onOpenRuntimePicker}
            className="flex h-11 w-full items-center justify-between rounded-[var(--radius)] border border-input px-3 text-left text-sm disabled:opacity-50"
          >
            <span className="truncate">
              {target.loadingRuntimes
                ? '加载中...'
                : target.createRuntimeType
                  ? getRuntimeLabel(target.createRuntimeType)
                  : '选择编程引擎'}
            </span>
            <span aria-hidden="true">›</span>
          </button>
        </div>
      </div>
      {target.createRuntimeError && (
        <p className="px-4 pb-3 text-xs text-destructive">{target.createRuntimeError}</p>
      )}
    </>
  )
}
