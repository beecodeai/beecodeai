import { useEffect, useMemo, useState } from 'react'
import { useOptionalAppRuntime } from '@/app/app-controller'
import type { PickerItem } from '@/components/picker-modal.js'
import type { CredentialSummary } from '@/lib/sdk/modules/credential.js'
import { getClient } from '@/services/agent-client'

export interface CredentialCandidates {
  items: PickerItem[]
  /** 本库当前「自动授权」的凭证 id（新建任务默认带上）。 */
  autoIds: number[]
  loaded: boolean
}

/**
 * 任务凭证候选：本库共享的库凭证 + 本人个人凭证（口径与 TaskMessageEditor 的凭证 picker 一致）。
 * 创建页「任务凭证」与详情「添加凭证」共用。
 */
export function useCredentialCandidates(
  repoId: number | null | undefined,
  enabled: boolean,
): CredentialCandidates {
  const runtime = useOptionalAppRuntime()
  const currentUserId = runtime?.user?.id
  const [credentials, setCredentials] = useState<CredentialSummary[]>([])
  const [loaded, setLoaded] = useState(false)

  useEffect(() => {
    setLoaded(false)
    if (!enabled) return
    const client = getClient()
    if (!client) {
      setLoaded(true)
      return
    }
    let cancelled = false
    void (async () => {
      try {
        const [mine, repoCreds] = await Promise.all([
          client.credential.list(),
          repoId === undefined || repoId === null
            ? Promise.resolve([] as CredentialSummary[])
            : client.credential.list({ repoId }),
        ])
        const personal = mine.filter(
          (ds) =>
            ds.scope === 'personal' &&
            (currentUserId === undefined || ds.ownerUserId === currentUserId) &&
            !ds.frozen,
        )
        const repoUsable = repoCreds.filter((ds) => ds.scope === 'repo' && !ds.frozen)
        if (!cancelled) setCredentials([...repoUsable, ...personal])
      } catch {
        // 候选拉取失败保持空列表，不阻塞页面其它操作
      } finally {
        if (!cancelled) setLoaded(true)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [repoId, currentUserId, enabled])

  const items = useMemo<PickerItem[]>(() => {
    const repoItems = credentials
      .filter((ds) => ds.scope === 'repo')
      .sort(
        (a, b) =>
          (a.ownerRepoName ?? '').localeCompare(b.ownerRepoName ?? '') ||
          a.name.localeCompare(b.name) ||
          a.id - b.id,
      )
      .map((ds) => ({ id: ds.id, label: ds.name, tag: ds.ownerRepoName ?? '库' }))
    const personalItems = credentials
      .filter((ds) => ds.scope === 'personal')
      .sort((a, b) => a.name.localeCompare(b.name) || a.id - b.id)
      .map((ds) => ({ id: ds.id, label: ds.name, tag: '个人' }))
    return [...repoItems, ...personalItems]
  }, [credentials])

  const autoIds = useMemo(
    () =>
      credentials
        .filter((ds) => ds.scope === 'repo' && ds.autoMaterialize && !ds.frozen)
        .map((ds) => ds.id),
    [credentials],
  )

  return { items, autoIds, loaded }
}
