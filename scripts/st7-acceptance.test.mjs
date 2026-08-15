import assert from 'node:assert/strict'
import { test } from 'node:test'
import { repositoryRoot } from './p2-acceptance/environment.mjs'
import {
  assertLedgerCoverage,
  enumeratePublicApiInventory,
  parseLedgerRows,
} from './st7-acceptance/inventory.mjs'

const expectedCliCounts = { server: 49, hybrid: 1, daemon: 12, local: 10 }

test('mechanical inventory enumerates every frozen ST-7 public surface', async () => {
  const inventory = await enumeratePublicApiInventory(repositoryRoot)
  assert.equal(inventory.cli.length, 72)
  assert.deepEqual(
    Object.fromEntries(
      Object.entries(Object.groupBy(inventory.cli, (entry) => entry.kind)).map(([kind, entries]) => [
        kind,
        entries.length,
      ]),
    ),
    expectedCliCounts,
  )
  assert.equal(inventory.server.length, 80)
  assert.equal(inventory.daemon.length, 26)
  assert.equal(inventory.webapp.length, 71)
  assert.equal(new Set(inventory.all.map((entry) => entry.id)).size, inventory.all.length)
  assert(inventory.cli.some((entry) => entry.id === 'cli:upload.ts:attachment-download'))
  assert(inventory.cli.some((entry) => entry.id === 'cli:session.ts:session-context-usage'))
  assert(inventory.webapp.some((entry) => entry.id === 'webapp:attachment.ts:parseAttachmentRef'))
  assert(inventory.daemon.some((entry) => entry.id === 'daemon:runtimeWorker/messageCommitted'))
})

test('ledger coverage rejects missing, extra, duplicate, and invalid statuses', async () => {
  const inventory = await enumeratePublicApiInventory(repositoryRoot)
  const rows = inventory.all.map((entry) => ({
    id: entry.id,
    status: '未验证',
    evidence: 'none',
  }))
  assert.doesNotThrow(() => assertLedgerCoverage(inventory, rows))
  assert.throws(() => assertLedgerCoverage(inventory, rows.slice(1)), /missing ledger row/)
  assert.throws(
    () => assertLedgerCoverage(inventory, [...rows, { ...rows[0], id: 'server:extra' }]),
    /extra ledger row/,
  )
  assert.throws(() => assertLedgerCoverage(inventory, [...rows, rows[0]]), /duplicate ledger row/)
  assert.throws(
    () => assertLedgerCoverage(inventory, [{ ...rows[0], status: '通过' }, ...rows.slice(1)]),
    /invalid ledger status/,
  )
})

test('ledger markdown parser only accepts explicit machine-readable rows', () => {
  assert.deepEqual(
    parseLedgerRows(`\n<!-- api-ledger-row {"id":"server:server/health","status":"production 真实通过","evidence":"ST7-server-health"} -->\n`),
    [
      {
        id: 'server:server/health',
        status: 'production 真实通过',
        evidence: 'ST7-server-health',
      },
    ],
  )
  assert.throws(
    () => parseLedgerRows('<!-- api-ledger-row {not-json} -->'),
    /invalid api ledger row JSON/,
  )
})

test('checked-in runtime ledger covers the current four-source inventory', async () => {
  const { readFile } = await import('node:fs/promises')
  const inventory = await enumeratePublicApiInventory(repositoryRoot)
  const markdown = await readFile(`${repositoryRoot}/docs/api-runtime-ledger.md`, 'utf8')
  assert.doesNotThrow(() => assertLedgerCoverage(inventory, parseLedgerRows(markdown)))
})

test('ST-7 report requires every mechanical CLI command exactly once', async () => {
  const { assertCompleteSt7Report } = await import('./st7-functional-acceptance.mjs')
  const inventory = await enumeratePublicApiInventory(repositoryRoot)
  const report = {
    sourceInventory: Object.fromEntries(
      ['cli', 'webapp', 'server', 'daemon'].map((surface) => [
        surface,
        inventory[surface].map((entry) => entry.id),
      ]),
    ),
    cliCommands: inventory.cli.map((entry) => ({
      id: entry.id,
      ok: true,
      success: { exitCode: 0, requests: { server: [], daemon: [] } },
      error: { errorClass: 'business', exitCode: 1, code: 'ObjectNotFound', requests: { server: [], daemon: [] }, sideEffectsUnchanged: true },
    })),
    governance: { ok: true },
    cleanup: { ok: true },
    secretScan: { ok: true },
  }
  assert.equal(assertCompleteSt7Report(report, inventory), report)
  assert.throws(
    () => assertCompleteSt7Report({ ...report, cliCommands: report.cliCommands.slice(1) }, inventory),
    /CLI report IDs do not match mechanical inventory/,
  )
  assert.throws(
    () =>
      assertCompleteSt7Report(
        { ...report, governance: { ok: false }, cliCommands: report.cliCommands },
        inventory,
      ),
    /governance, cleanup, and secret scan must pass/,
  )
  assert.throws(
    () => assertCompleteSt7Report({ ...report, cliCommands: report.cliCommands.map((entry) => ({ ...entry, success: null })) }, inventory),
    /success and error contract evidence/,
  )
})


