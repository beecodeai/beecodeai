/**
 * Team Store — 团队列表/当前团队缓存
 *
 * 团队是 Server 持久化事实；store 只做前端缓存与当前选择（localStorage）。
 * 清单已删除：首页 chip = 全部任务 / 我的 / 我的团队 / ＋。
 */
import { create } from 'zustand'
import { ENTITY_ID_STORAGE_VERSION } from '@/constants/config.js'
import type { TeamListResponse } from '@/lib/schemas/teams-api.js'
import { errorText } from '@/lib/sdk'
import { getClient } from '@/services/agent-client.js'
import { useCredentialStore } from '@/services/credential-store.js'
import type { StoreRefreshOptions } from '@/services/store-refresh-options.js'

export interface TeamConfig {
  id: number
  name: string
  description: string | null
  ownerUserId: number
  repoCount: number
  openTaskCount: number
  canGovern: boolean
  createdAt: number
  updatedAt: number
}

interface TeamState {
  teams: TeamConfig[]
  activeTeamId: number
  loading: boolean
  /** 是否完成过至少一次拉取（成功或失败都算）；用于区分「首屏还没数据」和「后台刷新」。 */
  loaded: boolean
  error: string | null
}

interface TeamActions {
  fetchTeams: (options?: StoreRefreshOptions) => Promise<void>
  addTeam: (data: { name: string; description?: string | null }) => Promise<TeamConfig>
  updateTeam: (
    id: number,
    updates: { name?: string; description?: string | null; ownerUserId?: number },
  ) => Promise<void>
  removeTeam: (id: number) => Promise<{ giteaSyncError: string | null }>
  setActiveTeam: (id: number) => void
  resetSelection: () => void
  getActiveTeam: () => TeamConfig | undefined
  isVirtualTeamId: (id: number) => boolean
  getTeamTaskCount: (
    teamId: number,
    tasks: Record<
      string,
      {
        teamId: number
        status: string
        createdByUserId?: number | null
        ownerUserId?: number | null
        watching?: boolean
      }
    >,
    mineUserId?: number,
  ) => number
  clearError: () => void
}

export const DEFAULT_TEAM_ID = -1
export const DEFAULT_TEAM_NAME = '全部任务'
export const MINE_TEAM_ID = -2
export const MINE_TEAM_NAME = '我的任务'

export function isVirtualTeamId(id: number): boolean {
  return id === MINE_TEAM_ID || id === DEFAULT_TEAM_ID
}

function fromApi(row: TeamListResponse): TeamConfig {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    ownerUserId: row.ownerUserId,
    repoCount: row.repoCount,
    openTaskCount: row.openTaskCount,
    canGovern: row.canGovern,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

const ACTIVE_TEAM_KEY = `beecodeai:activeTeamId:${ENTITY_ID_STORAGE_VERSION}`

function loadActiveTeamId(): number {
  try {
    const stored = localStorage.getItem(ACTIVE_TEAM_KEY)
    if (stored) {
      const id = parseInt(stored, 10)
      if (!Number.isNaN(id) && id !== 0) return id
    }
  } catch {
    // ignore
  }
  return MINE_TEAM_ID
}

function saveActiveTeamId(id: number): void {
  try {
    localStorage.setItem(ACTIVE_TEAM_KEY, String(id))
  } catch {
    // ignore
  }
}

export const useTeamStore = create<TeamState & TeamActions>((set, get) => ({
  teams: [],
  activeTeamId: loadActiveTeamId(),
  loading: false,
  loaded: false,
  error: null,

  fetchTeams: async (options) => {
    const client = getClient()
    if (!client) {
      if (options?.throwOnError) throw new Error('未连接服务器')
      return
    }
    if (options?.shouldCommit?.() !== false) set({ loading: true, error: null })
    try {
      const { items } = await client.team.list()
      const teams = items.map(fromApi)
      if (options?.shouldCommit?.() === false) return
      const active = get().activeTeamId
      // 「我的 / 全部任务」是虚拟团队，不属于服务端返回列表，不能被重置成默认
      const hasActive =
        active === MINE_TEAM_ID ||
        active === DEFAULT_TEAM_ID ||
        teams.some((team) => team.id === active)
      set({
        teams,
        activeTeamId: hasActive ? active : DEFAULT_TEAM_ID,
        loading: false,
        loaded: true,
      })
    } catch (e: unknown) {
      if (options?.shouldCommit?.() !== false)
        set({ error: errorText(e), loading: false, loaded: true })
      if (options?.throwOnError) throw e
    }
  },

  addTeam: async (data) => {
    const client = getClient()
    if (!client) throw new Error('未连接服务器')
    const res = await client.team.create({ name: data.name, description: data.description })
    const config: TeamConfig = {
      id: res.id,
      name: res.name,
      description: res.description,
      ownerUserId: res.ownerUserId,
      repoCount: res.repoCount,
      openTaskCount: res.openTaskCount,
      canGovern: res.canGovern,
      createdAt: res.createdAt,
      updatedAt: res.updatedAt,
    }
    set((s) => ({ teams: [...s.teams, config] }))
    return config
  },

  updateTeam: async (id, updates) => {
    const client = getClient()
    if (!client) throw new Error('未连接服务器')
    const res = await client.team.update({ id, ...updates })
    const config: TeamConfig = {
      id: res.id,
      name: res.name,
      description: res.description,
      ownerUserId: res.ownerUserId,
      repoCount: res.repoCount,
      openTaskCount: res.openTaskCount,
      canGovern: res.canGovern,
      createdAt: res.createdAt,
      updatedAt: res.updatedAt,
    }
    set((s) => ({ teams: s.teams.map((team) => (team.id === id ? config : team)) }))
  },

  removeTeam: async (id) => {
    const client = getClient()
    if (!client) throw new Error('未连接服务器')
    const result = await client.team.delete({ id })
    set((s) => ({
      teams: s.teams.filter((team) => team.id !== id),
      activeTeamId: s.activeTeamId === id ? DEFAULT_TEAM_ID : s.activeTeamId,
    }))
    // 团队删除后其凭证冻结：列表的可见性、冻结 badge 与 taskCount 都会变。
    void useCredentialStore.getState().refreshCredentials()
    return { giteaSyncError: result.giteaSyncError ?? null }
  },

  setActiveTeam: (id) => {
    saveActiveTeamId(id)
    set({ activeTeamId: id })
  },

  resetSelection: () => {
    try {
      localStorage.removeItem(ACTIVE_TEAM_KEY)
    } catch {
      // ignore
    }
    set({ activeTeamId: MINE_TEAM_ID })
  },

  getActiveTeam: () => {
    const state = get()
    return state.teams.find((team) => team.id === state.activeTeamId)
  },

  isVirtualTeamId,

  getTeamTaskCount: (teamId, tasks, mineUserId) => {
    if (teamId === MINE_TEAM_ID) {
      if (mineUserId === undefined) return 0
      return Object.values(tasks).filter(
        (t) =>
          t.status === 'open' &&
          (t.createdByUserId === mineUserId || t.ownerUserId === mineUserId || t.watching === true),
      ).length
    }
    if (teamId === DEFAULT_TEAM_ID) {
      return Object.values(tasks).filter((t) => t.status === 'open').length
    }
    return Object.values(tasks).filter((t) => t.status === 'open' && t.teamId === teamId).length
  },

  clearError: () => set({ error: null }),
}))
