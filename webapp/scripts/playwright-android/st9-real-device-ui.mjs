import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { isIP } from 'node:net'
import { isAbsolute, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const APP_ASSET_TYPES = new Set(['document', 'script', 'stylesheet', 'image', 'font', 'manifest', 'media'])

function requiredOption(values, name) {
  const value = values.get(name)
  if (!value) throw new Error(`${name} is required`)
  return value
}

function validateServerUrl(value) {
  let url
  try {
    url = new URL(value)
  } catch {
    throw new Error('Server URL must be an absolute HTTP URL')
  }
  if (
    url.protocol !== 'http:' ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash ||
    url.port !== '9630'
  ) {
    throw new Error('Server URL must be one canonical http://LAN-host:9630 origin')
  }
  const host = url.hostname.toLowerCase()
  if (
    host === 'localhost' ||
    host === '0.0.0.0' ||
    host === '::' ||
    host === '::1' ||
    (isIP(host) === 4 && host.startsWith('127.'))
  ) {
    throw new Error('Server URL must use a concrete non-loopback LAN host')
  }
  return url.origin
}

export function parseDriverArguments(argv) {
  const values = new Map()
  for (let index = 0; index < argv.length; index += 2) {
    const name = argv[index]
    const value = argv[index + 1]
    if (!['--device', '--server-url', '--output-dir'].includes(name) || !value || values.has(name)) {
      throw new Error('Expected one value for --device, --server-url, and --output-dir')
    }
    values.set(name, value)
  }
  if (values.size !== 3 || argv.length !== 6) {
    throw new Error('Expected only --device, --server-url, and --output-dir')
  }
  const outputDir = requiredOption(values, '--output-dir')
  if (!isAbsolute(outputDir)) throw new Error('Output directory must be absolute')
  return {
    device: requiredOption(values, '--device'),
    serverUrl: validateServerUrl(requiredOption(values, '--server-url')),
    outputDir: resolve(outputDir),
  }
}

function publicPath(value) {
  try {
    return new URL(value).pathname
  } catch {
    return '/invalid-url'
  }
}

export class NetworkEvidence {
  #serverOrigin
  #appOrigin
  #httpRequests = 0
  #wsOpened = 0
  #wsMessages = 0

  constructor(serverUrl, appOrigin) {
    this.#serverOrigin = new URL(serverUrl).origin
    this.#appOrigin = new URL(appOrigin).origin
  }

  observeHttp(method, value, resourceType) {
    const url = new URL(value)
    if (url.origin === this.#serverOrigin) {
      this.#httpRequests++
      return
    }
    if (url.origin === this.#appOrigin && APP_ASSET_TYPES.has(resourceType)) return
    throw new Error(`Unexpected business request: ${method} ${publicPath(value)}`)
  }

  observeWebSocket(value) {
    const url = new URL(value)
    const protocol = url.protocol === 'ws:' ? 'http:' : url.protocol === 'wss:' ? 'https:' : ''
    if (!protocol || `${protocol}//${url.host}` !== this.#serverOrigin) {
      throw new Error(`Unexpected WebSocket: ${publicPath(value)}`)
    }
  }

  markWebSocketOpen() {
    this.#wsOpened++
  }

  markWebSocketMessage() {
    this.#wsMessages++
  }

  summary() {
    return {
      httpRequests: this.#httpRequests,
      wsOpened: this.#wsOpened,
      wsMessages: this.#wsMessages,
    }
  }

  assertComplete() {
    if (this.#httpRequests < 1 || this.#wsOpened < 1 || this.#wsMessages < 1) {
      throw new Error('HTTP/RPC/WS evidence is incomplete')
    }
  }
}


function defaultCommandRunner(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      shell: false,
      windowsHide: true,
      ...options,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const stdout = []
    const stderr = []
    child.stdout.on('data', (chunk) => stdout.push(chunk))
    child.stderr.on('data', (chunk) => stderr.push(chunk))
    child.once('error', reject)
    child.once('close', (code, signal) => {
      if (code === 0) resolve({ stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) })
      else reject(new Error(`${command} failed (${code === null ? signal : code})`))
    })
  })
}

export class RpcClient {
  #serverUrl
  #fetch

  constructor(serverUrl, fetchImpl = fetch) {
    this.#serverUrl = new URL(serverUrl).origin
    this.#fetch = fetchImpl
  }

  async #response(method, init) {
    const response = await this.#fetch(`${this.#serverUrl}/api/${method}`, init)
    let body
    try {
      body = await response.json()
    } catch {
      throw new Error(`${method} returned invalid JSON (${response.status})`)
    }
    if (!response.ok) {
      const code = typeof body?.code === 'string' ? ` ${body.code}` : ''
      throw new Error(`${method} failed (${response.status}${code})`)
    }
    return body
  }

  call(method, params = {}) {
    return this.#response(method, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(params),
    })
  }

  uploadAttachment(taskId, filename, mediaType, bytes) {
    const form = new FormData()
    form.set('taskId', taskId)
    form.set('file', new Blob([bytes], { type: mediaType }), filename)
    return this.#response('attachment/upload', { method: 'POST', body: form })
  }
}

