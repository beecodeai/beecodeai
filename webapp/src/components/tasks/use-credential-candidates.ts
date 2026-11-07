import { useEffect, useMemo } from 'react'
import { useOptionalAppRuntime } from '@/app/app-controller'
import type { PickerGroup, PickerItem } from '@/components/picker-modal.js'
import { useCredentialStore } from '@/services/credential-store'

export interface CredentialCandidates {
  /** 平铺候选：供任务表单已选 chip / 多选弹层使用（保留团队名 / 个人 tag）。 */
  items: PickerItem[]
  /** 按「当前团队 → 个人 → 其他团队」分组；任务对话选择器使用。 */
  groups: PickerGroup[]
  /** 该团队当前「自动带上」的凭证 id（新建任务默认集合）。 */
  autoIds: number[]
  loaded: boolean
  /** 候选加载失败的原因；空态与失败态要分开，不能把失败显示成「暂无可用凭证」。 */
  error: string | null
}

const byName = (a: { name: string; id: number }, b: { name: string; id: number }) =>
  a.name.localeCompare(b.name) || a.id - b.id

/**
 * 任务凭证候选（候选规则唯一实现）：本人个人凭证 + 所有可见团队凭证。
 *
 * 凭证不再归属代码库，候选与库无关；teamId 只用于「当前团队」分组与推导
 * 「新建任务的默认自动集合」（任务所属团队的 autoMaterialize 凭证）。无库任务同样按团队取 autoIds。
 * task 作用域临时凭证不进候选，只从「临时」入口添加。
 */
export function useCredentialCandidates(
  teamId: number | null | undefined,
  enabled: boolean,
): CredentialCandidates {
  const runtime = useOptionalAppRuntime()
  const currentUserId = runtime?.user?.id

  const credentials = useCredentialStore((state) => state.credentials)
  const globalLoaded = useCredentialStore((state) => state.loaded)
  const globalError = useCredentialStore((state) => state.error)
  const fetchCredentials = useCredentialStore((state) => state.fetchCredentials)

  useEffect(() => {
    if (!enabled) return
    void fetchCredentials()
  }, [enabled, fetchCredentials])

  const usable = useMemo(() => credentials.filter((item) => !item.frozen), [credentials])

  // 个人凭证只能授权本人 owner 的（超管也不能替别人授权）。
  const personal = useMemo(
    () =>
      usable.filter(
        (item) =>
          item.scope === 'personal' &&
          (currentUserId === undefined || item.ownerUserId === currentUserId),
      ),
    [usable, currentUserId],
  )

  const team = useMemo(() => usable.filter((item) => item.scope === 'team'), [usable])

  const items = useMemo<PickerItem[]>(() => {
    // 团队凭证在前（按团队名、再按凭证名），个人凭证在后。tag 只给平铺消费方（任务表单 chip）。
    const teamItems = [...team]
      .sort(
        (a, b) =>
          (a.teamName ?? '').localeCompare(b.teamName ?? '') ||
          a.name.localeCompare(b.name) ||
          a.id - b.id,
      )
      .map((item) => ({ id: item.id, label: item.name, tag: item.teamName ?? '团队' }))
    const personalItems = [...personal]
      .sort(byName)
      .map((item) => ({ id: item.id, label: item.name, tag: '个人' }))
    return [...teamItems, ...personalItems]
  }, [team, personal])

  const groups = useMemo<PickerGroup[]>(() => {
    const current = [...team].filter((item) => item.teamId === teamId).sort(byName)
    const groupMap = new Map<number, { teamName: string | null; items: typeof team }>()
    for (const item of team) {
      if (item.teamId === null) continue
      const group = groupMap.get(item.teamId) ?? { teamName: item.teamName, items: [] }
      group.items.push(item)
      groupMap.set(item.teamId, group)
    }

    const result: PickerGroup[] = []
    if (current.length > 0 && teamId !== null && teamId !== undefined) {
      const currentName = current[0]?.teamName
      result.push({
        key: 'team:' + String(teamId),
        title: currentName ? '当前团队 · ' + currentName : '当前团队',
        items: [...current].sort(byName).map((item) => ({ id: item.id, label: item.name })),
        defaultExpanded: true,
      })
    }

    if (personal.length > 0) {
      result.push({
        key: 'personal',
        title: '个人凭证',
        items: [...personal].sort(byName).map((item) => ({ id: item.id, label: item.name })),
        defaultExpanded: true,
      })
    }

    const otherTeams = [...groupMap.entries()]
      .filter(([id]) => id !== teamId)
      .sort((a, b) => (a[1].teamName ?? '').localeCompare(b[1].teamName ?? '') || a[0] - b[0])
    for (const [id, group] of otherTeams) {
      result.push({
        key: 'team:' + String(id),
        title: group.teamName ?? '团队',
        items: [...group.items].sort(byName).map((item) => ({ id: item.id, label: item.name })),
        defaultExpanded: false,
      })
    }

    return result
  }, [team, personal, teamId])

  const autoIds = useMemo(
    () =>
      teamId === undefined || teamId === null
        ? []
        : credentials
            .filter(
              (item) =>
                item.scope === 'team' &&
                item.teamId === teamId &&
                item.autoMaterialize &&
                !item.frozen,
            )
            .map((item) => item.id),
    [credentials, teamId],
  )

  return { items, groups, autoIds, loaded: globalLoaded, error: globalError }
}
