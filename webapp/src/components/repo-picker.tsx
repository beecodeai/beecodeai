/**
 * RepoPicker — 代码库单选底部弹层（列表页 / 建任务 / 换库 / 凭证归属 / @代码库共用）。
 *
 * 只做 RepoConfig → PickerItem / PickerGroup 的领域映射；弹层骨架、搜索、分组折叠与
 * 高度统一在共享 PickerModal（min-h-[33vh] max-h-[70vh]），不再自建 portal / 遮罩 / 列表。
 *
 * 平铺（默认）：候选是全量代码库 → 搜索框常显；置顶优先 → 名称；点行即选并关闭；
 * showCurrent=true 时把当前项置灰并标「当前」，false 时只置灰（@代码库）。
 *
 * 分组（groupByTeam）：@代码库使用。当前团队一组、每个其他团队一组，独立折叠；
 * 当前团队默认展开，其他团队默认收起；当前库放在所属组最后，标「当前任务」。
 * 团队名从 repo.teamName 推导，不额外请求。
 *
 * 禁用行统一使用 readable 样式（#999 文字），覆盖 @代码库和建任务页「更多…」两个入口；
 * 其他选择器仍使用 PickerModal 的共享 dim 默认。
 */
import { useEffect, useMemo, useState } from 'react'
import { type PickerGroup, type PickerItem, PickerModal } from '@/components/picker-modal'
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
  /** 置灰项（通常是当前项）；showCurrent / currentLabel 决定文案。 */
  disabledId?: number | null
  showCurrent?: boolean
  /** 是否把当前项置顶并显示选中圆点；默认 false，保持既有调用方行为。 */
  currentFirst?: boolean
  /** 当前任务所属团队；提供后用于「当前团队」分组标题。 */
  teamId?: number | null
  /** 按团队分组、独立折叠（@代码库使用）；默认 false 保持既有平铺行为。 */
  groupByTeam?: boolean
  /** 分组模式下把当前库放到所属组最后（@代码库使用）。 */
  currentLast?: boolean
  /** 禁用项文案；不传时 showCurrent 为「当前」，否则为空。 */
  currentLabel?: string
  /** 非确认模式：点行即提交。确认模式下由 onConfirm 提交，不需要传。 */
  onSelect?: (repoId: number) => void
  onClose: () => void
  /** 选中只高亮、点底部「保存」才提交；默认 false（点即选）。 */
  confirmMode?: boolean
  /** 确认模式的提交：返回错误文案则留在弹层内展示，返回 null 表示成功（由调用方关闭）。 */
  onConfirm?: (repoId: number) => Promise<string | null>
  /** 副行内容：'source' = 完整地址（默认），'description' = 描述（@代码库沿用现状）。 */
  subtitle?: 'source' | 'description'
  /** 无匹配且搜索为空时的空态文案；默认「暂无代码库」。 */
  emptyText?: string
}

function toPickerItem(
  repo: RepoListItem,
  disabledId: number | null | undefined,
  disabledDescription: string,
  subtitle: 'source' | 'description',
): PickerItem {
  return {
    id: repo.id,
    label: repo.name,
    subtitle: subtitle === 'description' ? repo.description || '暂无描述' : repoSourceLabel(repo),
    keywords: [normalizeGitUrl(repo.gitUrl), repo.localPath ?? ''],
    disabled: repo.id === disabledId,
    disabledDescription: repo.id === disabledId ? disabledDescription : '',
  }
}

/** 当前库在组末：其余行保持 未归档 → 置顶 → 名称。 */
function sortGroup(
  items: RepoListItem[],
  disabledId: number | null | undefined,
  currentLast: boolean,
) {
  const sorted = sortReposByPinned(items)
  if (!currentLast || disabledId == null) return sorted
  return [
    ...sorted.filter((repo) => repo.id !== disabledId),
    ...sorted.filter((repo) => repo.id === disabledId),
  ]
}

