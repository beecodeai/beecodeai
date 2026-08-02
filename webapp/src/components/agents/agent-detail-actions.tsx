import { FlaskConical, Loader2, Save, Trash2 } from 'lucide-react'
import { PageFooter } from '@/components/page-footer'
import { Button } from '@/components/ui'

interface AgentDetailActionsProps {
  error: string
  external: boolean
  saving: boolean
  deleting: boolean
  testing: boolean
  hasChanges: boolean
  canTest: boolean
  onSave: () => void
  onTest: () => void
  onDelete: () => void
}

export function AgentDetailActions(props: AgentDetailActionsProps) {
  const { error, external, saving, deleting, testing, hasChanges, canTest } = props
  return (
    <PageFooter className="space-y-2">
      {error && (
        <div className="flex items-start gap-2 px-3 py-2.5 rounded-lg bg-destructive/10 text-destructive text-sm">
          <span className="shrink-0 mt-0.5">⚠</span>
          <span>{error}</span>
        </div>
      )}
      <Button
        variant="primary"
        size="lg"
        className="w-full"
        onClick={props.onSave}
        disabled={!hasChanges || saving}
      >
        {saving && <Loader2 size={16} className="animate-spin mr-1.5" />}
        <Save size={16} className="mr-1.5" />
        保存
      </Button>
      <Button
        variant="outline"
        size="lg"
        className="w-full"
        onClick={props.onTest}
        disabled={testing || deleting || saving || !canTest}
      >
        {testing && <Loader2 size={16} className="animate-spin mr-1.5" />}
        {!testing && <FlaskConical size={16} className="mr-1.5" />}
        {testing ? (external ? '测试中...' : '自检中...') : external ? '测试发送' : '自检'}
      </Button>
      <Button
        variant="outline"
        size="lg"
        className="w-full border-destructive/30 text-destructive"
        onClick={props.onDelete}
        disabled={deleting}
      >
        {deleting && <Loader2 size={16} className="animate-spin mr-1.5" />}
        <Trash2 size={16} className="mr-1.5" />
        删除 Agent
      </Button>
    </PageFooter>
  )
}
