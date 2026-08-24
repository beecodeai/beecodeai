export class ProductClient {
  constructor({ serverUrl, fetchImpl = fetch }) {
    this.serverUrl = serverUrl.replace(/\/+$/, '')
    this.fetchImpl = fetchImpl
  }

  async rpc(method, params, { dangerous = false } = {}) {
    let response
    try {
      response = await this.fetchImpl(`${this.serverUrl}/api/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(params),
      })
    } catch (error) {
      if (dangerous) throw new Error(`OutcomeUnknown: ${method} transport failed`, { cause: error })
      throw error
    }
    let body
    try {
      body = await response.json()
    } catch (error) {
      throw new Error(`${method} returned a non-JSON response (${response.status})`, {
        cause: error,
      })
    }
    if (!response.ok) {
      const code = typeof body?.code === 'string' ? body.code : 'HttpError'
      const message = typeof body?.message === 'string' ? body.message : `HTTP ${response.status}`
      throw new Error(`${code}: ${message}`)
    }
    return body
  }

  terminateWorker(params) {
    return this.rpc('acceptance/terminateWorker', params, { dangerous: true })
  }

  terminateDaemon(params) {
    return this.rpc('acceptance/terminateDaemon', params, { dangerous: true })
  }

  async readWorkfile(reference) {
    const match = /^mention:\/\/workfile\/(\d+)\/(\d+\.[a-z0-9]+)$/.exec(reference)
    if (!match) throw new Error('Workfile reference is not canonical')
    const response = await this.fetchImpl(`${this.serverUrl}/api/workfile/${match[1]}/${match[2]}`)
    if (!response.ok) throw new Error(`Workfile download failed with HTTP ${response.status}`)
    return await response.text()
  }
}
