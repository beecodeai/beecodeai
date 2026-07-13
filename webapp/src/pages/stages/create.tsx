/**
 * Stage Create Page — 创建阶段
 *
 * 表单页风格：Header + 表单区域 + 底部保存按钮，使用 shadcn Input。
 */

import { AtSign, Loader2 } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { MentionEditor, type MentionEditorRef } from '@/components/mention-editor.js'
import { PageFooter } from '@/components/page-footer'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { type PickerItem, PickerModal } from '@/components/picker-modal.js'
import { Button, FormField, Input, Switch } from '@/components/ui'
import { useAgentStore } from '@/services/agent-store'
import { useStageStore } from '@/services/stage-store'
import { validateSlug } from '@/utils/validation'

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

export function StageCreate() {
  const navigate = useNavigate()
  const { addStage, stages } = useStageStore()
  const { agents, fetchAgents } = useAgentStore()

  const [slug, setSlug] = useState('')
  const [autoComment, setAutoComment] = useState('')
  const [bossOnly, setBossOnly] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [mentionPickerOpen, setMentionPickerOpen] = useState(false)
  const editorRef = useRef<MentionEditorRef>(null)

  useEffect(() => {
    fetchAgents()
  }, [fetchAgents])

  const slugError = slug ? validateSlug(slug, '阶段 ID') : null
  const slugDuplicate = stages.some((s) => s.id === slug)

  async function handleSave() {
    const slugErr = validateSlug(slug, '阶段 ID')
    if (slugErr) {
      setError(slugErr)
      return
    }
    if (slugDuplicate) {
      setError('该阶段 ID 已存在')
      return
    }
    setError('')
    setSaving(true)
    try {
      const mentionedAgentIds = parseMentionedAgentIds(autoComment)
      await addStage({
        id: slug,
        autoComment: autoComment || undefined,
        mentionedAgentIds: mentionedAgentIds.length > 0 ? mentionedAgentIds : undefined,
        bossOnly: bossOnly || undefined,
      })
      toast.success('阶段已创建')
      navigate(-1)
    } catch (e) {
      setError(e instanceof Error ? e.message : '创建失败')
    } finally {
      setSaving(false)
    }
  }

  const handleMentionPick = useCallback((item: PickerItem) => {
    editorRef.current?.insertMention(item.id)
  }, [])

  const agentPickerItems: PickerItem[] = agents.map((agent) => ({
    id: agent.id,
    label: agent.id,
    subtitle: agent.providerId,
  }))

  const canSave = slug && !validateSlug(slug, '阶段 ID') && !slugDuplicate && !saving

  return (
    <PageLayout>
      <PageHeader title="创建阶段" backButton />

      {/* Form */}
      <div className="flex-1 overflow-auto">
        <div className="mt-2 divide-y divide-border">
          <FormField label="ID" required>
            <Input
              type="text"
              value={slug}
              onChange={(e) => setSlug(e.target.value)}
              placeholder="dev"
              autoComplete="off"
              error={slugError || (slugDuplicate && !slugError ? '该阶段 ID 已存在' : undefined)}
            />
            <p className="text-xs text-muted-foreground mt-1">英文，同时作为阶段显示名称</p>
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
          disabled={!canSave}
        >
          {saving && <Loader2 size={16} className="animate-spin mr-1.5" />}
          创建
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
