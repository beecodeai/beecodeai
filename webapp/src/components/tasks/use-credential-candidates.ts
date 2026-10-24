import { useEffect, useMemo } from 'react'
import { useOptionalAppRuntime } from '@/app/app-controller'
import type { PickerItem } from '@/components/picker-modal.js'
import { useCredentialStore } from '@/services/credential-store'
import { useRepoStore } from '@/services/repo-store'

export interface CredentialCandidates {
  items: PickerItem[]
  /** 该任务所属团队当前「自动带上」的凭证 id（新建任务默认集合）。 */
  autoIds: number[]
  loaded: boolean
}

/**
 * 任务凭证候选（候选规则唯一实现）：本人个人凭证 + 所有可见团队凭证。
 *
 * 凭证不再归属代码库，候选与 repoId 无关；repoId 只用于推导「新建任务的默认自动集合」
 * （任务所属团队的 autoMaterialize 凭证）。task 作用域临时凭证不进候选，只从「临时」入口添加。
 * 创建页「任务凭证」、详情「授权凭证」与消息编辑器共用。
 */
export function useCredentialCandidates(
  repoId: number | null | undefined,
  enabled: boolean,
): CredentialCandidates {
  const runtime = useOptionalAppRuntime()
  const currentUserId = runtime?.user?.id

  const credentials = useCredentialStore((state) => state.credentials)
  const globalLoaded = useCredentialStore((state) => state.loaded)
  const fetchCredentials = useCredentialStore((state) => state.fetchCredentials)
  const repos = useRepoStore((state) => state.repos)

  useEffect(() => {
    if (!enabled) return
    void fetchCredentials()
  }, [enabled, fetchCredentials])

  const repoTeamId =
    repoId === undefined || repoId === null
      ? null
      : (repos.find((repo) => repo.id === repoId)?.teamId ?? null)

  const items = useMemo<PickerItem[]>(() => {
    const usable = credentials.filter((item) => !item.frozen && !item.deleted)
    // 个人凭证只能授权本人 owner 的（超管也不能替别人授权）。
    const personal = usable.filter(
      (item) =>
        item.scope === 'personal' &&
        (currentUserId === undefined || item.ownerUserId === currentUserId),
    )
    const team = usable.filter((item) => item.scope === 'team')
    // 团队凭证在前（按团队名、再按凭证名），个人凭证在后。
    const teamItems = [...team]
      .sort(
        (a, b) =>
          (a.teamName ?? '').localeCompare(b.teamName ?? '') ||
          a.name.localeCompare(b.name) ||
          a.id - b.id,
      )
      .map((item) => ({ id: item.id, label: item.name, tag: item.teamName ?? '团队' }))
    const personalItems = [...personal]
      .sort((a, b) => a.name.localeCompare(b.name) || a.id - b.id)
      .map((item) => ({ id: item.id, label: item.name, tag: '个人' }))
    return [...teamItems, ...personalItems]
  }, [credentials, currentUserId])

  const autoIds = useMemo(
    () =>
      repoTeamId === null
        ? []
        : credentials
            .filter(
              (item) =>
                item.scope === 'team' &&
                item.teamId === repoTeamId &&
                item.autoMaterialize &&
                !item.frozen &&
                !item.deleted,
            )
            .map((item) => item.id),
    [credentials, repoTeamId],
  )

  return { items, autoIds, loaded: globalLoaded }
}
