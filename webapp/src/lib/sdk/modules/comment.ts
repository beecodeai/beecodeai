/**
 * Comment 模块 — Comment 资源 list + create
 *
 * POST /api/comment/{action}
 */

import type {
  CommentResponse,
  CreateCommentParams,
  CreateCommentResponse,
} from '../../schemas/index.js'
import { extractAttachmentRefs } from '../attachment-refs.js'
import type { HttpClient } from '../http-transport.js'

export class CommentModule {
  readonly #http: HttpClient

  constructor(http: HttpClient) {
    this.#http = http
  }

  list(params: { taskId: number }): Promise<CommentResponse[]> {
    return this.#http
      .post('comment/list', { ...params })
      .then((response) => (response as { items: CommentResponse[] }).items)
  }

  create(params: CreateCommentParams): Promise<CreateCommentResponse> {
    return this.#http.post('comment/create', {
      ...params,
      attachmentRefs: extractAttachmentRefs(params.content),
    })
  }
}
