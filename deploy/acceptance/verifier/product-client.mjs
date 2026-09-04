import { AcceptanceInvalidError } from './acceptance-errors.mjs'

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
      if (dangerous)
        throw new Error(`OutcomeUnknown: ${method} transport failed`, {
          cause: error,
        })
      throw error
    }
    let body
    try {
      body = await response.json()
    } catch (error) {
      throw new AcceptanceInvalidError(
        `${method} returned a non-JSON response (${response.status})`,
        { cause: error },
      )
    }
    if (!response.ok) {
      const code = typeof body?.code === 'string' ? body.code : 'HttpError'
      const message = typeof body?.message === 'string' ? body.message : `HTTP ${response.status}`
      const error =
        code === 'InvalidDaemonResponse' || code === 'HttpError'
          ? new AcceptanceInvalidError(`${code}: ${message}`)
          : new Error(`${code}: ${message}`)
      error.code = code
      if (body?.data !== undefined) error.data = body.data
      throw error
    }
    return body
  }

  terminateWorker(params) {
    return this.rpc('acceptance/terminateWorker', params, { dangerous: true })
  }

  terminateDaemon(params) {
    return this.rpc('acceptance/terminateDaemon', params, { dangerous: true })
  }

  createProvider(params) {
    return this.rpc('modelProvider/create', params)
  }

  createAgent(params) {
    return this.rpc('agent/create', params)
  }

  createRepo({ name, computerId, localPath }) {
    return this.rpc('repo/create', {
      name,
      repoType: 'local_path',
      computerId,
      localPath,
    })
  }

  createTask(params) {
    return this.rpc('task/create', params)
  }

  createComment(params) {
    return this.rpc('comment/create', params)
  }

  taskEvents(taskId, afterEventId = 0) {
    return this.rpc('task/getEvents', { taskId, afterEventId })
  }

  sessions(params) {
    return this.rpc('session/list', params)
  }

  session(sessionId) {
    return this.rpc('session/get', { sessionId })
  }

  sessionStatus(sessionId) {
    return this.rpc('session/status', { sessionId })
  }

  interruptSession(sessionId) {
    return this.rpc('session/interrupt', { sessionId })
  }

  closeSession(sessionId) {
    return this.rpc('session/close', { sessionId })
  }

  computerStatus(computerId) {
    return this.rpc('computer/status', { computerId })
  }

  serverHealth() {
    return this.rpc('server/health', {})
  }

  computer(computerId) {
    return this.rpc('computer/get', { id: computerId })
  }

  runtimeInfo(computerId) {
    return this.rpc('computer/runtimeInfo', { computerId })
  }

  async readWorkfile(reference) {
    const match = /^mention:\/\/workfile\/(\d+)\/(\d+\.[a-z0-9]+)$/.exec(reference)
    if (!match) throw new Error('Workfile reference is not canonical')
    const response = await this.fetchImpl(`${this.serverUrl}/api/workfile/${match[1]}/${match[2]}`)
    if (!response.ok) throw new Error(`Workfile download failed with HTTP ${response.status}`)
    return await response.text()
  }
}
