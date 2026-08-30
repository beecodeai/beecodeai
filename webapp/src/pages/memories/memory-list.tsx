import { ChevronDown, ChevronRight, RotateCcw, Trash2 } from 'lucide-react'
import { Button, Card, CardContent } from '@/components/ui'
import type {
  AgentMemoryView,
  MemoryEffectiveContext,
  MemoryScope,
} from '@/lib/schemas/memories-api'
import {
  MemoryCard,
  MemoryContent,
  MemoryMeta,
  MemoryReinforceNotes,
  MemoryTitle,
} from './presentation'

export function MemoryList({
  scope,
  context,
  current,
  forgotten,
  busyId,
  forgottenOpen,
  onForgottenOpenChange,
  onEdit,
  onForget,
  onRestore,
  onPurge,
}: {
  scope: MemoryScope
  context: MemoryEffectiveContext
  current: AgentMemoryView[]
  forgotten: AgentMemoryView[]
  busyId: number | null
  forgottenOpen: boolean
  onForgottenOpenChange: (open: boolean) => void
  onEdit: (memory: AgentMemoryView) => void
  onForget: (memory: AgentMemoryView) => void
  onRestore: (memory: AgentMemoryView) => void
  onPurge: (memory: AgentMemoryView) => void
}) {
  const activeCount = current.filter((memory) => memory.status === 'active').length
  const overflowCount = current.length - activeCount
  const totalTokens = context.totalTokens ?? context.usedTokens
  return (
    <div className="space-y-4">
      <section className="rounded-xl border border-border bg-muted/30 p-4">
        <div className="flex items-baseline justify-between gap-3">
          <h2 className="font-semibold">记忆容量</h2>
          <span className="text-sm font-medium">
            {totalTokens.toLocaleString()} / {context.capacityTokens.toLocaleString()} tokens
          </span>
        </div>
        <div className="mt-3 h-2 overflow-hidden rounded-full bg-muted">
          <div
            className="h-full rounded-full bg-primary"
            style={{
              width: `${Math.min(100, (totalTokens / context.capacityTokens) * 100)}%`,
            }}
          />
        </div>
        <p className="mt-2 text-xs text-muted-foreground">
          已注入 {activeCount} 条 · 未注入 {overflowCount} 条
        </p>
      </section>

      {current.length === 0 ? (
        <div className="py-12 text-center">
          <p className="text-sm text-muted-foreground">
            {scope === 'agent' ? '这个记忆池还没有长期 Memory。' : '这个仓库还没有共享 Memory。'}
          </p>
        </div>
      ) : (
        <section aria-label="当前 Memory" className="space-y-3">
          {current.map((memory) => (
            <MemoryCard
              key={memory.id}
              memory={memory}
              busy={busyId === memory.id}
              onEdit={() => onEdit(memory)}
              onForget={() => onForget(memory)}
            />
          ))}
        </section>
      )}

      {forgotten.length > 0 && (
        <section className="border-t border-border pt-3">
          <button
            type="button"
            className="flex min-h-11 w-full items-center gap-2 rounded-lg px-2 text-left text-sm font-medium hover:bg-muted"
            onClick={() => onForgottenOpenChange(!forgottenOpen)}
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
                    <MemoryTitle memory={memory} />
                    <MemoryMeta memory={memory} />
                    <MemoryContent memory={memory} />
                    <MemoryReinforceNotes memory={memory} />
                    <div className="mt-4 flex justify-end gap-2">
                      <Button
                        variant="outline"
                        size="sm"
                        aria-label="恢复 Memory"
                        disabled={busyId === memory.id}
                        onClick={() => onRestore(memory)}
                      >
                        <RotateCcw size={15} className="mr-1" /> 恢复
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        className="text-destructive"
                        aria-label="永久删除 Memory"
                        onClick={() => onPurge(memory)}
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
  )
}
