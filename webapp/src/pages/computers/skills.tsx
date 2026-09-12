import { ChevronRight, Copy, RefreshCw, Sparkles } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import ReactMarkdown from 'react-markdown'
import { useNavigate, useParams } from 'react-router'
import { PageHeader } from '@/components/page-header'
import { Button, Card } from '@/components/ui'
import type { SkillListItem } from '@/lib/schemas/computers-api'
import { cn } from '@/lib/utils'
import { getClient } from '@/services/agent-client'

/* 与 Repos 列表同一套确定性取色瓦片：每个 Skill 一个稳定身份色 */
const TILE_COLORS = [
  { bg: '#E57373', fg: '#FFFFFF' },
  { bg: '#64B5F6', fg: '#FFFFFF' },
  { bg: '#81C784', fg: '#FFFFFF' },
  { bg: '#FFB74D', fg: '#FFFFFF' },
  { bg: '#BA68C8', fg: '#FFFFFF' },
  { bg: '#4DB6AC', fg: '#FFFFFF' },
  { bg: '#F06292', fg: '#FFFFFF' },
  { bg: '#7986CB', fg: '#FFFFFF' },
] as const

function tileColor(name: string) {
  let hash = 0
  for (let i = 0; i < name.length; i++) hash = name.charCodeAt(i) + ((hash << 5) - hash)
  return TILE_COLORS[Math.abs(hash) % TILE_COLORS.length]
}

