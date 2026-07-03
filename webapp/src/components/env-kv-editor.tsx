/**
 * EnvKvEditor — 环境变量 key-value 编辑器
 *
 * 设计：按语义分组渲染预设 key（如 LLM 协议适配器），每个 key 有
 * 人类可读 label（如「服务地址」）+ env key 辅助说明，密钥字段默认遮罩。
 * 自定义 key 由 CustomVarsCard 管理（点按钮添加、key/value 标注区分）。
 *
 * 空 value 由调用方在 save 时通过 filterEmpty() 过滤。
 */

import { Eye, EyeOff } from 'lucide-react'
import { useMemo, useState } from 'react'
import { CustomVarsCard } from '@/components/custom-vars-card'
import { Input, type InputProps } from '@/components/ui'
import { FormCard } from '@/components/ui/form-card'
import { cn } from '@/lib/utils'

// ---------------------------------------------------------------------------
// 类型定义
// ---------------------------------------------------------------------------

export interface PresetEnvKey {
  /** ENV key name（不可编辑） */
  key: string
  /** value 输入框的 placeholder（只用格式提示，不放具体值） */
  placeholder?: string
  /** 人类可读的语义标签，如「服务地址」「API 密钥」 */
  label?: string
  /** 字段类型；密钥用 password（默认遮罩 + 显示切换） */
  type?: 'text' | 'password'
  /** 行尾辅助说明 */
  hint?: string
}

export interface PresetEnvGroup {
  /** 分组标识 */
  id: string
  /** 分组标题，如「Anthropic 协议」 */
  title: string
  /** 分组描述，如「Claude 兼容接口」 */
  description?: string
  keys: PresetEnvKey[]
}

interface EnvKvEditorProps {
  value: Record<string, string>
  onChange: (value: Record<string, string>) => void
  disabled?: boolean
  /** 结构化预设分组（推荐，挖掘 key 的语义结构） */
  presetGroups?: PresetEnvGroup[]
  /** 扁平预设 key（向后兼容；提供时归入单个匿名分组） */
  presetKeys?: PresetEnvKey[]
}

// ---------------------------------------------------------------------------
// 工具函数
// ---------------------------------------------------------------------------

/**
 * 过滤空值 key：value 为空字符串的条目不保存。
 * 由调用方在 save 时使用，编辑过程中保留空值以支持先输 key 后输 value 的流程。
 */
export function filterEmpty(value: Record<string, string>): Record<string, string> {
  const result: Record<string, string> = {}
  for (const [k, v] of Object.entries(value)) {
    if (k && v !== '') result[k] = v
  }
  return result
}

/** 收集所有分组内的预设 key 名 */
function presetKeySet(groups: PresetEnvGroup[]): Set<string> {
  const s = new Set<string>()
  for (const g of groups) for (const k of g.keys) s.add(k.key)
  return s
}

// ---------------------------------------------------------------------------
// 密钥输入框：默认遮罩 + Eye 切换显示
// ---------------------------------------------------------------------------

function SecretInput(props: Omit<InputProps, 'type'>) {
  const [shown, setShown] = useState(false)
  return (
    <div className="relative">
      <Input
        {...props}
        type={shown ? 'text' : 'password'}
        className={cn('pr-10', props.className)}
      />
      <button
        type="button"
        tabIndex={-1}
        onClick={() => setShown((s) => !s)}
        aria-label={shown ? '隐藏密钥' : '显示密钥'}
        className="absolute right-1.5 top-1/2 -translate-y-1/2 inline-flex items-center justify-center w-8 h-8 rounded-md text-muted-foreground hover:text-foreground hover:bg-muted active:scale-95 transition-all"
      >
        {shown ? <EyeOff size={15} /> : <Eye size={15} />}
      </button>
    </div>
  )
}

// ---------------------------------------------------------------------------
// 预设配置项行：语义 label（主）+ env key（辅）+ 输入框
// ---------------------------------------------------------------------------

interface PresetRowProps {
  preset: PresetEnvKey
  value: string
  disabled?: boolean
  onChange: (v: string) => void
}

function PresetRow({ preset, value, disabled, onChange }: PresetRowProps) {
  const isSecret = preset.type === 'password'
  const label = preset.label ?? preset.key
  const inputProps = {
    value,
    onChange: (e: React.ChangeEvent<HTMLInputElement>) => onChange(e.target.value),
    placeholder: preset.placeholder ?? '',
    autoComplete: 'off' as const,
    disabled,
  }
  return (
    <div className="px-4 py-2.5">
      <div className="flex items-baseline justify-between gap-2 mb-1.5">
        <div className="flex items-baseline gap-1.5 min-w-0">
          <span className="text-[15px] font-medium text-foreground shrink-0">{label}</span>
          <code className="text-[11px] leading-none text-muted-foreground/70 font-mono truncate">
            {preset.key}
          </code>
        </div>
        {preset.hint && (
          <span className="text-[11px] text-muted-foreground shrink-0">{preset.hint}</span>
        )}
      </div>
      {isSecret ? (
        <SecretInput {...inputProps} className="text-[15px] font-mono" />
      ) : (
        <Input {...inputProps} className="text-[15px] font-mono" />
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// 主组件
// ---------------------------------------------------------------------------

export function EnvKvEditor({
  value,
  onChange,
  disabled,
  presetGroups,
  presetKeys,
}: EnvKvEditorProps) {
  const groups = useMemo<PresetEnvGroup[]>(
    () =>
      presetGroups ??
      (presetKeys?.length ? [{ id: '_flat', title: '预设变量', keys: presetKeys }] : []),
    [presetGroups, presetKeys],
  )
  const keySet = useMemo(() => presetKeySet(groups), [groups])

  function updatePreset(key: string, val: string) {
    onChange({ ...value, [key]: val })
  }

  return (
    <div className="space-y-3">
      {/* 预设分组卡片 */}
      {groups.map((group) => (
        <FormCard key={group.id}>
          {(group.title || group.description) && (
            <div className="px-4 pt-3 pb-2 flex items-baseline gap-2 border-b border-border/70">
              {group.title && (
                <h3 className="text-[13px] font-semibold text-foreground">{group.title}</h3>
              )}
              {group.description && (
                <span className="text-[11px] text-muted-foreground truncate">
                  {group.description}
                </span>
              )}
            </div>
          )}
          <div className="divide-y divide-border/70">
            {group.keys.map((preset) => (
              <PresetRow
                key={preset.key}
                preset={preset}
                value={value[preset.key] ?? ''}
                disabled={disabled}
                onChange={(v) => updatePreset(preset.key, v)}
              />
            ))}
          </div>
        </FormCard>
      ))}

      {/* 自定义变量卡片（点按钮添加、key/value 标注区分） */}
      <CustomVarsCard value={value} onChange={onChange} presets={keySet} disabled={disabled} />
    </div>
  )
}
