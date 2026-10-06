/**
 * 代码库可用凭证——从 credential-store 的库维度投影读取（与代码库凭证列表同源）。
 *
 * 服务端 credential/list({ repoId }) 返回「本库拥有的 + 其他库共享进来的」凭证；
 * 取数/失效契约见任务 43894 提案 §6.1.1。
 */

import { useEffect } from 'react'
import { useCredentialStore } from '@/services/credential-store'

export function useRepoOwnedCredentials(repoId: number | undefined) {
  const entry = useCredentialStore((state) =>
    repoId === undefined ? undefined : state.repoCredentials[repoId],
  )
  const fetchRepoCredentials = useCredentialStore((state) => state.fetchRepoCredentials)

  useEffect(() => {
    if (repoId === undefined) return
    void fetchRepoCredentials(repoId)
  }, [repoId, fetchRepoCredentials])

  const owned = entry?.items ?? []
  return {
    owned,
    autoCount: owned.filter((credential) => credential.autoMaterialize).length,
    loading: entry?.loading ?? false,
    error: entry?.error ?? '',
    reload: () =>
      repoId === undefined ? Promise.resolve() : fetchRepoCredentials(repoId, { force: true }),
  }
}
