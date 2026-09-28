import { Copy, FileWarning, RefreshCw } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate, useParams } from 'react-router'
import { parse as parseYaml } from 'yaml'
import { MarkdownContent } from '@/components/markdown/markdown-content'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { Button } from '@/components/ui'
import { useClipboard } from '@/hooks/use-clipboard'
import type { SkillListItem } from '@/lib/schemas/computers-api'
import { getClient } from '@/services/agent-client'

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
      setItems(await client.computer.skillList({ id: Number(computerId) }))
    } catch (cause) {
      const code =
        typeof cause === 'object' && cause !== null && 'code' in cause ? cause.code : undefined
      setError(
        code === 'ComputerOffline' || code === 'PermissionDenied'
          ? code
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
    <PageLayout className="bg-muted/70">
      <PageHeader title="Skills" backButton />
      <div className="flex items-center justify-between gap-3 px-4 pb-3 pt-3.5">
        <p className="text-[13px] text-muted-foreground">这台电脑上的共享技能</p>
        <code className="rounded-md bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
          ~/.agents/skills
        </code>
      </div>
      <div
        className="min-h-0 flex-1 overflow-auto px-3"
        style={{ paddingBottom: 'calc(1.25rem + var(--safe-area-bottom))' }}
      >
        {loading && (
          <div className="space-y-2.5">
            {[0, 1, 2].map((i) => (
              <div key={i} className="animate-pulse rounded-2xl bg-background p-4 shadow-sm">
                <div className="h-4 w-28 rounded bg-muted" />
                <div className="mt-2 h-3 w-44 rounded bg-muted" />
              </div>
            ))}
          </div>
        )}
        {!loading && error && (
          <div className="flex flex-col items-center justify-center gap-3 px-6 pt-20 text-center">
            <FileWarning className="size-8 text-destructive" aria-hidden="true" />
            <p className="text-sm text-foreground">
              {error === 'PermissionDenied'
                ? '仅负责人可查看该电脑的 Skills'
                : error === 'ComputerOffline'
                  ? '电脑离线，无法查看 Skills'
                  : '无法读取 Skills 列表'}
            </p>
            {error !== 'PermissionDenied' && (
              <Button variant="outline" size="sm" onClick={() => void load()}>
                <RefreshCw size={15} /> 重试
              </Button>
            )}
          </div>
        )}
        {!loading && !error && items.length === 0 && (
          <div className="flex flex-col items-center justify-center gap-2 px-6 pt-20 text-center">
            <p className="text-sm text-foreground">这台电脑还没有 Skills</p>
            <p className="text-xs leading-5 text-muted-foreground">
              Agent 可在 <code className="font-mono">~/.agents/skills</code> 创建
              SKILL.md，保存后即刻出现在这里
            </p>
          </div>
        )}
        {!loading && !error && items.length > 0 && (
          <div className="space-y-2.5">
            {items.map((item) => (
              <button
                key={item.name}
                type="button"
                aria-label={item.name}
                className="block w-full rounded-2xl bg-background p-4 text-left shadow-sm transition-colors hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() =>
                  navigate(`/computers/${computerId}/skills/${encodeURIComponent(item.name)}`)
                }
              >
                <div className="truncate text-[16px] font-medium text-foreground">{item.name}</div>
                {item.description && (
                  <div className="mt-1 line-clamp-2 text-[13px] leading-5 text-muted-foreground">
                    {item.description}
                  </div>
                )}
              </button>
            ))}
          </div>
        )}
      </div>
    </PageLayout>
  )
}

