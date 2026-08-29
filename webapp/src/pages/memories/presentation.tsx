import { Pencil } from 'lucide-react'
import { useState } from 'react'
import {
  Badge,
  Button,
  Card,
  CardContent,
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
  Input,
  Textarea,
} from '@/components/ui'
import { formatTaskReference } from '@/lib/display-labels'
import type { AgentMemoryView } from '@/lib/schemas/memories-api'
import { estimateTokens } from '@/lib/token-estimator'
import { cn } from '@/lib/utils'
import { useAgentStore } from '@/services/agent-store'
import { useRepoStore } from '@/services/repo-store'
import { useTaskStore } from '@/services/task-store'

export type MemoryEditorState =
  | { mode: 'add'; memory: null }
  | { mode: 'edit'; memory: AgentMemoryView }

export function MemoryCard({
  memory,
  busy,
  onEdit,
  onForget,
}: {
  memory: AgentMemoryView
  busy: boolean
  onEdit: () => void
  onForget: () => void
}) {
  return (
    <Card className={cn(memory.status === 'overflow' && 'border-amber-500/50 bg-amber-500/5')}>
      <CardContent className="p-4">
        <MemoryTitle memory={memory} />
        <MemoryMeta memory={memory} />
        <MemoryContent memory={memory} />
        <MemoryReinforceNotes memory={memory} />
        <div className="mt-4 flex justify-end gap-2">
          <Button variant="ghost" size="sm" disabled={busy} onClick={onEdit}>
            <Pencil size={15} className="mr-1" /> 编辑
          </Button>
          <Button variant="ghost" size="sm" disabled={busy} onClick={onForget}>
            忘记
          </Button>
        </div>
      </CardContent>
    </Card>
  )
}

export function MemoryTitle({ memory }: { memory: AgentMemoryView }) {
  return (
    <h3 className="mb-2 break-words text-base font-semibold leading-6">
      {memory.name ?? `未命名 Memory #${memory.id}`}
    </h3>
  )
}

export function MemoryReinforceNotes({ memory }: { memory: AgentMemoryView }) {
  const agents = useAgentStore((state) => state.agents)
  if (memory.reinforceNotes.length === 0) return null
  return (
    <div className="mt-3 space-y-2 border-l-2 border-primary/25 pl-3">
      {memory.reinforceNotes.map((note) => (
        <div key={`${note.agentId}-${note.createdAt}-${note.note}`}>
          <p className="whitespace-pre-wrap break-words text-sm leading-5">{note.note}</p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {agents.find((agent) => agent.id === note.agentId)?.name ?? '已删除 Agent'} ·{' '}
            {formatMemoryActivity(note.createdAt)}
          </p>
        </div>
      ))}
    </div>
  )
}

export function MemoryContent({ memory }: { memory: AgentMemoryView }) {
  const [expanded, setExpanded] = useState(false)
  const canCollapse = memory.content.length > 320
  const collapsed = canCollapse && !expanded

  return (
    <div className="mt-3">
      <div className={cn('relative', collapsed && 'max-h-36 overflow-hidden')}>
        <p className="whitespace-pre-wrap break-words text-sm leading-6">{memory.content}</p>
        {collapsed && (
          <div className="pointer-events-none absolute inset-x-0 bottom-0 h-12 bg-gradient-to-t from-background to-transparent" />
        )}
      </div>
      {canCollapse && (
        <button
          type="button"
          className="mt-1 min-h-8 text-xs font-medium text-primary"
          aria-label={`${expanded ? '收起' : '展开'} Memory`}
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? '收起全文' : `展开全文（约 ${memory.contentTokens.toLocaleString()} tokens）`}
        </button>
      )}
    </div>
  )
}

export function MemoryMeta({ memory }: { memory: AgentMemoryView }) {
  const agents = useAgentStore((state) => state.agents)
  const statusLabel =
    memory.status === 'active' ? '已注入' : memory.status === 'overflow' ? '未注入' : '已忘记'
  return (
    <div className="space-y-2 text-xs text-muted-foreground">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant={memory.status === 'active' ? 'secondary' : 'outline'}>{statusLabel}</Badge>
        <span>{memory.maintainedBy === 'human' ? 'Human 管理' : 'Agent 学习'}</span>
        <span>用于 {memory.usedTaskCount} 个任务</span>
        {memory.createdAgentId !== null && (
          <span>
            贡献 Agent{' '}
            {agents.find((agent) => agent.id === memory.createdAgentId)?.name ?? '已删除 Agent'}
          </span>
        )}
        {memory.rank !== null && <span>排序 {memory.rank}</span>}
      </div>
      <MemoryActivityMeta memory={memory} />
    </div>
  )
}

