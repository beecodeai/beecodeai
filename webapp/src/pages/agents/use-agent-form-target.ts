/**
 * Agent 表单的目标侧数据：电脑列表、创建态的电脑/编程引擎选择，以及编辑态的引擎状态。
 *
 * 只负责「选中哪台电脑、哪个编程引擎」；模型候选与模型字段值见 use-agent-model-values.ts，
 * 保存/删除/自检见 use-agent-form-persistence.ts。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { PickerItem } from '@/components/picker-modal'
import { isRuntimeSelectable, runtimeAvailabilityText } from '@/lib/runtime-availability'
import { getRuntimeLabel } from '@/lib/runtime-labels'
import type { RuntimeInfo } from '@/lib/schemas/computer-capabilities'
import { getClient } from '@/services/agent-client'
import { type AgentConfig, useAgentStore } from '@/services/agent-store'
import { useComputerStore } from '@/services/computer-store'
import { useRuntimeInfoStore } from '@/services/runtime-info-store'
import { getRuntimeErrorMessage } from './form-runtime-error'

interface AgentFormTargetInput {
  isEdit: boolean
  agent: AgentConfig | undefined
  copySource: AgentConfig | undefined
  myUserId: number | undefined
  isSuperAdmin: boolean
}

export function useAgentFormTarget({
  isEdit,
  agent,
  copySource,
  myUserId,
  isSuperAdmin,
}: AgentFormTargetInput) {
  const fetchAgents = useAgentStore((state) => state.fetchAgents)
  const computers = useComputerStore((state) => state.computers)
  const fetchComputers = useComputerStore((state) => state.fetchComputers)
  const availableComputers = computers.filter((computer) => computer.deletedAt === null)
  const itemsByComputerId = useRuntimeInfoStore((state) => state.statusItemsByComputerId)
  const loadingByComputerId = useRuntimeInfoStore((state) => state.statusLoadingByComputerId)
  const errorByComputerId = useRuntimeInfoStore((state) => state.statusErrorByComputerId)
  const fetchRuntimeInfos = useRuntimeInfoStore((state) => state.fetchRuntimeInfos)

  const editComputerId = agent?.computerId
  const editRuntimeType = agent?.runtimeType
  const editRuntimeInfos =
    editComputerId !== undefined ? itemsByComputerId[editComputerId] : undefined
  const editRuntimeInfo = editRuntimeInfos?.find((item) => item.type === editRuntimeType)
  const editRuntimeLoading = agent ? loadingByComputerId[agent.computerId] === true : false
  const editStoreError = agent ? errorByComputerId[agent.computerId] : null

  // 控制 = owner + 超管；非 owner 对他人 Agent 只读，且不拉取设备内省的 runtimeInfo/modelOptions
  const agentComputer = computers.find((computer) => computer.id === agent?.computerId)
  const canManageAgent =
    !isEdit ||
    isSuperAdmin ||
    (agentComputer?.ownerUserId != null && agentComputer.ownerUserId === myUserId)

  // ── 创建态：本地选择 Computer / Runtime ──
  const [createComputerId, setCreateComputerId] = useState<number | null>(
    copySource?.computerId ?? null,
  )
  const [showComputerPicker, setShowComputerPicker] = useState(false)
  const [createRuntimeType, setCreateRuntimeType] = useState(copySource?.runtimeType ?? '')
  const [showRuntimePicker, setShowRuntimePicker] = useState(false)
  const [loadingRuntimes, setLoadingRuntimes] = useState(false)
  const [createRuntimeError, setCreateRuntimeError] = useState('')
  const [createRuntimeInfos, setCreateRuntimeInfos] = useState<RuntimeInfo[]>([])
  const runtimeRequestGeneration = useRef(0)

  useEffect(() => {
    if (isEdit) fetchAgents()
    if (computers.length === 0) void fetchComputers()
    if (canManageAgent && agent?.computerId !== undefined) {
      void fetchRuntimeInfos(agent.computerId, { view: 'status' })
    }
  }, [
    agent?.computerId,
    canManageAgent,
    computers.length,
    fetchAgents,
    fetchComputers,
    fetchRuntimeInfos,
    isEdit,
  ])

  const fetchCreateRuntimeInfo = useCallback(
    async (targetComputerId: number): Promise<RuntimeInfo[] | null> => {
      const generation = ++runtimeRequestGeneration.current
      setCreateRuntimeInfos([])
      setCreateRuntimeError('')
      setLoadingRuntimes(true)
      try {
        const client = getClient()
        if (!client) throw new Error('未连接服务器')
        const info = await client.computer.runtimeInfo({ id: targetComputerId, view: 'status' })
        if (generation !== runtimeRequestGeneration.current) return null
        setCreateRuntimeInfos(info.items)
        return info.items
      } catch (cause) {
        if (generation !== runtimeRequestGeneration.current) return null
        setCreateRuntimeError(getRuntimeErrorMessage(cause))
        return null
      } finally {
        if (generation === runtimeRequestGeneration.current) setLoadingRuntimes(false)
      }
    },
    [],
  )

  function handleComputerChange(targetComputerId: number) {
    setCreateComputerId(targetComputerId)
    setCreateRuntimeType('')
    setCreateRuntimeError('')
    // 换电脑后模型候选与已选模型由调用方复位（见 form.tsx 的 handleComputerChange）。
    void fetchCreateRuntimeInfo(targetComputerId)
  }

  const createRuntimeItems: PickerItem[] = createRuntimeInfos.map((runtime) => {
    const selectable = isRuntimeSelectable(runtime)
    return {
      id: runtime.type,
      label: getRuntimeLabel(runtime.type),
      subtitle: selectable ? runtimeAvailabilityText(runtime) : undefined,
      disabled: !selectable,
      disabledDescription: selectable ? undefined : runtimeAvailabilityText(runtime),
    }
  })

  const targetComputerId = isEdit ? editComputerId : (createComputerId ?? undefined)
  const targetOwnerId =
    computers.find((computer) => computer.id === targetComputerId)?.ownerUserId ?? myUserId
  const isBuiltinRuntime =
    editRuntimeInfo?.registered === true &&
    editRuntimeInfo.availability === 'available' &&
    editRuntimeInfo.supportsBuiltinModels === true
  const runtimeMetadataReady =
    editRuntimeInfos !== undefined && !editRuntimeLoading && !editStoreError
  const canTest =
    runtimeMetadataReady &&
    editRuntimeInfo?.registered === true &&
    editRuntimeInfo.availability === 'available' &&
    (!!agent?.providerId || (!agent?.providerId && isBuiltinRuntime))

  return {
    computers,
    availableComputers,
    canManageAgent,
    targetOwnerId,
    editRuntimeInfo,
    editRuntimeInfos,
    editRuntimeLoading,
    editStoreError,
    runtimeMetadataReady,
    isBuiltinRuntime,
    canTest,
    createComputerId,
    createRuntimeType,
    createRuntimeInfos,
    loadingRuntimes,
    createRuntimeError,
    setCreateRuntimeError,
    setCreateRuntimeType,
    showComputerPicker,
    setShowComputerPicker,
    showRuntimePicker,
    setShowRuntimePicker,
    createRuntimeItems,
    handleComputerChange,
    fetchCreateRuntimeInfo,
    fetchRuntimeInfos,
  }
}

export type AgentFormTarget = ReturnType<typeof useAgentFormTarget>
