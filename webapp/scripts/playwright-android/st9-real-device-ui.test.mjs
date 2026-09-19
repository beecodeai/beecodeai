import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import {
  AdbClient,
  buildAnthropicReply,
  buildVisibleNavigationMatrix,
  closeAndroidDevice,
  createFixture,
  DiagnosticSummary,
  NetworkEvidence,
  observePageRequest,
  parseDriverArguments,
  parseLocalAcceptanceReady,
  RpcClient,
  ScriptedAnthropicServer,
  sha256Hex,
} from './st9-real-device-ui.mjs'

test('DiagnosticSummary reports console and page failures separately without message payloads', () => {
  const diagnostics = new DiagnosticSummary()
  diagnostics.recordConsole({ type: () => 'error', text: () => 'token=must-not-appear' })
  diagnostics.recordConsole({ type: () => 'warning', text: () => 'ignored warning' })
  diagnostics.recordPageError(new Error('must-not-appear'))
  diagnostics.recordNetworkError(new Error('Unexpected business request: GET /avatar.svg'))
  diagnostics.recordNetworkError(new Error('Unexpected business request: GET /avatar.svg'))
  assert.throws(
    () => diagnostics.assertClear('02-computers-online.png'),
    (error) => {
      assert.equal(
        error.message,
        'WebView diagnostics before 02-computers-online.png: console-error=1, page-error=1, network-error=2 [Unexpected business request: GET /avatar.svg ×2]',
      )
      assert.doesNotMatch(error.message, /must-not-appear|token/)
      return true
    },
  )
})

test('observePageRequest forwards sanitized HTTP method and path to diagnostics', () => {
  const diagnostics = new DiagnosticSummary()
  const evidence = new NetworkEvidence('http://192.0.2.10:9630', 'http://localhost')
  observePageRequest(evidence, diagnostics, {
    url: () =>
      new URL('/api/daemon/resource?token=must-not-appear', 'http://127.0.0.1:9690').toString(),
    method: () => 'POST',
    resourceType: () => 'fetch',
  })
  assert.throws(
    () => diagnostics.assertClear('02-computers-online.png'),
    (error) => {
      assert.match(error.message, /Unexpected business request: POST \/api\/daemon\/resource/)
      assert.doesNotMatch(error.message, /127\.0\.0\.1|token|must-not-appear/)
      return true
    },
  )
})

test('closeAndroidDevice completes or fails on a bounded deadline', async () => {
  let closed = false
  await closeAndroidDevice(
    {
      close: async () => {
        closed = true
      },
    },
    50,
  )
  assert.equal(closed, true)
  await assert.rejects(
    closeAndroidDevice(
      {
        close: () =>
          new Promise(() => {
            // Deliberately never settles to exercise the timeout.
          }),
      },
      10,
    ),
    /Android Playwright close deadline exceeded/,
  )
})

test('parseLocalAcceptanceReady and driver arguments consume the runner marker', () => {
  const marker =
    'LOCAL_ACCEPTANCE_READY {"serverUrl":"http://192.0.2.10:24567","daemonUrl":"http://127.0.0.1:24568","webappUrl":"http://192.0.2.10:24569","serverPort":24567,"daemonPort":24568,"webappPort":24569,"dataRoot":"/tmp/st9"}'
  assert.deepEqual(parseLocalAcceptanceReady(marker), {
    serverUrl: 'http://192.0.2.10:24567',
    webappUrl: 'http://192.0.2.10:24569',
  })
  assert.deepEqual(
    parseDriverArguments([
      '--device',
      'serial-1',
      '--ready-marker',
      marker,
      '--output-dir',
      '/tmp/st9-output',
    ]),
    {
      device: 'serial-1',
      serverUrl: 'http://192.0.2.10:24567',
      webappUrl: 'http://192.0.2.10:24569',
      outputDir: '/tmp/st9-output',
    },
  )
  for (const argv of [
    [],
    ['--device', 'serial-1'],
    ['--device', 'serial-1', '--server-url', 'http://lan:9630', '--output-dir', '/tmp/x'],
  ])
    assert.throws(() => parseDriverArguments(argv))
})

