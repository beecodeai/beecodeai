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

export interface UploadResult {
  path: string
}

export class UploadModule {
  private readonly baseUrl: string

  constructor(baseUrl: string) {
    this.baseUrl = baseUrl
  }

  /**
   * 上传文件（统一接口，支持任意文件类型）
   * @param file 要上传的文件
   * @returns 上传结果，包含相对路径
   */
  async upload(file: File): Promise<UploadResult> {
    const formData = new FormData()
    formData.append('file', file)

    const url = `${this.baseUrl}/api/upload`
    const response = await fetch(url, {
      method: 'POST',
      body: formData,
    })

    if (!response.ok) {
      const error = await response.json().catch(() => ({ message: 'Upload failed' }))
      throw new Error(error.message ?? `Upload failed: ${response.status}`)
    }

    return response.json()
  }

  /** @deprecated 向后兼容别名，请使用 upload() */
  async uploadImage(file: File): Promise<UploadResult> {
    return this.upload(file)
  }
}
