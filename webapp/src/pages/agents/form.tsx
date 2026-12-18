/**
 * AgentForm — Agent 创建/编辑共用页面
 *
 * 路由 /agents/create 与 /agents/:id 渲染同一个组件：
 * 无 id = 创建（从 copySource 初始化）；有 id = 编辑（加载 Agent、自检、删除、复制）。
 *
 * 页面内的分区都拆在同目录：
 * - form-identity-fields / form-model-fields：字段渲染
 * - use-agent-form-target：电脑与编程引擎
 * - use-agent-model-values：模型字段值与候选
 * - use-agent-form-persistence：保存 / 删除 / 自检
 * - form-compaction：上下文压缩阈值纯函数
 */
import { Copy, Loader2 } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useLocation, useNavigate, useParams } from 'react-router'
import { useOptionalAppRuntime } from '@/app/app-controller'
import { AgentDetailActions } from '@/components/agents/agent-detail-actions'
import { AgentTestResultDrawer } from '@/components/agents/agent-test-result-drawer'
import { AntigravityLoginModal } from '@/components/antigravity-login-modal'
import { CodeBuddyLoginModal } from '@/components/codebuddy-login-modal'
import { DeletionImpactList } from '@/components/deletion-impact-list'
import { PageFooter } from '@/components/page-footer'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { PickerModal } from '@/components/picker-modal'
import { Button } from '@/components/ui'
import { Modal } from '@/components/ui/modal'
import { isRuntimeSelectable } from '@/lib/runtime-availability'
import { type AgentConfig, useAgentStore } from '@/services/agent-store'
import { tasksAffectedByAgent } from '@/services/deletion-impact'
import { parsePositiveIdParam } from '@/utils/task-id'
import { AgentDescriptionField, AgentNameOrderField } from './form-identity-fields'
import { AgentModelFields } from './form-model-fields'
import { AgentCreateTargetFields, AgentEditTargetFields } from './form-target-fields'
import { useAgentFormPersistence } from './use-agent-form-persistence'
import { useAgentFormTarget } from './use-agent-form-target'
import { type AgentModelValues, useAgentModelValues } from './use-agent-model-values'

/** 内置模型未登录时的登录弹层：按引擎选 CodeBuddy 或 Google Antigravity。 */
function BuiltinLoginModal({ model }: { model: AgentModelValues }) {
  if (model.loginComputerId === null) return null
  if (model.runtimeType !== 'antigravity' && model.runtimeType !== 'codebuddy') return null
  if (model.runtimeType === 'antigravity') {
    return (
      <AntigravityLoginModal
        open={model.builtinLoginOpen}
        onOpenChange={model.setBuiltinLoginOpen}
        computerId={model.loginComputerId}
        onSucceeded={model.handleBuiltinLoggedIn}
      />
    )
  }
  return (
    <CodeBuddyLoginModal
      open={model.builtinLoginOpen}
      onOpenChange={model.setBuiltinLoginOpen}
      computerId={model.loginComputerId}
      onVerify={model.verifyRuntimeLogin}
      onSucceeded={model.handleBuiltinLoggedIn}
    />
  )
}