test('visible navigation matrix covers every parent route through semantic controls', () => {
  const routes = buildVisibleNavigationMatrix({
    computerId: 'computer-1',
    taskId: 'task-1',
    agentId: 'agent-1',
    collectionId: 41,
    providerId: 'provider-1',
  })
  assert.deepEqual(
    Object.fromEntries(Object.entries(routes).map(([key, step]) => [key, step.to])),
    {
      computerDetail: '/computers/computer-1',
      computerList: '/computers',
      homeFromComputers: '/home',
      taskDetail: '/home/tasks/task-1',
      taskList: '/home',
      profileTab: '/home?tab=profile',
      tasksTab: '/home',
      agentList: '/agents',
      agentDetail: '/agents/agent-1',
      agentMemory: '/agents/agent-1/memories',
      memoryBack: '/agents/agent-1',
      agentBack: '/agents',
      agentsBack: '/home?tab=profile',
      collectionList: '/collections',
      collectionDetail: '/collections/41',
      collectionBack: '/collections',
      collectionsBack: '/home?tab=profile',
      modelList: '/models',
      providerEdit: '/models/provider-1/edit',
      providerBack: '/models',
      modelsBack: '/home?tab=profile',
    },
  )
  assert.ok(Object.values(routes).every((step) => step.role === 'button' && step.name.length > 0))
})

test('real-device journey captures Setup input before connection and proves health after the same click', async () => {
  const source = await readFile(new URL('./st9-real-device-ui.mjs', import.meta.url), 'utf8')
  for (const forbidden of [
    'history.pushState',
    'PopStateEvent',
    'navigateInApp',
    'page.goto(',
    '.goBack(',
  ]) {
    assert.doesNotMatch(source, new RegExp(forbidden.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  }
  const fill = source.indexOf("locator('#server-url').fill(serverUrl)")
  const setupScreenshot = source.indexOf("capture('01-setup-health.png')", fill)
  const connect = source.indexOf("getByRole('button', { name: '连接', exact: true }).click()", fill)
  const businessVisible = source.indexOf("getByText('Local acceptance computer').waitFor", connect)
  const online = source.indexOf("getByText('在线', { exact: true }).waitFor", connect)
  const webSocketOpen = source.indexOf('evidence.summary().wsOpened > 0', connect)
  assert.ok(
    fill > 0 &&
      setupScreenshot > fill &&
      connect > setupScreenshot &&
      businessVisible > connect &&
      online > businessVisible &&
      webSocketOpen > online,
  )
})

test('NetworkEvidence allows app assets and exact Server traffic without retaining hosts or payloads', () => {
  const evidence = new NetworkEvidence('http://192.0.2.10:9630', 'http://localhost')
  evidence.observeHttp('GET', 'http://localhost/index.js', 'script')
  evidence.observeHttp('GET', 'http://localhost/favicon.svg', 'other')
  evidence.observeHttp('POST', 'http://192.0.2.10:9630/api/server/health?ignored=1', 'fetch')
  evidence.observeWebSocket('ws://192.0.2.10:9630/api/ws/stream')
  evidence.markWebSocketOpen()
  evidence.markWebSocketMessage()
  assert.deepEqual(evidence.summary(), { httpRequests: 1, wsOpened: 1, wsMessages: 1 })

  assert.throws(
    () =>
      evidence.observeHttp('POST', 'http://other-host:9630/api/task/list?token=secret', 'fetch'),
    (error) => {
      assert.match(error.message, /POST \/api\/task\/list/)
      assert.doesNotMatch(error.message, /other-host|token|secret/)
      return true
    },
  )
  assert.throws(
    () => evidence.observeWebSocket('ws://other-host:9630/api/ws/stream?token=secret'),
    (error) => {
      assert.match(error.message, /\/api\/ws\/stream/)
      assert.doesNotMatch(error.message, /other-host|token|secret/)
      return true
    },
  )
})

test('buildAnthropicReply supports provider text and Agent Bash tool lifecycle', () => {
  assert.deepEqual(
    buildAnthropicReply({ messages: [{ role: 'user', content: '请只回复：收到' }] }),
    { kind: 'text', text: '收到' },
  )
  const command = 'beecodeai comment create --task-id selftest-task-1 --content nonce-1'
  assert.deepEqual(
    buildAnthropicReply({
      messages: [{ role: 'user', content: `Self-test: execute ${command}.` }],
    }),
    { kind: 'tool', name: 'Bash', input: { command } },
  )
  assert.deepEqual(
    buildAnthropicReply({
      messages: [
        { role: 'user', content: `Self-test: execute ${command}.` },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'tool-1', name: 'Bash' }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'ok' }] },
      ],
    }),
    { kind: 'text', text: '完成' },
  )
  assert.throws(
    () => buildAnthropicReply({ messages: [{ role: 'user', content: 'unrelated prompt' }] }),
    /Unsupported scripted provider prompt/,
  )
})