function MemoryActivityMeta({ memory }: { memory: AgentMemoryView }) {
  const tasks = useTaskStore((state) => state.taskById)
  const repos = useRepoStore((state) => state.repos)
  const sourceTask = memory.createdTaskId ? tasks[memory.createdTaskId] : undefined
  const sourceRepoName = sourceTask
    ? repos.find((repo) => repo.id === sourceTask.repoId)?.name
    : null
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <span>最近活跃 {formatMemoryActivity(memory.lastActivatedAt)}</span>
      {memory.createdTaskId && (
        <span>来源 Task {formatTaskReference(memory.createdTaskId, sourceRepoName)}</span>
      )}
    </div>
  )
}

function formatMemoryActivity(timestamp: number): string {
  const elapsedMs = Math.max(0, Date.now() - timestamp)
  const minutes = Math.floor(elapsedMs / 60_000)
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${minutes} 分钟前`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} 小时前`
  const days = Math.floor(hours / 24)
  if (days < 30) return `${days} 天前`
  return new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(timestamp)
}

export function MemoryEditor({
  editor,
  name,
  content,
  saving,
  onNameChange,
  onContentChange,
  onClose,
  onSave,
}: {
  editor: MemoryEditorState | null
  name: string
  content: string
  saving: boolean
  onNameChange: (name: string) => void
  onContentChange: (content: string) => void
  onClose: () => void
  onSave: () => void
}) {
  const nameTokens = estimateTokens(name)
  const nameInvalid = name.trim().length === 0 || nameTokens > 20
  return (
    <Drawer open={editor !== null} onOpenChange={(open) => !open && onClose()}>
      <DrawerContent>
        <DrawerHeader>
          <DrawerTitle>{editor?.mode === 'edit' ? '编辑 Memory' : '新增 Memory'}</DrawerTitle>
          <DrawerDescription className="mt-2">
            保存后由 Human 管理，Agent 不能自行修改或忘记。
          </DrawerDescription>
        </DrawerHeader>
        <div className="overflow-auto px-4 py-3">
          {editor?.mode === 'edit' && (
            <div className="mb-3 text-xs text-muted-foreground">
              <p className="mb-2 font-mono">ID {editor.memory.id}</p>
              <MemoryActivityMeta memory={editor.memory} />
            </div>
          )}
          <label className="mb-1.5 block text-sm font-medium" htmlFor="memory-name">
            Name
          </label>
          <Input
            id="memory-name"
            value={name}
            onChange={(event) => onNameChange(event.target.value)}
            placeholder="说明何时想起什么"
            aria-invalid={nameTokens > 20}
            autoFocus
          />
          <div className="mb-4 mt-1 flex justify-between gap-3 text-xs">
            <span className={nameTokens > 20 ? 'text-destructive' : 'text-muted-foreground'}>
              主张式短句，不要只写主题
            </span>
            <span className={nameTokens > 20 ? 'text-destructive' : 'text-muted-foreground'}>
              {nameTokens} / 20 tokens
            </span>
          </div>
          <label className="mb-1.5 block text-sm font-medium" htmlFor="memory-content">
            正文
          </label>
          <Textarea
            id="memory-content"
            value={content}
            onChange={(event) => onContentChange(event.target.value)}
            placeholder="写下值得影响 Agent 未来行为的长期认知"
            rows={6}
          />
        </div>
        <DrawerFooter>
          <Button onClick={onSave} disabled={saving || nameInvalid || content.trim().length === 0}>
            {saving ? '保存中…' : '保存'}
          </Button>
          <Button variant="ghost" onClick={onClose} disabled={saving}>
            取消
          </Button>
        </DrawerFooter>
      </DrawerContent>
    </Drawer>
  )
}
