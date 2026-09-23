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

  create(params: CreateCommentParams): Promise<CreateCommentResponse> {
    return this.#http
      .post<CreateCommentResponse>('comment/create', {
        ...params,
        attachmentRefs: extractAttachmentRefs(params.content),
      })
      .then((comment) => this.resolve(comment))
  }

  private resolve<T extends CommentResponse | Record<string, never>>(comment: T): T {
    if (!('id' in comment)) return comment
    return {
      ...comment,
      fileAccessPaths: this.#http.resolveFileAccessPaths(comment.fileAccessPaths),
    }
  }
}
