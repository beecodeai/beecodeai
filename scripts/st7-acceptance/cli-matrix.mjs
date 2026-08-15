import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { daemonRoot, encodeSessionContext, serverRoot } from '../p2-acceptance/environment.mjs'
import { buildProviderProfiles } from '../p2-acceptance/scenario-8.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const unique = () => `st7-${process.pid}-${Date.now().toString(36)}`

const SENSITIVE_FIELD = /(?:api[_-]?key|auth[_-]?token|access[_-]?token|password|secret|envText|content|bytes|session[_-]?context|\benv\b)/i

function redact(value) {
  if (Array.isArray(value)) return value.map(redact)
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, SENSITIVE_FIELD.test(key) ? '[REDACTED]' : redact(item)]),
  )
}

function multipartSummary(bytes, contentType) {
  const boundary = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType)?.slice(1).find(Boolean)
  if (!boundary) return null
  const parts = bytes.toString('latin1').split(`--${boundary}`).slice(1, -1)
  const fields = {}
  let file = null
  for (const rawPart of parts) {
    const part = rawPart.replace(/^\r\n/, '').replace(/\r\n$/, '')
    const separator = part.indexOf('\r\n\r\n')
    if (separator < 0) return null
    const headerText = part.slice(0, separator)
    const payload = Buffer.from(part.slice(separator + 4), 'latin1')
    const disposition = /content-disposition:\s*form-data;\s*name="([^"]+)"(?:;\s*filename="([^"]*)")?/i.exec(headerText)
    if (!disposition) return null
    const [, name, filename] = disposition
    if (filename !== undefined) {
      file = {
        field: name,
        filename,
        contentType: /content-type:\s*([^\r\n]+)/i.exec(headerText)?.[1] ?? '',
        sizeBytes: payload.length,
        sha256: createHash('sha256').update(payload).digest('hex'),
      }
    } else {
      fields[name] = payload.toString('utf8')
    }
  }
  return redact({ fields, file })
}

function payloadSummary(bytes, contentType) {
  if (contentType.toLowerCase().includes('multipart/form-data')) {
    const summary = multipartSummary(bytes, contentType)
    if (summary) return summary
  }
  if (contentType.includes('application/json')) {
    try {
      return redact(JSON.parse(bytes.toString('utf8')))
    } catch {
      // Preserve malformed JSON as an opaque exact-byte digest.
    }
  }
  return {
    sizeBytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  }
}

function assertContractShape(label, actual, expected) {
  if (typeof expected === 'string' && expected.startsWith('$')) {
    const token = expected.slice(1)
    const valid =
      (token === 'array' && Array.isArray(actual)) ||
      (token === 'null' && actual === null) ||
      (token === 'integer' && Number.isInteger(actual)) ||
      (token === 'number' && typeof actual === 'number' && Number.isFinite(actual)) ||
      (token === 'string' && typeof actual === 'string') ||
      (token === 'boolean' && typeof actual === 'boolean') ||
      (token === 'object' && actual !== null && typeof actual === 'object' && !Array.isArray(actual))
    if (!valid) throw new Error(`${label} expected ${expected}, got ${JSON.stringify(actual)}`)
    return
  }
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) throw new Error(`${label} expected array`)
    if (expected.length === 1) {
      actual.forEach((item, index) => assertContractShape(`${label}[${index}]`, item, expected[0]))
      return
    }
    assert.deepEqual(actual, expected, `${label} mismatch`)
    return
  }
  if (expected && typeof expected === 'object') {
    if (!actual || typeof actual !== 'object' || Array.isArray(actual)) {
      throw new Error(`${label} expected object`)
    }
    for (const [key, value] of Object.entries(expected)) {
      if (!Object.hasOwn(actual, key)) throw new Error(`${label} missing ${key}`)
      assertContractShape(`${label}.${key}`, actual[key], value)
    }
    return
  }
  assert.deepEqual(actual, expected, `${label} mismatch`)
}

export function assertRecordedRpcContract(id, record, expected) {
  if (!record) throw new Error(`${id} missing recorder entry`)
  assert.equal(record.endpoint, expected.endpoint, `${id} endpoint`)
  assert.equal(record.method, expected.method ?? 'POST', `${id} method`)
  assert.equal(record.path, expected.path, `${id} path`)
  assert.match(record.request.contentType, expected.requestContentType ?? /^application\/json(?:\s*;|$)/i, `${id} content type`)
  assert.equal(record.request.sessionContext, expected.sessionContext, `${id} Session context header`)
  try {
    const requestBody = /^(?:application\/json|multipart\/form-data)(?:\s*;|$)/i.test(record.request.contentType)
      ? redact(expected.body)
      : expected.body
    assert.deepEqual(record.request.body, requestBody)
  } catch (error) {
    throw new Error(`${id} request body mismatch: ${error instanceof Error ? error.message : error}`)
  }
  if (expected.transportFailure) {
    if (record.response !== null) throw new Error(`${id} transport response must be null`)
    if (!record.forwardError?.name || !record.forwardError?.message) {
      throw new Error(`${id} forwardError missing`)
    }
    return
  }
  if (!record.response) throw new Error(`${id} response missing`)
  assert.equal(record.response.status, expected.response.status, `${id} response status`)
  assert.match(record.response.contentType, expected.response.contentType ?? /^application\/json(?:\s*;|$)/i, `${id} response content type`)
  try {
    const responseShape = /^application\/json(?:\s*;|$)/i.test(record.response.contentType)
      ? redact(expected.response.shape)
      : expected.response.shape
    assertContractShape(`${id} response body`, record.response.body, responseShape)
  } catch (error) {
    if (error instanceof Error && error.message.startsWith(`${id} response body`)) throw error
    throw new Error(`${id} response body mismatch: ${error instanceof Error ? error.message : error}`)
  }
}

export async function startForwardRecorder(targetUrl, endpoint) {
  const records = []
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    const requestBytes = Buffer.concat(chunks)
    const contentType = String(request.headers['content-type'] ?? '')
    const record = {
      endpoint,
      method: request.method ?? '',
      path: request.url ?? '',
      request: {
        contentType,
        sessionContext: Boolean(request.headers['x-beecodeai-session-context']),
        body: payloadSummary(requestBytes, contentType),
      },
      response: null,
    }
    records.push(record)
    try {
      const headers = new Headers()
      for (const [key, value] of Object.entries(request.headers)) {
        if (value === undefined || ['host', 'content-length', 'connection'].includes(key)) continue
        headers.set(key, Array.isArray(value) ? value.join(', ') : value)
      }
      const upstream = await fetch(new URL(request.url ?? '/', targetUrl), {
        method: request.method,
        headers,
        body: ['GET', 'HEAD'].includes(request.method ?? '') ? undefined : requestBytes,
        redirect: 'manual',
      })
      const responseBytes = Buffer.from(await upstream.arrayBuffer())
      const responseType = upstream.headers.get('content-type') ?? ''
      record.response = {
        status: upstream.status,
        contentType: responseType,
        body: payloadSummary(responseBytes, responseType),
      }
      const outgoing = {}
      for (const [key, value] of upstream.headers) {
        if (['content-encoding', 'transfer-encoding', 'connection', 'content-length'].includes(key)) continue
        outgoing[key] = value
      }
      outgoing['content-length'] = String(responseBytes.length)
      response.writeHead(upstream.status, outgoing)
      response.end(responseBytes)
    } catch (error) {
      record.forwardError = {
        name: error instanceof Error ? error.name : 'Error',
        message: error instanceof Error ? error.message : String(error),
      }
      response.destroy(error instanceof Error ? error : new Error(String(error)))
    }
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error(`${endpoint} recorder did not bind`)
  return {
    endpoint,
    url: `http://127.0.0.1:${address.port}`,
    records,
    close: () => {
      server.closeAllConnections()
      return new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
    },
  }
}

async function waitFor(label, operation, timeoutMs = 180_000) {
  const deadline = Date.now() + timeoutMs
  let lastError
  while (Date.now() < deadline) {
    try {
      return await operation()
    } catch (error) {
      lastError = error
      await sleep(100)
    }
  }
  throw new Error(`${label} timed out: ${lastError instanceof Error ? lastError.message : lastError}`)
}

export function runCompiledCli(env, args, { context, extraEnv = {}, terminateAfterMs } = {}) {
  const full = [join(daemonRoot, 'dist/cli/index.js'), '--json']
  if (context) full.push('--session-context', context)
  full.push(...args)
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, full, {
      cwd: daemonRoot,
      env: {
        ...process.env,
        BEECODEAI_DIR: join(env.root, 'daemon'),
        HOME: join(env.root, 'home'),
        ...extraEnv,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk))
    child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk))
    const timeout = setTimeout(() => child.kill('SIGKILL'), 30_000)
    const terminate = terminateAfterMs ? setTimeout(() => child.kill('SIGTERM'), terminateAfterMs) : null
    child.once('error', reject)
    child.once('close', (status, signal) => {
      clearTimeout(timeout)
      if (terminate) clearTimeout(terminate)
      resolve({ status, signal, stdout: stdout.trim(), stderr: stderr.trim() })
    })
  })
}

export function parseCliJsonOutput(text) {
  if (!text) return null
  return JSON.parse(text)
}

function parseCliOutput(text) {
  if (!text) return null
  try {
    return parseCliJsonOutput(text)
  } catch {
    return text
  }
}

