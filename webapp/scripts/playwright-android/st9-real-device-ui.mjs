import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmod, mkdir, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const APP_ASSET_TYPES = new Set([
  'document',
  'script',
  'stylesheet',
  'image',
  'font',
  'manifest',
  'media',
])

function requiredOption(values, name) {
  const value = values.get(name)
  if (!value) throw new Error(`${name} is required`)
  return value
}

export function parseLocalAcceptanceReady(marker) {
  const prefix = 'LOCAL_ACCEPTANCE_READY '
  if (!marker.startsWith(prefix)) throw new Error('Expected LOCAL_ACCEPTANCE_READY marker')
  const value = JSON.parse(marker.slice(prefix.length))
  if (typeof value.serverUrl !== 'string' || typeof value.webappUrl !== 'string') {
    throw new Error('LOCAL_ACCEPTANCE_READY marker is incomplete')
  }
  return { serverUrl: value.serverUrl, webappUrl: value.webappUrl }
}

export function parseDriverArguments(argv) {
  const values = new Map()
  for (let index = 0; index < argv.length; index += 2) {
    const name = argv[index]
    const value = argv[index + 1]
    if (
      !['--device', '--ready-marker', '--output-dir', '--app-package'].includes(name) ||
      !value ||
      values.has(name)
    ) {
      throw new Error(
        'Expected one value for --device, --ready-marker, --output-dir, and --app-package',
      )
    }
    values.set(name, value)
  }
  if (values.size !== 4 || argv.length !== 8) {
    throw new Error('Expected --device, --ready-marker, --output-dir, and --app-package')
  }
  const outputDir = requiredOption(values, '--output-dir')
  const ready = parseLocalAcceptanceReady(requiredOption(values, '--ready-marker'))
  return {
    device: requiredOption(values, '--device'),
    ...ready,
    outputDir: resolve(outputDir),
    appPackage: requiredOption(values, '--app-package'),
  }
}

function publicPath(value) {
  try {
    return new URL(value).pathname
  } catch {
    return '/invalid-url'
  }
}

export class DiagnosticSummary {
  #counts = { console: 0, page: 0, network: 0 }
  #networkPaths = new Map()

  recordConsole(message) {
    if (message.type() !== 'error') return
    // Chromium 在布局观察器同帧回调时固定输出的浏览器告警，不是应用错误
    if (/ResizeObserver loop/.test(message.text())) return
    this.#counts.console += 1
  }

  recordPageError() {
    this.#counts.page += 1
  }

  recordNetworkError(error) {
    this.#counts.network += 1
    const path = error instanceof Error ? error.message : 'Network evidence failed'
    this.#networkPaths.set(path, (this.#networkPaths.get(path) ?? 0) + 1)
  }

