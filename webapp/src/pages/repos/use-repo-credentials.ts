/**
 * 代码库可用凭证——与代码库凭证列表（credentials/list.tsx）同源。
 *
 * 服务端 credential/list({ repoId }) 返回「本库拥有的 + 其他库共享进来的」凭证；
 * 凭证内容/归属在凭证详情页维护。这里只读取计数与列表。
 */

import { useCallback, useEffect, useState } from 'react'
import { errorText } from '@/lib/sdk'
import type { CredentialSummary } from '@/lib/sdk/modules/credential.js'
import { getClient } from '@/services/agent-client'

export function useRepoOwnedCredentials(repoId: number | undefined) {
  const [credentials, setCredentials] = useState<CredentialSummary[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')

  const reload = useCallback(async () => {
    const client = getClient()
    if (!client || repoId === undefined) return
    setLoading(true)
    setError('')
    try {
      setCredentials(await client.credential.list({ repoId }))
    } catch (e) {
      setError(errorText(e))
    } finally {
      setLoading(false)
    }
  }, [repoId])

  useEffect(() => {
    void reload()
  }, [reload])

  return {
    owned: credentials,
    autoCount: credentials.filter((credential) => credential.autoMaterialize).length,
    loading,
    error,
    reload,
  }
}
