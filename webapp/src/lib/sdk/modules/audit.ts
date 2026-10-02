import type {
  AuditListParams,
  AuditListResponse,
  AuditMethodsResponse,
} from '../../schemas/audit-api'
import { AuditListResponseSchema, AuditMethodsResponseSchema } from '../../schemas/audit-api'
import type { HttpClient } from '../http-transport'

export class AuditModule {
  readonly #http: HttpClient

  constructor(http: HttpClient) {
    this.#http = http
  }

  async list(params: AuditListParams = {}): Promise<AuditListResponse> {
    return AuditListResponseSchema.parse(await this.#http.post('audit/list', params))
  }

  /** 筛选目录（动作/对象类型），服务端 AUDITED_METHODS 是唯一真源。 */
  async methods(): Promise<AuditMethodsResponse> {
    return AuditMethodsResponseSchema.parse(await this.#http.post('audit/methods', {}))
  }
}