  assertClear(phase) {
    const { console, page, network } = this.#counts
    if (console + page + network === 0) return
    const networkPaths = [...this.#networkPaths]
      .map(([path, count]) => `${path}${count > 1 ? ` ×${count}` : ''}`)
      .join(', ')
    throw new Error(
      `WebView diagnostics before ${phase}: console-error=${console}, page-error=${page}, network-error=${network}${networkPaths ? ` [${networkPaths}]` : ''}`,
    )
  }
}

export async function closeAndroidDevice(device, timeoutMs = 5_000) {
  if (!device) return
  let timer
  try {
    await Promise.race([
      device.close(),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('Android Playwright close deadline exceeded')),
          timeoutMs,
        )
      }),
    ])
  } finally {
    clearTimeout(timer)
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
    if (
      url.origin === this.#appOrigin &&
      (APP_ASSET_TYPES.has(resourceType) ||
        (resourceType === 'other' && url.pathname === '/favicon.svg'))
    )
      return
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

  constructor(serverUrl, fetchImpl = fetch, token = process.env.ST9_HUMAN_TOKEN) {
    this.#serverUrl = new URL(serverUrl).origin
    this.#fetch = fetchImpl
    this.#token = token
  }

  #token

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
      headers: {
        'content-type': 'application/json',
        ...(this.#token ? { authorization: `Bearer ${this.#token}` } : {}),
      },
      body: JSON.stringify(params),
    })
  }

  uploadAttachment(taskId, filename, mediaType, bytes) {
    const form = new FormData()
    form.set('taskId', taskId)
    form.set('file', new Blob([bytes], { type: mediaType }), filename)
    return this.#response('attachment/upload', {
      method: 'POST',
      headers: this.#token ? { authorization: `Bearer ${this.#token}` } : {},
      body: form,
    })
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

  async shellText(args) {
    const result = await this.#exec(['shell', ...args])
    return String(result.stdout).trim()
  }

  async forward(port, pid) {
    await this.#exec(['forward', `tcp:${port}`, `localabstract:webview_devtools_remote_${pid}`])
  }

  async dismissNativeDialog() {
    await this.#exec(['shell', 'input', 'keyevent', '4'])
  }

  async captureScreenshot() {
    return (await this.#exec(['exec-out', 'screencap', '-p'])).stdout
  }

  async readDownload(filename) {
    const path = `/sdcard/Download/${filename}`
    await this.#exec(['shell', 'test', '-f', path])
    return (await this.#exec(['exec-out', 'cat', path])).stdout
  }

  async removeDownload(filename) {
    await this.#exec(['shell', 'rm', '-f', `/sdcard/Download/${filename}`])
  }

  async prepareAndLaunch(packageName) {
    await this.#exec(['shell', 'input', 'keyevent', '224'])
    await this.#exec(['shell', 'wm', 'dismiss-keyguard'])
    await this.#exec(['shell', 'pm', 'clear', packageName])
    await this.#exec([
      'shell',
      'monkey',
      '-p',
      packageName,
      '-c',
      'android.intent.category.LAUNCHER',
      '1',
    ])
  }
}

export async function createFixture(rpc, { providerBaseUrl, attachmentBytes }) {
  const computers = await rpc.call('computer/list', {})
  const matches = computers.items.filter(
    (item) =>
      ['Local runtime test computer', 'Local acceptance computer'].includes(item.name) &&
      !item.deletedAt,
  )
  if (matches.length !== 1) throw new Error('Expected exactly one local acceptance Computer')
  const computerId = matches[0].id
  const computerName = String(matches[0].name)
  const team = await rpc.call('team/create', { name: 'ST-9 真机验收团队' })
  const createdRepo = await rpc.call('repo/create', {
    teamId: team.id,
    name: 'st9-realdevice',
    repoType: 'local_path',
    computerId,
    localPath: '/tmp/st9-realdevice',
    description: 'ST-9 real-device UI fixture',
  })
  const repoId = createdRepo.id
  const task = await rpc.call('task/create', {
    repoId,
    title: 'ST-9 真机界面验收',
    description: '验证评论、Workflow、附件预览与下载。',
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  })
  const provider = await rpc.call('modelProvider/create', {
    name: 'ST-9 scripted provider',
    apiKey: 'st9-local-fixture',
    anthropicUrl: providerBaseUrl,
    models: [{ id: 'claude-sonnet-4-6' }],
  })
  const providerId = provider.id
  const agent = await rpc.call('agent/create', {
    name: 'ST-9 self-test Agent',
    computerId,
    description: 'ST-9 self-test Agent',
    providerId,
    runtimeType: 'claude',
    modelId: 'claude-sonnet-4-6',
    modelApi: 'anthropic.messages',
  })
  const agentId = agent.id
  // 新记忆机制的人类界面只做 list/get/delete，写入需要 Agent 会话主体经 memory/record + review，
  // 真机脚本不再构造记忆 fixture 与记忆页截图（见任务汇报）。
  const filename = 'st9-attachment.txt'
  const attachment = await rpc.uploadAttachment(task.id, filename, 'text/plain', attachmentBytes)
  await rpc.call('comment/create', {
    taskId: task.id,
    content: `真机附件预览与下载：[${filename}](${attachment.attachmentRef})`,
    attachmentRefs: [attachment.attachmentRef.slice('mention://attachment/'.length)],
  })
  return {
    computerId,
    computerName,
    repoId,
    teamId: team.id,
    taskId: task.id,
    providerId,
    providerName: 'ST-9 scripted provider',
    agentId,
    agentName: 'ST-9 self-test Agent',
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
  const command = prompt.match(/beecodeai comment create --task-id [^\s.]+ --content [^\s.]+/)?.[0]
  if (command) return { kind: 'tool', name: 'Bash', input: { command } }
  throw new Error('Unsupported scripted provider prompt')
}

function anthropicMessage(reply, model) {
  const content =
    reply.kind === 'text'
      ? [{ type: 'text', text: reply.text }]
      : [{ type: 'tool_use', id: 'tool-st9-1', name: reply.name, input: reply.input }]
  return {
    id: 'msg_st9_fixture',
    type: 'message',
    role: 'assistant',
    model: typeof model === 'string' ? model : 'st9-scripted-model',
    content,
    stop_reason: reply.kind === 'tool' ? 'tool_use' : 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  }
}

function sseEvent(event, data) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

function anthropicStream(reply, model) {
  const message = anthropicMessage(reply, model)
  const block = message.content[0]
  const startBlock =
    reply.kind === 'text'
      ? { type: 'text', text: '' }
      : { type: 'tool_use', id: block.id, name: block.name, input: {} }
  const delta =
    reply.kind === 'text'
      ? { type: 'text_delta', text: reply.text }
      : { type: 'input_json_delta', partial_json: JSON.stringify(reply.input) }
  return [
    sseEvent('message_start', {
      type: 'message_start',
      message: {
        ...message,
        content: [],
        stop_reason: null,
        usage: { input_tokens: 1, output_tokens: 0 },
      },
    }),
    sseEvent('content_block_start', {
      type: 'content_block_start',
      index: 0,
      content_block: startBlock,
    }),
    sseEvent('content_block_delta', { type: 'content_block_delta', index: 0, delta }),
    sseEvent('content_block_stop', { type: 'content_block_stop', index: 0 }),
    sseEvent('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: message.stop_reason, stop_sequence: null },
      usage: { output_tokens: 1 },
    }),
    sseEvent('message_stop', { type: 'message_stop' }),
  ].join('')
}

