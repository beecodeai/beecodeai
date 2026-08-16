import { ChevronDown, ChevronRight, Pencil, Plus, RotateCcw, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useParams } from 'react-router'
import { toast } from 'sonner'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import {
  Badge,
  Button,
  Card,
  CardContent,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
  Textarea,
} from '@/components/ui'
import type {
  AgentMemoryMutationState,
  AgentMemoryState,
  AgentMemoryView,
} from '@/lib/schemas/memories-api'
import { cn } from '@/lib/utils'
import { getClient } from '@/services/agent-client'
import { parsePositiveIdParam } from '@/utils/task-id'

type EditorState = { mode: 'add'; memory: null } | { mode: 'edit'; memory: AgentMemoryView }

export function AgentMemories() {
  const { id: agentIdParam } = useParams<{ id: string }>()
  const agentId = parsePositiveIdParam(agentIdParam)
  const [state, setState] = useState<AgentMemoryState | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [busyId, setBusyId] = useState<number | null>(null)
  const [editor, setEditor] = useState<EditorState | null>(null)
  const [editorContent, setEditorContent] = useState('')
  const [saving, setSaving] = useState(false)
  const [forgottenOpen, setForgottenOpen] = useState(false)
  const [purgeTarget, setPurgeTarget] = useState<AgentMemoryView | null>(null)

  const load = useCallback(async () => {
    if (!agentId) return
    setLoading(true)
    setError('')
    try {
      const client = getClient()
      if (!client) throw new Error('未连接 Server')
      setState(await client.memory.list({ agentId: agentId }))
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Memory 加载失败')
    } finally {
      setLoading(false)
    }
  }, [agentId])

  useEffect(() => {
    void load()
  }, [load])

  const current = useMemo(
    () => state?.items.filter((memory) => memory.status !== 'forgotten') ?? [],
    [state],
  )
  const forgotten = useMemo(
    () => state?.items.filter((memory) => memory.status === 'forgotten') ?? [],
    [state],
  )
  const activeCount = current.filter((memory) => memory.status === 'active').length
  const overflowCount = current.length - activeCount

  function applyMutation(next: AgentMemoryMutationState) {
    setState({ effectiveContext: next.effectiveContext, items: next.items })
  }

  async function mutate(
    memoryId: number,
    action: () => Promise<AgentMemoryMutationState>,
    success: string,
  ) {
    setBusyId(memoryId)
    try {
      applyMutation(await action())
      toast.success(success)
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : '操作失败')
    } finally {
      setBusyId(null)
    }
  }

  function openAdd() {
    setEditor({ mode: 'add', memory: null })
    setEditorContent('')
  }

  function openEdit(memory: AgentMemoryView) {
    setEditor({ mode: 'edit', memory })
    setEditorContent(memory.content)
  }

  async function saveEditor() {
    const content = editorContent.trim()
    if (!agentId || !editor || !content) return
    const client = getClient()
    if (!client) {
      toast.error('未连接 Server')
      return
    }
    setSaving(true)
    try {
      const next =
        editor.mode === 'add'
          ? await client.memory.add({ agentId: agentId, contents: [content] })
          : await client.memory.edit({ agentId: agentId, id: editor.memory.id, content })
      applyMutation(next)
      setEditor(null)
      toast.success(editor.mode === 'add' ? 'Memory 已新增' : 'Memory 已更新')
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : '保存失败')
    } finally {
      setSaving(false)
    }
  }

  async function forgetMemory(memory: AgentMemoryView) {
    if (!agentId) return
    const client = getClient()
    if (!client) return
    setBusyId(memory.id)
    try {
      applyMutation(await client.memory.forget({ agentId: agentId, ids: [memory.id] }))
      toast.success('Memory 已忘记，可在列表底部恢复', {
        action: {
          label: '撤销',
          onClick: () => {
            void client.memory
              .restore({ agentId: agentId, ids: [memory.id] })
              .then(applyMutation)
              .catch((cause: unknown) =>
                toast.error(cause instanceof Error ? cause.message : '恢复失败'),
              )
          },
        },
      })
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : '忘记失败')
    } finally {
      setBusyId(null)
    }
  }

  return (
    <PageLayout>
      <PageHeader
        title="Memory"
        backButton={agentId ? `/agents/${agentId}` : '/agents'}
        rightAction={
          <Button size="sm" onClick={openAdd} disabled={!state}>
            <Plus size={16} className="mr-1" /> 新增
          </Button>
        }
      />

      <div className="flex-1 overflow-auto px-4 py-4">
        {loading && <p className="py-12 text-center text-sm text-muted-foreground">正在加载…</p>}
        {!loading && error && (
          <div className="py-12 text-center">
            <p className="mb-3 text-sm text-destructive">{error}</p>
            <Button variant="outline" size="sm" onClick={() => void load()}>
              重试
            </Button>
          </div>
        )}

        {!loading && state && (
          <div className="space-y-4">
            <section className="rounded-xl border border-border bg-muted/30 p-4">
              <div className="flex items-baseline justify-between gap-3">
                <h2 className="font-semibold">有效上下文</h2>
                <span className="text-sm font-medium">
                  {state.effectiveContext.usedChars} / {state.effectiveContext.capacityChars} 字符
                </span>
              </div>
              <div className="mt-3 h-2 overflow-hidden rounded-full bg-muted">
                <div
                  className="h-full rounded-full bg-primary"
                  style={{
                    width: `${Math.min(100, (state.effectiveContext.usedChars / state.effectiveContext.capacityChars) * 100)}%`,
                  }}
                />
              </div>
              <p className="mt-2 text-xs text-muted-foreground">
                已注入 {activeCount} 条 · 未注入 {overflowCount} 条
              </p>
            </section>

            {current.length === 0 ? (
              <div className="py-12 text-center">
                <p className="text-sm text-muted-foreground">Agent 还没有记住任何事情</p>
                <Button variant="outline" size="sm" className="mt-3" onClick={openAdd}>
                  新增第一条 Memory
                </Button>
              </div>
            ) : (
              <section className="space-y-3" aria-label="当前 Memory">
                {current.map((memory) => (
                  <MemoryCard
                    key={memory.id}
                    memory={memory}
                    busy={busyId === memory.id}
                    onEdit={() => openEdit(memory)}
                    onForget={() => void forgetMemory(memory)}
                  />
                ))}
              </section>
            )}

            {forgotten.length > 0 && (
              <section className="border-t border-border pt-3">
                <button
                  type="button"
                  className="flex min-h-11 w-full items-center gap-2 rounded-lg px-2 text-left text-sm font-medium hover:bg-muted"
                  onClick={() => setForgottenOpen((value) => !value)}
                  aria-expanded={forgottenOpen}
                >
                  {forgottenOpen ? <ChevronDown size={18} /> : <ChevronRight size={18} />}
                  已忘记（可恢复）{forgotten.length}
                </button>
                {forgottenOpen && (
                  <div className="mt-3 space-y-3">
                    {forgotten.map((memory) => (
                      <Card key={memory.id} className="border-dashed opacity-80">
                        <CardContent className="p-4">
                          <MemoryMeta memory={memory} />
                          <MemoryContent memory={memory} />
                          <div className="mt-4 flex justify-end gap-2">
                            <Button
                              variant="outline"
                              size="sm"
                              aria-label={`恢复 Memory ${memory.id}`}
                              disabled={busyId === memory.id}
                              onClick={() => {
                                const client = getClient()
                                if (!client || !agentId) return
                                void mutate(
                                  memory.id,
                                  () =>
                                    client.memory.restore({ agentId: agentId, ids: [memory.id] }),
                                  'Memory 已恢复',
                                )
                              }}
                            >
                              <RotateCcw size={15} className="mr-1" /> 恢复
                            </Button>
                            <Button
                              variant="ghost"
                              size="sm"
                              className="text-destructive"
                              aria-label={`永久删除 Memory ${memory.id}`}
                              onClick={() => setPurgeTarget(memory)}
                            >
                              <Trash2 size={15} className="mr-1" /> 永久删除
                            </Button>
                          </div>
                        </CardContent>
                      </Card>
                    ))}
                  </div>
                )}
              </section>
            )}
          </div>
        )}
      </div>

      <MemoryEditor
        editor={editor}
        content={editorContent}
        saving={saving}
        onContentChange={setEditorContent}
        onClose={() => setEditor(null)}
        onSave={() => void saveEditor()}
      />

      <Dialog open={purgeTarget !== null} onOpenChange={(open) => !open && setPurgeTarget(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>永久删除这条 Memory？</DialogTitle>
            <DialogDescription>删除后无法恢复。任务事件仍保留原始证据。</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setPurgeTarget(null)}>
              取消
            </Button>
            <Button
              variant="destructive"
              disabled={!purgeTarget || busyId === purgeTarget.id}
              onClick={() => {
                const client = getClient()
                if (!client || !agentId || !purgeTarget) return
                const target = purgeTarget
                setPurgeTarget(null)
                void mutate(
                  target.id,
                  () => client.memory.purge({ agentId: agentId, ids: [target.id] }),
                  'Memory 已永久删除',
                )
              }}
            >
              永久删除
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </PageLayout>
  )
}

