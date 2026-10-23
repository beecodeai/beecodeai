import { AcceptanceInvalidError } from './acceptance-errors.mjs'

export class ProductClient {
  constructor({ serverUrl, token, fetchImpl = fetch }) {
    this.serverUrl = serverUrl.replace(/\/+$/, '')
    this.token = token
    this.fetchImpl = fetchImpl
  }

  async rpc(method, params, { dangerous = false, public: isPublic = false } = {}) {
    if (!isPublic && !this.token) throw new Error(`Human Session token is required for ${method}`)
    let response
    try {
      response = await this.fetchImpl(`${this.serverUrl}/api/${method}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(!isPublic ? { authorization: `Bearer ${this.token}` } : {}),
        },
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
      const isBusinessError =
        body !== null &&
        typeof body === 'object' &&
        !Array.isArray(body) &&
        typeof body.code === 'string' &&
        body.code.length > 0 &&
        typeof body.message === 'string'
      if (isBusinessError) {
        const code = body.code
        const message = body.message
        const error =
          code === 'InvalidDaemonResponse' || code === 'HttpError'
            ? new AcceptanceInvalidError(`${code}: ${message}`)
            : new Error(`${code}: ${message}`)
        error.code = code
        if (body.data !== undefined) error.data = body.data
        throw error
      }
      throw new AcceptanceInvalidError(`HttpError: HTTP ${response.status}`)
    }
    return body
  }

  terminateWorker(params) {
    return this.rpc('acceptance/terminateWorker', params, { dangerous: true })
  }

  terminateDaemon(params) {
    return this.rpc('acceptance/terminateDaemon', params, { dangerous: true })
  }

  restartDaemonGracefully(params) {
    return this.rpc('acceptance/restartDaemonGracefully', params, { dangerous: true })
  }

  createProvider(params) {
    return this.rpc('modelProvider/create', params)
  }

  createAgent(params) {
    return this.rpc('agent/create', params)
  }

  createTeam(params) {
    return this.rpc('team/create', params)
  }

  addTeamMember(params) {
    return this.rpc('team/addMember', params)
  }

  addTeamAgent(params) {
    return this.rpc('team/addAgent', params)
  }

  createRepo({ teamId, name, repoType = 'local_path', computerId, gitUrl, localPath }) {
    return this.rpc('repo/create', {
      teamId,
      name,
      repoType,
      ...(repoType === 'git' ? { gitUrl } : {}),
      ...(repoType === 'local_path' ? { computerId, localPath } : {}),
    })
  }

  createTask(params) {
    return this.rpc('task/create', params)
  }

  createComment(params) {
    return this.rpc('comment/create', params)
  }

  createCredential(params) {
    return this.rpc('credential/create', params)
  }

  setPinned({ taskId, pinned }) {
    return this.rpc('task/setPinned', { id: taskId, pinned })
  }

  setRepoPinned({ repoId, pinned }) {
    return this.rpc('repo/setPinned', { id: repoId, pinned })
  }

  closeTask({ taskId }) {
    return this.rpc('task/close', { id: taskId })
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
    return this.rpc('computer/status', { id: computerId })
  }

  serverHealth() {
    return this.rpc('server/health', {}, { public: true })
  }

  login(credentials) {
    return this.rpc('auth/login', credentials, { public: true })
  }

  computer(computerId) {
    return this.rpc('computer/get', { id: computerId })
  }

  runtimeInfo(computerId) {
    return this.rpc('computer/runtimeInfo', { id: computerId })
  }

  installRuntime(computerId, runtimeType) {
    return this.rpc('computer/runtimeInstall', { id: computerId, runtimeType })
  }

  async readWorkfile(reference) {
    if (!/^mention:\/\/workfile\/\d+\/\d+\.[a-z0-9]+$/u.test(reference)) {
      throw new Error('Workfile reference is not canonical')
    }
    const expectedPathname = `/api/workfile/${reference.slice('mention://workfile/'.length)}`
    const access = await this.rpc('file/createAccessUrl', { ref: reference })
    if (
      typeof access?.accessPath !== 'string' ||
      !access.accessPath.startsWith('/') ||
      access.accessPath.startsWith('//')
    ) {
      throw new AcceptanceInvalidError('file/createAccessUrl returned an invalid accessPath')
    }
    const url = new URL(access.accessPath, `${this.serverUrl}/`)
    if (url.origin !== new URL(this.serverUrl).origin) {
      throw new AcceptanceInvalidError('file/createAccessUrl returned a cross-origin accessPath')
    }
    if (url.pathname !== expectedPathname) {
      throw new AcceptanceInvalidError(
        'file/createAccessUrl returned an accessPath for a different Workfile',
      )
    }
    const response = await this.fetchImpl(url.toString())
    if (!response.ok) throw new Error(`Workfile download failed with HTTP ${response.status}`)
    return await response.text()
  }

  /**
   * 上传一个内存附件（multipart）并返回 Attachment。
   * taskId 只设置读权限，不会把附件挂进任务内容；调用方仍需把
   * mention://attachment/<id> 写进任务 description/comment，任务详情才有入口。
   */
  async uploadAttachment({ taskId, filename, content, mediaType = 'application/octet-stream' }) {
    if (!this.token) throw new Error('Human Session token is required for attachment/upload')
    const form = new FormData()
    if (taskId !== undefined) form.append('taskId', String(taskId))
    form.append('file', new Blob([content], { type: mediaType }), filename)
    const response = await this.fetchImpl(`${this.serverUrl}/api/attachment/upload`, {
      method: 'POST',
      headers: { authorization: `Bearer ${this.token}` },
      body: form,
    })
    let body
    try {
      body = await response.json()
    } catch (error) {
      throw new AcceptanceInvalidError(
        `attachment/upload returned a non-JSON response (${response.status})`,
        { cause: error },
      )
    }
    if (!response.ok) {
      if (body && typeof body.code === 'string' && typeof body.message === 'string') {
        const error = new Error(`${body.code}: ${body.message}`)
        error.code = body.code
        throw error
      }
      throw new AcceptanceInvalidError(`HttpError: HTTP ${response.status}`)
    }
    return body
  }
}