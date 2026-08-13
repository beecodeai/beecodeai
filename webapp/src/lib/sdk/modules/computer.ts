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
} from '../../schemas/computers-rest'
import type { HttpClient } from '../http-transport'

export class ComputerModule {
  private readonly http: HttpClient
  constructor(http: HttpClient) {
    this.http = http
  }
  async create(params: { display_name: string }): Promise<CreateComputerResult> {
    return CreateComputerResultSchema.parse(await this.http.post('computer/create', params))
  }
  async list(_params: Record<string, never> = {}): Promise<Computer[]> {
    return ComputerSchema.array().parse(await this.http.post('computer/list'))
  }
  async get(params: { id: string }): Promise<Computer> {
    return ComputerSchema.parse(await this.http.post('computer/get', params))
  }
  async rename(params: { id: string; display_name: string }): Promise<Computer> {
    return ComputerSchema.parse(await this.http.post('computer/rename', params))
  }
  async delete(params: { id: string }): Promise<{ deleted: true }> {
    return DeleteComputerResultSchema.parse(await this.http.post('computer/delete', params))
  }
  async status(params: { computer_id: string }): Promise<ComputerStatus> {
    return ComputerStatusSchema.parse(await this.http.post('computer/status', params))
  }
  async resource(params: {
    computer_id: string
    include_btrfs: boolean
  }): Promise<ComputerResource> {
    return ComputerResourceSchema.parse(await this.http.post('computer/resource', params))
  }
  async runtime_info(params: { computer_id: string }): Promise<ComputerRuntimeInfo> {
    return ComputerRuntimeInfoSchema.parse(await this.http.post('computer/runtime_info', params))
  }
}