function MemoryCard({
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
        <MemoryMeta memory={memory} />
        <MemoryContent memory={memory} />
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

function MemoryContent({ memory }: { memory: AgentMemoryView }) {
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
          aria-label={`${expanded ? '收起' : '展开'} Memory ${memory.id}`}
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? '收起全文' : `展开全文（${memory.contentChars} 字符）`}
        </button>
      )}
    </div>
  )
}

function MemoryMeta({ memory }: { memory: AgentMemoryView }) {
  const statusLabel =
    memory.status === 'active' ? '已注入' : memory.status === 'overflow' ? '未注入' : '已忘记'
  return (
    <div className="space-y-2 text-xs text-muted-foreground">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono">#{memory.id}</span>
        <Badge variant={memory.status === 'active' ? 'secondary' : 'outline'}>{statusLabel}</Badge>
        <span>{memory.maintainedBy === 'human' ? 'Human 管理' : 'Agent 学习'}</span>
        {memory.rank !== null && <span>排序 {memory.rank}</span>}
      </div>
      <MemoryActivityMeta memory={memory} />
    </div>
  )
}

function MemoryActivityMeta({ memory }: { memory: AgentMemoryView }) {
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <span>最近活跃 {formatMemoryActivity(memory.lastActivatedAt)}</span>
      {memory.createdTaskId && <span>来源 Task #{memory.createdTaskId}</span>}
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

function MemoryEditor({
  editor,
  content,
  saving,
  onContentChange,
  onClose,
  onSave,
}: {
  editor: EditorState | null
  content: string
  saving: boolean
  onContentChange: (content: string) => void
  onClose: () => void
  onSave: () => void
}) {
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
              <MemoryActivityMeta memory={editor.memory} />
            </div>
          )}
          <Textarea
            value={content}
            onChange={(event) => onContentChange(event.target.value)}
            placeholder="写下值得影响 Agent 未来行为的长期认知"
            rows={6}
            autoFocus
          />
        </div>
        <DrawerFooter>
          <Button onClick={onSave} disabled={saving || content.trim().length === 0}>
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
