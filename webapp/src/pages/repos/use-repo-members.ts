/**
 * useRepoMembers — 代码库成员页的数据 hook
 *
 * 只按需 repo.get 拉负责人/成员/Agent；用户与 Agent 候选读全局 store。
 * 每次 mutation 成功后重新 repo.get（服务端快照权威），按请求代次防旧响应。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { RepoAgent, RepoMember, RepoOwner } from '@/lib/schemas/repos-api'
import { errorText } from '@/lib/sdk'
import { getClient } from '@/services/agent-client'
import { useUserStore } from '@/services/user-store'

export type RepoMemberPending =
  | { kind: 'removeMember'; id: number }
  | { kind: 'removeAgent'; id: number }
  | { kind: 'owner'; id: number }
  | null

export interface RepoMembersController {
  repoName: string | null
  owner: RepoOwner | null
  members: RepoMember[]
  agents: RepoAgent[]
  loaded: boolean
  loading: boolean
  error: string | null
  pending: RepoMemberPending
  adding: boolean
  busy: boolean
  reload: () => Promise<void>
  addMembers: (userIds: number[]) => Promise<void>
  addAgent: (agentId: number) => Promise<void>
  removeMember: (userId: number) => Promise<void>
  removeAgent: (agentId: number) => Promise<void>
  updateOwner: (userId: number) => Promise<void>
}

interface RepoMembersSnapshot {
  name: string
  owner: RepoOwner | null
  members: RepoMember[]
  agents: RepoAgent[]
}

export function useRepoMembers(repoId: number | undefined): RepoMembersController {
  const [snapshot, setSnapshot] = useState<RepoMembersSnapshot | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [pending, setPending] = useState<RepoMemberPending>(null)
  const [adding, setAdding] = useState(false)
  const requestIdRef = useRef(0)

  const users = useUserStore((state) => state.users)
  const usersLoading = useUserStore((state) => state.loading)
  const usersError = useUserStore((state) => state.error)
  const fetchUsers = useUserStore((state) => state.fetchUsers)

  const reload = useCallback(async () => {
    const client = getClient()
    if (!client || repoId === undefined) return
    const requestId = ++requestIdRef.current
    setLoading(true)
    try {
      const repo = await client.repo.get({ id: repoId })
      if (requestId !== requestIdRef.current) return
      setSnapshot({
        name: repo.name,
        owner: repo.owner,
        members: repo.members,
        agents: repo.agents,
      })
      setError(null)
    } catch (cause) {
      if (requestId !== requestIdRef.current) return
      setError(errorText(cause))
    } finally {
      if (requestId === requestIdRef.current) setLoading(false)
    }
  }, [repoId])

  useEffect(() => {
    void reload()
  }, [reload])

  // 深链兜底：全局 store 尚未加载且非 loading/error 时补一次
  useEffect(() => {
    if (users.length === 0 && !usersLoading && !usersError) void fetchUsers()
  }, [users.length, usersLoading, usersError, fetchUsers])

  const addMembers = useCallback(
    async (userIds: number[]) => {
      const client = getClient()
      if (!client || repoId === undefined) return
      setAdding(true)
      try {
        for (const userId of userIds) await client.repo.addMember({ repoId, userId })
      } finally {
        setAdding(false)
        await reload()
      }
    },
    [repoId, reload],
  )

  const addAgent = useCallback(
    async (agentId: number) => {
      const client = getClient()
      if (!client || repoId === undefined) return
      setAdding(true)
      try {
        await client.repo.addAgent({ repoId, agentId })
      } finally {
        setAdding(false)
        await reload()
      }
    },
    [repoId, reload],
  )

  const removeMember = useCallback(
    async (userId: number) => {
      const client = getClient()
      if (!client || repoId === undefined) return
      setPending({ kind: 'removeMember', id: userId })
      try {
        await client.repo.removeMember({ repoId, userId })
      } finally {
        setPending(null)
        await reload()
      }
    },
    [repoId, reload],
  )

  const removeAgent = useCallback(
    async (agentId: number) => {
      const client = getClient()
      if (!client || repoId === undefined) return
      setPending({ kind: 'removeAgent', id: agentId })
      try {
        await client.repo.removeAgent({ repoId, agentId })
      } finally {
        setPending(null)
        await reload()
      }
    },
    [repoId, reload],
  )

  const updateOwner = useCallback(
    async (userId: number) => {
      const client = getClient()
      if (!client || repoId === undefined) return
      setPending({ kind: 'owner', id: userId })
      try {
        await client.repo.update({ id: repoId, ownerUserId: userId })
      } finally {
        setPending(null)
        await reload()
      }
    },
    [repoId, reload],
  )

  return {
    repoName: snapshot?.name ?? null,
    owner: snapshot?.owner ?? null,
    members: snapshot?.members ?? [],
    agents: snapshot?.agents ?? [],
    loaded: snapshot !== null,
    loading,
    error,
    pending,
    adding,
    busy: pending !== null || adding,
    reload,
    addMembers,
    addAgent,
    removeMember,
    removeAgent,
    updateOwner,
  }
}
