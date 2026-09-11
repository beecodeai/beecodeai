import { Copy, RefreshCw } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import ReactMarkdown from 'react-markdown'
import { useNavigate, useParams } from 'react-router'
import { PageHeader } from '@/components/page-header'
import { Button, Card } from '@/components/ui'
import type { SkillListItem } from '@/lib/schemas/computers-api'
import { getClient } from '@/services/agent-client'

function ErrorState({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <Card className="m-3 flex flex-col items-center gap-3 p-6 text-center">
      <p className="text-sm text-destructive">{message}</p>
      <Button variant="outline" size="sm" onClick={onRetry}>
        <RefreshCw size={16} /> 重试
      </Button>
    </Card>
  )
}

export function ComputerSkillsPage() {
  const { computerId } = useParams()
  const navigate = useNavigate()
  const [items, setItems] = useState<SkillListItem[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const load = useCallback(async () => {
    const client = getClient()
    if (!client || !computerId) return
    setLoading(true)
    setError(null)
    try {
      setItems(await client.computer.skillList({ computerId: Number(computerId) }))
    } catch (cause) {
      const code = typeof cause === 'object' && cause !== null && 'code' in cause ? cause.code : undefined
      setError(code === 'ComputerOffline' ? 'ComputerOffline' : cause instanceof Error && cause.message ? cause.message : '无法读取 Skills 列表')
    } finally {
      setLoading(false)
    }
  }, [computerId])
  useEffect(() => {
    void load()
  }, [load])

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-muted/70">
      <PageHeader title="Skills" backButton />
      <div className="px-4 pb-3 pt-4">
        <p className="text-xs text-muted-foreground">电脑上的共享技能</p>
        <p className="mt-1 font-mono text-xs text-muted-foreground">~/.agents/skills</p>
      </div>
      <div className="min-h-0 flex-1 overflow-auto px-3 pb-5">
        {loading && (
          <Card className="p-6 text-center text-sm text-muted-foreground">正在读取 Skills…</Card>
        )}
        {!loading && error && (
          <ErrorState
            message={
              error === 'ComputerOffline' ? '电脑离线，无法查看 Skills' : '无法读取 Skills 列表'
            }
            onRetry={() => void load()}
          />
        )}
        {!loading && !error && items.length === 0 && (
          <Card className="p-6 text-center text-sm text-muted-foreground">
            这台电脑还没有 Skills
          </Card>
        )}
        {!loading && !error && items.length > 0 && (
          <div className="space-y-3">
            {items.map((item) => (
              <button
                key={item.name}
                type="button"
                className="w-full rounded-2xl bg-background p-4 text-left shadow-sm transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() =>
                  navigate(`/computers/${computerId}/skills/${encodeURIComponent(item.name)}`)
                }
              >
                <div className="truncate font-semibold">{item.title ?? item.name}</div>
                {item.description && (
                  <div className="mt-1 line-clamp-2 text-sm leading-5 text-muted-foreground">
                    {item.description}
                  </div>
                )}
                <div className="mt-3 font-mono text-[11px] text-muted-foreground/70">
                  {item.name}
                </div>
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

export function ComputerSkillDetailPage() {
  const { computerId, skillName = '' } = useParams()
  const displayName = decodeURIComponent(skillName)
  const [raw, setRaw] = useState('')
  const [mode, setMode] = useState<'render' | 'raw'>('render')
  const [error, setError] = useState(false)
  const [loading, setLoading] = useState(true)
  const requestGeneration = useRef(0)
  const load = useCallback(async () => {
    const client = getClient()
    if (!client || !computerId) return
    const generation = ++requestGeneration.current
    setLoading(true)
    setError(false)
    try {
      const value = await client.computer.skillRead({ computerId: Number(computerId), skillName: displayName })
      if (generation === requestGeneration.current) setRaw(value)
    } catch {
      if (generation === requestGeneration.current) setError(true)
    } finally {
      if (generation === requestGeneration.current) setLoading(false)
    }
  }, [computerId, displayName])
  useEffect(() => {
    void load()
  }, [load])
  const copy = () => {
    void navigator.clipboard?.writeText(raw)
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-muted/70">
      <PageHeader title={displayName} backButton />
      <div className="flex items-center gap-1 border-b bg-background px-3 py-2">
        <Button
          variant={mode === 'render' ? 'secondary' : 'ghost'}
          size="sm"
          onClick={() => setMode('render')}
        >
          渲染
        </Button>
        <Button
          variant={mode === 'raw' ? 'secondary' : 'ghost'}
          size="sm"
          onClick={() => setMode('raw')}
        >
          原文
        </Button>
        {mode === 'raw' && (
          <Button className="ml-auto" variant="ghost" size="sm" onClick={copy}>
            <Copy size={15} />
            复制全文
          </Button>
        )}
      </div>
      <div className="min-h-0 flex-1 overflow-auto p-3">
        {loading && (
          <Card className="p-6 text-center text-sm text-muted-foreground">正在读取 SKILL.md…</Card>
        )}
        {!loading && error && (
          <ErrorState message="无法读取 SKILL.md" onRetry={() => void load()} />
        )}
        {!loading && !error && mode === 'raw' && (
          <Card className="p-4">
            <pre className="whitespace-pre-wrap break-words font-mono text-sm leading-6">{raw}</pre>
          </Card>
        )}
        {!loading && !error && mode === 'render' && (
          <Card className="prose prose-sm max-w-none p-5">
            <ReactMarkdown>{raw}</ReactMarkdown>
          </Card>
        )}
      </div>
    </div>
  )
}
