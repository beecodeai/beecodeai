import type { HttpClient } from '../http-transport.js'

export interface FileMetadata {
  mediaType: string
  sizeBytes: number
  filename: string
}

export class FileModule {
  private readonly http: HttpClient
  constructor(http: HttpClient) {
    this.http = http
  }

  createAccessUrl(ref: string): Promise<{ accessPath: string }> {
    return this.http
      .post<{ accessPath: string }>('file/createAccessUrl', { ref })
      .then(({ accessPath }) => ({ accessPath: this.http.resolveAccessPath(accessPath) }))
  }

  /** 文件元数据（附件与 Workfile 同一接口）：预览分流与体积上限的依据；失败带服务端稳定错误码。 */
  getMetadata(ref: string): Promise<FileMetadata> {
    return this.http.post<FileMetadata>('file/getMetadata', { ref })
  }

  async read(ref: string, signal?: AbortSignal): Promise<Response> {
    const { accessPath } = await this.createAccessUrl(ref)
    return this.http.requestAbsolute(accessPath, signal)
  }

  /** 读取已解析的签名 access URL（调用方复用同一 URL 做后续外部打开/下载）。 */
  async readAccess(accessPath: string, signal?: AbortSignal): Promise<Response> {
    return this.http.requestAbsolute(accessPath, signal)
  }
}
