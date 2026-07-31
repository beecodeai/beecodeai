/**
 * Upload SDK 模块 — 文件上传（统一接口）
 *
 * POST /api/upload
 * Content-Type: multipart/form-data
 * Body: { file: File }
 *
 * 响应: { path: string }
 * path 格式: {yyyymmdd}/{uuidv7}.{ext}
 */

import type { HttpClient } from '../http-transport'

export interface UploadResult {
  path: string
  size: number
  max_bytes: number
}

export class UploadModule {
  readonly #http: HttpClient

  constructor(http: HttpClient) {
    this.#http = http
  }

  /**
   * 上传文件（统一接口，支持任意文件类型）
   * @param file 要上传的文件
   * @returns 上传结果，包含相对路径
   */
  async upload(
    file: File,
    onProgress?: (loaded: number, total: number) => void,
  ): Promise<UploadResult> {
    const formData = new FormData()
    formData.append('file', file)

    // 上传超时比普通 RPC 长（大文件需要更多时间）
    return onProgress
      ? this.#http.postFormWithProgress<UploadResult>('upload', formData, onProgress)
      : this.#http.postForm<UploadResult>('upload', formData, 600_000)
  }
}
