import { useEffect, useMemo } from 'react'
import { useOptionalAppRuntime } from '@/app/app-controller'
import type { PickerItem } from '@/components/picker-modal.js'
import { useCredentialStore } from '@/services/credential-store'

export interface CredentialCandidates {
  items: PickerItem[]
  /** 本库当前「自动授权」的凭证 id（新建任务默认带上）。 */
  autoIds: number[]
  loaded: boolean
}

/**
 * 任务凭证候选：本库共享的库凭证 + 本人个人凭证（候选规则唯一实现）。
 *
 * 数据来自 credential-store 的两个投影：全局（个人凭证）与库维度（库凭证）；
 * 取数与 loaded 计算见任务 43894 提案 §6.1.2。
 * 创建页「任务凭证」与详情「添加凭证」共用。
 */
export function useCredentialCandidates(
  repoId: number | null | undefined,
  enabled: boolean,
): CredentialCandidates {
  const runtime = useOptionalAppRuntime()
  const currentUserId = runtime?.user?.id

  const credentials = useCredentialStore((state) => state.credentials)
  const globalLoaded = useCredentialStore((state) => state.loaded)
  const repoEntry = useCredentialStore((state) =>
    repoId === undefined || repoId === null ? undefined : state.repoCredentials[repoId],
  )
  const fetchCredentials = useCredentialStore((state) => state.fetchCredentials)
  const fetchRepoCredentials = useCredentialStore((state) => state.fetchRepoCredentials)

  useEffect(() => {
    if (!enabled) return
    void fetchCredentials()
    if (repoId !== undefined && repoId !== null) void fetchRepoCredentials(repoId)
  }, [enabled, repoId, fetchCredentials, fetchRepoCredentials])

  const items = useMemo<PickerItem[]>(() => {
    const personal = credentials.filter(
      (ds) =>
        ds.scope === 'personal' &&
        (currentUserId === undefined || ds.ownerUserId === currentUserId) &&
        !ds.frozen,
    )
    const repoUsable = (repoEntry?.items ?? []).filter((ds) => ds.scope === 'repo' && !ds.frozen)
    // 代码库凭证在前（按归属库名、再按凭证名），个人凭证在后（按名称，再按 id）；
    // 每行固定带归属标签：库凭证 → 归属库名，个人凭证 →「个人」。
    const repoItems = [...repoUsable]
      .sort(
        (a, b) =>
          (a.ownerRepoName ?? '').localeCompare(b.ownerRepoName ?? '') ||
          a.name.localeCompare(b.name) ||
          a.id - b.id,
      )
      .map((ds) => ({ id: ds.id, label: ds.name, tag: ds.ownerRepoName ?? '库' }))
    const personalItems = [...personal]
      .sort((a, b) => a.name.localeCompare(b.name) || a.id - b.id)
      .map((ds) => ({ id: ds.id, label: ds.name, tag: '个人' }))
    return [...repoItems, ...personalItems]
  }, [credentials, repoEntry, currentUserId])

  const autoIds = useMemo(
    () =>
      (repoEntry?.items ?? [])
        .filter((ds) => ds.scope === 'repo' && ds.autoMaterialize && !ds.frozen)
        .map((ds) => ds.id),
    [repoEntry],
  )

  const loaded =
    globalLoaded && (repoId === undefined || repoId === null || (repoEntry?.loaded ?? false))

  return { items, autoIds, loaded }
}