test('compiled CLI parser accepts pretty-printed JSON output', async () => {
  const { parseCliJsonOutput } = await import('./st7-acceptance/cli-matrix.mjs')
  assert.deepEqual(parseCliJsonOutput('{\n  "items": []\n}'), { items: [] })
})

test('ST-7 driver composes production environment, CLI matrix, governance, and cleanup', async () => {
  const { runSt7FunctionalAcceptance } = await import('./st7-functional-acceptance.mjs')
  const inventory = await enumeratePublicApiInventory(repositoryRoot)
  const calls = []
  const environment = {
    root: '/tmp/st7-test-root',
    children: [],
    cleanup: async () => calls.push('cleanup'),
  }
  const result = await runSt7FunctionalAcceptance([], {
    options: { acceptanceEnvFile: '/tmp/acceptance.env', githubRepo: 'owner/repo' },
    acceptedEnvironment: { ACCEPTANCE_ANTHROPIC_API_KEY: 'fixture-secret' },
    network: { serverPort: 41001, daemonPort: 41002, webappPort: 41003 },
    gitSha: 'a'.repeat(40),
    inventory,
    startEnvironment: async () => environment,
    runGithubScenario: async () => ({ ok: true, evidence: { temporaryBase: {} } }),
    runCliMatrix: async () => inventory.cli.map((entry) => ({
      id: entry.id,
      ok: true,
      success: { exitCode: 0, requests: { server: [], daemon: [] } },
      error: { errorClass: 'business', exitCode: 1, code: 'ObjectNotFound', requests: { server: [], daemon: [] }, sideEffectsUnchanged: true },
    })),
    runGovernanceScenario: async () => ({ ok: true }),
    assertCleanup: async () => calls.push('assert-cleanup'),
    writeReport: false,
  })
  assert.equal(result.report.gitSha, 'a'.repeat(40))
  assert.equal(result.report.integrationBaseSha, 'f44b36479b9e97ca5e3890f350d0b98a0299e6c9')
  assert.deepEqual(calls, ['cleanup', 'assert-cleanup'])
  assert.equal(result.report.cliCommands.length, 72)
  assert.equal(result.report.secretScan.ok, true)
})

test('transparent recorder forwards exact bytes and records a redacted contract', async () => {
  const { createServer } = await import('node:http')
  const upstream = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    assert.equal(Buffer.concat(chunks).toString(), JSON.stringify({ id: 'agent-a', content: 'secret' }))
    response.writeHead(409, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ code: 'Conflict', content: 'secret response' }))
  })
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve))
  const address = upstream.address()
  const { startForwardRecorder } = await import('./st7-acceptance/cli-matrix.mjs')
  const recorder = await startForwardRecorder(`http://127.0.0.1:${address.port}`, 'server')
  try {
    const response = await fetch(`${recorder.url}/api/agent/create`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-beecodeai-session-context': 'opaque' },
      body: JSON.stringify({ id: 'agent-a', content: 'secret' }),
    })
    assert.equal(response.status, 409)
    assert.deepEqual(await response.json(), { code: 'Conflict', content: 'secret response' })
    assert.deepEqual(recorder.records, [
      {
        endpoint: 'server',
        method: 'POST',
        path: '/api/agent/create',
        request: { contentType: 'application/json', sessionContext: true, body: { id: 'agent-a', content: '[REDACTED]' } },
        response: { status: 409, contentType: 'application/json', body: { code: 'Conflict', content: '[REDACTED]' } },
      },
    ])
  } finally {
    await recorder.close()
    await new Promise((resolve, reject) => upstream.close((error) => error ? reject(error) : resolve()))
  }
})

test('transparent recorder preserves endpoint evidence when its upstream is unreachable', async () => {
  const { createServer } = await import('node:http')
  const probe = createServer()
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const address = probe.address()
  assert(address && typeof address !== 'string')
  const unavailable = `http://127.0.0.1:${address.port}`
  await new Promise((resolve, reject) => probe.close((error) => error ? reject(error) : resolve()))

  const { startForwardRecorder } = await import('./st7-acceptance/cli-matrix.mjs')
  const recorder = await startForwardRecorder(unavailable, 'server')
  try {
    await assert.rejects(fetch(`${recorder.url}/api/agent/list`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    }))
    assert.equal(recorder.records.length, 1)
    assert.equal(recorder.records[0].endpoint, 'server')
    assert.equal(recorder.records[0].path, '/api/agent/list')
    assert.equal(recorder.records[0].response, null)
    assert.equal(recorder.records[0].forwardError?.name, 'TypeError')
  } finally {
    await recorder.close()
  }
})

