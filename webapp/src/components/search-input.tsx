/**
 * SearchInput — 页面级列表搜索框（代码库 / 凭证 / 团队共用）。
 *
 * 统一图标、高度、圆角、边框、焦点态和清空按钮；各页把它放在列表滚动区外固定在顶部。
 * 弹层/选择器内部的紧凑搜索（填充底色、无边框）不是这个组件，见 picker-modal；
 * 带提交按钮的搜索表单（任务搜索）也保持自己的形态。
 */

import { Search, X } from 'lucide-react'
import { Input } from '@/components/ui'
import { cn } from '@/lib/utils'

interface SearchInputProps {
  value: string
  onChange: (value: string) => void
  placeholder: string
  className?: string
}

export function SearchInput({ value, onChange, placeholder, className }: SearchInputProps) {
  return (
    <div className={cn('relative', className)}>
      <Search
        size={16}
        aria-hidden
        className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground"
      />
      <Input
        type="text"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        aria-label={placeholder}
        className="pl-9 pr-9"
      />
      {value !== '' && (
        <button
          type="button"
          aria-label="清空搜索"
          onClick={() => onChange('')}
          className="absolute right-2 top-1/2 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-full text-muted-foreground active:bg-muted"
        >
          <X size={15} />
        </button>
      )}
    </div>
  )
}