export class ScriptedAnthropicServer {
  #server = null
  baseUrl = null

  async start() {
    if (this.#server) throw new Error('Scripted provider already started')
    this.#server = createServer(async (request, response) => {
      try {
        const pathname = new URL(request.url, 'http://127.0.0.1').pathname
        if (request.method !== 'POST' || pathname !== '/v1/messages') {
          response.writeHead(404).end()
          return
        }
        const authorized =
          request.headers['x-api-key'] === 'st9-local-fixture' ||
          request.headers.authorization === 'Bearer st9-local-fixture'
        if (!authorized) {
          response.writeHead(401, { 'content-type': 'application/json' })
          response.end(
            JSON.stringify({
              type: 'error',
              error: { type: 'authentication_error', message: 'Unauthorized' },
            }),
          )
          return
        }
        const chunks = []
        for await (const chunk of request) chunks.push(chunk)
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        const reply = buildAnthropicReply(body)
        if (body.stream === true) {
          response.writeHead(200, {
            'content-type': 'text/event-stream',
            'cache-control': 'no-cache',
          })
          response.end(anthropicStream(reply, body.model))
        } else {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify(anthropicMessage(reply, body.model)))
        }
      } catch {
        response.writeHead(400, { 'content-type': 'application/json' })
        response.end(
          JSON.stringify({
            type: 'error',
            error: { type: 'invalid_request_error', message: 'Unsupported fixture request' },
          }),
        )
      }
    })
    await new Promise((resolve, reject) => {
      this.#server.once('error', reject)
      this.#server.listen(0, '127.0.0.1', resolve)
    })
    const address = this.#server.address()
    if (!address || typeof address === 'string') throw new Error('Scripted provider failed to bind')
    this.baseUrl = `http://127.0.0.1:${address.port}`
    return this.baseUrl
  }

  async close() {
    if (!this.#server) return
    const server = this.#server
    this.#server = null
    this.baseUrl = null
    await new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    )
  }
}

export function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

const SCREENSHOTS = [
  '01-setup-health.png',
  '02-computers-online.png',
  '03-computer-resource.png',
  '04-task-comments.png',
  '05-task-workflow.png',
  '07-attachment-preview.png',
  '08-attachment-download.png',
  '09-team-detail.png',
  '10-provider-self-test.png',
  '11-agent-self-test.png',
]
// 包名由待验收的构建决定（任务号 t<任务号> 或 acceptance），通过 --app-package 传入。
const ATTACHMENT_BYTES = Buffer.from('ST-9 attachment downloaded from the real Android device.\n')
const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms))

