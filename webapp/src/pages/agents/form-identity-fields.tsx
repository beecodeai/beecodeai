/**
 * Agent 表单的基本字段：名称、排序、描述。创建态与编辑态共用。
 */
import { Minus, Plus } from 'lucide-react'
import { FormField, Input, Textarea } from '@/components/ui'

interface AgentNameOrderFieldProps {
  isEdit: boolean
  name: string
  onNameChange: (value: string) => void
  nameDuplicate: boolean
  agentId: number | undefined
  /** 从「复制智能体」进来时自动聚焦名称，省一次点击。 */
  autoFocusName: boolean
  order: string
  onOrderChange: (value: string) => void
  /** 编辑态保存/删除进行中时禁用排序调整。 */
  orderDisabled: boolean
}

export function AgentNameOrderField({
  isEdit,
  name,
  onNameChange,
  nameDuplicate,
  agentId,
  autoFocusName,
  order,
  onOrderChange,
  orderDisabled,
}: AgentNameOrderFieldProps) {
  return (
    <div className="flex gap-3 px-4 py-3">
      <label htmlFor="agent-name" className="min-w-0 flex-1">
        <span className="mb-2 block text-xs text-muted-foreground">
          名称<span className="ml-0.5 text-destructive">*</span>
        </span>
        <Input
          id="agent-name"
          type={isEdit ? undefined : 'text'}
          value={name}
          onChange={(e) => onNameChange(e.target.value)}
          placeholder={isEdit ? undefined : '例如：代码助手'}
          autoComplete={isEdit ? undefined : 'off'}
          autoFocus={autoFocusName}
          error={!isEdit && nameDuplicate ? '该名称已存在' : undefined}
        />
        {isEdit && <p className="mt-1 text-xs text-muted-foreground">智能体 ID：{agentId}</p>}
      </label>
      <div className="w-32 shrink-0">
        <label htmlFor="agent-order" className="mb-2 block text-xs text-muted-foreground">
          排序
        </label>
        <span className="flex h-11 overflow-hidden rounded-[var(--radius)] border border-input bg-background focus-within:ring-2 focus-within:ring-ring">
          <button
            type="button"
            aria-label="排序减一"
            className="flex w-10 shrink-0 items-center justify-center border-r border-input text-muted-foreground active:bg-muted"
            onClick={() => onOrderChange(String((Number(order) || 0) - 1))}
            disabled={orderDisabled}
          >
            <Minus size={16} />
          </button>
          <input
            id="agent-order"
            type="number"
            step="1"
            value={order}
            onChange={(event) => onOrderChange(event.target.value)}
            aria-label="排序"
            disabled={orderDisabled}
            className="min-w-0 flex-1 bg-transparent px-1 text-center text-base outline-none [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
          />
          <button
            type="button"
            aria-label="排序加一"
            className="flex w-10 shrink-0 items-center justify-center border-l border-input text-muted-foreground active:bg-muted"
            onClick={() => onOrderChange(String((Number(order) || 0) + 1))}
            disabled={orderDisabled}
          >
            <Plus size={16} />
          </button>
        </span>
      </div>
    </div>
  )
}

interface AgentDescriptionFieldProps {
  description: string
  onDescriptionChange: (value: string) => void
}

export function AgentDescriptionField({
  description,
  onDescriptionChange,
}: AgentDescriptionFieldProps) {
  return (
    <FormField label="描述">
      <Textarea
        value={description}
        onChange={(e) => onDescriptionChange(e.target.value)}
        placeholder="可选，智能体的描述信息"
        className="min-h-[120px]"
        autoHeight
      />
    </FormField>
  )
}
