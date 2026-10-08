import { Loader2 } from 'lucide-react'

export interface DeletionImpactSection {
  title: string
  items: Array<{ id: number; name: string; note?: string }>
}

export function DeletionImpactList({
  loading,
  error,
  sections,
}: {
  loading: boolean
  error: string
  sections: DeletionImpactSection[]
}) {
  if (loading)
    return (
      <div className="flex items-center justify-center gap-2 py-6 text-sm text-muted-foreground">
        <Loader2 size={16} className="animate-spin" />
        正在检查影响范围…
      </div>
    )
  if (error) return <p className="py-4 text-sm text-destructive">{error}</p>

  const visible = sections.filter((section) => section.items.length > 0)
  if (visible.length === 0)
    return <p className="py-4 text-sm text-muted-foreground">没有发现当前受影响的对象。</p>

  return (
    <div className="max-h-[38vh] space-y-4 overflow-y-auto py-3">
      {visible.map((section) => (
        <section key={section.title}>
          <h3 className="text-xs font-medium text-muted-foreground">
            {section.title}（{section.items.length}）
          </h3>
          <ul className="mt-2 divide-y divide-border rounded-xl border border-border">
            {section.items.map((item) => (
              <li key={item.id} className="px-3 py-2.5">
                <p className="text-scroll text-sm">{item.name}</p>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  ID {item.id}
                  {item.note ? ` · ${item.note}` : ''}
                </p>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  )
}