test('sha256Hex compares exact downloaded bytes', () => {
  assert.equal(
    sha256Hex(Buffer.from('st9 attachment\n')),
    '22bc67fe8fb4ab98f3b614d14769485552dae2426f614afca9af803e5f0b36e9',
  )
})

test('RpcClient posts JSON and multipart without leaking origins or response payloads', async () => {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, init })
    if (url.endsWith('/api/fail')) {
      return new Response(JSON.stringify({ code: 'BadThing', secret: 'do-not-print' }), {
        status: 400,
      })
    }
    return Response.json({ ok: true })
  }
  const client = new RpcClient('http://192.0.2.10:9630', fetchImpl)
  assert.deepEqual(await client.call('computer/list', {}), { ok: true })
  assert.equal(calls[0].url, 'http://192.0.2.10:9630/api/computer/list')
  assert.equal(calls[0].init.body, '{}')
  await assert.rejects(client.call('fail', { token: 'secret' }), (error) => {
    assert.equal(error.message, 'fail failed (400 BadThing)')
    assert.doesNotMatch(error.message, /192\.168|secret|do-not-print/)
    return true
  })
})

test('createFixture builds isolated business data and preserves attachment bytes', async () => {
  const calls = []
  const rpc = {
    async call(method, params) {
      calls.push({ method, params })
      const replies = {
        'computer/list': {
          items: [{ id: 'computer-1', name: 'Local acceptance computer' }],
        },
        'repo/create': { id: 'st9-realdevice' },
        'collection/create': { id: 41 },
        'task/create': { id: 'task-1' },
        'modelProvider/create': { id: 'st9-provider' },
        'agent/create': { id: 'st9-agent', memoryPoolId: 7 },
        'memory/add': { affectedMemoryIds: [1, 2, 3] },
        'memory/forget': { affectedMemoryIds: [3] },
        'memory/list': {
          effectiveContexts: { agent: { capacityTokens: 16_000, usedTokens: 15_800 } },
          items: [
            { id: 1, status: 'active' },
            { id: 2, status: 'overflow' },
            { id: 3, status: 'forgotten' },
          ],
        },
        'comment/create': { eventId: 9 },
      }
      return replies[method]
    },
    async uploadAttachment(taskId, filename, mediaType, bytes) {
      calls.push({ method: 'attachment/upload', params: { taskId, filename, mediaType, bytes } })
      return { attachmentRef: 'mention://attachment/20260814/file.txt' }
    },
  }
  const bytes = Buffer.from('st9 attachment\n')
  const result = await createFixture(rpc, {
    providerBaseUrl: 'http://127.0.0.1:4567',
    attachmentBytes: bytes,
  })
  assert.deepEqual(result, {
    computerId: 'computer-1',
    repoId: 'st9-realdevice',
    collectionId: 41,
    taskId: 'task-1',
    providerId: 'st9-provider',
    agentId: 'st9-agent',
    attachmentRef: 'mention://attachment/20260814/file.txt',
    attachmentHash: sha256Hex(bytes),
  })
  const provider = calls.find((call) => call.method === 'modelProvider/create')
  assert.deepEqual(provider.params, {
    name: 'ST-9 scripted provider',
    apiKey: 'st9-local-fixture',
    anthropicUrl: 'http://127.0.0.1:4567',
    models: [{ id: 'claude-sonnet-4-6' }],
  })
  const agent = calls.find((call) => call.method === 'agent/create')
  assert.deepEqual(agent.params, {
    name: 'ST-9 self-test Agent',
    computerId: 'computer-1',
    description: 'ST-9 self-test Agent',
    providerId: 'st9-provider',
    runtimeType: 'claude',
    modelId: 'claude-sonnet-4-6',
    modelApi: 'anthropic.messages',
  })
  const upload = calls.find((call) => call.method === 'attachment/upload')
  assert.equal(upload.params.mediaType, 'text/plain')
  const comment = calls.find((call) => call.method === 'comment/create')
  assert.match(comment.params.content, /mention:\/\/attachment\/20260814\/file\.txt/)
  assert.deepEqual(comment.params.attachmentRefs, ['20260814/file.txt'])
  const memoryAdds = calls.filter((call) => call.method === 'memory/add')
  assert.equal(memoryAdds.length, 3)
  assert.deepEqual(
    memoryAdds.map((call) => call.params.contents[0].length),
    [63_200, 64_800, 'ST-9 forgotten memory'.length],
  )
  assert.deepEqual(
    memoryAdds.map((call) => call.params.name),
    ['ST-9 活跃记忆进入上下文', 'ST-9 超量记忆进入 overflow', 'ST-9 已忘记记忆可恢复'],
  )
  assert.ok(
    memoryAdds.every(
      (call) =>
        call.params.memoryPoolId === 7 &&
        !('agentId' in call.params) &&
        call.params.scope === 'agent' &&
        !('includeForgotten' in call.params),
    ),
  )
  assert.ok(
    calls.some(
      (call) =>
        call.method === 'memory/list' &&
        call.params.memoryPoolId === 7 &&
        call.params.includeForgotten === true &&
        call.params.scopes?.[0] === 'agent',
    ),
  )
})