test('RPC contract assertion rejects request, response, and transport drift', async () => {
  const { assertRecordedRpcContract } = await import('./st7-acceptance/cli-matrix.mjs')
  const record = {
    endpoint: 'server',
    method: 'POST',
    path: '/api/task/link',
    request: {
      contentType: 'application/json',
      sessionContext: true,
      body: { id: 'task-a', relatedId: 'task-b' },
    },
    response: {
      status: 200,
      contentType: 'application/json',
      body: { id: 'task-a', relatedTaskIds: ['task-b'] },
    },
  }
  const expected = {
    endpoint: 'server',
    path: '/api/task/link',
    sessionContext: true,
    body: { id: 'task-a', relatedId: 'task-b' },
    response: { status: 200, shape: { id: 'task-a', relatedTaskIds: ['$string'] } },
  }
  assert.doesNotThrow(() => assertRecordedRpcContract('task-link success', record, expected))
  assert.throws(
    () => assertRecordedRpcContract('task-link success', { ...record, request: { ...record.request, body: { id: 'task-a', relatedTaskId: 'task-b' } } }, expected),
    /request body/,
  )
  assert.throws(
    () => assertRecordedRpcContract('task-link success', { ...record, response: { ...record.response, body: { id: 'task-a' } } }, expected),
    /response body/,
  )
  assert.throws(
    () => assertRecordedRpcContract('task-list transport', { ...record, path: '/api/task/list', request: { ...record.request, body: {} }, response: null }, {
      endpoint: 'server', path: '/api/task/list', sessionContext: true, body: {}, transportFailure: true,
    }),
    /forwardError/,
  )
})

test('transparent recorder normalizes multipart fields and exact file digest', async () => {
  const { createHash } = await import('node:crypto')
  const { createServer } = await import('node:http')
  const boundary = 'st7-boundary'
  const file = Buffer.from('attachment bytes\n')
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="sessionId"\r\n\r\nsession-a\r\n`),
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="taskId"\r\n\r\ntask-a\r\n`),
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.txt"\r\nContent-Type: text/plain\r\n\r\n`),
    file,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ])
  const upstream = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end('{}')
  })
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve))
  const address = upstream.address()
  const { startForwardRecorder } = await import('./st7-acceptance/cli-matrix.mjs')
  const recorder = await startForwardRecorder(`http://127.0.0.1:${address.port}`, 'server')
  try {
    await fetch(`${recorder.url}/api/attachment/upload`, {
      method: 'POST',
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      body,
    })
    assert.deepEqual(recorder.records[0].request.body, {
      fields: { sessionId: 'session-a', taskId: 'task-a' },
      file: {
        field: 'file',
        filename: 'a.txt',
        contentType: '[REDACTED]',
        sizeBytes: '[REDACTED]',
        sha256: createHash('sha256').update(file).digest('hex'),
      },
    })
  } finally {
    await recorder.close()
    await new Promise((resolve, reject) => upstream.close((error) => error ? reject(error) : resolve()))
  }
})

test('hybrid internal guard evidence requires local and Server authorization subscenarios', async () => {
  const { assertHybridInternalGuardEvidence } = await import('./st7-acceptance/cli-matrix.mjs')
  const evidence = {
    nonDangerousLocal: {
      exitCode: 0,
      requests: { server: [], daemon: [], serverTransport: [], daemonTransport: [] },
    },
    nonPrivilegedDangerous: {
      exitCode: 126,
      code: 'GuardDenied',
      requests: {
        server: [{
          endpoint: 'server', method: 'POST', path: '/api/task/get',
          request: { contentType: 'application/json', sessionContext: true, body: { id: 'task-a' } },
          response: { status: 200, contentType: 'application/json', body: { id: 'task-a', status: 'open', workflowStage: 'developing' } },
        }],
        daemon: [], serverTransport: [], daemonTransport: [],
      },
      dangerousExecutions: 0,
    },
  }
  assert.doesNotThrow(() => assertHybridInternalGuardEvidence('task-a', evidence))
  assert.throws(
    () => assertHybridInternalGuardEvidence('task-a', {
      ...evidence,
      nonPrivilegedDangerous: { ...evidence.nonPrivilegedDangerous, dangerousExecutions: 1 },
    }),
    /dangerous binary execution/,
  )
  assert.throws(
    () => assertHybridInternalGuardEvidence('task-a', {
      ...evidence,
      nonPrivilegedDangerous: {
        ...evidence.nonPrivilegedDangerous,
        requests: { ...evidence.nonPrivilegedDangerous.requests, server: [] },
      },
    }),
    /unique server recorder entry/,
  )
})
