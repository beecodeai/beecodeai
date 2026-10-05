/**
 * RepoButtonGroup — 建任务 / 编辑任务选库
 *
 * 平铺当前上下文的代码库胶囊（默认选中第一个、不设上限）；末尾「更多…」打开全量
 * 单选弹层，可从全部代码库中选。没有胶囊时给正常的「选择代码库」按钮；
 * 只读态展示当前库与原因，加载态展示加载中（避免误判可改）。
 */

import { ChevronDown } from 'lucide-react'
import { useState } from 'react'
import { RepoPicker } from '@/components/repo-picker.js'
import { cn } from '@/lib/utils'
import type { RepoConfig } from '@/services/repo-store.js'

interface RepoButtonGroupProps {
  /** 平铺的代码库（按当前清单类型收窄） */
  repos: RepoConfig[]
  /** 全量代码库（「更多…」/「选择代码库」的候选） */
  allRepos: RepoConfig[]
  /** 当前选中的 repo id */
  selectedId?: number | null
  /** 选中回调 */
  onSelect: (id: number) => void
  /** 是否只读（编辑模式且不可更换） */
  disabled?: boolean
  /** 只读原因；仅只读时展示 */
  disabledReason?: string
  /** 会话状态加载中；加载完成前不可选 */
  loading?: boolean
}

export function RepoButtonGroup({
  repos,
  allRepos,
  selectedId,
  onSelect,
  disabled = false,
  disabledReason,
  loading = false,
}: RepoButtonGroupProps) {
  const [pickerOpen, setPickerOpen] = useState(false)

  if (disabled || loading) {
    return (
      <div className="px-4 py-3.5">
        <div className="mb-2 text-[13px] text-muted-foreground">代码库</div>
        <div className="text-[15px] text-foreground">
          {loading ? '加载中…' : (allRepos.find((repo) => repo.id === selectedId)?.name ?? '—')}
        </div>
        {!loading && disabledReason && (
          <p className="mt-1.5 text-[12px] leading-5 text-amber-600">{disabledReason}</p>
        )}
      </div>
    )
  }

  const openPicker = () => setPickerOpen(true)

  // 从弹层选中的库可能不在当前平铺列表里；补一个选中 chip，避免「选完看不到选中态」。
  const selectedOutsideList =
    selectedId != null && !repos.some((repo) => repo.id === selectedId)
      ? allRepos.find((repo) => repo.id === selectedId)
      : undefined

  return (
    <div className="px-4 py-3.5">
      <div className="mb-2 text-[13px] text-muted-foreground">代码库</div>
      {allRepos.length === 0 ? (
        <div className="text-[15px] text-muted-foreground">暂无代码库，请先在设置中创建</div>
      ) : repos.length === 0 ? (
        <button
          type="button"
          onClick={openPicker}
          className="flex w-full items-center justify-between gap-2 rounded-lg border border-border bg-background px-3 py-2.5 text-left text-[15px] text-foreground active:bg-muted/50"
        >
          <span>{selectedOutsideList?.name ?? '选择代码库'}</span>
          <ChevronDown size={16} className="shrink-0 text-muted-foreground" />
        </button>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          {repos.map((repo) => {
            const isSelected = repo.id === selectedId
            return (
              <button
                key={repo.id}
                type="button"
                onClick={() => onSelect(repo.id)}
                className={cn(
                  'shrink-0 rounded-full px-3.5 py-1.5 text-[14px] transition-colors',
                  isSelected
                    ? 'bg-foreground text-background'
                    : 'border border-border text-foreground active:bg-muted/50',
                )}
              >
                {repo.name}
              </button>
            )
          })}
          {selectedOutsideList && (
            <button
              type="button"
              onClick={() => onSelect(selectedOutsideList.id)}
              className="shrink-0 rounded-full bg-foreground px-3.5 py-1.5 text-[14px] text-background transition-colors"
            >
              {selectedOutsideList.name}
            </button>
          )}
          {allRepos.length > repos.length && (
            <button
              type="button"
              onClick={openPicker}
              className="shrink-0 rounded-full border border-border px-3.5 py-1.5 text-[14px] text-foreground active:bg-muted/50"
            >
              更多…
            </button>
          )}
        </div>
      )}

      <RepoPicker
        visible={pickerOpen}
        title="选择代码库"
        repos={allRepos}
        disabledId={selectedId}
        showCurrent
        onSelect={onSelect}
        onClose={() => setPickerOpen(false)}
      />
    </div>
  )
}
