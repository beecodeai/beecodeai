/**
 * EnvKvEditor — 环境变量 key-value 编辑器
 *
 * 支持预设 key 模式：预设 key 不可删除，只可编辑 value。
 * 自定义 key 可添加/删除。
 * 空 value 由调用方在 save 时通过 filterEmpty() 过滤。
 */

import { Plus, Trash2 } from 'lucide-react'
import { useId } from 'react'
import { Input } from '@/components/ui'

export interface PresetEnvKey {
  /** ENV key name (不可编辑) */
  key: string
  /** value 输入框的 placeholder */
  placeholder?: string
}

interface EnvKvEditorProps {
  /** 当前所有 env 值（含预设和自定义） */
  value: Record<string, string>
  onChange: (value: Record<string, string>) => void
  disabled?: boolean
  /** 预设 ENV key 列表，这些 key 不可删除，固定显示 */
  presetKeys?: PresetEnvKey[]
}

/**
 * 过滤空值 key：value 为空字符串的条目不保存。
 * 由调用方在 save 时使用，编辑过程中保留空值以支持先输 key 后输 value 的流程。
 */
export function filterEmpty(value: Record<string, string>): Record<string, string> {
  const result: Record<string, string> = {}
  for (const [k, v] of Object.entries(value)) {
    if (k && v !== '') {
      result[k] = v
    }
  }
  return result
}

/** 获取自定义 key（不在预设列表中的） */
function customKeys(
  value: Record<string, string>,
  presetKeys: PresetEnvKey[],
): { key: string; value: string }[] {
  const presetSet = new Set(presetKeys.map((p) => p.key))
  return Object.entries(value)
    .filter(([k]) => !presetSet.has(k))
    .map(([key, val]) => ({ key, value: val }))
}

export function EnvKvEditor({ value, onChange, disabled, presetKeys }: EnvKvEditorProps) {
  const newId = useId()
  const presets = presetKeys ?? []
  const custom = customKeys(value, presets)
  // Always show one empty row for adding new custom key
  const displayCustom = [...custom, { key: '', value: '' }]

  function updatePreset(key: string, val: string) {
    const next = { ...value, [key]: val }
    onChange(next)
  }

  function updateCustom(index: number, field: 'key' | 'value', fieldValue: string) {
    const oldEntry = displayCustom[index]
    const oldKey = oldEntry.key

    // Remove old key entry
    const next: Record<string, string> = {}
    for (const [k, v] of Object.entries(value)) {
      if (k === oldKey) continue
      if (k) next[k] = v
    }

    const newKey = field === 'key' ? fieldValue.trim() : oldKey
    const newValue = field === 'value' ? fieldValue : oldEntry.value
    // 保留空值（允许先输 key 后输 value），save 时由调用方 filterEmpty
    if (newKey) next[newKey] = newValue

    onChange(next)
  }

  function removeCustom(index: number) {
    const entry = custom[index]
    const next = { ...value }
    delete next[entry.key]
    onChange(next)
  }

  return (
    <div className="space-y-3">
      {/* Header */}
      <div className="grid grid-cols-[1fr_1fr_32px] gap-2 px-1">
        <span className="text-xs text-muted-foreground">变量名</span>
        <span className="text-xs text-muted-foreground">值</span>
        <span />
      </div>

      {/* Preset keys */}
      {presets.map((preset) => {
        const val = value[preset.key] ?? ''
        return (
          <div key={preset.key} className="grid grid-cols-[1fr_1fr_32px] gap-2 items-center">
            <div className="text-sm text-foreground truncate select-none py-2">{preset.key}</div>
            <Input
              type="text"
              value={val}
              onChange={(e) => updatePreset(preset.key, e.target.value)}
              placeholder={preset.placeholder ?? ''}
              autoComplete="off"
              disabled={disabled}
              className="text-sm"
            />
            <div className="w-8" />
          </div>
        )
      })}

      {/* Divider */}
      {custom.length > 0 && <div className="border-t border-border pt-1" />}

      {/* Custom keys */}
      {displayCustom.map((entry, index) => {
        const isLast = index === displayCustom.length - 1
        const isEmpty = !entry.key.trim() && !entry.value.trim()

        return (
          <div
            key={entry.key || `${newId}-${index}`}
            className="grid grid-cols-[1fr_1fr_32px] gap-2 items-center"
          >
            <Input
              type="text"
              value={entry.key}
              onChange={(e) => updateCustom(index, 'key', e.target.value)}
              placeholder={isLast ? '变量名' : ''}
              autoComplete="off"
              disabled={disabled}
              className="text-sm"
            />
            <Input
              type="text"
              value={entry.value}
              onChange={(e) => updateCustom(index, 'value', e.target.value)}
              placeholder={isLast ? '值' : ''}
              autoComplete="off"
              disabled={disabled}
              className="text-sm"
            />
            {!isLast && !isEmpty ? (
              <button
                type="button"
                onClick={() => removeCustom(index)}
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

      {/* Add custom button */}
      <button
        type="button"
        onClick={() => {
          // 空行已在末尾，点击无需额外操作
        }}
        disabled={disabled}
        className="inline-flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground transition-colors disabled:opacity-50"
      >
        <Plus size={14} />
        添加自定义环境变量
      </button>
    </div>
  )
}
