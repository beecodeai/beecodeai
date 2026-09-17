import { z } from 'zod'
import {
  type Computer,
  type ComputerResource,
  ComputerResourceSchema,
  type ComputerRuntimeInfo,
  ComputerRuntimeInfoSchema,
  ComputerSchema,
  type ComputerStatus,
  ComputerStatusSchema,
  type CreateComputerResult,
  CreateComputerResultSchema,
  DeleteComputerResultSchema,
  type InstallConfigResult,
  InstallConfigResultSchema,
  type SkillListItem,
  SkillListSchema,
  type UpgradeDaemonResult,
  UpgradeDaemonResultSchema,
} from '../../schemas/computers-api'
import type { HttpClient } from '../http-transport'

export class ComputerModule {
  private readonly http: HttpClient
  constructor(http: HttpClient) {
    this.http = http
  }
  async create(params: { name: string }): Promise<CreateComputerResult> {
    return CreateComputerResultSchema.parse(await this.http.post('computer/create', params))
  }
  async installConfig(params: { id: number }): Promise<InstallConfigResult> {
    return InstallConfigResultSchema.parse(await this.http.post('computer/installConfig', params))
  }
  async list(_params: Record<string, never> = {}): Promise<Computer[]> {
    return z.object({ items: ComputerSchema.array() }).parse(await this.http.post('computer/list'))
      .items
  }
  async get(params: { id: number }): Promise<Computer> {
    return ComputerSchema.parse(await this.http.post('computer/get', params))
  }
  async rename(params: { id: number; name: string }): Promise<Computer> {
    return ComputerSchema.parse(await this.http.post('computer/rename', params))
  }
  async delete(params: { id: number }): Promise<{ deleted: true }> {
    return DeleteComputerResultSchema.parse(await this.http.post('computer/delete', params))
  }
  async status(params: { id: number }): Promise<ComputerStatus> {
    return ComputerStatusSchema.extend({ computerId: z.literal(params.id) }).parse(
      await this.http.post('computer/status', params),
    )
  }
  async upgradeDaemon(params: { id: number; buildId?: string }): Promise<UpgradeDaemonResult> {
    return UpgradeDaemonResultSchema.parse(await this.http.post('computer/upgradeDaemon', params))
  }
  async resource(params: { id: number }): Promise<ComputerResource> {
    return ComputerResourceSchema.parse(await this.http.post('computer/resource', params))
  }
  async runtimeInfo(params: { id: number }): Promise<ComputerRuntimeInfo> {
    return ComputerRuntimeInfoSchema.parse(await this.http.post('computer/runtimeInfo', params))
  }
  async skillList(params: { id: number }): Promise<SkillListItem[]> {
    return SkillListSchema.parse(await this.http.post('computer/skillList', params)).items
  }
  async skillRead(params: { id: number; skillName: string }): Promise<string> {
    const response = await this.http.postBinary('computer/skillRead', params)
    return response.text()
  }
  async runtimeInstall(params: {
    id: number
    runtimeType: string
  }): Promise<{ installing: boolean }> {
    return z
      .object({ installing: z.boolean() })
      .parse(await this.http.post('computer/runtimeInstall', params))
  }
}
