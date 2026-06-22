/**
 * Upload SDK 模块 — 图片/附件上传
 *
 * POST /api/upload/image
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
   * 上传图片文件
   * @param file 要上传的文件
   * @returns 上传结果，包含相对路径
   */
  async uploadImage(file: File): Promise<UploadResult> {
    const formData = new FormData()
    formData.append('file', file)

    const url = `${this.baseUrl}/api/upload/image`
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
}