/** 解析 SKILL.md 首段 frontmatter（Agent Skills 规范 YAML），取 description 并按精确边界剥离正文。 */
function splitFrontmatter(raw: string): { description: string | null; body: string } {
  // 与 daemon 同款：CRLF 先规范化，避免行尾 \r 混入 yaml 标量值
  const text = raw.includes('\r\n') ? raw.replace(/\r\n/g, '\n') : raw
  if (!text.startsWith('---')) return { description: null, body: raw }
  const end = text.indexOf('\n---', 3)
  if (end < 0) return { description: null, body: raw }
  let description: string | null = null
  try {
    const data: unknown = parseYaml(text.slice(3, end))
    if (typeof data === 'object' && data !== null && !Array.isArray(data)) {
      const value = (data as Record<string, unknown>).description
      if (typeof value === 'string' && value.length > 0) description = value
    }
  } catch {
    // 坏 YAML 按无元数据处理，正文照常渲染
  }
  const body = raw.slice(end + 4).replace(/^\s+/, '')
  return { description, body }
}

export function ComputerSkillDetailPage() {
  const { computerId, skillName = '' } = useParams()
  const displayName = decodeURIComponent(skillName)
  const [raw, setRaw] = useState('')
  const [description, setDescription] = useState<string | null>(null)
  const [mode, setMode] = useState<'render' | 'raw'>('render')
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const requestGeneration = useRef(0)
  const { copy, copied } = useClipboard()
  const load = useCallback(async () => {
    const client = getClient()
    if (!client || !computerId) return
    const generation = ++requestGeneration.current
    setLoading(true)
    setError(null)
    try {
      const value = await client.computer.skillRead({
        id: Number(computerId),
        skillName: displayName,
      })
      if (generation === requestGeneration.current) setRaw(value)
    } catch (cause) {
      const code =
        typeof cause === 'object' && cause !== null && 'code' in cause ? cause.code : undefined
      if (generation === requestGeneration.current)
        setError(typeof code === 'string' ? code : '无法读取 SKILL.md')
    } finally {
      if (generation === requestGeneration.current) setLoading(false)
    }
  }, [computerId, displayName])
  useEffect(() => {
    void load()
  }, [load])
  const [body, setBody] = useState('')
  useEffect(() => {
    const parsed = splitFrontmatter(raw)
    setDescription(parsed.description)
    setBody(parsed.body)
  }, [raw])

  return (
    <PageLayout className="bg-background">
      <PageHeader title={displayName} backButton />
      <div className="flex items-center gap-1 px-3 py-2">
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
            className={
              'rounded-md px-3 py-1.5 text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ' +
              (mode === value
                ? 'bg-muted font-medium text-foreground'
                : 'text-muted-foreground hover:text-foreground')
            }
            onClick={() => setMode(value)}
          >
            {label}
          </button>
        ))}
        <Button
          className="ml-auto"
          variant="ghost"
          size="sm"
          onClick={() => copy(raw)}
          aria-label="复制全文"
        >
          <Copy size={15} />
          {copied ? '已复制' : '复制全文'}
        </Button>
      </div>
      <div
        className="min-h-0 flex-1 overflow-auto"
        style={{ paddingBottom: 'calc(1rem + var(--safe-area-bottom))' }}
      >
        {loading && <div className="p-4 text-sm text-muted-foreground">加载中...</div>}
        {!loading && error && (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 pt-20 text-center">
            <FileWarning className="size-8 text-destructive" aria-hidden="true" />
            <p className="text-sm text-foreground">
              {error === 'PermissionDenied' ? '仅负责人可查看该电脑的 Skills' : '无法读取 SKILL.md'}
            </p>
            {error !== 'PermissionDenied' && (
              <Button variant="outline" size="sm" onClick={() => void load()}>
                <RefreshCw size={15} /> 重试
              </Button>
            )}
          </div>
        )}
        {!loading && !error && mode === 'raw' && (
          <pre className="whitespace-pre-wrap break-words p-4 font-mono text-sm">{raw}</pre>
        )}
        {!loading && !error && mode === 'render' && (
          <>
            {description && (
              <p className="px-4 pb-2.5 text-[13px] leading-5 text-muted-foreground">
                {description}
              </p>
            )}
            <MarkdownContent content={body} className="p-4" variant="document" />
          </>
        )}
      </div>
    </PageLayout>
  )
}
