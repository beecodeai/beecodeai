/**
 * Stage Edit Page — 编辑阶段
 *
 * 表单页风格：Header + 表单区域 + 底部保存按钮 + 删除按钮。
 */

import { AtSign, Loader2, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate, useParams } from 'react-router'
import { toast } from 'sonner'
import { MentionEditor, type MentionEditorRef } from '@/components/mention-editor.js'
import { PageFooter } from '@/components/page-footer'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { type PickerItem, PickerModal } from '@/components/picker-modal.js'
import { Button, FormField, Switch } from '@/components/ui'
import { useAgentStore } from '@/services/agent-store'
import { useStageStore } from '@/services/stage-store'

/** 从 auto_comment 中解析 mentioned_agent_ids */
function parseMentionedAgentIds(text: string): string[] {
  const regex = /\[@([^\]]+)\]\(mention:\/\/agent\/[^)]+\)/g
  const ids: string[] = []
  let match: RegExpExecArray | null
  match = regex.exec(text)
  while (match !== null) {
    ids.push(match[1])
    match = regex.exec(text)
  }
  return [...new Set(ids)]
}

export function StageEdit() {
  const { id } = useParams<{ id: string }>()
  const navigate = useNavigate()
  const { stages, updateStage, removeStage, fetchStages } = useStageStore()
  const { agents, fetchAgents } = useAgentStore()

  const [autoComment, setAutoComment] = useState('')
  const [bossOnly, setBossOnly] = useState(false)
  const [saving, setSaving] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [error, setError] = useState('')
  const [mentionPickerOpen, setMentionPickerOpen] = useState(false)
  const editorRef = useRef<MentionEditorRef>(null)

  const stage = stages.find((s) => s.id === id)

  useEffect(() => {
    if (stages.length === 0) {
      fetchStages()
    }
    fetchAgents()
  }, [stages.length, fetchStages, fetchAgents])

  useEffect(() => {
    if (stage) {
      setAutoComment(stage.autoComment ?? '')
      setBossOnly(stage.bossOnly)
    }
  }, [stage])

  const handleMentionPick = useCallback((item: PickerItem) => {
    editorRef.current?.insertMention(item.id)
  }, [])

  const agentPickerItems: PickerItem[] = agents.map((agent) => ({
    id: agent.id,
    label: agent.id,
    subtitle: agent.providerId,
  }))

  if (!id) {
    return (
      <PageLayout>
        <PageHeader title="编辑阶段" backButton />
        <div className="flex-1 flex items-center justify-center text-muted-foreground">
          阶段 ID 无效
        </div>
      </PageLayout>
    )
  }

  if (!stage && stages.length > 0) {
    return (
      <PageLayout>
        <PageHeader title="编辑阶段" backButton />
        <div className="flex-1 flex items-center justify-center text-muted-foreground">
          阶段不存在
        </div>
      </PageLayout>
    )
  }

  async function handleSave() {
    if (!id) return
    setError('')
    setSaving(true)
    try {
      const mentionedAgentIds = parseMentionedAgentIds(autoComment)
      await updateStage(id, {
        autoComment: autoComment || undefined,
        mentionedAgentIds: mentionedAgentIds.length > 0 ? mentionedAgentIds : undefined,
        bossOnly,
      })
      toast.success('阶段已更新')
      navigate(-1)
    } catch (e) {
      setError(e instanceof Error ? e.message : '更新失败')
    } finally {
      setSaving(false)
    }
  }

  async function handleDelete() {
    if (!id) return
    const confirmed = window.confirm(`确定要删除阶段 "${id}" 吗？`)
    if (!confirmed) return

    setDeleting(true)
    try {
      await removeStage(id)
      toast.success('阶段已删除')
      navigate('/stages', { replace: true })
    } catch (e) {
      setError(e instanceof Error ? e.message : '删除失败')
      setDeleting(false)
    }
  }

  return (
    <PageLayout>
      <PageHeader title={`编辑 ${id}`} backButton />

      {/* Form */}
      <div className="flex-1 overflow-auto">
        <div className="mt-2 divide-y divide-border">
          <FormField label="ID">
            <div className="py-2.5 text-[17px] text-foreground">{id}</div>
            <p className="text-xs text-muted-foreground">阶段 ID 不可修改</p>
          </FormField>

          <FormField label="仅限 Boss">
            <div className="flex items-center justify-between py-1">
              <span className="text-sm text-muted-foreground">开启后只有 Boss 能推进到此阶段</span>
              <Switch checked={bossOnly} onCheckedChange={setBossOnly} />
            </div>
          </FormField>

          <FormField label="自动评论">
            <div className="rounded-xl border border-border bg-white">
              <div className="px-3 pt-3 pb-1">
                <MentionEditor
                  ref={editorRef}
                  content={autoComment}
                  onChange={setAutoComment}
                  onTriggerMention={() => setMentionPickerOpen(true)}
                  placeholder="任务进入此阶段时自动发送的评论内容"
                />
              </div>
              <div className="flex items-center px-3 pb-2">
                <button
                  type="button"
                  onClick={() => setMentionPickerOpen(true)}
                  className="inline-flex items-center justify-center w-8 h-8 rounded-full text-muted-foreground hover:text-foreground hover:bg-muted active:scale-95 transition-all"
                  title="@ Agent"
                >
                  <AtSign size={18} />
                </button>
              </div>
            </div>
          </FormField>
        </div>
      </div>

      <PageFooter>
        {error && (
          <div className="flex items-start gap-2 px-3 py-2.5 rounded-lg bg-destructive/10 text-destructive text-sm mb-3">
            <span className="shrink-0 mt-0.5">⚠</span>
            <span>{error}</span>
          </div>
        )}
        <Button
          variant="primary"
          size="lg"
          className="w-full"
          onClick={handleSave}
          disabled={saving || deleting}
        >
          {saving && <Loader2 size={16} className="animate-spin mr-1.5" />}
          保存
        </Button>
        <Button
          variant="ghost"
          size="lg"
          className="w-full mt-2 text-destructive hover:text-destructive"
          onClick={handleDelete}
          disabled={saving || deleting}
        >
          {deleting ? (
            <Loader2 size={16} className="animate-spin mr-1.5" />
          ) : (
            <Trash2 size={16} className="mr-1.5" />
          )}
          删除阶段
        </Button>
      </PageFooter>

      <PickerModal
        visible={mentionPickerOpen}
        title="@ Agent"
        items={agentPickerItems}
        onSelect={handleMentionPick}
        onClose={() => setMentionPickerOpen(false)}
        emptyText="暂无 Agent"
      />
    </PageLayout>
  )
}