async function prepareManagedSession(env, prefix) {
  const repoId = `${prefix}-repo`
  const agentId = `${prefix}-executor`
  const task = (
    await env.rpc('task/create', {
      repoId,
      title: `${prefix} CLI matrix`,
      description: '先回复 ready。收到 ST7_INTERRUPT 后，必须使用 Bash 执行 sleep 60，等待中不要回复。',
    })
  ).body
  await env.rpc('task/updateAgents', {
    id: task.id,
    changes: [
      { action: 'assign_agent', agentId },
      { action: 'assign_role', role: 'executor', toAgentId: agentId },
    ],
  })
  const session = await waitFor('managed CLI matrix Session', async () => {
    const items = (await env.rpc('session/list', { taskId: task.id, agentId })).body.items
    const active = items.find((item) => item.desiredState === 'active')
    if (!active) throw new Error('active Session missing')
    if (active.lastStatus === 'failed') throw new Error('managed Session failed')
    return active
  })
  return {
    repoId,
    agentId,
    task,
    session,
    context: env.encodeSessionContext({ sessionId: session.id, agentId, taskId: task.id }),
  }
}

function resultRecord(id, command, result, expectedCode) {
  const error = result.status === 0 ? null : parseCliJsonOutput(result.stderr)
  if (expectedCode) {
    if (error?.code !== expectedCode) {
      throw new Error(`${id} expected ${expectedCode}, got ${result.status} ${result.stderr}`)
    }
  } else if (result.status !== 0) {
    throw new Error(`${id} failed: ${result.stderr || result.stdout}`)
  }
  return {
    id,
    ok: true,
    command,
    exitCode: result.status,
    signal: result.signal,
    responseShape: result.status === 0 ? typeof parseCliOutput(result.stdout) : 'error',
    errorCode: error?.code ?? null,
  }
}

const TOTAL_TRANSPORT_IDS = new Set([
  'cli:agent.ts:agent-list',
  'cli:collection.ts:collection-list',
  'cli:comment.ts:comment-list',
  'cli:credential.ts:credential-list',
  'cli:daemon-resource.ts:daemon-resource',
  'cli:heavy.ts:heavy-ls',
  'cli:memory.ts:memory-list',
  'cli:model-provider.ts:model-provider-list',
  'cli:repo.ts:repo-list',
  'cli:runtime.ts:runtime-info',
  'cli:session.ts:session-list',
  'cli:task.ts:task-list',
])


function replaceOption(args, option, value) {
  const next = [...args]
  const index = next.indexOf(option)
  if (index < 0) throw new Error(`${args.join(' ')} has no ${option}`)
  next[index + 1] = String(value)
  return next
}

function optionValue(args, option) {
  const index = args.indexOf(option)
  if (index < 0 || index + 1 >= args.length) throw new Error(`${args.join(' ')} has no ${option}`)
  return args[index + 1]
}

function cliOption(args, name) {
  const index = args.indexOf(name)
  return index >= 0 ? args[index + 1] : undefined
}

