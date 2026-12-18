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
  type PrepareInstallConfigResult,
  PrepareInstallConfigResultSchema,
  type SkillListItem,
  SkillListSchema,
  type UpgradeDaemonResult,
  UpgradeDaemonResultSchema,
} from '../../schemas/computers-api'
import { type GitKeyStatus, GitKeyStatusSchema } from '../../schemas/git-key-api'
import type { GiteaStatus } from '../../schemas/gitea-api'
import type { HttpClient } from '../http-transport'

export class ComputerModule {
  private readonly http: HttpClient
  constructor(http: HttpClient) {
    this.http = http
  }
  async prepareInstallConfig(params: {
    code: string
    serverUrl: string
  }): Promise<PrepareInstallConfigResult> {
    return PrepareInstallConfigResultSchema.parse(
      await this.http.post('daemon/computer/prepareInstallConfig', params),
    )
  }
  async create(params: { name: string }): Promise<CreateComputerResult> {
    return CreateComputerResultSchema.parse(await this.http.post('computer/create', params))
  }
  async installConfig(params: { id: number }): Promise<InstallConfigResult> {
    return InstallConfigResultSchema.parse(await this.http.post('computer/installConfig', params))
  }
  async list(): Promise<Computer[]> {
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
  async runtimeInfo(params: {
    id: number
    /** status = 只看装了没（Agent 配置页）；不传 = manage（电脑详情页，含版本与升级） */
    view?: 'status' | 'manage' | 'engines'
  }): Promise<ComputerRuntimeInfo> {
    return ComputerRuntimeInfoSchema.parse(
      await this.http.post(
        'computer/runtimeInfo',
        params,
        params.view === 'engines' ? 10_000 : undefined,
      ),
    )
  }
  async runtimeCredential(params: { id: number; runtimeType: string }): Promise<{
    credential: {
      apiKey: string
      baseUrl: string | null
      modelId: string
      modelApi: string
    } | null
  }> {
    return z
      .object({
        credential: z
          .object({
            apiKey: z.string(),
            baseUrl: z.string().nullable(),
            modelId: z.string(),
            modelApi: z.string(),
          })
          .nullable(),
      })
      .parse(await this.http.post('computer/runtimeCredential', params, 10_000))
  }
  async runtimeProbe(params: {
    id: number
    runtimeType: 'codex' | 'claude' | 'codebuddy' | 'antigravity'
  }): Promise<
    | { ok: true; latencyMs: number }
    | {
        ok: false
        code: 'AuthFailed' | 'LoginExpired' | 'Network' | 'ModelUnavailable' | 'Timeout' | 'Unknown'
        latencyMs: number
      }
  > {
    return z
      .discriminatedUnion('ok', [
        z.object({ ok: z.literal(true), latencyMs: z.number() }),
        z.object({
          ok: z.literal(false),
          code: z.enum([
            'AuthFailed',
            'LoginExpired',
            'Network',
            'ModelUnavailable',
            'Timeout',
            'Unknown',
          ]),
          latencyMs: z.number(),
        }),
      ])
      .parse(await this.http.post('computer/runtimeProbe', params, 30_000))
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
  async dependencyInstall(params: {
    id: number
    dependencyId: 'git-for-windows'
  }): Promise<{ installing: boolean }> {
    return z
      .object({ installing: z.boolean() })
      .parse(await this.http.post('computer/dependencyInstall', params))
  }
  // gitea* 三个 RPC 的入参是 { computerId }，不是本模块惯用的 { id }（服务端合同如此）。
  // 三个接口都返回同一个 GiteaStatus（T1 合同）。
  async giteaStatus(params: { computerId: number }): Promise<GiteaStatus> {
    return this.http.post<GiteaStatus>('computer/giteaStatus', params)
  }
  async giteaConfigure(params: { computerId: number }): Promise<GiteaStatus> {
    // Server 先同步代建 token（最坏≈115s），再调 daemon configure（Server 等 120s），故保持 150s。
    return this.http.post<GiteaStatus>('computer/giteaConfigure', params, 150_000)
  }
  /** 设备 SSH 公钥状态；密钥不存在时 exists=false，不会隐式生成。 */
  async gitKeyStatus(params: { computerId: number }): Promise<GitKeyStatus> {
    return GitKeyStatusSchema.parse(await this.http.post('computer/gitKeyStatus', params))
  }
  /** 显式生成设备密钥；已存在时原样返回，不覆盖。 */
  async gitKeyGenerate(params: { computerId: number }): Promise<GitKeyStatus> {
    return GitKeyStatusSchema.parse(await this.http.post('computer/gitKeyGenerate', params, 60_000))
  }
  async giteaClear(params: { computerId: number }): Promise<GiteaStatus> {
    // 服务端最坏：Gitea API 3×5s + daemon 30s = 45s；客户端取 60s，留余量。
    return this.http.post<GiteaStatus>('computer/giteaClear', params, 60_000)
  }
}
