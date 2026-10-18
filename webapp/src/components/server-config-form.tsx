import { Eye, EyeOff, Loader2, SlidersHorizontal, X } from 'lucide-react'
import { type ReactNode, useEffect, useState } from 'react'
import { Button, Input } from '@/components/ui'
import type {
  ServerConfigEntry,
  ServerConfigSource,
  ServerConfigUpdateEntry,
} from '@/lib/schemas/search-api'

/**
 * 远程配置表单：字段只在被改动时才提交，未改动的键保持「缺席 = 不修改」。
 *
 * 搜索配置与 Git 配置共用这一套语义（留空=沿用/清除、密钥默认掩码可切换、只提交改动、
 * dirty 判定），避免两处各写一份后对「清空」的理解漂移。dirty 由 onDirtyChange 回传，
 * 供页面控制「保存」之外的动作（如连接测试）。
 */

const sourceLabel: Record<ServerConfigSource, string> = {
  database: '界面设置',
  environment: '服务器配置',
  default: '默认值',
}

const EMPTY_ITEMS: ServerConfigEntry[] = []

export function ServerConfigForm({
  title,
  description,
  items,
  hints,
  loading = false,
  loadError = null,
  beforeFields,
  saving,
  saveError,
  notice,
  onSave,
  onReload,
  onDirtyChange,
}: {
  title: string
  description: string
  items?: ServerConfigEntry[]
  hints?: Record<string, string>
  loading?: boolean
  loadError?: string | null
  beforeFields?: ReactNode
  saving: boolean
  saveError: string | null
  notice?: string | null
  onSave: (entries: ServerConfigUpdateEntry[]) => Promise<boolean>
  onReload: () => Promise<void>
  onDirtyChange?: (dirty: boolean) => void
}) {
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [revealed, setRevealed] = useState<Record<string, boolean>>({})
  const [restored, setRestored] = useState<ReadonlySet<string>>(new Set())
  const current = items ?? EMPTY_ITEMS

  // 明文类字段只放"界面设置"的值，未设置时留空，让服务器配置/默认值以灰色占位符显示。
  // 密钥类字段把当前生效值（含服务器配置/默认值）放进输入框，靠密码框默认掩码；
  // **绝不**把密钥放 placeholder——密码框只掩码 value，placeholder 会明文泄露。
  useEffect(() => {
    setDrafts(
      Object.fromEntries(
        current.map((item) => [
          item.key,
          item.kind === 'secret' || item.source === 'database' ? item.value : '',
        ]),
      ),
    )
    setRevealed({})
    setRestored(new Set())
  }, [current])

  function draft(key: string): string {
    return drafts[key] ?? ''
  }

  function setDraft(key: string, value: string): void {
    setDrafts((currentDrafts) => ({ ...currentDrafts, [key]: value }))
  }

  function clearField(item: ServerConfigEntry): void {
    if (item.kind === 'secret') {
      // 清除/回退密钥时恢复默认掩码，避免回落值被明文展示。
      setRevealed((currentRevealed) => ({ ...currentRevealed, [item.key]: false }))
    }
    if (item.source === 'database') {
      // 清除界面设置：明文类留空显示回落占位符；密钥类显示回落值（仍掩码）。
      setRestored((currentRestored) => new Set(currentRestored).add(item.key))
      setDraft(item.key, item.kind === 'secret' ? item.inheritedValue : '')
    } else if (item.kind === 'secret') {
      setDraft(item.key, item.value)
    } else {
      setDraft(item.key, '')
    }
  }

  const pendingEntries: ServerConfigUpdateEntry[] = []
  for (const item of current) {
    if (restored.has(item.key)) {
      pendingEntries.push({ key: item.key, clear: true })
      continue
    }
    const value = draft(item.key)
    if (value === '') {
      // 留空 = 沿用服务器上的配置：界面设置过的清掉覆盖，其余不提交（密钥也不能提交空值）。
      if (item.source === 'database') pendingEntries.push({ key: item.key, clear: true })
      continue
    }
    if (value !== item.value) pendingEntries.push({ key: item.key, value })
  }

  const dirty = pendingEntries.length > 0

  useEffect(() => {
    onDirtyChange?.(dirty)
  }, [dirty, onDirtyChange])

  async function submit(): Promise<void> {
    if (pendingEntries.length === 0) return
    await onSave(pendingEntries)
  }

  return (
    <section className="overflow-hidden rounded-2xl bg-background shadow-sm">
      <div className="flex items-center gap-2 px-4 pb-2 pt-4">
        <SlidersHorizontal size={18} className="text-muted-foreground" />
        <h2 className="font-semibold">{title}</h2>
      </div>
      <p className="px-4 pb-3 text-xs leading-5 text-muted-foreground">{description}</p>
      {beforeFields}
      {loading ? (
        <div className="flex items-center gap-2 border-t border-border px-4 py-3 text-sm text-muted-foreground">
          <Loader2 size={16} className="animate-spin" />
          正在读取配置
        </div>
      ) : null}
      {loadError ? (
        <div className="border-t border-border bg-rose-50 px-4 py-3 text-sm text-rose-800">
          <p className="font-medium">读取配置失败</p>
          <p className="mt-1 break-words font-mono text-xs leading-5">{loadError}</p>
        </div>
      ) : null}

      {current.map((item) => {
        const isSecret = item.kind === 'secret'
        const isRevealed = revealed[item.key] ?? false
        const value = draft(item.key)
        // ✕ 只在"点了确实有变化"时才出现：密钥的 env/default 未修改态不显示无效清除。
        const showClear = isSecret
          ? item.source === 'database' || value !== item.value
          : value !== ''
        const iconSlots = (isSecret ? 1 : 0) + (showClear ? 1 : 0)
        const hint = hints?.[item.key]
        return (
          <div key={item.key} className="border-t border-border px-4 py-3">
            <div className="mb-2 flex items-baseline justify-between gap-2">
              <span className="text-sm font-medium">{item.label}</span>
              {/* 值为空说明没有默认值可沿用：再标「来自默认值」会让人误以为存在默认密钥。 */}
              {item.value !== '' && (
                <span className="text-xs text-muted-foreground">
                  来自{sourceLabel[item.source]}
                </span>
              )}
            </div>
            <div className="relative">
              <Input
                type={isSecret && !isRevealed ? 'password' : 'text'}
                inputMode={isSecret ? undefined : 'text'}
                autoComplete="off"
                aria-label={item.label}
                className={iconSlots === 2 ? 'pr-20' : iconSlots === 1 ? 'pr-11' : undefined}
                placeholder={isSecret ? (value === '' ? '未配置' : '') : item.inheritedValue}
                value={value}
                onChange={(event) => {
                  // 密钥留空 = 沿用服务器上的配置：env/default 来源直接回到当前值（仍掩码），
                  // 避免出现可提交的空值；界面设置过的留空则提交 clear。
                  const nextValue =
                    isSecret && event.target.value === '' && item.source !== 'database'
                      ? item.value
                      : event.target.value
                  setDraft(item.key, nextValue)
                  setRestored((currentRestored) => {
                    if (!currentRestored.has(item.key)) return currentRestored
                    const nextRestored = new Set(currentRestored)
                    nextRestored.delete(item.key)
                    return nextRestored
                  })
                }}
              />
              <div className="absolute inset-y-0 right-0 flex items-center pr-1">
                {isSecret && (
                  <button
                    type="button"
                    aria-label={isRevealed ? '隐藏密钥' : '显示密钥'}
                    className="flex h-9 w-9 items-center justify-center rounded-md text-muted-foreground"
                    onClick={() =>
                      setRevealed((currentRevealed) => ({
                        ...currentRevealed,
                        [item.key]: !isRevealed,
                      }))
                    }
                  >
                    {isRevealed ? <EyeOff size={18} /> : <Eye size={18} />}
                  </button>
                )}
                {showClear && (
                  <button
                    type="button"
                    aria-label={'清除' + item.label}
                    className="flex h-9 w-9 items-center justify-center rounded-md text-muted-foreground"
                    onClick={() => clearField(item)}
                  >
                    <X size={18} />
                  </button>
                )}
              </div>
            </div>
            {hint && <p className="mt-1.5 text-xs leading-4 text-muted-foreground">{hint}</p>}
          </div>
        )
      })}

      {saveError && (
        <div className="border-t border-border bg-rose-50 px-4 py-3 text-sm text-rose-800">
          <p className="font-medium">保存失败</p>
          <p className="mt-1 break-words font-mono text-xs leading-5">{saveError}</p>
        </div>
      )}
      {notice && (
        <p className="border-t border-border bg-amber-50 px-4 py-3 text-sm text-amber-800">
          {notice}
        </p>
      )}
      <div className="border-t border-border p-4">
        <Button className="w-full" disabled={!dirty || saving} onClick={() => void submit()}>
          {saving ? <Loader2 size={16} className="mr-2 animate-spin" /> : null}
          {saving ? '正在保存' : '保存'}
        </Button>
        <button
          type="button"
          className="mt-2 w-full text-center text-xs text-muted-foreground underline-offset-2 hover:underline"
          onClick={() => void onReload()}
        >
          放弃修改并重新读取
        </button>
      </div>
    </section>
  )
}
