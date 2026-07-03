/**
 * CustomVarsCard — 自定义环境变量卡片
 *
 * 独立管理「自定义变量」（非预设 key）：
 * - 点「添加自定义变量」按钮才新增一行（不靠输入触发）
 * - key/value 都用等宽字体；key 浅灰底（标签感）、value 白底边框（输入感）区分
 * - 紧凑布局（h-8 输入框、无文字 label），节省垂直空间
 * - 草稿（key 还空）保留在本地 state，key 非空后才写入 value
 */

import { Plus, Trash2 } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { Input } from '@/components/ui'
import { FormCard } from '@/components/ui/form-card'

interface DraftEntry {
  /** 本地唯一 id（React key + DOM ref 索引） */
  id: string
  key: string
  value: string
}

/** 从 value 派生已确认的自定义 drafts（value 中非预设、key 非空的条目） */
function valueToDrafts(value: Record<string, string>, presets: Set<string>): DraftEntry[] {
  return Object.entries(value)
    .filter(([k]) => k && !presets.has(k))
    .map(([key, val]) => ({ id: `k_${key}`, key, value: val }))
}

interface CustomVarsCardProps {
  value: Record<string, string>
  onChange: (v: Record<string, string>) => void
  /** 预设 key 集合（用于区分自定义） */
  presets: Set<string>
  disabled?: boolean
}

export function CustomVarsCard({ value, onChange, presets, disabled }: CustomVarsCardProps) {
  const nonceRef = useRef(0)
  const keyInputRefs = useRef<Map<string, HTMLInputElement>>(new Map())
  const [drafts, setDrafts] = useState<DraftEntry[]>(() => valueToDrafts(value, presets))
  const lastEmitted = useRef(value)

  // 外部 value 变化（如改预设字段、edit 页加载 provider）时同步：
  // 已确认项以 value 为准重派生，本地空 key 草稿保留（不丢失正在编辑的行）
  useEffect(() => {
    if (value === lastEmitted.current) return
    lastEmitted.current = value
    setDrafts((prev) => {
      const confirmed = valueToDrafts(value, presets)
      const emptyDrafts = prev.filter((d) => !d.key.trim())
      return [...confirmed, ...emptyDrafts]
    })
  }, [value, presets])

  /** 合并 drafts 到 value（保留预设部分）并向上 emit */
  function emit(next: DraftEntry[]) {
    setDrafts(next)
    const nv: Record<string, string> = {}
    for (const [k, v] of Object.entries(value)) {
      if (presets.has(k)) nv[k] = v
    }
    for (const d of next) {
      const k = d.key.trim()
      if (k) nv[k] = d.value
    }
    lastEmitted.current = nv
    onChange(nv)
  }

  function addDraft() {
    const id = `n${nonceRef.current++}`
    emit([...drafts, { id, key: '', value: '' }])
    requestAnimationFrame(() => keyInputRefs.current.get(id)?.focus())
  }

  function updateDraft(id: string, field: 'key' | 'value', v: string) {
    emit(drafts.map((d) => (d.id === id ? { ...d, [field]: v } : d)))
  }

  function removeDraft(id: string) {
    emit(drafts.filter((d) => d.id !== id))
  }

  return (
    <FormCard>
      <div className="px-4 pt-3 pb-2 flex items-baseline gap-2 border-b border-border/70">
        <h3 className="text-[13px] font-semibold text-foreground">自定义变量</h3>
        <span className="text-[11px] text-muted-foreground">其他环境变量</span>
      </div>

      {drafts.length === 0 ? (
        <div className="px-4 py-5 text-center text-xs text-muted-foreground">暂无自定义变量</div>
      ) : (
        <div className="divide-y divide-border/70">
          {drafts.map((d) => (
            <div key={d.id} className="px-4 py-2 space-y-1">
              <div className="flex gap-1.5 items-center">
                {/* key：浅灰底（标签感），focus 时转白底带边框 */}
                <Input
                  ref={(el) => {
                    if (!el) return
                    keyInputRefs.current.set(d.id, el)
                    return () => {
                      keyInputRefs.current.delete(d.id)
                    }
                  }}
                  type="text"
                  value={d.key}
                  onChange={(e) => updateDraft(d.id, 'key', e.target.value)}
                  placeholder="VARIABLE_NAME"
                  autoComplete="off"
                  disabled={disabled}
                  className="font-mono text-sm h-8 flex-1 bg-muted! border-transparent!"
                />
                <button
                  type="button"
                  onClick={() => removeDraft(d.id)}
                  disabled={disabled}
                  aria-label="删除变量"
                  className="inline-flex items-center justify-center w-7 h-7 shrink-0 rounded-md text-muted-foreground hover:text-destructive hover:bg-destructive/10 active:scale-95 transition-all disabled:opacity-50"
                >
                  <Trash2 size={13} />
                </button>
              </div>
              {/* value：白底边框（输入感） */}
              <Input
                type="text"
                value={d.value}
                onChange={(e) => updateDraft(d.id, 'value', e.target.value)}
                autoComplete="off"
                disabled={disabled}
                className="font-mono text-sm h-8"
              />
            </div>
          ))}
        </div>
      )}

      <div className="p-3">
        <button
          type="button"
          onClick={addDraft}
          disabled={disabled}
          className="w-full inline-flex items-center justify-center gap-1.5 py-2.5 text-sm text-muted-foreground hover:text-foreground border border-dashed border-input rounded-xl hover:bg-muted/50 hover:border-primary/50 transition-colors disabled:opacity-50"
        >
          <Plus size={15} />
          添加自定义变量
        </button>
      </div>
    </FormCard>
  )
}
