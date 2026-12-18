/**
 * Agent 表单的模型字段：模型、接口协议、推理强度、模式与上下文压缩阈值。
 *
 * 下拉选择器与阈值弹窗只在本组件内展开；字段值与候选由 use-agent-model-values.ts 提供。
 */
import { useState } from 'react'
import { ModelSelectField } from '@/components/model-selector'
import { PickerModal } from '@/components/picker-modal'
import { Button, FormField, Slider } from '@/components/ui'
import { Modal } from '@/components/ui/modal'
import { formatModelApi } from '@/lib/model-api-labels'
import { getRuntimeLabel } from '@/lib/runtime-labels'
import type { ModelApi } from '@/lib/schemas/provider-api'
import {
  formatToolsMode,
  formatToolsModeDescription,
  type ToolsMode,
} from '@/lib/tools-mode-labels'
import { formatCompactionSummary, formatTokenCount } from './form-compaction'
import type { AgentModelValues } from './use-agent-model-values'

interface AgentModelFieldsProps {
  model: AgentModelValues
  isEdit: boolean
}

export function AgentModelFields({ model, isEdit }: AgentModelFieldsProps) {
  const {
    runtimeType,
    modelValue,
    handleModelChange,
    compatibleProviders,
    modelOptions,
    modelOptionsPending,
    builtinLoginStatus,
    setBuiltinLoginOpen,
    refreshModelOptions,
    modelPickerSignal,
    setModelPickerSignal,
    modelOptionsError,
    builtinNeedsLogin,
    loginEligibleRuntime,
    builtinSelectionInvalid,
    savedBuiltinStale,
    availableBuiltinReasoningEfforts,
    builtinEffortInvalid,
    protocolStale,
    availableModelApis,
    modelApi,
    setModelApi,
    reasoningEffort,
    setReasoningEffort,
    effectiveToolsMode,
    setToolsMode,
    compactionVisible,
    compactionBounds,
    effectiveCompactionPercent,
    compactionIsDefault,
    windowTokens,
    compactionAdjustedFromCopy,
    copyCompactionPercent,
    availableReasoningEfforts,
    recommendedModelApi,
    contextCompactionPercent,
    setContextCompactionPercent,
  } = model

  const [modelApiPickerOpen, setModelApiPickerOpen] = useState(false)
  const [reasoningPickerOpen, setReasoningPickerOpen] = useState(false)
  const [toolsModePickerOpen, setToolsModePickerOpen] = useState(false)
  const [thresholdOpen, setThresholdOpen] = useState(false)
  const [thresholdDraft, setThresholdDraft] = useState(60)
  const [thresholdTouched, setThresholdTouched] = useState(false)
  const runtimeLabel = getRuntimeLabel(runtimeType)
  const builtinFetchFailed =
    !modelOptionsError &&
    !builtinNeedsLogin &&
    modelOptions?.builtinModels.status === 'read-failed' &&
    Boolean(modelOptions.builtinModels.emptyMessage)

  function openThresholdSheet() {
    if (!compactionBounds) return
    setThresholdDraft(effectiveCompactionPercent ?? compactionBounds.defaultValue)
    setThresholdTouched(false)
    setThresholdOpen(true)
  }

  function confirmThreshold() {
    if (!compactionBounds) return
    if (thresholdTouched) setContextCompactionPercent(thresholdDraft)
    setThresholdOpen(false)
  }

  return (
    <>
      <FormField label="模型" required={!isEdit}>
        <ModelSelectField
          value={modelValue}
          onChange={handleModelChange}
          providers={compatibleProviders}
          builtinModels={modelOptions?.builtinModels ?? null}
          loading={modelOptionsPending}
          runtimeLabel={runtimeLabel}
          // 登录入口只在 status=logged-out（已安装 + 确认未登录）时出现；
          // 未安装 / 读取失败 / 列表为空都不放登录按钮。
          builtinEmptyAction={
            loginEligibleRuntime && builtinLoginStatus === 'logged-out'
              ? { label: '登录 ' + runtimeLabel, onClick: () => setBuiltinLoginOpen(true) }
              : undefined
          }
          onRetry={refreshModelOptions}
          openSignal={modelPickerSignal}
        />
      </FormField>
      {modelOptionsError && (
        <div className="mt-2 flex items-center justify-between gap-3 px-4">
          <p className="min-w-0 flex-1 text-xs leading-5 text-destructive">{modelOptionsError}</p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="shrink-0"
            onClick={refreshModelOptions}
          >
            重试
          </Button>
        </div>
      )}
      {!modelOptionsError && builtinNeedsLogin && (
        <div className="mt-2 flex items-center justify-between gap-3 px-4">
          <p className="min-w-0 flex-1 text-xs leading-5 text-muted-foreground">未登录请先登录</p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="shrink-0"
            onClick={() => setBuiltinLoginOpen(true)}
          >
            登录 {runtimeLabel}
          </Button>
        </div>
      )}
      {builtinFetchFailed && (
        <div className="mt-2 flex items-center justify-between gap-3 px-4">
          <p className="min-w-0 flex-1 text-xs leading-5 text-muted-foreground">
            {modelOptions?.builtinModels.emptyMessage}
          </p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="shrink-0"
            onClick={refreshModelOptions}
          >
            重试
          </Button>
        </div>
      )}
      {!modelOptionsError &&
        !builtinNeedsLogin &&
        !builtinFetchFailed &&
        builtinSelectionInvalid &&
        (savedBuiltinStale ? (
          <div className="mt-2 flex items-center justify-between gap-3 px-4">
            <p className="min-w-0 flex-1 text-xs leading-5 text-muted-foreground">
              当前保存的内置模型（{modelValue.builtinModel}）已不在可用列表中，请重新选择
            </p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="shrink-0"
              onClick={() => setModelPickerSignal((value) => value + 1)}
            >
              重新选择
            </Button>
          </div>
        ) : loginEligibleRuntime && modelOptions?.builtinModels.emptyMessage ? (
          <div className="mt-2 flex items-center justify-between gap-3 px-4">
            <p className="min-w-0 flex-1 text-xs leading-5 text-muted-foreground">
              {modelOptions.builtinModels.emptyMessage}
            </p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="shrink-0"
              onClick={refreshModelOptions}
            >
              重试
            </Button>
          </div>
        ) : (
          <p className="px-4 text-xs text-muted-foreground">
            这个引擎没有可用的内置模型，请选择自配模型
          </p>
        ))}
      {modelValue.type === 'builtin' &&
        (availableBuiltinReasoningEfforts.length > 0 ||
          (modelOptions?.builtinModels.status === 'read-failed' && reasoningEffort !== null)) && (
          <div className="px-4 py-3">
            <span className="mb-2 block text-xs text-muted-foreground">推理强度</span>
            <button
              type="button"
              className="flex h-11 w-full items-center justify-between rounded-[var(--radius)] border border-input px-3 text-sm disabled:opacity-50"
              disabled={!modelOptions}
              onClick={() => setReasoningPickerOpen(true)}
            >
              <span className="truncate">{reasoningEffort ?? '默认'}</span>
              <span aria-hidden="true">›</span>
            </button>
          </div>
        )}
      {builtinEffortInvalid && (
        <div className="mt-2 flex items-center justify-between gap-3 px-4">
          <p className="min-w-0 flex-1 text-xs leading-5 text-muted-foreground">
            当前保存的推理强度（{reasoningEffort}）已不在可用选项中，请重新选择
          </p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="shrink-0"
            onClick={() => setReasoningPickerOpen(true)}
          >
            重新选择
          </Button>
        </div>
      )}
      {modelValue.type === 'provider' && (
        <div className="flex gap-3 px-4 py-3">
          <div className="min-w-0 flex-1">
            <span className="mb-2 block text-xs text-muted-foreground">接口协议</span>
            {protocolStale ? (
              <div className="rounded-[var(--radius)] border border-input px-3 py-2 text-sm">
                <div className="truncate">{modelApi ? formatModelApi(modelApi) : ''}</div>
                <div className="mt-1 text-xs text-amber-600">当前协议已不适用，请重新选择</div>
              </div>
            ) : availableModelApis.length <= 1 ? (
              <div className="flex h-11 items-center rounded-[var(--radius)] bg-muted/30 px-3 text-sm">
                {modelOptionsPending
                  ? '加载中…'
                  : availableModelApis[0]
                    ? formatModelApi(availableModelApis[0])
                    : '无兼容接口协议'}
              </div>
            ) : (
              <button
                type="button"
                className="flex h-11 w-full items-center justify-between rounded-[var(--radius)] border border-input px-3 text-sm"
                onClick={() => setModelApiPickerOpen(true)}
              >
                <span className="truncate">
                  {modelApi ? formatModelApi(modelApi) : '选择接口协议'}
                </span>
                <span aria-hidden="true">›</span>
              </button>
            )}
          </div>
          <div className="min-w-0 flex-1">
            <span className="mb-2 block text-xs text-muted-foreground">推理强度</span>
            <button
              type="button"
              className="flex h-11 w-full items-center justify-between rounded-[var(--radius)] border border-input px-3 text-sm disabled:opacity-50"
              disabled={!modelOptions}
              onClick={() => setReasoningPickerOpen(true)}
            >
              <span className="truncate">{reasoningEffort ?? '默认'}</span>
              <span aria-hidden="true">›</span>
            </button>
          </div>
        </div>
      )}
      {(modelOptions?.toolsModes?.length ?? 0) > 0 && (
        <div className="px-4 pb-3">
          <span className="mb-2 block text-xs text-muted-foreground">模式</span>
          <button
            type="button"
            className="flex h-11 w-full items-center justify-between rounded-[var(--radius)] border border-input px-3 text-sm"
            onClick={() => setToolsModePickerOpen(true)}
          >
            <span className="truncate">
              {effectiveToolsMode ? formatToolsMode(effectiveToolsMode) : null}
            </span>
            <span aria-hidden="true">›</span>
          </button>
        </div>
      )}
      {compactionVisible && compactionBounds && effectiveCompactionPercent !== null && (
        <div className="px-4 pb-3">
          <span className="mb-2 block text-xs text-muted-foreground">上下文压缩阈值</span>
          <button
            type="button"
            className="flex h-11 w-full items-center justify-between rounded-[var(--radius)] border border-input px-3 text-sm"
            onClick={openThresholdSheet}
          >
            <span className="truncate tabular-nums">
              {effectiveCompactionPercent}%
              {compactionIsDefault && (
                <span className="ml-2 text-xs font-normal text-muted-foreground">默认</span>
              )}
            </span>
            <span aria-hidden="true">›</span>
          </button>
          {windowTokens !== null && (
            <p className="mt-2 text-xs leading-5 text-muted-foreground">
              {formatCompactionSummary(
                runtimeType,
                windowTokens,
                effectiveCompactionPercent,
                compactionBounds.effectiveWindow ?? windowTokens,
              )}
            </p>
          )}
          {compactionAdjustedFromCopy && (
            <p className="mt-2 text-xs leading-5 text-amber-600">
              源 Agent 的 {copyCompactionPercent}% 超出可调范围，已按当前上限/默认创建。
            </p>
          )}
        </div>
      )}

      <PickerModal
        visible={modelApiPickerOpen}
        title="选择接口协议"
        items={availableModelApis.map((api) => ({
          id: api,
          label: formatModelApi(api),
          ...(api === recommendedModelApi ? { badge: '推荐' } : {}),
        }))}
        selectedId={modelApi}
        onSelect={(item) => {
          if (typeof item.id === 'string') setModelApi(item.id as ModelApi)
        }}
        onClose={() => setModelApiPickerOpen(false)}
      />
      <PickerModal
        visible={reasoningPickerOpen}
        title="选择推理强度"
        items={(modelValue.type === 'builtin'
          ? [null, ...availableBuiltinReasoningEfforts]
          : availableReasoningEfforts
        ).map((effort) => ({
          id: effort ?? 'default',
          label: effort ?? '默认',
        }))}
        selectedId={reasoningEffort ?? 'default'}
        onSelect={(item) => setReasoningEffort(item.id === 'default' ? null : String(item.id))}
        onClose={() => setReasoningPickerOpen(false)}
      />
      <PickerModal
        visible={toolsModePickerOpen}
        title="选择模式"
        items={(modelOptions?.toolsModes ?? []).map((mode) => ({
          id: mode,
          label: formatToolsMode(mode),
          subtitle: formatToolsModeDescription(mode),
        }))}
        selectedId={effectiveToolsMode}
        onSelect={(item) => setToolsMode(item.id as ToolsMode)}
        onClose={() => setToolsModePickerOpen(false)}
      />
      <Modal
        open={thresholdOpen}
        onOpenChange={setThresholdOpen}
        variant="content"
        // 滑块草稿还没点确认，点遮罩关闭会丢掉。
        maskClosable={false}
        title="上下文压缩阈值"
        description="上下文达到设定比例后自动压缩。"
        bodyClassName="px-0 py-0"
        footer={
          <Button size="lg" onClick={confirmThreshold}>
            确认
          </Button>
        }
      >
        <div className="px-6 pt-4 pb-6">
          <div className="py-2 text-center text-5xl font-semibold tabular-nums">
            {thresholdDraft}%
          </div>
          {contextCompactionPercent === null && !thresholdTouched && (
            <div className="pb-1 text-center text-xs text-muted-foreground">默认</div>
          )}
          {(thresholdDraft < 30 || thresholdDraft > 90) && (
            <p className="pb-1 text-center text-xs text-amber-600">
              当前 {thresholdDraft}% 超出可调范围（30–90%）
            </p>
          )}
          <Slider
            min={compactionBounds?.min ?? 30}
            max={compactionBounds?.max ?? 90}
            step={5}
            value={Math.min(
              compactionBounds?.max ?? 90,
              Math.max(compactionBounds?.min ?? 30, thresholdDraft),
            )}
            onValueChange={(value) => {
              setThresholdTouched(true)
              setThresholdDraft(value)
            }}
            aria-label="上下文压缩阈值"
            aria-valuetext={
              windowTokens === null
                ? `${thresholdDraft}%`
                : `${thresholdDraft}%，约 ${formatTokenCount(Math.floor((windowTokens * thresholdDraft) / 100))}`
            }
          />
          <div className="flex justify-between text-xs text-muted-foreground">
            <span>{compactionBounds?.min ?? 30}%</span>
            <span>{compactionBounds?.max ?? 90}%</span>
          </div>
          {windowTokens !== null && compactionBounds && (
            <p className="mt-4 border-t border-border pt-4 text-sm text-muted-foreground">
              {formatCompactionSummary(
                runtimeType,
                windowTokens,
                thresholdDraft,
                compactionBounds.effectiveWindow ?? windowTokens,
              )}
            </p>
          )}
        </div>
      </Modal>
    </>
  )
}