export class AdbClient {
  #serial
  #run

  constructor(serial, runner = defaultCommandRunner) {
    this.#serial = serial
    this.#run = runner
  }

  async #exec(args) {
    return this.#run('adb', ['-s', this.#serial, ...args], { shell: false })
  }

  async captureScreenshot() {
    return (await this.#exec(['exec-out', 'screencap', '-p'])).stdout
  }

  async readDownload(filename) {
    if (!/^[a-zA-Z0-9._-]+$/.test(filename)) throw new Error('Invalid download filename')
    return (await this.#exec(['exec-out', 'cat', `/sdcard/Download/${filename}`])).stdout
  }

  async removeDownload(filename) {
    if (!/^[a-zA-Z0-9._-]+$/.test(filename)) throw new Error('Invalid download filename')
    await this.#exec(['shell', 'rm', '-f', `/sdcard/Download/${filename}`])
  }
}

export async function createFixture(rpc, { providerBaseUrl, attachmentBytes }) {
  const computers = await rpc.call('computer/list', {})
  const matches = computers.items.filter(
    (item) => item.displayName === 'Local acceptance computer' && !item.deletedAt,
  )
  if (matches.length !== 1) throw new Error('Expected exactly one local acceptance Computer')
  const computerId = matches[0].id
  const repoId = 'st9-realdevice'
  const providerId = 'st9-provider'
  const agentId = 'st9-agent'
  await rpc.call('repo/create', {
    id: repoId,
    repoType: 'local_path',
    computerId,
    localPath: '/tmp/st9-realdevice',
    description: 'ST-9 real-device UI fixture',
  })
  const collection = await rpc.call('collection/create', { name: 'ST-9 真机验收', repoIds: [repoId] })
  const task = await rpc.call('task/create', {
    repoId,
    title: 'ST-9 真机界面验收',
    description: '验证评论、Workflow、附件预览与下载。',
  })
  await rpc.call('modelProvider/create', {
    id: providerId,
    env: {
      ANTHROPIC_BASE_URL: providerBaseUrl,
      ANTHROPIC_AUTH_TOKEN: 'st9-local-fixture',
      ANTHROPIC_MODEL: 'st9-scripted-model',
    },
  })
  await rpc.call('agent/create', {
    id: agentId,
    computerId,
    description: 'ST-9 self-test Agent',
    providerId,
    runtimeType: 'claude',
  })
  const active = await rpc.call('memory/add', {
    agentId,
    authorType: 'human',
    contents: ['ST-9 active memory', 'O'.repeat(8_200)],
    includeForgotten: true,
  })
  const forgotten = await rpc.call('memory/add', {
    agentId,
    authorType: 'human',
    contents: ['ST-9 forgotten memory'],
    includeForgotten: true,
  })
  const forgottenId = forgotten.affectedMemoryIds[0]
  await rpc.call('memory/forget', {
    agentId,
    authorType: 'human',
    ids: [forgottenId],
    includeForgotten: true,
  })
  const filename = 'st9-attachment.txt'
  const attachment = await rpc.uploadAttachment(
    task.id,
    filename,
    'text/plain; charset=utf-8',
    attachmentBytes,
  )
  await rpc.call('comment/create', {
    taskId: task.id,
    content: `真机附件预览与下载：[${filename}](${attachment.attachmentRef})`,
    attachmentRefs: [attachment.attachmentRef],
  })
  return {
    computerId,
    repoId,
    collectionId: collection.id,
    taskId: task.id,
    providerId,
    agentId,
    attachmentRef: attachment.attachmentRef,
    attachmentHash: sha256Hex(attachmentBytes),
  }
}

function flattenText(value) {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(flattenText).join('\n')
  if (!value || typeof value !== 'object') return ''
  if (value.type === 'text' && typeof value.text === 'string') return value.text
  return Object.values(value).map(flattenText).join('\n')
}

export function buildAnthropicReply(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : []
  const hasToolResult = messages.some(
    (message) =>
      Array.isArray(message?.content) &&
      message.content.some((block) => block?.type === 'tool_result'),
  )
  if (hasToolResult) return { kind: 'text', text: '完成' }
  const prompt = messages.map((message) => flattenText(message?.content)).join('\n')
  if (prompt.includes('请只回复：收到')) return { kind: 'text', text: '收到' }
  const command = prompt.match(
    /beecodeai comment create --task-id [^\s.]+ --content [^\s.]+/,
  )?.[0]
  if (command) return { kind: 'tool', name: 'Bash', input: { command } }
  throw new Error('Unsupported scripted provider prompt')
}

export function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

async function main() {
  parseDriverArguments(process.argv.slice(2))
  throw new Error('ST-9 real-device driver implementation is incomplete')
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
if (isMain) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : 'ST-9 driver failed')
    process.exitCode = 1
  })
}