async function waitFor(predicate, label, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs
  do {
    const value = await predicate()
    if (value) return value
    await sleep(200)
  } while (Date.now() < deadline)
  throw new Error(`${label} deadline exceeded`)
}

export function buildVisibleNavigationMatrix(fixture) {
  return {
    computerDetail: {
      role: 'button',
      name: '打开电脑 Local runtime test computer',
      to: `/computers/${fixture.computerId}`,
    },
    computerList: { role: 'button', name: '返回', to: '/computers' },
    computerResources: {
      role: 'button',
      name: `资源监控 ${fixture.computerName}`,
      to: `/resources/${fixture.computerId}`,
    },
    homeFromComputers: { role: 'button', name: '返回', to: '/home?tab=profile' },
    taskDetail: {
      role: 'button',
      name: '打开任务 ST-9 真机界面验收',
      to: `/home/tasks/${fixture.taskId}`,
    },
    taskList: { role: 'button', name: '返回任务列表', to: '/home' },
    profileTab: { role: 'button', name: '我的', to: '/home?tab=profile', testId: 'mobile-tab-bar' },
    tasksTab: { role: 'button', name: '任务', to: '/home', testId: 'mobile-tab-bar' },
    agentList: { role: 'button', name: '智能体', to: '/agents' },
    agentDetail: {
      role: 'button',
      name: `打开智能体 ${fixture.agentName}`,
      to: `/agents/${fixture.agentId}`,
    },
    agentBack: { role: 'button', name: '返回', to: '/agents' },
    agentsBack: { role: 'button', name: '返回', to: '/home?tab=profile' },
    teamList: { role: 'button', name: '团队', to: '/teams' },
    teamBack: { role: 'button', name: '返回', to: '/teams' },
    teamsBack: { role: 'button', name: '返回', to: '/home?tab=profile' },
    modelList: { role: 'button', name: '模型', to: '/models' },
    providerEdit: {
      role: 'button',
      name: `打开模型 ${fixture.providerName}`,
      to: `/models/${fixture.providerId}/edit`,
    },
    providerBack: { role: 'button', name: '返回', to: '/models' },
    modelsBack: { role: 'button', name: '返回', to: '/home?tab=profile' },
  }
}

async function clickVisibleRoute(page, step) {
  const scope = step.testId ? page.getByTestId(step.testId) : page
  const control = scope.getByRole(step.role, { name: step.name, exact: true })
  await control.waitFor({ state: 'visible', timeout: 20_000 })
  await control.click()
  await page.waitForURL((url) => `${url.pathname}${url.search}` === step.to, { timeout: 20_000 })
}

export function observePageRequest(evidence, diagnostics, request) {
  if (!/^https?:/.test(request.url())) return
  try {
    evidence.observeHttp(request.method(), request.url(), request.resourceType())
  } catch (error) {
    diagnostics.recordNetworkError(error)
  }
}

async function installWebSocketObserver(page, evidence, diagnostics) {
  await page.exposeFunction('__st9WebSocketEvidence', (kind, value) => {
    try {
      if (kind === 'create') evidence.observeWebSocket(value)
      else if (kind === 'open') evidence.markWebSocketOpen()
      else if (kind === 'message') evidence.markWebSocketMessage()
    } catch (error) {
      diagnostics.recordNetworkError(error)
    }
  })
  await page.evaluate(() => {
    if (window.__st9WebSocketWrapped) return
    const NativeWebSocket = window.WebSocket
    window.WebSocket = class St9ObservedWebSocket extends NativeWebSocket {
      constructor(url, protocols) {
        super(url, protocols)
        void window.__st9WebSocketEvidence('create', String(url))
        this.addEventListener('open', () => window.__st9WebSocketEvidence('open', ''))
        this.addEventListener('message', () => window.__st9WebSocketEvidence('message', ''))
      }
    }
    window.__st9WebSocketWrapped = true
  })
}

