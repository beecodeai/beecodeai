import { FlaskConical, Loader2 } from 'lucide-react'
import { PageFooter } from '@/components/page-footer'
import { Button } from '@/components/ui'

interface AgentDetailActionsProps {
  error: string
  saving: boolean
  deleting: boolean
  testing: boolean
  hasChanges: boolean
  canTest: boolean
  /** 仅 owner/超管可改；false 时只读，不出现删除/自检/保存 */
  canManage: boolean
  onSave: () => void
  onTest: () => void
  onDelete: () => void
}

export function AgentDetailActions(props: AgentDetailActionsProps) {
  const { error, saving, deleting, testing, hasChanges, canTest, canManage } = props
  if (!canManage)
    return (
      <PageFooter>
        <p className="text-center text-sm text-muted-foreground">仅负责人可修改该 Agent</p>
      </PageFooter>
    )
  return (
    <PageFooter>
      {error && (
        <div className="mb-3 flex items-start gap-2 rounded-lg bg-destructive/10 px-3 py-2.5 text-sm text-destructive">
          <span className="shrink-0 mt-0.5">⚠</span>
          <span>{error}</span>
        </div>
      )}
      <div className="flex items-center gap-2">
        <Button
          variant="outline"
          size="lg"
          className="border-destructive/40 px-4 text-destructive hover:bg-destructive/10 hover:text-destructive"
          onClick={props.onDelete}
          disabled={deleting || saving}
        >
          删除
        </Button>
        <div className="flex-1" />
        <Button
          variant="outline"
          size="lg"
          className="px-4"
          onClick={props.onTest}
          disabled={testing || deleting || saving || !canTest}
        >
          {testing && <Loader2 size={16} className="mr-1.5 animate-spin" />}
          {!testing && <FlaskConical size={16} className="mr-1.5" />}
          {testing ? '自检中...' : '自检'}
        </Button>
        <Button
          variant="primary"
          size="lg"
          className="min-w-28 px-6"
          onClick={props.onSave}
          disabled={!hasChanges || saving}
        >
          {saving && <Loader2 size={16} className="mr-1.5 animate-spin" />}
          保存
        </Button>
      </div>
    </PageFooter>
  )
}
