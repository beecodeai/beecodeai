/**
 * Team SDK — 团队与成员/Agent 编制
 *
 * POST /api/team/{action}
 */
import type {
  AddTeamAgentParams,
  AddTeamMemberParams,
  CreateTeamParams,
  RemoveTeamAgentParams,
  RemoveTeamMemberParams,
  TeamListResponse,
  TeamResponse,
  UpdateTeamParams,
} from '@/lib/schemas/teams-api'
import type { HttpClient } from '../http-transport'

export class TeamModule {
  readonly #http: HttpClient

  constructor(http: HttpClient) {
    this.#http = http
  }

  list(): Promise<{ items: TeamListResponse[] }> {
    return this.#http.post('team/list')
  }

  get(params: { id: number }): Promise<TeamResponse> {
    return this.#http.post('team/get', { ...params })
  }

  create(params: CreateTeamParams): Promise<TeamResponse> {
    return this.#http.post('team/create', { ...params })
  }

  update(params: UpdateTeamParams): Promise<TeamResponse> {
    return this.#http.post('team/update', { ...params })
  }

  delete(params: { id: number }): Promise<{ deleted: boolean }> {
    return this.#http.post('team/delete', { ...params })
  }

  addMember(
    params: AddTeamMemberParams,
  ): Promise<{ teamId: number; userId: number; role: string }> {
    return this.#http.post('team/addMember', { ...params })
  }

  removeMember(params: RemoveTeamMemberParams): Promise<{ removed: boolean }> {
    return this.#http.post('team/removeMember', { ...params })
  }

  addAgent(
    params: AddTeamAgentParams,
  ): Promise<{ teamId: number; agentId: number; added: boolean }> {
    return this.#http.post('team/addAgent', { ...params })
  }

  removeAgent(
    params: RemoveTeamAgentParams,
  ): Promise<{ teamId: number; agentId: number; removed: boolean }> {
    return this.#http.post('team/removeAgent', { ...params })
  }
}