async function attachWebView(serial, adb, appPackage) {
  const { _android: android, chromium } = await import('@playwright/test')
  const devices = await android.devices()
  const device = devices.find((candidate) => candidate.serial() === serial)
  if (!device) throw new Error('Acquired Android device is not visible to Playwright')
  try {
    const webview = await waitFor(
      async () => {
        const matches = (await device.webViews()).filter(
          (candidate) => candidate.pkg() === appPackage,
        )
        if (matches.length > 1) throw new Error('Multiple dev WebViews found on acquired device')
        return matches[0]
      },
      'Dev WebView discovery',
      20_000,
    )
    return { device, page: await webview.page() }
  } catch {
    // MIUI/部分 ROM 上 Playwright 的 webViews 只枚举到系统 WebView；改用 CDP 直连。
    const pid = await adb.shellText(['pidof', appPackage])
    if (!pid) throw new Error('Dev app is not running for CDP attach')
    const port = 9339
    await adb.forward(port, pid)
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
    const pages = browser.contexts().flatMap((context) => context.pages())
    const page = pages.find((item) => item.url().startsWith('http://localhost')) ?? pages[0]
    if (!page) throw new Error('No WebView page found over CDP')
    return { device, page, browser }
  }
}

async function main() {
  const {
    device: serial,
    serverUrl,
    outputDir,
    appPackage,
  } = parseDriverArguments(process.argv.slice(2))
  await mkdir(outputDir, { recursive: false, mode: 0o700 })
  await chmod(outputDir, 0o700)
  const adb = new AdbClient(serial)
  let androidDevice
  let cdpBrowser
  let provider
  const diagnostics = new DiagnosticSummary()
  try {
    await adb.prepareAndLaunch(appPackage)
    const attached = await attachWebView(serial, adb, appPackage)
    androidDevice = attached.device
    cdpBrowser = attached.browser
    const page = attached.page
    await page.addStyleTag({
      content: '*,*::before,*::after { transition: none !important; animation: none !important; }',
    })
    page.on('console', (message) => diagnostics.recordConsole(message))
    page.on('pageerror', () => diagnostics.recordPageError())
    const evidence = new NetworkEvidence(serverUrl, new URL(page.url()).origin)
    page.on('request', (request) => observePageRequest(evidence, diagnostics, request))
    await installWebSocketObserver(page, evidence, diagnostics)

    const captured = new Set()
    const capture = async (name) => {
      if (!SCREENSHOTS.includes(name)) throw new Error('Unknown screenshot name')
      diagnostics.assertClear(name)
      await writeFile(join(outputDir, name), await adb.captureScreenshot(), { mode: 0o600 })
      captured.add(name)
    }

    await page.locator('#server-url').waitFor({ state: 'visible' })
    await page.locator('#server-url').fill(serverUrl)
    await capture('01-setup-health.png')
    await page.getByRole('button', { name: '连接', exact: true }).click()
    const loginAccount = process.env.ST9_LOGIN_ACCOUNT
    const loginPassword = process.env.ST9_LOGIN_PASSWORD
    if (loginAccount && loginPassword) {
      const accountInput = page.getByPlaceholder('填写用户名或邮箱')
      await accountInput.waitFor({ state: 'visible', timeout: 20_000 })
      await accountInput.fill(loginAccount)
      await page.getByPlaceholder('密码').fill(loginPassword)
      await page.getByRole('button', { name: '登录艺爪编程', exact: true }).click()
      await page.waitForTimeout(1_000)
      await adb.dismissNativeDialog()
      await page
        .getByText('已连接', { exact: true })
        .first()
        .waitFor({ state: 'visible', timeout: 20_000 })
      await page
        .getByTestId('mobile-tab-bar')
        .getByRole('button', { name: '我的', exact: true })
        .click()
      await page.getByRole('button', { name: '电脑', exact: true }).click()
    } else {
      await page
        .getByText('Local runtime test computer')
        .waitFor({ state: 'visible', timeout: 20_000 })
    }
    // 电脑在线即可；磁盘/内存高水位会显示「资源紧张」，不影响后续页面验收
    await page
      .getByText(/运行正常|资源紧张/)
      .first()
      .waitFor({ state: 'visible', timeout: 20_000 })
    await waitFor(() => evidence.summary().wsOpened > 0, 'WebSocket open')

    provider = new ScriptedAnthropicServer()
    await provider.start()
    const fixture = await createFixture(new RpcClient(serverUrl), {
      providerBaseUrl: provider.baseUrl,
      attachmentBytes: ATTACHMENT_BYTES,
    })
    // RPC 在 App 加载后创建了新的 Provider/团队/任务；重载一次让全局 store 重新拉取，
    // 否则模型页读到的是登录时的旧缓存（真机验收必须看到刚创建的 fixture）。
    await page.reload({ waitUntil: 'load' })
    // 重载会恢复到上次路由（登录后停在电脑页）；等电脑列表就绪即可继续原流程
    await page
      .getByText(/台电脑|运行正常/)
      .first()
      .waitFor({ state: 'visible', timeout: 20_000 })
    const routes = buildVisibleNavigationMatrix(fixture)
    await waitFor(() => evidence.summary().wsMessages > 0, 'WebSocket application frame')
    await capture('02-computers-online.png')

    await clickVisibleRoute(page, routes.computerDetail)
    await page
      .getByText(/在线|运行正常/)
      .first()
      .waitFor({ state: 'visible', timeout: 20_000 })
    // 运行观察信息在独立的资源监控页，不再嵌在电脑详情里
    await clickVisibleRoute(page, routes.computerList)
    await clickVisibleRoute(page, routes.computerResources)
    await page.getByRole('button', { name: '刷新实时资源' }).waitFor({ state: 'visible' })
    await page.getByText('内存').first().waitFor({ state: 'visible' })
    await capture('03-computer-resource.png')

    // 资源页返回可能落电脑详情或电脑列表；两种都收敛到电脑列表再回首页
    await page.getByRole('button', { name: '返回', exact: true }).first().click()
    await page.waitForURL((url) => /^\/computers(\/\d+)?$/.test(url.pathname))
    if (new URL(page.url()).pathname !== '/computers') {
      await page.getByRole('button', { name: '返回', exact: true }).first().click()
      await page.waitForURL((url) => url.pathname === '/computers')
    }
    await clickVisibleRoute(page, routes.homeFromComputers)
    await clickVisibleRoute(page, routes.tasksTab)
    await clickVisibleRoute(page, routes.taskDetail)
    await page.getByRole('heading', { name: 'ST-9 真机界面验收', exact: true }).waitFor({
      state: 'visible',
      timeout: 20_000,
    })
    const attachmentLink = page.getByRole('link', { name: 'st9-attachment.txt' })
    await attachmentLink.waitFor({ state: 'visible', timeout: 20_000 })
    await capture('04-task-comments.png')
    await page.getByRole('button', { name: '流程', exact: true }).click()
    await page.getByText('任务流程', { exact: true }).waitFor({ state: 'visible' })
    await capture('05-task-workflow.png')
    await page.keyboard.press('Escape')
    await page.getByText('任务流程', { exact: true }).waitFor({ state: 'hidden' })

    await clickVisibleRoute(page, routes.taskList)
    await clickVisibleRoute(page, routes.profileTab)
    await clickVisibleRoute(page, routes.agentList)
    await clickVisibleRoute(page, routes.agentDetail)
    await clickVisibleRoute(page, routes.agentBack)
    await clickVisibleRoute(page, routes.agentsBack)
    await clickVisibleRoute(page, routes.tasksTab)
    await clickVisibleRoute(page, routes.taskDetail)
    await attachmentLink.waitFor({ state: 'visible', timeout: 20_000 })
    await attachmentLink.click()
    await page.getByText('ST-9 attachment downloaded from the real Android device.').waitFor({
      state: 'visible',
      timeout: 20_000,
    })
    await capture('07-attachment-preview.png')
    await adb.removeDownload('st9-attachment.txt')
    await page.getByRole('button', { name: '更多操作', exact: true }).click()
    await page.getByRole('button', { name: '下载文件', exact: true }).click()
    const downloaded = await waitFor(
      async () => {
        try {
          return await adb.readDownload('st9-attachment.txt')
        } catch {
          return null
        }
      },
      'Android attachment download',
      30_000,
    )
    if (sha256Hex(downloaded) !== fixture.attachmentHash || !downloaded.equals(ATTACHMENT_BYTES)) {
      throw new Error('Android attachment bytes do not match upload')
    }
    await capture('08-attachment-download.png')
    await page.getByRole('button', { name: '关闭预览', exact: true }).click()
    await attachmentLink.waitFor({ state: 'visible' })

    await clickVisibleRoute(page, routes.taskList)
    await clickVisibleRoute(page, routes.profileTab)
    await clickVisibleRoute(page, routes.teamList)
    await page
      .getByRole('button', { name: /^ST-9 真机验收团队/ })
      .first()
      .click()
    await page.waitForURL((url) => /^\/teams\/\d+$/.test(url.pathname))
    await page.getByRole('heading', { name: 'ST-9 真机验收团队' }).first().waitFor({
      state: 'visible',
      timeout: 20_000,
    })
    await page
      .getByRole('button', { name: 'st9-realdevice local_path' })
      .waitFor({ state: 'visible' })
    await capture('09-team-detail.png')

    await clickVisibleRoute(page, routes.teamBack)
    await clickVisibleRoute(page, routes.teamsBack)
    await clickVisibleRoute(page, routes.modelList)
    await clickVisibleRoute(page, routes.providerEdit)
    await page.getByRole('button', { name: '自检', exact: true }).click()
    await page.getByText('Anthropic Messages', { exact: true }).waitFor({
      state: 'visible',
      timeout: 35_000,
    })
    await page.getByText('模型回复', { exact: true }).waitFor({ state: 'visible', timeout: 10_000 })
    await capture('10-provider-self-test.png')
    // 自检底部弹层会盖住标题栏；先关闭再返回
    await adb.dismissNativeDialog()
    await page.waitForTimeout(800)

    await clickVisibleRoute(page, routes.providerBack)
    await clickVisibleRoute(page, routes.modelsBack)
    await clickVisibleRoute(page, routes.agentList)
    await clickVisibleRoute(page, routes.agentDetail)
    await page.getByRole('button', { name: '自检', exact: true }).click()
    await page
      .getByText('自检通过', { exact: true })
      .waitFor({ state: 'visible', timeout: 125_000 })
    await page.getByText('中继已释放', { exact: true }).waitFor({ state: 'visible' })
    await capture('11-agent-self-test.png')

    evidence.assertComplete()
    if (captured.size !== SCREENSHOTS.length) throw new Error('Screenshot matrix is incomplete')
    console.log(
      JSON.stringify({
        ok: true,
        screenshots: SCREENSHOTS.length,
        network: evidence.summary(),
        attachmentSha256: fixture.attachmentHash,
      }),
    )
  } finally {
    await provider?.close()
    await cdpBrowser?.close()
    await closeAndroidDevice(androidDevice)
  }
}

