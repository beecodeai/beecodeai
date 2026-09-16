/**
 * 代码库的凭证（归属该代码库）——列表 + 「任务启动时自动带上」开关。
 *
 * 凭证归属与开关都在凭证侧维护（`credentials.repoId` / `credentials.autoMaterialize`）；
 * 这里只读取归属该 Repo 的凭证，切换开关直接调 `credential/update`。
 */

import { useCallback, useEffect, useState } from 'react'
import type { CredentialSummary } from '@/lib/sdk/modules/credential.js'
import { getClient } from '@/services/agent-client'

export function useRepoOwnedCredentials(repoId: number | undefined) {
  const [credentials, setCredentials] = useState<CredentialSummary[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')

  const reload = useCallback(async () => {
    const client = getClient()
    if (!client) return
    setLoading(true)
    setError('')
    try {
      setCredentials(await client.credential.list())
    } catch (e) {
      setError(e instanceof Error ? e.message : '加载凭证失败')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void reload()
  }, [reload])

  const owned = credentials.filter(
    (credential) => repoId !== undefined && credential.repoId === repoId,
  )

  const toggleAutoMaterialize = useCallback(
    async (credentialId: number, autoMaterialize: boolean) => {
      const client = getClient()
      if (!client) return
      await client.credential.update({ id: credentialId, autoMaterialize })
      setCredentials((prev) =>
        prev.map((credential) =>
          credential.id === credentialId ? { ...credential, autoMaterialize } : credential,
        ),
      )
    },
    [],
  )

  return { owned, loading, error, reload, toggleAutoMaterialize }
}