export function AgentForm() {
  const { id: idParam } = useParams<{ id: string }>()
  const isEdit = idParam !== undefined
  const id = parsePositiveIdParam(idParam)
  const navigate = useNavigate()
  const runtime = useOptionalAppRuntime()
  const location = useLocation()
  const copySource = (location.state as { copyFrom?: AgentConfig } | null)?.copyFrom

  const agents = useAgentStore((state) => state.agents)
  const myUserId = runtime?.user?.id
  const isSuperAdmin = runtime?.user?.isSuperAdmin === true
  const agent = agents.find((item) => item.id === id)

  const target = useAgentFormTarget({ isEdit, agent, copySource, myUserId, isSuperAdmin })
  const model = useAgentModelValues({
    isEdit,
    agent,
    copySource,
    computerId: isEdit ? agent?.computerId : (target.createComputerId ?? undefined),
    runtimeType: isEdit ? (agent?.runtimeType ?? '') : target.createRuntimeType,
    editRuntimeAvailable:
      target.editRuntimeInfo?.registered === true &&
      target.editRuntimeInfo.availability === 'available',
    runtimeInfoLoading: isEdit ? target.editRuntimeLoading : target.loadingRuntimes,
    targetOwnerId: target.targetOwnerId,
    myUserId,
    isSuperAdmin,
  })

  // ── 表单状态：创建态从 copySource 初始化，编辑态由 service 实体重灌 ──
  const [name, setName] = useState(() => agent?.name ?? '')
  const [description, setDescription] = useState(
    () => agent?.description ?? copySource?.description ?? '',
  )
  const [order, setOrder] = useState(() =>
    agent
      ? agent.order != null
        ? String(agent.order)
        : ''
      : copySource?.order === null || copySource?.order === undefined
        ? ''
        : String(copySource.order),
  )
  const hydratedAgentId = useRef<number | null>(null)

  const normalizedName = name.trim()
  const nameDuplicate = agents.some(
    (item) => item.name.toLocaleLowerCase() === normalizedName.toLocaleLowerCase(),
  )

  const persistence = useAgentFormPersistence({
    isEdit,
    agent,
    name,
    description,
    order,
    normalizedName,
    nameDuplicate,
    target,
    model,
    resetHydrationGuard: () => {
      hydratedAgentId.current = null
    },
  })

  useEffect(() => {
    if (!isEdit || !agent || hydratedAgentId.current === agent.id) return
    hydratedAgentId.current = agent.id
    setName(agent.name)
    setDescription(agent.description ?? '')
    setOrder(agent.order != null ? String(agent.order) : '')
    model.hydrate(agent)
  }, [agent, isEdit, model.hydrate])

  const copyInitialized = useRef(false)
  useEffect(() => {
    if (isEdit || !copySource || copyInitialized.current) return
    copyInitialized.current = true
    void target.fetchCreateRuntimeInfo(copySource.computerId).then((available) => {
      if (!available) return
      const sourceRuntime = available.find(
        (runtimeInfo) => runtimeInfo.type === copySource.runtimeType,
      )
      if (!sourceRuntime || !isRuntimeSelectable(sourceRuntime)) {
        target.setCreateRuntimeError('源智能体的编程引擎当前不可用，请重新选择编程引擎')
        return
      }
      void model.loadCreateModelOptions(copySource.computerId, copySource.runtimeType, true)
    })
  }, [
    copySource,
    isEdit,
    model.loadCreateModelOptions,
    target.fetchCreateRuntimeInfo,
    target.setCreateRuntimeError,
  ])

  useEffect(() => {
    if (!isEdit || agent?.computerId === undefined || agent.runtimeType === undefined) return
    void model.loadEditModelOptions(agent.computerId, agent.runtimeType)
  }, [agent?.computerId, agent?.runtimeType, isEdit, model.loadEditModelOptions])

  function handleComputerChange(targetComputerId: number) {
    target.handleComputerChange(targetComputerId)
    model.resetForTargetChange()
  }

  function handleRuntimeChange(rt: string) {
    target.setCreateRuntimeType(rt)
    model.handleRuntimeTypeChange(rt)
    if (target.createComputerId !== null) {
      void model.loadCreateModelOptions(target.createComputerId, rt)
    }
  }

  const hasChanges =
    isEdit && agent
      ? name.trim() !== agent.name ||
        description !== agent.description ||
        model.modelSelectionChanged ||
        model.contextCompactionPercent !== agent.contextCompactionPercent ||
        model.effectiveToolsMode !== (agent.toolsMode ?? model.defaultToolsMode) ||
        order !== (agent.order != null ? String(agent.order) : '')
      : false

  const canCreate =
    target.createComputerId !== null &&
    normalizedName.length > 0 &&
    !nameDuplicate &&
    !!target.createRuntimeType &&
    target.createRuntimeInfos.some(
      (runtimeInfo) =>
        runtimeInfo.type === target.createRuntimeType && isRuntimeSelectable(runtimeInfo),
    ) &&
    (model.modelValue.type === 'provider'
      ? model.modelValue.providerId !== null &&
        model.modelValue.modelId !== null &&
        !model.protocolInvalid
      : !model.builtinSelectionInvalid && !model.builtinEffortInvalid) &&
    !persistence.saving

  const orderDisabled = isEdit && (persistence.saving || persistence.deleting)

  if (isEdit) {
    if (!agent) {
      return (
        <PageLayout>
          <PageHeader title="智能体" backButton="/agents" />
          <div className="flex-1 flex flex-col items-center justify-center px-6 gap-3">
            <p className="text-muted-foreground text-sm">智能体不存在</p>
            <Button variant="ghost" size="sm" onClick={() => navigate('/agents')}>
              返回列表
            </Button>
          </div>
        </PageLayout>
      )
    }

    return (
      <PageLayout>
        <PageHeader
          title={agent.name}
          backButton="/agents"
          rightAction={
            <Button
              variant="outline"
              size="sm"
              aria-label="复制智能体"
              onClick={() => navigate('/agents/create', { state: { copyFrom: agent } })}
            >
              <Copy size={16} className="mr-1" />
              复制
            </Button>
          }
        />
        <div className="flex-1 overflow-auto">
          <fieldset
            disabled={!target.canManageAgent}
            className="mt-2 min-w-0 divide-y divide-border"
          >
            <AgentNameOrderField
              isEdit
              name={name}
              onNameChange={setName}
              nameDuplicate={nameDuplicate}
              agentId={agent.id}
              autoFocusName={false}
              order={order}
              onOrderChange={setOrder}
              orderDisabled={orderDisabled}
            />

            <AgentEditTargetFields agent={agent} target={target} />

            <AgentDescriptionField description={description} onDescriptionChange={setDescription} />

            <AgentModelFields model={model} isEdit />
          </fieldset>
        </div>

        <AgentDetailActions
          error={persistence.error}
          saving={persistence.saving}
          deleting={persistence.deleting}
          testing={persistence.testing}
          hasChanges={hasChanges && model.canSaveEdit}
          canTest={target.canTest}
          canManage={target.canManageAgent}
          onSave={persistence.handleSave}
          onTest={persistence.handleTest}
          onDelete={() => void persistence.openDeleteSheet()}
        />

        <Modal
          open={persistence.deleteSheetOpen}
          onOpenChange={persistence.setDeleteSheetOpen}
          variant="confirm"
          busy={persistence.deleting}
          title={`删除「${agent.name}」`}
          description="删除后无法恢复；历史任务、事件和对话仍会保留。"
          bodyClassName="px-0 pb-0"
          footer={
            <>
              <Button
                variant="destructive"
                size="lg"
                onClick={persistence.handleDelete}
                disabled={
                  persistence.deleting ||
                  persistence.impactLoading ||
                  Boolean(persistence.impactError)
                }
              >
                {persistence.deleting ? '删除中…' : '删除'}
              </Button>
              <Button
                variant="outline"
                size="lg"
                onClick={() => persistence.setDeleteSheetOpen(false)}
              >
                取消
              </Button>
            </>
          }
        >
          <DeletionImpactList
            loading={persistence.impactLoading}
            error={persistence.impactError}
            sections={[
              {
                title: '受影响的开放任务',
                items: tasksAffectedByAgent(agent.id, Object.values(persistence.taskById)),
              },
            ]}
          />
        </Modal>

        <AgentTestResultDrawer
          open={persistence.testDrawerOpen}
          onOpenChange={persistence.setTestDrawerOpen}
          result={persistence.testResult}
        />

        <BuiltinLoginModal model={model} />
      </PageLayout>
    )
  }

  return (
    <PageLayout>
      <PageHeader title="创建智能体" backButton />

      <div className="flex-1 overflow-auto">
        <div className="mt-2 divide-y divide-border">
          <AgentNameOrderField
            isEdit={false}
            name={name}
            onNameChange={setName}
            nameDuplicate={nameDuplicate}
            agentId={undefined}
            autoFocusName={Boolean(copySource)}
            order={order}
            onOrderChange={setOrder}
            orderDisabled={false}
          />

          <AgentCreateTargetFields
            target={target}
            onOpenComputerPicker={() => target.setShowComputerPicker(true)}
            onOpenRuntimePicker={() => target.setShowRuntimePicker(true)}
          />

          <AgentDescriptionField description={description} onDescriptionChange={setDescription} />

          <AgentModelFields model={model} isEdit={false} />
        </div>
      </div>

      <PageFooter>
        <Button
          variant="primary"
          size="lg"
          className="w-full"
          onClick={persistence.handleSave}
          disabled={!canCreate}
        >
          {persistence.saving && <Loader2 size={16} className="animate-spin mr-1.5" />}
          创建
        </Button>
      </PageFooter>

      <PickerModal
        visible={target.showComputerPicker}
        title="选择电脑"
        items={target.availableComputers.map((computer) => ({
          id: computer.id,
          label: computer.name,
          subtitle: undefined,
        }))}
        selectedId={target.createComputerId}
        onSelect={(item) => {
          if (typeof item.id === 'number') handleComputerChange(item.id)
        }}
        onClose={() => target.setShowComputerPicker(false)}
      />

      <PickerModal
        visible={target.showRuntimePicker}
        title="选择编程引擎"
        items={target.createRuntimeItems}
        selectedId={target.createRuntimeType}
        onSelect={(item) => {
          if (typeof item.id === 'string') handleRuntimeChange(item.id)
        }}
        onClose={() => target.setShowRuntimePicker(false)}
      />

      <BuiltinLoginModal model={model} />
    </PageLayout>
  )
}
