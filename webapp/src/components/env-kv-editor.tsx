/**
 * EnvKvEditor — 环境变量 key-value 编辑器
 *
 * 用于编辑 provider 的 env 配置。
 * 每行一对 key-value，可添加/删除行。
 */

import { Plus, Trash2 } from 'lucide-react'
import { Input } from '@/components/ui'

interface EnvKvEditorProps {
  value: Record<string, string>
  onChange: (value: Record<string, string>) => void
  disabled?: boolean
}

interface EnvEntry {
  key: string
  value: string
}

function recordToEntries(record: Record<string, string>): EnvEntry[] {
  return Object.entries(record).map(([key, value]) => ({ key, value }))
}

function entriesToRecord(entries: EnvEntry[]): Record<string, string> {
  const result: Record<string, string> = {}
  for (const entry of entries) {
    if (entry.key.trim()) {
      result[entry.key.trim()] = entry.value
    }
  }
  return result
}

export function EnvKvEditor({ value, onChange, disabled }: EnvKvEditorProps) {
  const entries = recordToEntries(value)
  // 始终末尾有一个空行用于添加
  const displayEntries = [...entries, { key: '', value: '' }]

  function updateEntry(index: number, field: 'key' | 'value', fieldValue: string) {
    const newEntries = [...displayEntries]
    newEntries[index] = { ...newEntries[index], [field]: fieldValue }
    // 过滤掉末尾的空行（但保留用户正在编辑的）
    const record = entriesToRecord(newEntries.filter((e) => e.key.trim() || e.value.trim()))
    // 如果当前行有内容，保留它
    if (newEntries[index].key.trim() || newEntries[index].value.trim()) {
      record[newEntries[index].key.trim()] = newEntries[index].value
    }
    onChange(record)
  }

  function removeEntry(index: number) {
    const newEntries = entries.filter((_, i) => i !== index)
    onChange(entriesToRecord(newEntries))
  }

  return (
    <div className="space-y-2">
      {/* Header */}
      <div className="grid grid-cols-[1fr_1fr_32px] gap-2 px-1">
        <span className="text-xs text-muted-foreground">变量名</span>
        <span className="text-xs text-muted-foreground">值</span>
        <span />
      </div>

      {/* Rows */}
      {displayEntries.map((entry, index) => {
        const isLast = index === displayEntries.length - 1
        const isEmpty = !entry.key.trim() && !entry.value.trim()
        const rowKey = entry.key || `__empty_${index}`

        return (
          <div key={rowKey} className="grid grid-cols-[1fr_1fr_32px] gap-2 items-center">
            <Input
              type="text"
              value={entry.key}
              onChange={(e) => updateEntry(index, 'key', e.target.value)}
              placeholder={isLast ? 'ANTHROPIC_MODEL' : ''}
              autoComplete="off"
              disabled={disabled}
              className="text-sm"
            />
            <Input
              type="text"
              value={entry.value}
              onChange={(e) => updateEntry(index, 'value', e.target.value)}
              placeholder={isLast ? 'glm-5.1' : ''}
              autoComplete="off"
              disabled={disabled}
              className="text-sm"
            />
            {!isLast && !isEmpty ? (
              <button
                type="button"
                onClick={() => removeEntry(index)}
                disabled={disabled}
                className="inline-flex items-center justify-center w-8 h-8 rounded text-muted-foreground hover:text-destructive hover:bg-destructive/10 active:scale-95 transition-all disabled:opacity-50"
              >
                <Trash2 size={14} />
              </button>
            ) : (
              <div className="w-8" />
            )}
          </div>
        )
      })}

      {/* Add button (hidden when last empty row is visible) */}
      {entries.length > 0 && (
        <button
          type="button"
          onClick={() => onChange({ ...value, '': '' })}
          disabled={disabled}
          className="inline-flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground transition-colors disabled:opacity-50"
        >
          <Plus size={14} />
          添加变量
        </button>
      )}
    </div>
  )
}