function ErrorState({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <Card className="flex flex-col items-center gap-3 p-8 text-center">
      <div className="flex size-12 items-center justify-center rounded-2xl bg-muted">
        <Sparkles size={22} className="text-muted-foreground" />
      </div>
      <p className="text-sm text-muted-foreground">{message}</p>
      <Button variant="outline" size="sm" onClick={onRetry}>
        <RefreshCw size={15} /> 重试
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
      const code =
        typeof cause === 'object' && cause !== null && 'code' in cause ? cause.code : undefined
      setError(
        code === 'ComputerOffline'
          ? 'ComputerOffline'
          : cause instanceof Error && cause.message
            ? cause.message
            : '无法读取 Skills 列表',
      )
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
      <div className="flex items-center justify-between gap-3 px-4 pb-3 pt-3.5">
        <p className="text-[13px] text-muted-foreground">这台电脑上的共享技能</p>
        <code className="rounded-md bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
          ~/.agents/skills
        </code>
      </div>
      <div className="min-h-0 flex-1 overflow-auto px-3 pb-5">
        {loading && (
          <div className="space-y-2.5">
            {[0, 1, 2].map((i) => (
              <Card key={i} className="flex items-center gap-3 p-3.5">
                <div className="size-11 shrink-0 animate-pulse rounded-xl bg-muted" />
                <div className="min-w-0 flex-1 py-0.5">
                  <div className="h-4 w-28 animate-pulse rounded bg-muted" />
                  <div className="mt-2 h-3 w-44 animate-pulse rounded bg-muted" />
                </div>
              </Card>
            ))}
          </div>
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
          <div className="flex flex-col items-center justify-center gap-3 px-6 pt-20 text-center">
            <div className="flex size-16 items-center justify-center rounded-2xl bg-muted">
              <Sparkles size={28} className="text-muted-foreground" />
            </div>
            <p className="text-sm text-foreground">这台电脑还没有 Skills</p>
            <p className="text-xs leading-5 text-muted-foreground">
              Agent 可在 <code className="font-mono">~/.agents/skills</code> 创建
              SKILL.md，保存后即刻出现在这里
            </p>
          </div>
        )}
        {!loading && !error && items.length > 0 && (
          <div className="space-y-2.5">
            {items.map((item) => {
              const color = tileColor(item.name)
              return (
                <button
                  key={item.name}
                  type="button"
                  aria-label={item.title ?? item.name}
                  className={cn(
                    'flex w-full items-center gap-3 rounded-2xl bg-background p-3.5 text-left shadow-sm',
                    'transition-colors hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  )}
                  onClick={() =>
                    navigate(`/computers/${computerId}/skills/${encodeURIComponent(item.name)}`)
                  }
                >
                  <div
                    className="flex size-11 shrink-0 items-center justify-center rounded-xl"
                    style={{ backgroundColor: color.bg, color: color.fg }}
                  >
                    <Sparkles size={20} />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[16px] font-medium text-foreground">
                      {item.title ?? item.name}
                    </div>
                    {item.description && (
                      <div className="mt-0.5 line-clamp-2 text-[13px] leading-5 text-muted-foreground">
                        {item.description}
                      </div>
                    )}
                  </div>
                  <ChevronRight size={18} className="shrink-0 text-muted-foreground/70" />
                </button>
              )
            })}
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
  const [meta, setMeta] = useState<{ title: string | null; description: string | null } | null>(
    null,
  )
  const [mode, setMode] = useState<'render' | 'raw'>('render')
  const [error, setError] = useState(false)
  const [loading, setLoading] = useState(true)
  const [copied, setCopied] = useState(false)
  const requestGeneration = useRef(0)
  const load = useCallback(async () => {
    const client = getClient()
    if (!client || !computerId) return
    const generation = ++requestGeneration.current
    setLoading(true)
    setError(false)
    try {
      const value = await client.computer.skillRead({
        computerId: Number(computerId),
        skillName: displayName,
      })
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
  /* 原文 frontmatter 里通常带 title/description，解析一份用于页头展示；渲染视图只渲染正文 */
  const [body, setBody] = useState('')
  useEffect(() => {
    if (!raw.startsWith('---')) {
      setMeta(null)
      setBody(raw)
      return
    }
    const end = raw.indexOf('\n---', 3)
    if (end < 0) {
      setMeta(null)
      setBody(raw)
      return
    }
    const get = (key: string) => {
      const line = raw
        .slice(3, end)
        .split(/\r?\n/)
        .find((item) => item.startsWith(`${key}:`))
      const value = line
        ?.slice(key.length + 1)
        .trim()
        .replace(/^['"]|['"]$/g, '')
      return value || null
    }
    setMeta({ title: get('title'), description: get('description') })
    setBody(raw.slice(end + 4).replace(/^\s+/, ''))
  }, [raw])
  const displayTitle = meta?.title ?? displayName
  const copy = () => {
    void navigator.clipboard?.writeText(raw).then(() => {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1600)
    })
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-muted/70">
      <PageHeader title={displayTitle} backButton />
      <div className="flex items-center gap-2 border-b bg-background px-3 py-2">
        <div className="flex rounded-lg bg-muted p-0.5" role="tablist" aria-label="视图切换">
          {(
            [
              ['render', '渲染'],
              ['raw', '原文'],
            ] as const
          ).map(([value, label]) => (
            <button
              key={value}
              type="button"
              role="tab"
              aria-selected={mode === value}
              className={cn(
                'min-h-8 rounded-md px-4 text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                mode === value
                  ? 'bg-background font-medium text-foreground shadow-sm'
                  : 'text-muted-foreground',
              )}
              onClick={() => setMode(value)}
            >
              {label}
            </button>
          ))}
        </div>
        {mode === 'raw' && (
          <Button
            className="ml-auto"
            variant="ghost"
            size="sm"
            onClick={copy}
            aria-label="复制全文"
          >
            <Copy size={15} />
            {copied ? '已复制' : '复制全文'}
          </Button>
        )}
      </div>
      {meta?.description && (
        <p className="border-b bg-background px-4 pb-2.5 text-[13px] leading-5 text-muted-foreground">
          {meta.description}
        </p>
      )}
      <div className="min-h-0 flex-1 overflow-auto p-3">
        {loading && (
          <Card className="p-5">
            <div className="h-6 w-32 animate-pulse rounded bg-muted" />
            <div className="mt-4 h-3.5 w-full animate-pulse rounded bg-muted" />
            <div className="mt-2 h-3.5 w-4/5 animate-pulse rounded bg-muted" />
            <div className="mt-2 h-3.5 w-3/5 animate-pulse rounded bg-muted" />
          </Card>
        )}
        {!loading && error && (
          <ErrorState message="无法读取 SKILL.md" onRetry={() => void load()} />
        )}
        {!loading && !error && mode === 'raw' && (
          <Card className="overflow-hidden p-0">
            <pre className="whitespace-pre-wrap break-words p-4 font-mono text-[13px] leading-6 text-foreground">
              {raw}
            </pre>
          </Card>
        )}
        {!loading && !error && mode === 'render' && (
          <Card className="prose prose-sm max-w-none p-5 prose-headings:font-semibold prose-pre:rounded-xl">
            <ReactMarkdown>{body}</ReactMarkdown>
          </Card>
        )}
      </div>
    </div>
  )
}