function rpcContractFor(id, args, identity, envRootForContract) {
  switch (id) {
    case 'cli:agent.ts:agent-list':
      return { endpoint: 'server', path: '/api/agent/list', sessionContext: true, body: {}, responseShape: { items: [{ id: '$string', computerId: '$string', runtimeType: '$string' }] } }
    case 'cli:agent.ts:agent-get':
      return { endpoint: 'server', path: '/api/agent/get', sessionContext: true, body: { id: cliOption(args, '--id') }, responseShape: { id: cliOption(args, '--id'), computerId: '$string', runtimeType: '$string' } }
    case 'cli:agent.ts:agent-create': {
      const body = {
        id: cliOption(args, '--id'),
        computerId: cliOption(args, '--computer-id'),
        runtimeType: cliOption(args, '--runtime-type'),
      }
      for (const [option, key] of [['--display-name', 'displayName'], ['--provider-id', 'providerId'], ['--builtin-model', 'builtinModel'], ['--description', 'description']]) {
        const value = cliOption(args, option)
        if (value !== undefined) body[key] = value
      }
      const order = cliOption(args, '--order')
      if (order !== undefined) body.order = Number.parseInt(order, 10)
      return { endpoint: 'server', path: '/api/agent/create', sessionContext: true, body, responseShape: { id: body.id, computerId: body.computerId, runtimeType: body.runtimeType } }
    }
    case 'cli:agent.ts:agent-update': {
      const body = { id: cliOption(args, '--id') }
      for (const [option, key] of [['--display-name', 'displayName'], ['--provider-id', 'providerId'], ['--builtin-model', 'builtinModel'], ['--description', 'description']]) {
        const value = cliOption(args, option)
        if (value !== undefined) body[key] = value
      }
      const order = cliOption(args, '--order')
      if (order !== undefined) body.order = Number.parseInt(order, 10)
      return { endpoint: 'server', path: '/api/agent/update', sessionContext: true, body, responseShape: { id: body.id } }
    }
    case 'cli:upload.ts:attachment-upload': {
      const filePath = cliOption(args, '--file')
      const bytes = readFileSync(filePath)
      return {
        endpoint: 'server',
        path: '/api/attachment/upload',
        method: 'POST',
        requestContentType: /^multipart\/form-data;\s*boundary=/i,
        sessionContext: false,
        body: {
          fields: { sessionId: identity.sessionId, taskId: identity.taskId },
          file: { field: 'file', filename: filePath.split('/').at(-1), contentType: 'text/plain', sizeBytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') },
        },
        responseShape: { id: '$string', attachmentRef: '$string', filename: '$string', mediaType: '$string', sizeBytes: '$integer' },
      }
    }
    case 'cli:upload.ts:attachment-download': {
      const ref = cliOption(args, '--ref')
      const body = { sizeBytes: 0, sha256: createHash('sha256').update(Buffer.alloc(0)).digest('hex') }
      const isMissing = ref.includes('/missing.')
      let responseShape = '$object'
      let responseContentType
      if (!isMissing) {
        const sourcePath = join(envRootForContract, 'st7-attachment.txt')
        const bytes = readFileSync(sourcePath)
        responseShape = { sizeBytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }
        responseContentType = /^application\/octet-stream(?:\s*;|$)/i
      }
      return {
        endpoint: 'server',
        path: `/api/attachment/download?ref=${encodeURIComponent(ref)}`,
        method: 'GET',
        requestContentType: /^$/,
        sessionContext: false,
        body,
        responseShape,
        responseContentType,
      }
    }
    case 'cli:upload.ts:attachment-get':
    case 'cli:upload.ts:attachment-delete': {
      const operation = id.endsWith('attachment-get') ? 'get' : 'delete'
      const body = { sessionId: identity.sessionId, taskId: identity.taskId, id: cliOption(args, '--id') }
      const responseShape = operation === 'get'
        ? { id: body.id, attachmentRef: '$string', filename: '$string', mediaType: '$string', sizeBytes: '$integer' }
        : { deleted: true }
      return { endpoint: 'server', path: `/api/attachment/${operation}`, sessionContext: true, body, responseShape }
    }
    case 'cli:heavy.ts:heavy-start': {
      const separator = args.indexOf('--')
      const name = args[2]
      const argv = separator < 0 ? [] : args.slice(separator + 1)
      return { endpoint: 'daemon', path: '/api/daemon/heavy/start', sessionContext: false, body: { name, argv }, responseShape: { name, pid: '$integer', status: 'started' } }
    }
    case 'cli:heavy.ts:heavy-ls':
      return { endpoint: 'daemon', path: '/api/daemon/heavy/list', sessionContext: false, body: {}, responseShape: { items: [{ name: '$string', alive: '$boolean', pidsCurrent: '$integer', memory: '$object' }] } }
    case 'cli:heavy.ts:heavy-stop': {
      const name = args[2]
      return { endpoint: 'daemon', path: '/api/daemon/heavy/stop', sessionContext: false, body: { name }, responseShape: { name, stopped: true } }
    }
    case 'cli:daemon-resource.ts:daemon-resource':
      return { endpoint: 'daemon', path: '/api/daemon/runtime/resource', sessionContext: false, body: {}, responseShape: { isolation: '$string', sessions: '$array', heavyWorkloads: '$array' } }
    case 'cli:usage.ts:usage':
      return { endpoint: 'daemon', path: '/api/daemon/runtime/usage', sessionContext: false, body: { days: Number(cliOption(args, '--days') ?? 7) }, responseShape: { generatedAt: '$integer', durationMs: '$integer', since: '$string', until: '$string', sources: '$array', taskUsage: '$array' } }
    case 'cli:task.ts:task-list': {
      const body = {}
      for (const [option, key] of [['--status', 'status'], ['--repo-id', 'repoId']]) {
        const value = cliOption(args, option)
        if (value !== undefined) body[key] = value
      }
      return { endpoint: 'server', path: '/api/task/list', sessionContext: true, body, responseShape: { items: [{ id: '$string', repoId: '$string', title: '$string', status: '$string', workflowStage: '$string' }] } }
    }
    case 'cli:task.ts:task-get': {
      const idValue = cliOption(args, '--id')
      return { endpoint: 'server', path: '/api/task/get', sessionContext: true, body: { id: idValue }, responseShape: { id: idValue, repoId: '$string', status: '$string', workflowStage: '$string' } }
    }
    case 'cli:task.ts:task-create': {
      const body = { repoId: cliOption(args, '--repo-id'), title: cliOption(args, '--title'), authorId: identity.agentId, authorType: 'agent', authorTaskId: identity.taskId }
      const description = cliOption(args, '--description')
      if (description !== undefined) body.description = description
      return { endpoint: 'server', path: '/api/task/create', sessionContext: true, body, responseShape: { id: '$string', repoId: body.repoId, title: body.title, status: 'open', workflowStage: 'discussing' } }
    }
    case 'cli:task.ts:task-update':
    case 'cli:task.ts:task-close':
    case 'cli:task.ts:task-reopen':
    case 'cli:task.ts:task-trigger': {
      const operation = id.split(':').at(-1).slice('task-'.length)
      const body = { id: cliOption(args, '--id'), authorId: identity.agentId, authorType: 'agent', authorTaskId: identity.taskId }
      const title = cliOption(args, '--title')
      if (title !== undefined) body.title = title
      const description = cliOption(args, '--description')
      if (description !== undefined) body.description = description
      if (args.includes('--permanent')) body.permanent = true
      const responseId = operation === 'trigger' ? '$string' : body.id
      return { endpoint: 'server', path: `/api/task/${operation}`, sessionContext: true, body, responseShape: { id: responseId, repoId: '$string', status: '$string', workflowStage: '$string' } }
    }
    case 'cli:task.ts:task-auto-follow-up': {
      const body = { id: cliOption(args, '--id'), enabled: false, authorId: identity.agentId, authorType: 'agent', authorTaskId: identity.taskId }
      return { endpoint: 'server', path: '/api/task/setAutoFollowUp', sessionContext: true, body, responseShape: { id: body.id, autoFollowUpEnabled: false } }
    }
    case 'cli:task.ts:task-update-agents': {
      const body = { id: cliOption(args, '--id'), changes: [], authorId: identity.agentId, authorType: 'agent', authorTaskId: identity.taskId }
      const split = (option) => (cliOption(args, option) ?? '').split(',').map((value) => value.trim()).filter(Boolean)
      body.changes.push(...split('--resume').map((agentId) => ({ action: 'resume_agent', agentId })))
      const executor = cliOption(args, '--executor')
      if (executor !== undefined) body.changes.push({ action: 'assign_role', role: 'executor', toAgentId: executor })
      const reviewer = cliOption(args, '--reviewer')
      if (reviewer !== undefined) body.changes.push({ action: 'assign_role', role: 'reviewer', toAgentId: reviewer })
      body.changes.push(...split('--pause').map((agentId) => ({ action: 'pause_agent', agentId })))
      body.changes.push(...split('--remove').map((agentId) => ({ action: 'remove_agent', agentId })))
      return { endpoint: 'server', path: '/api/task/updateAgents', sessionContext: true, body, responseShape: { id: body.id, agentIds: '$array', pausedAgentIds: '$array' } }
    }
    case 'cli:task.ts:task-link': {
      const body = { id: cliOption(args, '--id'), relatedId: cliOption(args, '--related-id'), authorId: identity.agentId, authorType: 'agent', authorTaskId: identity.taskId }
      return { endpoint: 'server', path: '/api/task/link', sessionContext: true, body, responseShape: { linked: true } }
    }
    case 'cli:task.ts:task-copy': {
      const body = { id: cliOption(args, '--id'), targetRepoId: cliOption(args, '--target-repo-id'), authorId: identity.agentId, authorType: 'agent', authorTaskId: identity.taskId }
      return { endpoint: 'server', path: '/api/task/copy', sessionContext: true, body, responseShape: { id: '$string', repoId: body.targetRepoId, status: '$string' } }
    }
    case 'cli:task.ts:task-events': {
      const body = { taskId: cliOption(args, '--id') }
      const afterId = cliOption(args, '--after-id')
      if (afterId !== undefined) body.afterEventId = Number.parseInt(afterId, 10)
      return { endpoint: 'server', path: '/api/task/getEvents', sessionContext: true, body, responseShape: { items: [{ id: '$integer', taskId: body.taskId, type: '$string', authorType: '$string' }] } }
    }
    case 'cli:session.ts:session-list': {
      const body = { taskId: cliOption(args, '--task-id') ?? identity.taskId }
      const agentId = cliOption(args, '--agent-id')
      if (agentId !== undefined) body.agentId = agentId
      const status = cliOption(args, '--status')
      if (status !== undefined) body.lastStatus = status.replaceAll('-', '_')
      return { endpoint: 'server', path: '/api/session/list', sessionContext: true, body, responseShape: { items: [{ id: '$string', taskId: body.taskId, agentId: '$string', desiredState: '$string', lastStatus: '$string' }] } }
    }
    case 'cli:session.ts:session-get': {
      const idValue = cliOption(args, '--id')
      return { endpoint: 'server', path: '/api/session/get', sessionContext: true, body: { sessionId: idValue }, responseShape: { id: idValue, taskId: '$string', agentId: '$string', desiredState: '$string', lastStatus: '$string' } }
    }
    case 'cli:session.ts:session-close':
    case 'cli:session.ts:session-abandon': {
      const operation = id.endsWith('session-close') ? 'close' : 'abandon'
      const sessionId = cliOption(args, '--id')
      return { endpoint: 'server', path: `/api/session/${operation}`, sessionContext: true, body: { sessionId }, responseShape: { accepted: true, sessionId } }
    }
    case 'cli:session.ts:session-messages': {
      const body = { sessionId: cliOption(args, '--id') }
      const beforeSeq = cliOption(args, '--before-seq')
      const limit = cliOption(args, '--limit')
      if (beforeSeq !== undefined) body.beforeSeq = Number.parseInt(beforeSeq, 10)
      if (limit !== undefined) body.limit = Number.parseInt(limit, 10)
      return { endpoint: 'daemon', path: '/api/daemon/session/messages', sessionContext: false, body, responseShape: { events: '$array', nextCursor: '$integer', hasMore: '$boolean' } }
    }
    case 'cli:session.ts:session-interrupt':
    case 'cli:session.ts:session-git-status':
    case 'cli:session.ts:session-context-usage':
    case 'cli:session.ts:session-cleanup': {
      const suffix = id.split(':').at(-1).slice('session-'.length)
      const operation = { interrupt: 'interrupt', 'git-status': 'gitStatus', 'context-usage': 'contextUsage', cleanup: 'cleanup' }[suffix]
      const responseShape = { interrupt: { interrupted: true }, gitStatus: { status: '$string' }, contextUsage: { status: '$string' }, cleanup: { status: 'cleaned' } }[operation]
      return { endpoint: 'daemon', path: `/api/daemon/session/${operation}`, sessionContext: false, body: { sessionId: cliOption(args, '--id') }, responseShape }
    }
    case 'cli:runtime.ts:runtime-info':
      return { endpoint: 'daemon', path: '/api/daemon/runtime/runtimeInfo', sessionContext: false, body: {}, responseShape: { items: [{ type: '$string', name: '$string', registered: '$boolean' }] } }
    case 'cli:runtime.ts:runtime-list-models': {
      const runtimeType = cliOption(args, '--runtime-type')
      return { endpoint: 'daemon', path: '/api/daemon/runtime/models', sessionContext: false, body: { runtimeType }, responseShape: { supported: '$boolean', loggedIn: '$boolean', items: '$array' } }
    }
    case 'cli:pr.ts:pr-view':
    case 'cli:pr.ts:pr-merge': {
      const operation = id.endsWith('pr-view') ? 'view' : 'merge'
      const body = { taskId: identity.taskId, url: cliOption(args, '--url') }
      return { endpoint: 'server', path: `/api/pullRequest/${operation}`, sessionContext: true, body, responseShape: operation === 'view' ? { title: '$string', state: '$string', head: '$object', base: '$object', mergeState: '$string' } : { outcome: '$string' } }
    }
    case 'cli:repo.ts:repo-list':
      return { endpoint: 'server', path: '/api/repo/list', sessionContext: true, body: {}, responseShape: { items: [{ id: '$string', repoType: '$string', branch: '$string' }] } }
    case 'cli:repo.ts:repo-get': {
      const idValue = cliOption(args, '--id')
      return { endpoint: 'server', path: '/api/repo/get', sessionContext: true, body: { id: idValue }, responseShape: { id: idValue, repoType: '$string', branch: '$string' } }
    }
    case 'cli:repo.ts:repo-create':
    case 'cli:repo.ts:repo-update': {
      const body = { id: cliOption(args, '--id') }
      if (id.endsWith('repo-create')) {
        body.repoType = cliOption(args, '--repo-type') ?? 'git'
        body.branch = cliOption(args, '--branch') ?? 'main'
      }
      for (const [option, key] of [['--repo-type', 'repoType'], ['--git-url', 'gitUrl'], ['--local-path', 'localPath'], ['--branch', 'branch'], ['--description', 'description'], ['--subdirectory', 'subdirectory']]) {
        const value = cliOption(args, option)
        if (value !== undefined) body[key] = value
      }
      if (args.includes('--allow-init-script')) body.allowInitScript = true
      const credentialIds = cliOption(args, '--credential-ids')
      if (credentialIds !== undefined) body.credentialIds = credentialIds.split(',').map((value) => value.trim()).filter(Boolean)
      const operation = id.endsWith('repo-create') ? 'create' : 'update'
      return { endpoint: 'server', path: `/api/repo/${operation}`, sessionContext: true, body, responseShape: { id: body.id, repoType: '$string', branch: '$string' } }
    }
    case 'cli:memory.ts:memory-list':
      return { endpoint: 'server', path: '/api/memory/list', sessionContext: true, body: { agentId: identity.agentId, includeForgotten: false }, responseShape: { effectiveContext: { capacityChars: '$integer', usedChars: '$integer' }, items: [{ id: '$integer', maintainedBy: '$string', status: '$string' }] } }
    case 'cli:memory.ts:memory-add':
    case 'cli:memory.ts:memory-reinforce':
    case 'cli:memory.ts:memory-edit':
    case 'cli:memory.ts:memory-forget': {
      const operation = id.split(':').at(-1).slice('memory-'.length)
      const body = { agentId: identity.agentId, authorType: 'agent', authorId: identity.agentId, authorTaskId: identity.taskId }
      if (operation === 'add') body.contents = [cliOption(args, '--content')]
      else if (operation === 'edit') {
        body.id = Number.parseInt(cliOption(args, '--id'), 10)
        body.content = cliOption(args, '--content')
      } else {
        body.ids = cliOption(args, '--id').split(',').map((value) => Number.parseInt(value, 10))
      }
      return { endpoint: 'server', path: `/api/memory/${operation}`, sessionContext: true, body, responseShape: { effectiveContext: { capacityChars: '$integer', usedChars: '$integer' }, items: [{ id: '$integer', maintainedBy: '$string', status: '$string' }], affectedMemoryIds: ['$integer'] } }
    }
    case 'cli:model-provider.ts:model-provider-list':
      return { endpoint: 'server', path: '/api/modelProvider/list', sessionContext: true, body: {}, responseShape: { items: [{ id: '$string', env: '$object' }] } }
    case 'cli:model-provider.ts:model-provider-get': {
      const idValue = cliOption(args, '--id')
      return { endpoint: 'server', path: '/api/modelProvider/get', sessionContext: true, body: { id: idValue }, responseShape: { id: idValue, env: '$object' } }
    }
    case 'cli:model-provider.ts:model-provider-create':
    case 'cli:model-provider.ts:model-provider-update': {
      const body = { id: cliOption(args, '--id') }
      const envValue = cliOption(args, '--env')
      if (envValue !== undefined) body.env = JSON.parse(envValue)
      const order = cliOption(args, '--order')
      if (order !== undefined) body.order = Number.parseInt(order, 10)
      const operation = id.endsWith('model-provider-create') ? 'create' : 'update'
      return { endpoint: 'server', path: `/api/modelProvider/${operation}`, sessionContext: true, body, responseShape: { id: body.id, env: '$object' } }
    }
    case 'cli:credential.ts:credential-list':
      return { endpoint: 'server', path: '/api/credential/list', sessionContext: true, body: {}, responseShape: { items: [{ id: '$string' }] } }
    case 'cli:credential.ts:credential-get': {
      const idValue = cliOption(args, '--id')
      return { endpoint: 'server', path: '/api/credential/get', sessionContext: true, body: { id: idValue }, responseShape: { id: idValue } }
    }
    case 'cli:credential.ts:credential-create':
    case 'cli:credential.ts:credential-update': {
      const body = { id: cliOption(args, '--id') }
      for (const [option, key] of [['--name', 'name'], ['--description', 'description'], ['--instructions', 'instructions'], ['--env-text', 'envText']]) {
        const value = cliOption(args, option)
        if (value !== undefined) body[key] = value
      }
      const envFile = cliOption(args, '--env-file')
      if (envFile !== undefined) body.envText = readFileSync(envFile, 'utf8')
      const operation = id.endsWith('credential-create') ? 'create' : 'update'
      return { endpoint: 'server', path: `/api/credential/${operation}`, sessionContext: true, body, responseShape: { id: body.id } }
    }
    case 'cli:comment.ts:comment-list': {
      const body = { taskId: cliOption(args, '--task-id') }
      const afterId = cliOption(args, '--after-id')
      if (afterId !== undefined) body.afterEventId = Number.parseInt(afterId, 10)
      return { endpoint: 'server', path: '/api/comment/list', sessionContext: true, body, responseShape: { items: [{ id: '$integer', taskId: body.taskId, authorType: '$string', content: '$string' }] } }
    }
    case 'cli:comment.ts:comment-create': {
      const body = {
        taskId: cliOption(args, '--task-id'),
        content: cliOption(args, '--content'),
        authorId: identity.agentId,
        authorType: 'agent',
        authorTaskId: identity.taskId,
      }
      const workflowAction = cliOption(args, '--workflow-action')
      if (workflowAction !== undefined) body.workflowAction = workflowAction
      return { endpoint: 'server', path: '/api/comment/create', sessionContext: true, body, responseShape: { id: '$integer', taskId: body.taskId, authorType: 'agent', content: body.content } }
    }
    case 'cli:collection.ts:collection-list':
      return { endpoint: 'server', path: '/api/collection/list', sessionContext: true, body: {}, responseShape: { items: [{ id: '$integer', name: '$string', repoIds: ['$string'] }] } }
    case 'cli:collection.ts:collection-get': {
      const idValue = Number.parseInt(cliOption(args, '--id'), 10)
      return { endpoint: 'server', path: '/api/collection/get', sessionContext: true, body: { id: idValue }, responseShape: { id: idValue, name: '$string', repoIds: ['$string'] } }
    }
    case 'cli:collection.ts:collection-create': {
      const body = { name: cliOption(args, '--name') }
      const repoIds = cliOption(args, '--repo-ids')
      if (repoIds !== undefined) body.repoIds = repoIds.split(',').map((value) => value.trim())
      const order = cliOption(args, '--order')
      if (order !== undefined) body.order = Number.parseInt(order, 10)
      return { endpoint: 'server', path: '/api/collection/create', sessionContext: true, body, responseShape: { id: '$integer', name: body.name, repoIds: body.repoIds ?? [] } }
    }
    case 'cli:collection.ts:collection-update': {
      const body = { id: Number.parseInt(cliOption(args, '--id'), 10) }
      const name = cliOption(args, '--name')
      if (name !== undefined) body.name = name
      const repoIds = cliOption(args, '--repo-ids')
      if (repoIds !== undefined) body.repoIds = repoIds.split(',').map((value) => value.trim())
      const order = cliOption(args, '--order')
      if (order !== undefined) body.order = Number.parseInt(order, 10)
      return { endpoint: 'server', path: '/api/collection/update', sessionContext: true, body, responseShape: { id: body.id, name: body.name ?? '$string', repoIds: body.repoIds ?? ['$string'] } }
    }
    default:
      return null
  }
}

export function assertHybridInternalGuardEvidence(taskId, evidence) {
  const local = evidence?.nonDangerousLocal
  if (local?.exitCode !== 0) throw new Error('internal guard non-dangerous local scenario did not succeed')
  for (const key of ['server', 'daemon', 'serverTransport', 'daemonTransport']) {
    if (local.requests?.[key]?.length !== 0) {
      throw new Error(`internal guard non-dangerous local ${key} requests must be zero`)
    }
  }

  const denied = evidence?.nonPrivilegedDangerous
  if (denied?.exitCode !== 126 || denied?.code !== 'GuardDenied') {
    throw new Error('internal guard non-privileged dangerous scenario did not fail closed')
  }
  if (denied.dangerousExecutions !== 0) {
    throw new Error('internal guard denial allowed dangerous binary execution')
  }
  if (denied.requests?.server?.length !== 1) {
    throw new Error('internal guard denial requires a unique server recorder entry')
  }
  for (const key of ['daemon', 'serverTransport', 'daemonTransport']) {
    if (denied.requests?.[key]?.length !== 0) {
      throw new Error(`internal guard denial ${key} requests must be zero`)
    }
  }
  assertRecordedRpcContract('internal guard non-privileged authorization', denied.requests.server[0], {
    endpoint: 'server',
    path: '/api/task/get',
    sessionContext: true,
    body: { id: taskId },
    response: {
      status: 200,
      shape: { id: taskId, status: 'open', workflowStage: '$string' },
    },
  })
  return evidence
}

function assertRpcRequestAndResponse(id, requests, contract, response) {
  if (!contract) return
  const requestKey = response.transportFailure ? `${contract.endpoint}Transport` : contract.endpoint
  const entries = requests[requestKey]
  if (entries.length !== 1) throw new Error(`${id} has no unique ${requestKey} recorder entry`)
  assertRecordedRpcContract(id, entries[0], {
    endpoint: contract.endpoint,
    path: contract.path,
    method: contract.method,
    requestContentType: contract.requestContentType,
    sessionContext: contract.sessionContext,
    body: contract.body,
    ...(response.transportFailure
      ? { transportFailure: true }
      : { response: { status: response.status, shape: response.shape, contentType: response.contentType } }),
  })
}

async function runCliMatrixWithRecorders(
  env,
  { githubScenario, acceptedEnvironment, inventory },
  recorders,
) {
  const prefix = unique()
  await env.rpc('repo/create', {
    id: `${prefix}-repo`,
    repoType: 'git',
    gitUrl: 'https://github.com/octocat/Hello-World.git',
    branch: 'master',
  })
  const provider = buildProviderProfiles(acceptedEnvironment, `${prefix}-provider`).anthropic
  await env.rpc('modelProvider/create', { id: provider.id, env: provider.env })
  await env.rpc('agent/create', {
    id: `${prefix}-executor`,
    computerId: env.computerId,
    runtimeType: 'claude',
    providerId: provider.id,
  })
  const managed = await prepareManagedSession(env, prefix)
  const identity = { sessionId: managed.session.id, agentId: managed.agentId, taskId: managed.task.id }
  const routedContext = encodeSessionContext(
    { serverUrl: recorders.server.url, daemonUrl: recorders.daemon.url },
    identity,
  )
  const transportContexts = {
    server: encodeSessionContext(
      { serverUrl: recorders.serverTransport.url, daemonUrl: recorders.daemon.url },
      identity,
    ),
    daemon: encodeSessionContext(
      { serverUrl: recorders.server.url, daemonUrl: recorders.daemonTransport.url },
      identity,
    ),
  }
  const kinds = new Map(inventory.cli.map((entry) => [entry.id, entry.kind]))
  const records = []
  const snapshotLengths = () => ({
    server: recorders.server.records.length,
    daemon: recorders.daemon.records.length,
    serverTransport: recorders.serverTransport.records.length,
    daemonTransport: recorders.daemonTransport.records.length,
  })
  const requestDeltas = (before) => ({
    server: recorders.server.records.slice(before.server),
    daemon: recorders.daemon.records.slice(before.daemon),
    serverTransport: recorders.serverTransport.records.slice(before.serverTransport),
    daemonTransport: recorders.daemonTransport.records.slice(before.daemonTransport),
  })
  const assertCounts = (id, requests, expected) => {
    for (const key of Object.keys(expected)) {
      if (requests[key].length !== expected[key]) {
        throw new Error(`${id} ${key} requests=${requests[key].length}, expected=${expected[key]}`)
      }
    }
  }
  const requireFromServer = createRequire(join(serverRoot, 'package.json'))
  const Database = requireFromServer('better-sqlite3')
  const dbSnapshot = (sql, params = []) => {
    const database = new Database(join(env.root, 'server.db'), { readonly: true })
    try {
      return database.prepare(sql).all(...params)
    } finally {
      database.close()
    }
  }
  const rowProbe = (table, id) => async () => dbSnapshot(`SELECT * FROM ${table} WHERE id=?`, [id])
  const countProbe = (sql, params = []) => async () => dbSnapshot(sql, params)
  const missingId = `${prefix}-missing`
  const missingSessionId = `${prefix}-missing-session`
  const missingMemoryId = '2147483647'
  const daemonSnapshot = (method, params, select = (value) => value) => async () => {
    const response = await fetch(`${env.daemonUrl}/api/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(params),
    })
    const body = await response.json()
    return { status: response.status, body: select(body) }
  }
  const missingContext = encodeSessionContext(
    { serverUrl: recorders.server.url, daemonUrl: recorders.daemon.url },
    { ...identity, taskId: `${prefix}-missing-task` },
  )

  const explicitErrorCase = (id, args) => {
    const missingById = (expectedCode, table, value = missingId) => ({
      args: replaceOption(args, '--id', value),
      errorClass: 'business',
      expectedCode,
      probe: rowProbe(table, value),
    })
    const duplicateById = (table) => ({
      args,
      errorClass: 'business',
      expectedCode: 'ObjectAlreadyExists',
      probe: rowProbe(table, optionValue(args, '--id')),
    })
    const cases = {
      'cli:agent.ts:agent-create': () => duplicateById('agents'),
      'cli:agent.ts:agent-get': () => missingById('ObjectNotFound', 'agents'),
      'cli:agent.ts:agent-update': () => missingById('ObjectNotFound', 'agents'),
      'cli:collection.ts:collection-create': () => ({
        args: replaceOption(args, '--repo-ids', missingId),
        errorClass: 'business',
        expectedCode: 'ObjectNotFound',
        probe: countProbe('SELECT * FROM collections WHERE name=?', [optionValue(args, '--name')]),
      }),
      'cli:collection.ts:collection-get': () => missingById('ObjectNotFound', 'collections', '2147483647'),
      'cli:collection.ts:collection-update': () => missingById('ObjectNotFound', 'collections', '2147483647'),
      'cli:comment.ts:comment-create': () => ({
        args: replaceOption(args, '--task-id', missingId),
        errorClass: 'business',
        expectedCode: 'ObjectNotFound',
        probe: countProbe('SELECT * FROM taskEvents WHERE taskId=?', [missingId]),
      }),
      'cli:credential.ts:credential-create': () => duplicateById('credentials'),
      'cli:credential.ts:credential-get': () => missingById('ObjectNotFound', 'credentials'),
      'cli:credential.ts:credential-update': () => missingById('ObjectNotFound', 'credentials'),
      'cli:memory.ts:memory-add': () => ({
        args: replaceOption(args, '--content', ''),
        errorClass: 'parameter',
        expectedCode: 'InvalidParams',
        probe: countProbe('SELECT * FROM agentMemories WHERE agentId=? AND content=?', [managed.agentId, '']),
      }),
      'cli:memory.ts:memory-edit': () => ({
        args: replaceOption(args, '--id', missingMemoryId),
        errorClass: 'business',
        expectedCode: 'InvalidParams',
        probe: rowProbe('agentMemories', Number(missingMemoryId)),
      }),
      'cli:memory.ts:memory-forget': () => ({
        args: replaceOption(args, '--id', missingMemoryId),
        errorClass: 'business',
        expectedCode: 'InvalidParams',
        probe: rowProbe('agentMemories', Number(missingMemoryId)),
      }),
      'cli:memory.ts:memory-reinforce': () => ({
        args: replaceOption(args, '--id', missingMemoryId),
        errorClass: 'business',
        expectedCode: 'InvalidParams',
        probe: rowProbe('agentMemories', Number(missingMemoryId)),
      }),
      'cli:model-provider.ts:model-provider-create': () => duplicateById('modelProviders'),
      'cli:model-provider.ts:model-provider-get': () => missingById('ObjectNotFound', 'modelProviders'),
      'cli:model-provider.ts:model-provider-update': () => missingById('ObjectNotFound', 'modelProviders'),
      'cli:pr.ts:pr-view': () => ({
        args: replaceOption(args, '--url', 'https://example.invalid/not-a-pr'),
        errorClass: 'parameter',
        expectedCode: 'InvalidParams',
        probe: countProbe('SELECT * FROM pullRequests WHERE canonicalUrl=?', ['https://example.invalid/not-a-pr']),
      }),
      'cli:pr.ts:pr-merge': () => ({
        args: replaceOption(args, '--url', 'https://example.invalid/not-a-pr'),
        errorClass: 'parameter',
        expectedCode: 'InvalidParams',
        probe: countProbe('SELECT * FROM pullRequests WHERE canonicalUrl=?', ['https://example.invalid/not-a-pr']),
      }),
      'cli:repo.ts:repo-create': () => duplicateById('repos'),
      'cli:repo.ts:repo-get': () => missingById('ObjectNotFound', 'repos'),
      'cli:repo.ts:repo-update': () => missingById('ObjectNotFound', 'repos'),
      'cli:heavy.ts:heavy-start': () => ({
        args,
        errorClass: 'business',
        expectedCode: 'InternalError',
        probe: daemonSnapshot('daemon/heavy/list', {}, (value) => ({
          items: (value.items ?? []).filter((item) => item.name === args[2]).map(({ name, alive, pidsCurrent }) => ({ name, alive, pidsCurrent })),
        })),
      }),
      'cli:heavy.ts:heavy-stop': () => ({
        args,
        errorClass: 'business',
        expectedCode: 'InternalError',
        probe: daemonSnapshot('daemon/heavy/list', {}, (value) => ({
          items: (value.items ?? []).filter((item) => item.name === args[2]).map(({ name, alive, pidsCurrent }) => ({ name, alive, pidsCurrent })),
        })),
      }),
      'cli:runtime.ts:runtime-list-models': () => ({
        args: replaceOption(args, '--runtime-type', 'invalid-runtime'),
        errorClass: 'parameter',
        expectedCode: 'InvalidParams',
        probe: async () => ({ runtimeType: 'invalid-runtime', registered: false }),
      }),
      'cli:session.ts:session-get': () => missingById('SessionNotFound', 'sessions', missingSessionId),
      'cli:session.ts:session-close': () => missingById('SessionNotFound', 'sessions', missingSessionId),
      'cli:session.ts:session-abandon': () => missingById('SessionNotFound', 'sessions', missingSessionId),
      'cli:session.ts:session-messages': () => ({
        args: replaceOption(args, '--id', missingSessionId),
        errorClass: 'business',
        expectedCode: 'SessionNotFound',
        probe: rowProbe('sessions', missingSessionId),
      }),
      'cli:session.ts:session-git-status': () => ({
        args: replaceOption(args, '--id', missingSessionId),
        errorClass: 'business',
        expectedCode: 'SessionNotFound',
        probe: rowProbe('sessions', missingSessionId),
      }),
      'cli:session.ts:session-context-usage': () => ({
        args: replaceOption(args, '--id', missingSessionId),
        errorClass: 'business',
        expectedCode: 'SessionUnavailable',
        probe: rowProbe('sessions', missingSessionId),
      }),
      'cli:session.ts:session-interrupt': () => ({
        args: replaceOption(args, '--id', missingSessionId),
        errorClass: 'business',
        expectedCode: 'SessionUnavailable',
        probe: rowProbe('sessions', missingSessionId),
      }),
      'cli:session.ts:session-cleanup': () => ({
        args: replaceOption(args, '--id', missingSessionId),
        errorClass: 'business',
        expectedCode: 'SessionNotFound',
        probe: rowProbe('sessions', missingSessionId),
      }),
      'cli:task.ts:task-create': () => ({
        args: replaceOption(args, '--repo-id', missingId),
        errorClass: 'business',
        expectedCode: 'ObjectNotFound',
        probe: countProbe('SELECT * FROM tasks WHERE repoId=? AND title=?', [missingId, optionValue(args, '--title')]),
      }),
      'cli:task.ts:task-link': () => ({
        args: replaceOption(args, '--related-id', missingId),
        errorClass: 'business',
        expectedCode: 'ObjectNotFound',
        probe: countProbe(
          'SELECT id,relatedIds FROM tasks WHERE id IN (?,?) ORDER BY id',
          [optionValue(args, '--id'), missingId],
        ),
      }),
      'cli:task.ts:task-events': () => ({
        args: [...args, '--after-id', '-1'],
        errorClass: 'parameter',
        expectedCode: 'InvalidParams',
        probe: rowProbe('tasks', optionValue(args, '--id')),
      }),
      'cli:attachment.ts:placeholder': () => null,
      'cli:upload.ts:attachment-upload': () => ({
        args,
        context: missingContext,
        contractIdentity: { ...identity, taskId: `${prefix}-missing-task` },
        errorClass: 'business',
        expectedCode: 'ObjectNotFound',
        probe: countProbe('SELECT * FROM attachments WHERE taskId=?', [`${prefix}-missing-task`]),
      }),
      'cli:upload.ts:attachment-get': () => missingById('ObjectNotFound', 'attachments'),
      'cli:upload.ts:attachment-delete': () => missingById('ObjectNotFound', 'attachments'),
      'cli:upload.ts:attachment-download': () => ({
        args: replaceOption(args, '--ref', 'attachment://20990101/missing.txt'),
        errorClass: 'business',
        expectedCode: 'ObjectNotFound',
        probe: countProbe('SELECT * FROM attachments WHERE contentRef=?', ['20990101/missing.txt']),
      }),
      'cli:usage.ts:usage': () => ({
        args: replaceOption(args, '--days', '0'),
        errorClass: 'local',
        expectedCode: 'InternalError',
        probe: async () => ({ usageGeneration: 'not-started' }),
      }),
    }
    if (cases[id]) return cases[id]()
    if (id.startsWith('cli:task.ts:')) {
      return missingById('ObjectNotFound', 'tasks')
    }
    return null
  }

  const runHybridInternalGuard = async (id, args) => {
    const localBefore = snapshotLengths()
    const localResult = await runCompiledCli(env, args, { context: routedContext })
    const localRequests = requestDeltas(localBefore)
    const parsedSuccess = resultRecord(id, args.join(' '), localResult)

    const guardBin = await mkdtemp(join(env.root, 'st7-guard-bin-'))
    const executionMarker = join(guardBin, 'gh-executed')
    const fakeGh = join(guardBin, 'gh')
    await writeFile(fakeGh, `#!/bin/sh\nprintf x >> '${executionMarker}'\nexit 99\n`)
    await chmod(fakeGh, 0o755)

    const dangerousArgs = ['internal', 'guard', 'gh', 'pr', 'merge', 'https://github.com/example/repo/pull/1']
    const deniedBefore = snapshotLengths()
    const deniedResult = await runCompiledCli(env, dangerousArgs, {
      context: routedContext,
      extraEnv: { PATH: guardBin },
    })
    const deniedRequests = requestDeltas(deniedBefore)
    const dangerousExecutions = await readFile(executionMarker, 'utf8').then(
      (value) => value.length,
      (error) => error?.code === 'ENOENT' ? 0 : Promise.reject(error),
    )
    await rm(guardBin, { recursive: true, force: true })

    const evidence = assertHybridInternalGuardEvidence(identity.taskId, {
      nonDangerousLocal: {
        exitCode: localResult.status,
        response: parseCliOutput(localResult.stdout),
        requests: localRequests,
      },
      nonPrivilegedDangerous: {
        exitCode: deniedResult.status,
        code: 'GuardDenied',
        stderr: deniedResult.stderr,
        requests: deniedRequests,
        dangerousExecutions,
      },
    })
    if (!deniedResult.stderr.includes('当前任务未开启特权')) {
      throw new Error(`${id} denial did not expose the non-privileged contract: ${deniedResult.stderr}`)
    }
    records.push({
      ...parsedSuccess,
      kind: 'hybrid',
      success: {
        exitCode: localResult.status,
        response: redact(parseCliOutput(localResult.stdout)),
        requests: localRequests,
      },
      error: {
        errorClass: 'authorization',
        exitCode: deniedResult.status,
        code: 'GuardDenied',
        status: null,
        requests: deniedRequests,
        sideEffectsUnchanged: dangerousExecutions === 0,
      },
      hybridScenarios: evidence,
    })
    return parseCliOutput(localResult.stdout)
  }

  const run = async (id, args, options = {}) => {
    if (id === 'cli:internal.ts:internal-guard') return runHybridInternalGuard(id, args)
    const kind = kinds.get(id)
    if (!kind) throw new Error(`missing mechanical CLI kind for ${id}`)
    const before = snapshotLengths()
    const result = await runCompiledCli(env, args, {
      context: options.context === undefined ? routedContext : options.context,
      extraEnv: options.extraEnv,
      terminateAfterMs: options.terminateAfterMs,
    })
    const requests = requestDeltas(before)
    const expectedSuccess =
      kind === 'server'
        ? { server: 1, daemon: 0, serverTransport: 0, daemonTransport: 0 }
        : kind === 'daemon'
          ? { server: 0, daemon: 1, serverTransport: 0, daemonTransport: 0 }
          : { server: 0, daemon: 0, serverTransport: 0, daemonTransport: 0 }
    assertCounts(`${id} success`, requests, expectedSuccess)
    const parsedSuccess = resultRecord(id, args.join(' '), result, options.expectedCode)
    const successContract = rpcContractFor(id, args, identity, env.root)
    if ((kind === 'server' || kind === 'daemon') && !successContract) {
      throw new Error(`${id} has no explicit success request/response contract`)
    }
    if (successContract) {
      assertRpcRequestAndResponse(id + ' success', requests, successContract, {
        status: 200,
        shape: successContract.responseShape,
        contentType: successContract.responseContentType,
      })
    }

    let errorCase = options.error
    if (!errorCase && TOTAL_TRANSPORT_IDS.has(id)) {
      errorCase = {
        args,
        errorClass: 'transport',
        expectedCode: 'EndpointUnreachable',
        context: transportContexts[kind],
        probe: async () => ({ backendReached: false }),
      }
    }
    errorCase ??= explicitErrorCase(id, args)
    if (!errorCase) throw new Error(`${id} has no explicit real error contract`)
    const sideEffectBefore = await errorCase.probe()
    const errorBefore = snapshotLengths()
    const errorResult = await runCompiledCli(env, errorCase.args, {
      context: errorCase.context === undefined ? routedContext : errorCase.context,
      extraEnv: errorCase.extraEnv,
      terminateAfterMs: errorCase.terminateAfterMs,
    })
    const errorRequests = requestDeltas(errorBefore)
    let parsedError = null
    if (errorResult.status !== 0) {
      try {
        parsedError = parseCliJsonOutput(errorResult.stderr)
      } catch {
        if (errorCase.stderrIncludes && errorResult.stderr.includes(errorCase.stderrIncludes)) {
          parsedError = { code: errorCase.expectedCode, status: null }
        } else {
          throw new Error(`${id} emitted a non-JSON error: ${errorResult.stderr}`)
        }
      }
    }
    if (errorResult.status === 0 || parsedError?.code !== errorCase.expectedCode) {
      throw new Error(
        `${id} error expected ${errorCase.expectedCode}, got ${errorResult.status} ${errorResult.stderr}`,
      )
    }
    const errorContract = rpcContractFor(id, errorCase.args, errorCase.contractIdentity ?? identity, env.root)
    if ((kind === 'server' || kind === 'daemon') && !errorContract) {
      throw new Error(`${id} has no explicit error request/response contract`)
    }
    if (errorContract && errorCase.errorClass !== 'local') {
      assertRpcRequestAndResponse(id + ' error', errorRequests, errorContract,
        errorCase.errorClass === 'transport'
          ? { transportFailure: true }
          : {
              status: parsedError.status,
              shape: { code: errorCase.expectedCode, message: '$string' },
            },
      )
    }
    const expectedError = errorCase.expectedRequests ??
      (errorCase.errorClass === 'local'
        ? { server: 0, daemon: 0, serverTransport: 0, daemonTransport: 0 }
        : errorCase.errorClass === 'transport'
        ? kind === 'server'
          ? { server: 0, daemon: 0, serverTransport: 1, daemonTransport: 0 }
          : { server: 0, daemon: 0, serverTransport: 0, daemonTransport: 1 }
        : kind === 'server'
          ? { server: 1, daemon: 0, serverTransport: 0, daemonTransport: 0 }
          : kind === 'daemon'
            ? { server: 0, daemon: 1, serverTransport: 0, daemonTransport: 0 }
            : { server: 0, daemon: 0, serverTransport: 0, daemonTransport: 0 })
    assertCounts(`${id} error`, errorRequests, expectedError)
    const sideEffectAfter = await errorCase.probe()
    if (JSON.stringify(sideEffectBefore) !== JSON.stringify(sideEffectAfter)) {
      throw new Error(`${id} error changed side effects`)
    }
    records.push({
      ...parsedSuccess,
      kind,
      success: {
        exitCode: result.status,
        response: redact(parseCliOutput(result.stdout)),
        requests,
      },
      error: {
        errorClass: errorCase.errorClass,
        exitCode: errorResult.status,
        code: parsedError.code,
        status: parsedError.status ?? null,
        requests: errorRequests,
        sideEffectsUnchanged: true,
      },
    })
    return parseCliOutput(result.stdout || result.stderr)
  }

  const createdAgent = `${prefix}-created-agent`
  await run('cli:agent.ts:agent-list', ['agent', 'list'])
  await run('cli:agent.ts:agent-get', ['agent', 'get', '--id', managed.agentId])
  const createdAgentResult = await run('cli:agent.ts:agent-create', [
    'agent',
    'create',
    '--id',
    createdAgent,
    '--computer-id',
    env.computerId,
    '--runtime-type',
    'codebuddy',
    '--display-name',
    'ST7 created',
  ])
  if (
    createdAgentResult.computerId !== env.computerId ||
    createdAgentResult.runtimeType !== 'codebuddy'
  ) {
    throw new Error('agent create response lost canonical Computer/Runtime ownership')
  }
  await run('cli:agent.ts:agent-update', ['agent', 'update', '--id', createdAgent, '--description', 'updated'])

  const collection = await run('cli:collection.ts:collection-create', [
    'collection',
    'create',
    '--name',
    `${prefix} collection`,
    '--repo-ids',
    managed.repoId,
  ])
  await run('cli:collection.ts:collection-list', ['collection', 'list'])
  await run('cli:collection.ts:collection-get', ['collection', 'get', '--id', String(collection.id)])
  await run('cli:collection.ts:collection-update', [
    'collection',
    'update',
    '--id',
    String(collection.id),
    '--name',
    `${prefix} updated`,
  ])

  await run('cli:comment.ts:comment-create', [
    'comment',
    'create',
    '--task-id',
    managed.task.id,
    '--content',
    `${prefix} compiled CLI comment`,
  ])
  await run('cli:comment.ts:comment-list', ['comment', 'list', '--task-id', managed.task.id, '--after-id', '0'])

  const configRoot = await mkdtemp(join(tmpdir(), 'st7-config-'))
  const configEnv = { HOME: configRoot, BEECODEAI_DIR: join(configRoot, 'data') }
  const blockedConfigRoot = join(configRoot, 'not-a-directory')
  await writeFile(blockedConfigRoot, 'blocked', { mode: 0o600 })
  const configProbe = async () => ({ blockedRoot: await readFile(blockedConfigRoot, 'utf8') })
  await run('cli:config.ts:config-set-computer', [
    'config',
    'set-computer',
    '--computer-id',
    env.computerId,
    '--server-url',
    env.serverUrl,
  ], {
    context: null,
    extraEnv: configEnv,
    error: {
      args: ['config', 'set-computer', '--computer-id', env.computerId, '--server-url', env.serverUrl],
      context: null,
      extraEnv: { HOME: configRoot, BEECODEAI_DIR: blockedConfigRoot },
      errorClass: 'local',
      expectedCode: 'ConfigWriteFailed',
      stderrIncludes: 'data root must be a directory',
      probe: configProbe,
    },
  })
  await run('cli:config.ts:config-get', ['config', 'get'], {
    context: null,
    extraEnv: configEnv,
    error: {
      args: ['config', 'get', '--invalid-option'],
      context: null,
      extraEnv: configEnv,
      errorClass: 'local',
      expectedCode: 'CommanderUnknownOption',
      stderrIncludes: 'unknown option',
      probe: configProbe,
    },
  })
  await rm(configRoot, { recursive: true, force: true })

  const credentialId = `${prefix}-credential`
  const envFile = join(env.root, 'credential.env')
  await writeFile(envFile, 'ST7_ACCEPTANCE_VALUE=redacted-fixture\n', { mode: 0o600 })
  await run('cli:credential.ts:credential-create', [
    'credential',
    'create',
    '--id',
    credentialId,
    '--name',
    'ST7 credential',
    '--env-file',
    envFile,
  ])
  await run('cli:credential.ts:credential-list', ['credential', 'list'])
  await run('cli:credential.ts:credential-get', ['credential', 'get', '--id', credentialId])
  await run('cli:credential.ts:credential-update', [
    'credential',
    'update',
    '--id',
    credentialId,
    '--description',
    'updated',
  ])

  const providerId = `${prefix}-provider`
  await run('cli:model-provider.ts:model-provider-create', [
    'model-provider',
    'create',
    '--id',
    providerId,
    '--env',
    '{}',
  ])
  await run('cli:model-provider.ts:model-provider-list', ['model-provider', 'list'])
  await run('cli:model-provider.ts:model-provider-get', ['model-provider', 'get', '--id', providerId])
  await run('cli:model-provider.ts:model-provider-update', [
    'model-provider',
    'update',
    '--id',
    providerId,
    '--env',
    '{}',
    '--order',
    '7',
  ])

  const memoryState = await run('cli:memory.ts:memory-add', ['memory', 'add', '--content', `${prefix} memory`])
  const memoryId = memoryState.active?.at(-1)?.id ?? memoryState.items?.at(-1)?.id
  if (!memoryId) throw new Error('memory add did not return an ID')
  await run('cli:memory.ts:memory-list', ['memory', 'list'])
  await run('cli:memory.ts:memory-reinforce', ['memory', 'reinforce', '--id', String(memoryId)])
  await run('cli:memory.ts:memory-edit', ['memory', 'edit', '--id', String(memoryId), '--content', `${prefix} edited`])
  await run('cli:memory.ts:memory-forget', ['memory', 'forget', '--id', String(memoryId)])

  const cliTargets = githubScenario?.evidence?.cliTargets
  if (!cliTargets?.viewUrl || !cliTargets?.mergeUrl) {
    throw new Error('GitHub scenario did not return compiled CLI targets')
  }
  await run('cli:pr.ts:pr-view', ['pr', 'view', '--url', cliTargets.viewUrl])
  await run('cli:pr.ts:pr-merge', ['pr', 'merge', '--url', cliTargets.mergeUrl])

  const repoId = `${prefix}-created-repo`
  await run('cli:repo.ts:repo-create', [
    'repo',
    'create',
    '--id',
    repoId,
    '--git-url',
    'https://github.com/octocat/Hello-World.git',
    '--branch',
    'master',
  ])
  await run('cli:repo.ts:repo-list', ['repo', 'list'])
  await run('cli:repo.ts:repo-get', ['repo', 'get', '--id', repoId])
  await run('cli:repo.ts:repo-update', ['repo', 'update', '--id', repoId, '--description', 'updated'])

  await run('cli:runtime.ts:runtime-info', ['runtime', 'info'])
  await run('cli:runtime.ts:runtime-list-models', ['runtime', 'list-models', '--runtime-type', 'codebuddy'])
  await run('cli:daemon-resource.ts:daemon-resource', ['daemon', 'resource'])
  await run('cli:usage.ts:usage', ['usage', '--days', '7'])

  await run('cli:heavy.ts:heavy-start', ['heavy', 'start', `${prefix}-heavy`, '--', 'sleep', '60'])
  await run('cli:heavy.ts:heavy-ls', ['heavy', 'ls'])
  await run('cli:heavy.ts:heavy-stop', ['heavy', 'stop', `${prefix}-heavy`])

  await run('cli:internal.ts:internal-guard', ['internal', 'guard', 'git', 'status'])

  await run('cli:session.ts:session-list', ['session', 'list', '--task-id', managed.task.id, '--status', 'idle'])
  await run('cli:session.ts:session-get', ['session', 'get', '--id', managed.session.id])
  await run('cli:session.ts:session-messages', ['session', 'messages', '--id', managed.session.id])
  await run('cli:session.ts:session-git-status', ['session', 'git-status', '--id', managed.session.id])
  await run('cli:session.ts:session-context-usage', ['session', 'context-usage', '--id', managed.session.id])
  await env.rpc('comment/create', {
    taskId: managed.task.id,
    content: 'ST7_INTERRUPT：现在使用 Bash 执行 sleep 60。',
  })
  await waitFor('managed Session running before interrupt', async () => {
    const current = (await env.rpc('session/get', { sessionId: managed.session.id })).body
    if (current.lastStatus !== 'turn_running') throw new Error(`lastStatus=${current.lastStatus}`)
    return current
  })
  await run('cli:session.ts:session-interrupt', ['session', 'interrupt', '--id', managed.session.id])
  await waitFor('managed Session idle after interrupt', async () => {
    const current = (await env.rpc('session/get', { sessionId: managed.session.id })).body
    if (current.lastStatus === 'turn_running') throw new Error('turn still running')
    return current
  })

  const taskA = await run('cli:task.ts:task-create', [
    'task',
    'create',
    '--repo-id',
    managed.repoId,
    '--title',
    `${prefix} task A`,
  ])
  const taskB = (await env.rpc('task/create', { repoId: managed.repoId, title: `${prefix} task B` })).body
  const targetRepo = `${prefix}-target-repo`
  await env.rpc('repo/create', {
    id: targetRepo,
    repoType: 'git',
    gitUrl: 'https://github.com/octocat/Hello-World.git',
    branch: 'master',
  })
  await run('cli:task.ts:task-list', ['task', 'list', '--repo-id', managed.repoId])
  await run('cli:task.ts:task-get', ['task', 'get', '--id', taskA.id])
  await run('cli:task.ts:task-update', ['task', 'update', '--id', taskA.id, '--title', `${prefix} task updated`])
  await run('cli:task.ts:task-auto-follow-up', ['task', 'auto-follow-up', '--id', taskA.id, '--disable'])
  await run('cli:task.ts:task-link', ['task', 'link', '--id', taskA.id, '--related-id', taskB.id])
  const linkedBefore = dbSnapshot(
    "SELECT taskId,type,payload FROM taskEvents WHERE type='tasks_linked' AND taskId IN (?,?) ORDER BY id",
    [taskA.id, taskB.id],
  )
  await env.rpc('task/link', { id: taskA.id, relatedId: taskB.id })
  const linkedAfter = dbSnapshot(
    "SELECT taskId,type,payload FROM taskEvents WHERE type='tasks_linked' AND taskId IN (?,?) ORDER BY id",
    [taskA.id, taskB.id],
  )
  if (JSON.stringify(linkedBefore) !== JSON.stringify(linkedAfter)) {
    throw new Error('task link repeated call was not idempotent')
  }
  const copySource = (
    await env.rpc('task/create', { repoId: managed.repoId, title: `${prefix} copy source` })
  ).body
  await run('cli:task.ts:task-copy', [
    'task',
    'copy',
    '--id',
    copySource.id,
    '--target-repo-id',
    targetRepo,
  ])
  await run('cli:task.ts:task-events', ['task', 'events', '--id', taskA.id])
  const recurring = (
    await env.rpc('task/create', {
      repoId: managed.repoId,
      title: `${prefix} recurring`,
      isRecurring: true,
      recurrenceRule: 'FREQ=DAILY',
      dtstart: Date.now() + 86_400_000,
    })
  ).body
  await run('cli:task.ts:task-trigger', ['task', 'trigger', '--id', recurring.id])
  await run('cli:task.ts:task-close', ['task', 'close', '--id', taskA.id])
  await run('cli:task.ts:task-reopen', ['task', 'reopen', '--id', taskA.id])
  await env.rpc('task/updateAgents', {
    id: taskA.id,
    changes: [{ action: 'assign_agent', agentId: createdAgent }],
  })
  await run('cli:task.ts:task-update-agents', ['task', 'update-agents', '--id', taskA.id, '--executor', createdAgent])

  const attachmentPath = join(env.root, 'st7-attachment.txt')
  const downloadPath = join(env.root, 'st7-attachment-download.txt')
  await writeFile(attachmentPath, `${prefix} attachment bytes\n`, { mode: 0o600 })
  const attachment = await run('cli:upload.ts:attachment-upload', ['attachment', 'upload', '--file', attachmentPath])
  await run('cli:upload.ts:attachment-get', ['attachment', 'get', '--id', attachment.id])
  await run('cli:upload.ts:attachment-download', [
    'attachment',
    'download',
    '--ref',
    attachment.attachmentRef,
    '--output',
    downloadPath,
  ])
  if ((await readFile(downloadPath, 'utf8')) !== (await readFile(attachmentPath, 'utf8'))) {
    throw new Error('attachment download bytes differ')
  }
  await run('cli:upload.ts:attachment-delete', ['attachment', 'delete', '--id', attachment.id])

  const adapter = await mkdtemp(join(tmpdir(), 'st7-systemctl-'))
  const log = join(adapter, 'calls.log')
  for (const [name, body] of Object.entries({
    sudo: '#!/usr/bin/env bash\necho "sudo:$*" >> "$ST7_SYSTEM_LOG"\nif [[ "$ST7_SYSTEM_FAIL" == "1" ]]; then exit 65; fi\ncase "$1" in\n  systemctl) shift; exec systemctl "$@" ;;\n  rm) exit 0 ;;\n  *) exit 64 ;;\nesac\n',
    systemctl: '#!/usr/bin/env bash\necho "systemctl:$*" >> "$ST7_SYSTEM_LOG"\nif [[ "$ST7_SYSTEM_FAIL" == "1" ]]; then exit 65; fi\nif [[ "$1" == "is-active" ]]; then echo active; fi\nif [[ "$1" == "show" ]]; then echo "{ argv[]=/usr/bin/node daemon run --port $PORT ; }"; fi\nexit 0\n',
    journalctl: '#!/usr/bin/env bash\necho "journalctl:$*" >> "$ST7_SYSTEM_LOG"\necho "st7 journal"\n',
  })) {
    const path = join(adapter, name)
    await writeFile(path, body, { mode: 0o700 })
    await chmod(path, 0o700)
  }
  const adapterState = join(adapter, 'service.state')
  await writeFile(adapterState, 'active', { mode: 0o600 })
  const adapterProbe = async () => ({ serviceState: await readFile(adapterState, 'utf8') })
  const adapterEnv = {
    PATH: `${adapter}:${process.env.PATH}`,
    ST7_SYSTEM_LOG: log,
    BEECODEAI_PORT: String(env.daemonPort),
    PORT: String(env.daemonPort),
  }
  await run('cli:daemon.ts:daemon-service-file', [
    'daemon',
    '_service-file',
    '--cwd',
    daemonRoot,
    '--home',
    join(env.root, 'home'),
    '--node',
    process.execPath,
    '--user',
    'ubuntu',
    '--group',
    'ubuntu',
  ], {
    context: null,
    extraEnv: adapterEnv,
    error: {
      args: ['daemon', '_service-file', '--cwd', daemonRoot],
      context: null,
      extraEnv: adapterEnv,
      errorClass: 'local',
      expectedCode: 'CommanderMissingOption',
      stderrIncludes: 'required option',
      probe: adapterProbe,
    },
  })
  for (const command of ['start', 'stop', 'restart', 'status', 'logs', 'uninstall']) {
    const hasSystemFailure = ['start', 'stop', 'restart', 'uninstall'].includes(command)
    await run(`cli:daemon.ts:daemon-${command}`, ['daemon', command], {
      context: null,
      extraEnv: adapterEnv,
      error: hasSystemFailure
        ? {
            args: ['daemon', command],
            context: null,
            extraEnv: { ...adapterEnv, ST7_SYSTEM_FAIL: '1' },
            errorClass: 'local',
            expectedCode: 'SystemCommandFailed',
            stderrIncludes: '失败',
            probe: adapterProbe,
          }
        : {
            args: ['daemon', command, '--invalid-option'],
            context: null,
            extraEnv: adapterEnv,
            errorClass: 'local',
            expectedCode: 'CommanderUnknownOption',
            stderrIncludes: 'unknown option',
            probe: adapterProbe,
          },
    })
  }
  await rm(adapter, { recursive: true, force: true })

  const runPort = env.webappPort + 1000 < 65535 ? env.webappPort + 1000 : env.webappPort - 1000
  const daemonRun = await runCompiledCli(env, ['daemon', 'run', '--port', String(runPort)], {
    context: null,
    extraEnv: {
      BEECODEAI_ENV: 'acceptance',
      BEECODEAI_DIR: join(env.root, 'daemon-run'),
      HOME: join(env.root, 'daemon-run-home'),
      HOST: '127.0.0.1',
    },
    terminateAfterMs: 500,
  })
  if (daemonRun.signal !== 'SIGTERM' && daemonRun.status !== 0) {
    throw new Error(`daemon run did not terminate cleanly: ${daemonRun.stderr}`)
  }
  const occupied = createServer((_request, response) => response.end())
  await new Promise((resolve, reject) => {
    occupied.once('error', reject)
    occupied.listen(runPort, '127.0.0.1', resolve)
  })
  let daemonRunError
  try {
    daemonRunError = await runCompiledCli(env, ['daemon', 'run', '--port', String(runPort)], {
      context: null,
      extraEnv: {
        BEECODEAI_ENV: 'acceptance',
        BEECODEAI_DIR: join(env.root, 'daemon-run-error'),
        HOME: join(env.root, 'daemon-run-error-home'),
        HOST: '127.0.0.1',
      },
    })
    if (daemonRunError.status === 0 || !daemonRunError.stderr.includes('EADDRINUSE')) {
      throw new Error(`daemon run occupied-port contract failed: ${JSON.stringify(daemonRunError)}`)
    }
  } finally {
    await new Promise((resolve, reject) => occupied.close((error) => error ? reject(error) : resolve()))
  }
  records.push({
    id: 'cli:daemon.ts:daemon-run',
    ok: true,
    kind: 'local',
    command: `daemon run --port ${runPort}`,
    exitCode: daemonRun.status,
    signal: daemonRun.signal,
    responseShape: 'long-running-daemon',
    errorCode: null,
    success: {
      exitCode: daemonRun.status,
      signal: daemonRun.signal,
      response: 'long-running-daemon',
      requests: { server: [], daemon: [], serverTransport: [], daemonTransport: [] },
    },
    error: {
      errorClass: 'local',
      exitCode: daemonRunError.status,
      code: 'AddressInUse',
      status: null,
      requests: { server: [], daemon: [], serverTransport: [], daemonTransport: [] },
      sideEffectsUnchanged: true,
    },
  })

  await run('cli:session.ts:session-close', ['session', 'close', '--id', managed.session.id])
  await waitFor('managed Session ended before cleanup', async () => {
    const current = (await env.rpc('session/get', { sessionId: managed.session.id })).body
    if (current.desiredState !== 'ended' || current.lastStatus !== 'ended') {
      throw new Error(`desiredState=${current.desiredState} lastStatus=${current.lastStatus}`)
    }
    return current
  })
  await run('cli:session.ts:session-cleanup', ['session', 'cleanup', '--id', managed.session.id])
  const abandonSession = await waitFor('created Agent Session for abandon', async () => {
    const items = (await env.rpc('session/list', { taskId: taskA.id, agentId: createdAgent })).body.items
    const active = items.find((item) => item.desiredState === 'active')
    if (!active) throw new Error('active Session missing')
    return active
  })
  await run('cli:session.ts:session-abandon', ['session', 'abandon', '--id', abandonSession.id])

  return records
}


export async function runCliMatrix(env, options = {}) {
  if (!options.inventory?.cli) throw new Error('ST-7 CLI inventory is required')
  const unavailable = await new Promise((resolve, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address()
      if (!address || typeof address === 'string') return reject(new Error('unused port probe failed'))
      const url = `http://127.0.0.1:${address.port}`
      probe.close((error) => (error ? reject(error) : resolve(url)))
    })
  })
  const [server, daemon, serverTransport, daemonTransport] = await Promise.all([
    startForwardRecorder(env.serverUrl, 'server'),
    startForwardRecorder(env.daemonUrl, 'daemon'),
    startForwardRecorder(unavailable, 'server'),
    startForwardRecorder(unavailable, 'daemon'),
  ])
  try {
    return await runCliMatrixWithRecorders(env, options, {
      server,
      daemon,
      serverTransport,
      daemonTransport,
    })
  } finally {
    await Promise.allSettled([
      server.close(),
      daemon.close(),
      serverTransport.close(),
      daemonTransport.close(),
    ])
  }
}
