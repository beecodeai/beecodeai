import type { HttpClient } from '../http-transport.js'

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

  async read(ref: string, signal?: AbortSignal): Promise<Response> {
    const { accessPath } = await this.createAccessUrl(ref)
    return this.http.requestAbsolute(accessPath, signal)
  }

  /** 读取已解析的签名 access URL（调用方复用同一 URL 做后续外部打开/下载）。 */
  async readAccess(accessPath: string, signal?: AbortSignal): Promise<Response> {
    return this.http.requestAbsolute(accessPath, signal)
  }

  /** HEAD 取元数据（Content-Type/Length/Accept-Ranges），不产生正文。 */
  async headAccess(accessPath: string, signal?: AbortSignal): Promise<Response> {
    return this.http.requestAbsolute(accessPath, signal, 'HEAD')
  }
}