test('AdbClient passes arguments without a shell and captures exact bytes', async () => {
  const invocations = []
  const runner = async (command, args, options) => {
    invocations.push({ command, args, options })
    return { stdout: Buffer.from('pixels'), stderr: Buffer.alloc(0) }
  }
  const adb = new AdbClient('serial;not-a-shell', runner)
  assert.equal((await adb.captureScreenshot()).toString(), 'pixels')
  assert.equal((await adb.readDownload('st9-attachment.txt')).toString(), 'pixels')
  assert.deepEqual(
    invocations.map((item) => item.args),
    [
      ['-s', 'serial;not-a-shell', 'exec-out', 'screencap', '-p'],
      ['-s', 'serial;not-a-shell', 'shell', 'test', '-f', '/sdcard/Download/st9-attachment.txt'],
      ['-s', 'serial;not-a-shell', 'exec-out', 'cat', '/sdcard/Download/st9-attachment.txt'],
    ],
  )
  assert.ok(invocations.every((item) => item.command === 'adb' && item.options.shell === false))
})

test('ScriptedAnthropicServer serves non-stream and streaming tool lifecycles', async () => {
  const server = new ScriptedAnthropicServer()
  await server.start()
  try {
    const textResponse = await fetch(`${server.baseUrl}/v1/messages?beta=true`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'st9-local-fixture' },
      body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: '请只回复：收到' }] }),
    })
    const text = await textResponse.json()
    assert.equal(text.content[0].text, '收到')
    const unauthorized = await fetch(`${server.baseUrl}/v1/messages`, { method: 'POST' })
    assert.equal(unauthorized.status, 401)
    assert.equal(text.stop_reason, 'end_turn')

    const command = 'beecodeai comment create --task-id selftest-task-1 --content nonce-1'
    const streamResponse = await fetch(`${server.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer st9-local-fixture' },
      body: JSON.stringify({
        stream: true,
        model: 'm',
        messages: [{ role: 'user', content: `execute ${command}.` }],
      }),
    })
    const stream = await streamResponse.text()
    assert.match(stream, /event: content_block_start/)
    assert.match(stream, /"name":"Bash"/)
    assert.match(stream, /input_json_delta/)
    assert.doesNotMatch(stream, /st9-local-fixture/)
  } finally {
    await server.close()
  }
})

test('Capacitor favicon keeps the app-root URL after Vite build', async () => {
  const html = await readFile(new URL('../../dist/index.html', import.meta.url), 'utf8')
  assert.match(html, /<link\s+rel="icon"\s+type="image\/svg\+xml"\s+href="\/favicon\.svg"\s*\/>/)
  assert.doesNotMatch(html, /href="\.\/favicon\.svg"/)
})

test('Task detail success state uses its unique page heading', async () => {
  const source = await readFile(new URL('./st9-real-device-ui.mjs', import.meta.url), 'utf8')
  assert.match(source, /getByRole\('heading', \{ name: 'ST-9 真机界面验收', exact: true \}\)/)
  assert.doesNotMatch(source, /getByText\('ST-9 真机界面验收'\)/)
})

test('Attachment download opens the visible preview actions menu first', async () => {
  const source = await readFile(new URL('./st9-real-device-ui.mjs', import.meta.url), 'utf8')
  const openMenu = source.indexOf("getByRole('button', { name: '更多操作', exact: true }).click()")
  const download = source.indexOf("getByRole('button', { name: '下载文件', exact: true }).click()")
  assert.ok(openMenu > 0 && download > openMenu)
})