export function RepoPicker({
  visible,
  title,
  repos,
  disabledId,
  showCurrent = false,
  currentFirst = false,
  teamId,
  groupByTeam = false,
  currentLast = false,
  currentLabel,
  onSelect,
  onClose,
  confirmMode = false,
  onConfirm,
  subtitle = 'source',
  emptyText = '暂无代码库',
}: RepoPickerProps) {
  const disabledDescription = currentLabel ?? (showCurrent && disabledId != null ? '当前' : '')
  // 确认模式下，选中只记在本地，点「保存」才提交。
  const [pendingId, setPendingId] = useState<number | null>(disabledId ?? null)
  const [saving, setSaving] = useState(false)
  const [confirmError, setConfirmError] = useState<string | null>(null)
  useEffect(() => {
    if (visible) {
      setPendingId(disabledId ?? null)
      setSaving(false)
      setConfirmError(null)
    }
  }, [visible, disabledId])

  const handleConfirm = async () => {
    if (pendingId == null || pendingId === disabledId || saving) return
    setSaving(true)
    setConfirmError(null)
    try {
      const message = (await onConfirm?.(pendingId)) ?? null
      if (message) setConfirmError(message)
    } finally {
      setSaving(false)
    }
  }

  const items = useMemo<PickerItem[]>(() => {
    if (groupByTeam) return []
    return sortReposByPinned(repos).map((repo) =>
      toPickerItem(repo, disabledId, disabledDescription, subtitle),
    )
  }, [repos, disabledId, subtitle, groupByTeam, disabledDescription])

  const groups = useMemo<PickerGroup[]>(() => {
    if (!groupByTeam) return []
    const byTeam = new Map<number, RepoListItem[]>()
    for (const repo of repos) {
      if (repo.teamId == null) continue
      const list = byTeam.get(repo.teamId) ?? []
      list.push(repo)
      byTeam.set(repo.teamId, list)
    }

    const result: PickerGroup[] = []
    const currentRepos = teamId == null ? [] : (byTeam.get(teamId) ?? [])
    if (currentRepos.length > 0) {
      const teamName = currentRepos.find((repo) => repo.teamName)?.teamName
      result.push({
        key: 'team:' + String(teamId),
        title: teamName ? '当前团队 · ' + teamName : '当前团队',
        items: sortGroup(currentRepos, disabledId, currentLast).map((repo) =>
          toPickerItem(repo, disabledId, disabledDescription, subtitle),
        ),
        defaultExpanded: true,
      })
    }

    const otherTeams = [...byTeam.entries()]
      .filter(([id]) => id !== teamId)
      .sort(
        (a, b) =>
          (a[1].find((repo) => repo.teamName)?.teamName ?? '').localeCompare(
            b[1].find((repo) => repo.teamName)?.teamName ?? '',
          ) || a[0] - b[0],
      )
    for (const [id, teamRepos] of otherTeams) {
      const teamName = teamRepos.find((repo) => repo.teamName)?.teamName
      result.push({
        key: 'team:' + String(id),
        title: teamName ?? '团队',
        items: sortGroup(teamRepos, disabledId, false).map((repo) =>
          toPickerItem(repo, disabledId, disabledDescription, subtitle),
        ),
        defaultExpanded: false,
      })
    }
    return result
  }, [repos, teamId, groupByTeam, currentLast, disabledId, subtitle, disabledDescription])

  return (
    <PickerModal
      visible={visible}
      title={title}
      items={groupByTeam ? [] : items}
      groups={groupByTeam ? groups : undefined}
      selectedId={confirmMode ? pendingId : !groupByTeam && currentFirst ? disabledId : undefined}
      searchable
      searchPlaceholder="搜索代码库"
      searchEmptyText="没有找到匹配的代码库"
      emptyText={emptyText}
      disabledTone="readable"
      confirmOnSelect={confirmMode}
      closeOnSelect={!confirmMode}
      confirmLabel={saving ? '保存中…' : '保存'}
      confirmDisabled={
        confirmMode ? pendingId == null || pendingId === disabledId || saving : undefined
      }
      footerExtra={
        confirmMode && confirmError ? (
          <p className="mb-2 text-[13px] leading-5 text-destructive">{confirmError}</p>
        ) : undefined
      }
      onConfirm={confirmMode ? () => void handleConfirm() : undefined}
      onSelect={(item) => {
        if (confirmMode) {
          setPendingId(Number(item.id))
          setConfirmError(null)
          return
        }
        onSelect?.(Number(item.id))
      }}
      onClose={onClose}
      // 搜索 + 按团队分组 + 每行带归属/说明：富选择器，桌面走 512 内容对话框。
      desktopDialog
    />
  )
}