/**
 * `--print-fixture`：在真实 Server 上跑一遍驱动的 fixture 构造，输出一行
 * `ST9_RPC_FIXTURE <json>`，供 Server 侧合同测试以子进程调用（跨模块只走 CLI，不 import）。
 */
async function printSt9RpcFixture() {
  const serverUrl = process.env.ST9_SERVER_URL
  const token = process.env.ST9_HUMAN_TOKEN
  if (!serverUrl || !token) throw new Error('ST9_SERVER_URL and ST9_HUMAN_TOKEN are required')
  const providerBaseUrl = process.env.ST9_PROVIDER_BASE_URL ?? 'http://127.0.0.1:1'
  const rpc = new RpcClient(serverUrl, (input, init) =>
    fetch(input, {
      ...init,
      headers: { ...(init?.headers ?? {}), authorization: `Bearer ${token}` },
    }),
  )
  await rpc.call('computer/create', { name: 'Local acceptance computer' })
  const fixture = await createFixture(rpc, { providerBaseUrl, attachmentBytes: ATTACHMENT_BYTES })
  process.stdout.write(`ST9_RPC_FIXTURE ${JSON.stringify(fixture)}\n`)
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
if (isMain) {
  const task = process.argv.includes('--print-fixture') ? printSt9RpcFixture() : main()
  task.then(
    () => process.exit(0),
    (error) => {
      console.error(error instanceof Error ? error.message : 'ST-9 driver failed')
      process.exit(1)
    },
  )
}
