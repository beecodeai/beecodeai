/**
 * RepoPicker — 代码库单选底部弹层（列表页 / 建任务 / 换库 / 凭证归属 / @代码库共用）。
 *
 * 只做 RepoConfig → PickerItem 的领域映射；弹层骨架、搜索与高度统一在共享 PickerModal
 * （min-h-[30vh] max-h-[70vh]），不再自建 portal / 遮罩 / 列表。
 *
 * 规则：候选是全量代码库 → 搜索框常显；置顶优先 → 名称；点行即选并关闭；
 * showCurrent=true 时把当前项置灰并标「当前」，false 时只置灰（@代码库）。
 * 搜索匹配名称 / Git 地址 / 本地路径（通过 PickerItem.keywords）。
 */

import { useMemo } from 'react'
import { type PickerItem, PickerModal } from '@/components/picker-modal'
import {
  normalizeGitUrl,
  type RepoListItem,
  repoSourceLabel,
  sortReposByPinned,
} from '@/lib/repo-source.js'

interface RepoPickerProps {
  visible: boolean
  title: string
  repos: RepoListItem[]
  /** 置灰项（通常是当前项）；showCurrent 决定是否标「当前」。 */
  disabledId?: number | null
  showCurrent?: boolean
  /** 是否把当前项置顶并显示选中圆点；默认 false，保持既有调用方行为。 */
  currentFirst?: boolean
  onSelect: (repoId: number) => void
  onClose: () => void
  /** 副行内容：'source' = 完整地址（默认），'description' = 描述（@代码库沿用现状）。 */
  subtitle?: 'source' | 'description'
  /** 无匹配且搜索为空时的空态文案；默认「暂无代码库」。 */
  emptyText?: string
}

export function RepoPicker({
  visible,
  title,
  repos,
  disabledId,
  showCurrent = false,
  currentFirst = false,
  onSelect,
  onClose,
  subtitle = 'source',
  emptyText = '暂无代码库',
}: RepoPickerProps) {
  const items = useMemo<PickerItem[]>(() => {
    const mapped: PickerItem[] = sortReposByPinned(repos).map((repo) => ({
      id: repo.id,
      label: repo.name,
      subtitle: subtitle === 'description' ? repo.description || '暂无描述' : repoSourceLabel(repo),
      keywords: [normalizeGitUrl(repo.gitUrl), repo.localPath ?? ''],
      disabled: repo.id === disabledId,
      disabledDescription: showCurrent && repo.id === disabledId ? '当前' : '',
    }))
    return mapped
  }, [repos, disabledId, showCurrent, subtitle])

  return (
    <PickerModal
      visible={visible}
      title={title}
      items={items}
      selectedId={currentFirst ? disabledId : undefined}
      searchable
      searchPlaceholder="搜索代码库"
      searchEmptyText="没有找到匹配的代码库"
      emptyText={emptyText}
      onSelect={(item) => onSelect(Number(item.id))}
      onClose={onClose}
    />
  )
}
