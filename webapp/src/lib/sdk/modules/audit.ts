import type { AuditListParams, AuditListResponse } from '../../schemas/audit-api'
import { AuditListResponseSchema } from '../../schemas/audit-api'
import type { HttpClient } from '../http-transport'

export class AuditModule {
  readonly #http: HttpClient

  constructor(http: HttpClient) {
    this.#http = http
  }

  async list(params: AuditListParams = {}): Promise<AuditListResponse> {
    return AuditListResponseSchema.parse(await this.#http.post('audit/list', params))
  }
}
