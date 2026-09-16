/**
 * 代码库的凭证（归属该代码库）——读取 + 归属过滤。
 *
 * 凭证归属与「任务启动时自动带上」都在凭证编辑页维护（`credentials.repoId` /
 * `credentials.autoMaterialize`）；这里只读取归属该 Repo 的凭证。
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

  return { owned, loading, error, reload }
}
