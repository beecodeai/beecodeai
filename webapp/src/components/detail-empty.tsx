/**
 * DetailEmpty — 大屏三段式右栏空态
 *
 * 中列已选中任务 / 我的、但右栏还没有具体内容时显示。
 */
import { ListTodo, Settings } from 'lucide-react'

interface EmptyStateProps {
  icon: typeof ListTodo
  title: string
  description: string
  /** 可选的起步引导，一行小字 */
  hint?: string
}

function EmptyState({ icon: Icon, title, description, hint }: EmptyStateProps) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
      <div className="flex h-16 w-16 items-center justify-center rounded-2xl bg-muted">
        <Icon size={30} className="text-muted-foreground/50" />
      </div>
      <p className="text-[15px] font-medium text-foreground">{title}</p>
      <p className="text-sm text-muted-foreground">{description}</p>
      {hint && <p className="text-xs text-muted-foreground/70">{hint}</p>}
    </div>
  )
}

export function TaskDetailEmpty() {
  return (
    <EmptyState
      icon={ListTodo}
      title="选择一个任务查看详情"
      description="左侧列表会一直保留，切换任务无需返回"
    />
  )
}

export function SettingsEmpty() {
  return (
    <EmptyState
      icon={Settings}
      title="从左侧选择一项设置"
      description="在这里管理你的电脑、智能体、模型、代码库和凭证"
      hint="第一次使用？先添加电脑，再创建智能体"
    />
  )
}
