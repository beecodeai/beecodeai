import { Plus } from 'lucide-react'
import { type ReactNode, useCallback, useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui'
import type { AgentMemoryState, AgentMemoryView, MemoryScope } from '@/lib/schemas/memories-api'
import { SdkError } from '@/lib/sdk/errors'
import type { MemoryTarget } from '@/lib/sdk/modules/memory'
import { getClient } from '@/services/agent-client'
import { MemoryList } from './memory-list'
import { MemoryEditor, type MemoryEditorState } from './presentation'

export function MemoryManagement({
  scope,
  ownerId,
  title,
  backButton,
  headerContent,
}: {
  scope: MemoryScope
  ownerId?: number
  title?: string
  backButton?: string
  headerContent?: ReactNode
}) {
  const target = useMemo<MemoryTarget | null>(() => {
    if (!ownerId) return null
    return scope === 'agent' ? { scope, memoryPoolId: ownerId } : { scope, repoId: ownerId }
  }, [ownerId, scope])
  const [state, setState] = useState<AgentMemoryState | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [busyId, setBusyId] = useState<number | null>(null)
  const [editor, setEditor] = useState<MemoryEditorState | null>(null)
  const [editorName, setEditorName] = useState('')
  const [editorContent, setEditorContent] = useState('')
  const [saving, setSaving] = useState(false)
  const [forgottenOpen, setForgottenOpen] = useState(false)
  const [purgeTarget, setPurgeTarget] = useState<AgentMemoryView | null>(null)

  const fetchState = useCallback(async () => {
    if (!target) throw new Error('无效的 Memory owner')
    const client = getClient()
    if (!client) throw new Error('未连接 Server')
    return client.memory.list(target)
  }, [target])

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      setState(await fetchState())
    } catch (cause) {
      setState(null)
      setError(cause instanceof Error ? cause.message : 'Memory 加载失败')
    } finally {
      setLoading(false)
    }
  }, [fetchState])

  useEffect(() => void load(), [load])

  const current = state?.items.filter((memory) => memory.status !== 'forgotten') ?? []
  const forgotten = state?.items.filter((memory) => memory.status === 'forgotten') ?? []
  const effectiveContext = state?.effectiveContexts[scope]

  async function refreshAfterMutation(success: string | null) {
    setLoading(true)
    setError('')
    try {
      setState(await fetchState())
      if (success) toast.success(success)
      return true
    } catch {
      setState(null)
      setError('操作已提交，列表刷新失败')
      toast.error('操作已提交，列表刷新失败')
      return false
    } finally {
      setLoading(false)
    }
  }

  async function mutate(memoryId: number, action: () => Promise<unknown>, success: string) {
    setBusyId(memoryId)
    try {
      await action()
      await refreshAfterMutation(success)
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : '操作失败')
    } finally {
      setBusyId(null)
    }
  }

  async function saveEditor() {
    const name = editorName.trim()
    const content = editorContent.trim()
    if (!target || !editor || !name || !content) return
    const client = getClient()
    if (!client) return toast.error('未连接 Server')
    setSaving(true)
    try {
      if (editor.mode === 'add') {
        await client.memory.add({ ...target, name, contents: [content] })
        await refreshAfterMutation('Memory 已新增')
      } else {
        await client.memory.edit({
          id: editor.memory.id,
          ifVersion: editor.memory.version,
          name,
          content,
        })
        await refreshAfterMutation('Memory 已更新')
      }
      setEditor(null)
    } catch (cause) {
      if (cause instanceof SdkError && cause.code === 'ObjectModified') {
        // 版本冲突：刷新到最新内容，用户基于新正文重改
        toast.error(cause.message)
        const latest = await fetchState().catch(() => null)
        if (latest) {
          setState(latest)
          if (editor.mode === 'edit') {
            const fresh = latest.items.find((memory) => memory.id === editor.memory.id)
            if (fresh) {
              setEditor({ mode: 'edit', memory: fresh })
              setEditorName(fresh.name ?? '')
              setEditorContent(fresh.content)
            }
          }
        }
      } else if (cause instanceof SdkError && cause.code === 'ObjectAlreadyExists') {
        // 同名冲突：指向已有条目，保留输入让用户改名或改走 edit 合并
        toast.error(cause.message)
        const latest = await fetchState().catch(() => null)
        if (latest) setState(latest)
      } else {
        toast.error(cause instanceof Error ? cause.message : '保存失败')
      }
    } finally {
      setSaving(false)
    }
  }

  async function forgetMemory(memory: AgentMemoryView) {
    const client = getClient()
    if (!client) return
    setBusyId(memory.id)
    try {
      await client.memory.forget({ ids: [memory.id] })
      if (await refreshAfterMutation(null)) {
        toast.success('Memory 已忘记，可在列表底部恢复', {
          action: {
            label: '撤销',
            onClick: () => {
              void client.memory
                .restore({ ids: [memory.id] })
                .then(() => refreshAfterMutation('Memory 已恢复'))
                .catch((cause: unknown) =>
                  toast.error(cause instanceof Error ? cause.message : '恢复失败'),
                )
            },
          },
        })
      }
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : '忘记失败')
    } finally {
      setBusyId(null)
    }
  }

  function restoreMemory(memory: AgentMemoryView) {
    const client = getClient()
    if (!client) return
    void mutate(memory.id, () => client.memory.restore({ ids: [memory.id] }), 'Memory 已恢复')
  }

  function purgeMemory(memory: AgentMemoryView) {
    const client = getClient()
    if (!client) return
    setPurgeTarget(null)
    void mutate(memory.id, () => client.memory.purge({ ids: [memory.id] }), 'Memory 已永久删除')
  }

  return (
    <PageLayout>
      <PageHeader
        title={title ?? (scope === 'agent' ? '记忆池' : 'Repo Memory')}
        backButton={
          backButton ??
          (ownerId
            ? `/${scope === 'agent' ? 'agents' : 'repos'}/${ownerId}`
            : `/${scope === 'agent' ? 'memory-pools' : 'repos'}`)
        }
        rightAction={
          <Button
            size="sm"
            onClick={() => {
              setEditor({ mode: 'add', memory: null })
              setEditorName('')
              setEditorContent('')
            }}
            disabled={!state}
          >
            <Plus size={16} className="mr-1" /> 新增
          </Button>
        }
      />
      <div className="flex-1 overflow-auto px-4 py-4">
        {headerContent}
        {loading && <p className="py-12 text-center text-sm text-muted-foreground">正在加载…</p>}
        {!loading && error && (
          <div className="py-12 text-center">
            <p className="mb-3 text-sm text-destructive">{error}</p>
            <Button variant="outline" size="sm" onClick={() => void load()}>
              重试
            </Button>
          </div>
        )}
        {!loading && state && effectiveContext && (
          <MemoryList
            scope={scope}
            context={effectiveContext}
            current={current}
            forgotten={forgotten}
            busyId={busyId}
            forgottenOpen={forgottenOpen}
            onForgottenOpenChange={setForgottenOpen}
            onEdit={(memory) => {
              setEditor({ mode: 'edit', memory })
              setEditorName(memory.name ?? '')
              setEditorContent(memory.content)
            }}
            onForget={(memory) => void forgetMemory(memory)}
            onRestore={restoreMemory}
            onPurge={setPurgeTarget}
          />
        )}
      </div>
      <MemoryEditor
        editor={editor}
        name={editorName}
        content={editorContent}
        saving={saving}
        onNameChange={setEditorName}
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
              onClick={() => purgeTarget && purgeMemory(purgeTarget)}
            >
              永久删除
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </PageLayout>
  )
}
