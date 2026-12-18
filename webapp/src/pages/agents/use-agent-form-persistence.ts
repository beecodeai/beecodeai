/**
 * Agent 表单的保存、删除与自检：会写数据或不可撤销的动作。
 *
 * 值与校验来自 use-agent-model-values / use-agent-form-target 与页面上的基本字段；
 * 页面只负责渲染与把结果接到弹层。
 */
import { useState } from 'react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { errorText } from '@/lib/sdk'
import type { SelfTestResult } from '@/lib/sdk/index.js'
import { getClient } from '@/services/agent-client'
import { type AgentConfig, useAgentStore } from '@/services/agent-store'
import { useProviderStore } from '@/services/provider-store'
import { useTaskStore } from '@/services/task-store'
import type { AgentFormTarget } from './use-agent-form-target'
import type { AgentModelValues } from './use-agent-model-values'

interface AgentFormPersistenceInput {
  isEdit: boolean
  agent: AgentConfig | undefined
  name: string
  description: string
  order: string
  normalizedName: string
  nameDuplicate: boolean
  target: AgentFormTarget
  model: AgentModelValues
  /** 保存后清掉 hydration 守卫，让服务端实体重灌表单以清除 dirty。 */
  resetHydrationGuard: () => void
}

export function useAgentFormPersistence({
  isEdit,
  agent,
  name,
  description,
  order,
  normalizedName,
  nameDuplicate,
  target,
  model,
  resetHydrationGuard,
}: AgentFormPersistenceInput) {
  const navigate = useNavigate()
  const agents = useAgentStore((state) => state.agents)
  const addAgent = useAgentStore((state) => state.addAgent)
  const updateAgent = useAgentStore((state) => state.updateAgent)
  const removeAgent = useAgentStore((state) => state.removeAgent)
  const providerCount = useProviderStore((state) => state.providers.length)
  const taskById = useTaskStore((state) => state.taskById)
  const refreshTaskLists = useTaskStore((state) => state.refreshTaskLists)

  const {
    modelValue,
    modelApi,
    reasoningEffort,
    effectiveToolsMode,
    defaultToolsMode,
    protocolInvalid,
    modelSelectionChanged,
    normalizedCompactionPercent,
    runtimeType,
  } = model
  const { createComputerId, createRuntimeType } = target

  const [saving, setSaving] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [error, setError] = useState('')
  const [deleteSheetOpen, setDeleteSheetOpen] = useState(false)
  const [impactLoading, setImpactLoading] = useState(false)
  const [impactError, setImpactError] = useState('')
  const [testing, setTesting] = useState(false)
  const [testDrawerOpen, setTestDrawerOpen] = useState(false)
  const [testResult, setTestResult] = useState<SelfTestResult | null>(null)

  async function handleSave() {
    if (isEdit) {
      if (!agent) return
      if (
        modelSelectionChanged &&
        modelValue.type === 'provider' &&
        (modelValue.providerId === null || modelValue.modelId === null || protocolInvalid)
      ) {
        setError('请选择可用的自配模型和接口协议')
        return
      }
      setSaving(true)
      setError('')
      try {
        const orderValue = order.trim() ? Number(order) : null
        await updateAgent(agent.id, {
          ...(name.trim() !== agent.name ? { name: name.trim() } : {}),
          ...(description !== agent.description ? { description } : {}),
          ...(order !== (agent.order != null ? String(agent.order) : '')
            ? { order: orderValue }
            : {}),
          ...(modelSelectionChanged
            ? {
                providerId: modelValue.type === 'provider' ? modelValue.providerId : null,
                builtinModel: modelValue.type === 'builtin' ? modelValue.builtinModel : '',
                modelId: modelValue.type === 'provider' ? modelValue.modelId : null,
                modelApi: modelValue.type === 'provider' ? modelApi : null,
                reasoningEffort:
                  modelValue.type === 'builtin'
                    ? runtimeType === 'antigravity'
                      ? reasoningEffort
                      : null
                    : reasoningEffort,
              }
            : {}),
          // 工具模式独立于模型选择：null 与 runtime 默认一致，归一化后比较，避免多发字段。
          ...(effectiveToolsMode !== (agent.toolsMode ?? defaultToolsMode)
            ? { toolsMode: effectiveToolsMode }
            : {}),
          ...(normalizedCompactionPercent !== (agent.contextCompactionPercent ?? null)
            ? { contextCompactionPercent: normalizedCompactionPercent }
            : {}),
        })
        // 保存后留在本页；清掉 hydration 守卫，用服务端实体重灌表单以清除 dirty
        resetHydrationGuard()
        toast.success('保存成功')
      } catch (e) {
        setError(errorText(e))
      } finally {
        setSaving(false)
      }
      return
    }

    if (!normalizedName || nameDuplicate || createComputerId === null) return
    if (
      modelValue.type === 'provider' &&
      (modelValue.providerId === null || modelValue.modelId === null || protocolInvalid)
    )
      return
    setSaving(true)
    try {
      const created = await addAgent({
        name: normalizedName,
        computerId: createComputerId,
        description: description || undefined,
        providerId:
          modelValue.type === 'provider' ? (modelValue.providerId ?? undefined) : undefined,
        builtinModel: modelValue.type === 'builtin' ? modelValue.builtinModel : '',
        modelId: modelValue.type === 'provider' ? modelValue.modelId : null,
        modelApi: modelValue.type === 'provider' ? modelApi : null,
        reasoningEffort:
          modelValue.type === 'builtin'
            ? createRuntimeType === 'antigravity'
              ? reasoningEffort
              : null
            : reasoningEffort,
        toolsMode: effectiveToolsMode,
        contextCompactionPercent: normalizedCompactionPercent,
        runtimeType: createRuntimeType,
        order: order.trim() ? Number(order) : null,
      })
      toast.success('智能体已创建')
      navigate(`/agents/${created.id}`, { replace: true })
    } catch {
      throw new Error('创建失败')
    } finally {
      setSaving(false)
    }
  }

  async function handleDelete() {
    if (!agent) return
    setDeleting(true)
    setError('')
    try {
      await removeAgent(agent.id)
      toast.success('智能体已删除')
      const remaining = agents.filter((item) => item.id !== agent.id)
      if (remaining.length === 0) {
        // 最后一个智能体：有模型配置回任务页用“添加智能体”，没有配置才进首跑。
        navigate(providerCount > 0 ? '/home/tasks' : '/home', { replace: true })
        return
      }
      navigate('/agents', { replace: true })
    } catch (e) {
      setError(errorText(e))
    } finally {
      setDeleting(false)
    }
  }

  async function openDeleteSheet() {
    if (!agent) return
    setDeleteSheetOpen(true)
    setImpactLoading(true)
    setImpactError('')
    try {
      await refreshTaskLists({ throwOnError: true })
    } catch (cause) {
      setImpactError(errorText(cause))
    } finally {
      setImpactLoading(false)
    }
  }

  async function handleTest() {
    if (!agent) return
    setTesting(true)
    setError('')
    try {
      const client = getClient()
      if (!client) {
        setError('未连接服务器')
        return
      }
      const result = await client.agent.selfTest({ id: agent.id })
      setTestResult(result)
      setTestDrawerOpen(true)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setTesting(false)
    }
  }

  return {
    taskById,
    saving,
    deleting,
    error,
    setError,
    deleteSheetOpen,
    setDeleteSheetOpen,
    impactLoading,
    impactError,
    testing,
    testDrawerOpen,
    setTestDrawerOpen,
    testResult,
    handleSave,
    handleDelete,
    openDeleteSheet,
    handleTest,
  }
}
