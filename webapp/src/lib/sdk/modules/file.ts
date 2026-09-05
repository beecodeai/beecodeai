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
}
