import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  assertCompleteReport,
  assertSecretsAbsent,
  loadAcceptanceEnvironment,
  parseArguments,
  redactText,
  resolveP2Network,
  summarizeAcceptanceError,
} from './p2-functional-acceptance.mjs'

test('parseArguments requires the absolute profile and GitHub repository', () => {
  assert.deepEqual(
    parseArguments([
      '--acceptance-env-file=/secure/acceptance.env',
      '--github-repo=owner/repo',
    ]),
    {
      acceptanceEnvFile: '/secure/acceptance.env',
      githubRepo: 'owner/repo',
      serverPort: undefined,
      daemonPort: undefined,
      webappPort: undefined,
    },
  )
  assert.throws(() => parseArguments(['--github-repo=owner/repo']), /acceptance-env-file is required/)
  assert.throws(
    () =>
      parseArguments([
        '--acceptance-env-file=relative.env',
        '--github-repo=owner/repo',
      ]),
    /must be absolute/,
  )
  assert.throws(
    () =>
      parseArguments([
        '--acceptance-env-file=/secure/acceptance.env',
        '--github-repo=owner/repo',
        '--skip-heavy',
      ]),
    /Unknown argument/,
  )
})



test('P2 network defaults to distinct random ports and supports explicit reproduction ports', async () => {
  const reserved = [21001, 21002, 21003]
  const random = await resolveP2Network(
    {
      acceptanceEnvFile: '/secure/acceptance.env',
      githubRepo: 'owner/repo',
      serverPort: undefined,
      daemonPort: undefined,
      webappPort: undefined,
    },
    async () => reserved.shift(),
  )
  assert.deepEqual(random, {
    publicHost: '127.0.0.1',
    serverBindHost: '127.0.0.1',
    daemonBindHost: '127.0.0.1',
    serverPort: 21001,
    daemonPort: 21002,
    webappPort: 21003,
    serverUrl: 'http://127.0.0.1:21001',
    daemonServerUrl: 'http://127.0.0.1:21001',
    daemonUrl: 'http://127.0.0.1:21002',
    webappUrl: 'http://127.0.0.1:21003',
    webSocketUrl: 'ws://127.0.0.1:21001/api/ws/stream',
  })

  const explicit = parseArguments([
    '--acceptance-env-file=/secure/acceptance.env',
    '--github-repo=owner/repo',
    '--server-port=9630',
    '--daemon-port=9690',
    '--webapp-port=9380',
  ])
  assert.equal((await resolveP2Network(explicit)).serverUrl, 'http://127.0.0.1:9630')
  assert.equal((await resolveP2Network(explicit)).daemonUrl, 'http://127.0.0.1:9690')
  assert.equal((await resolveP2Network(explicit)).webappUrl, 'http://127.0.0.1:9380')
})

test('loadAcceptanceEnvironment rejects broad permissions and unknown keys', async () => {
  const root = await mkdtemp(join(tmpdir(), 'p2-env-'))
  const profile = join(root, 'acceptance.env')
  await writeFile(profile, 'ACCEPTANCE_ANTHROPIC_API_KEY=secret\n', { mode: 0o600 })
  assert.deepEqual(await loadAcceptanceEnvironment(profile), {
    ACCEPTANCE_ANTHROPIC_API_KEY: 'secret',
  })
  await chmod(profile, 0o644)
  await assert.rejects(loadAcceptanceEnvironment(profile), /permissions must not exceed 0600/)
  await chmod(profile, 0o600)
  await writeFile(profile, 'UNEXPECTED=value\n')
  await assert.rejects(loadAcceptanceEnvironment(profile), /Unknown acceptance environment key/)
})


test('acceptance failure summary preserves nested causes while redacting profile values', () => {
  const failure = new AggregateError(
    [new Error('GitHub cleanup still listed pull request 66'), new Error('provider token secret-value failed')],
    'GitHub acceptance or cleanup failed',
    { cause: new Error('cleanup observation expired') },
  )
  assert.equal(
    summarizeAcceptanceError(failure, ['secret-value']),
    'GitHub acceptance or cleanup failed\n[1] GitHub cleanup still listed pull request 66\n[2] provider token [REDACTED] failed\ncaused by: cleanup observation expired',
  )
})

test('report requires exactly the frozen eight scenarios and redacts every secret', () => {
  const report = {
    scenarios: [1, 2, 3, 4, 5, 6, 8, 10].map((id) => ({ id, ok: true })),
    cleanup: { ok: true },
    secretScan: { ok: true },
  }
  assert.equal(assertCompleteReport(report), report)
  assert.throws(
    () => assertCompleteReport({ ...report, scenarios: report.scenarios.slice(1) }),
    /exactly 1,2,3,4,5,6,8,10/,
  )
  assert.equal(redactText('before secret-a after secret-b', ['secret-a', 'secret-b']), 'before [REDACTED] after [REDACTED]')
})

test('stopChildProcessGroup terminates a detached leader and its grandchild', async () => {
  const { spawn } = await import('node:child_process')
  const { readFile, rm } = await import('node:fs/promises')
  const { stopChildProcessGroup } = await import('./p2-acceptance/environment.mjs')
  const root = await mkdtemp(join(tmpdir(), 'p2-process-group-'))
  const pidFile = join(root, 'pids')
  const child = spawn(
    process.execPath,
    [
      '-e',
      `const {spawn}=require('node:child_process');const fs=require('node:fs');const c=spawn('sleep',['60']);fs.writeFileSync(${JSON.stringify(pidFile)},process.pid+' '+c.pid);setInterval(()=>{},1000)`,
    ],
    { detached: true, stdio: 'ignore' },
  )
  try {
    let pids
    for (let i = 0; i < 100; i += 1) {
      try {
        pids = (await readFile(pidFile, 'utf8')).trim().split(' ').map(Number)
        break
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
    }
    assert(pids)
    await stopChildProcessGroup(child)
    for (const pid of pids) {
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
    }
  } finally {
    try {
      process.kill(-child.pid, 'SIGKILL')
    } catch {}
    await rm(root, { recursive: true, force: true })
  }
})

test('acceptance cgroup delegates required controllers to a daemon subgroup', async () => {
  const { createAcceptanceCgroup } = await import('./p2-acceptance/environment.mjs')
  const group = await createAcceptanceCgroup(`test-${process.pid}`)
  try {
    const { readFile } = await import('node:fs/promises')
    const controllers = new Set((await readFile(`${group.root}/cgroup.controllers`, 'utf8')).trim().split(/\s+/))
    for (const controller of ['cpu', 'io', 'memory', 'pids']) assert(controllers.has(controller))
    assert.match(await readFile(`${group.root}/cgroup.subtree_control`, 'utf8'), /cpu/)
    assert.match(group.daemonProcs, /\/daemon\/cgroup\.procs$/)
  } finally {
    await group.cleanup()
  }
})

test('acceptance cgroup cleanup kills populated descendant groups before removal', async () => {
  const { spawn } = await import('node:child_process')
  const { mkdir, readFile, rmdir, writeFile } = await import('node:fs/promises')
  const { createAcceptanceCgroup } = await import('./p2-acceptance/environment.mjs')
  const group = await createAcceptanceCgroup(`cleanup-${process.pid}`)
  const workload = join(group.root, 'workload')
  await mkdir(workload)
  const child = spawn('sleep', ['60'], { stdio: 'ignore' })
  try {
    await writeFile(join(workload, 'cgroup.procs'), String(child.pid))
    assert.match(await readFile(join(workload, 'cgroup.events'), 'utf8'), /^populated 1$/m)
    await group.cleanup()
    assert.throws(() => process.kill(child.pid, 0), { code: 'ESRCH' })
    await assert.rejects(readFile(join(group.root, 'cgroup.events')), { code: 'ENOENT' })
  } finally {
    try { process.kill(child.pid, 'SIGKILL') } catch {}
    await writeFile(join(group.root, 'cgroup.kill'), '1').catch(() => undefined)
    for (let i = 0; i < 100; i += 1) {
      const events = await readFile(join(group.root, 'cgroup.events'), 'utf8').catch(() => 'populated 0')
      if (/^populated 0$/m.test(events)) break
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    await rmdir(workload).catch(() => undefined)
    await rmdir(group.daemon).catch(() => undefined)
    await rmdir(group.root).catch(() => undefined)
  }
})

test('Collection detail reload requires the canonical route and successful built assets', async () => {
  const { reloadCollectionDetail } = await import('./p2-acceptance/scenarios-2-4.mjs')
  const listeners = new Set()
  let routeHandler
  const continuedHeaders = []
  const response = (url, status, resourceType) => ({
    url: () => url,
    status: () => status,
    request: () => ({ resourceType: () => resourceType }),
  })
  const page = {
    url: () => 'http://127.0.0.1:4173/collections/42',
    on: (_event, listener) => listeners.add(listener),
    off: (_event, listener) => listeners.delete(listener),
    route: async (_pattern, listener) => { routeHandler = listener },
    unroute: async (_pattern, listener) => { if (routeHandler === listener) routeHandler = undefined },
    reload: async () => {
      await routeHandler({
        request: () => ({
          url: () => 'http://127.0.0.1:4173/collections/42',
          headers: () => ({ 'if-none-match': 'etag', 'if-modified-since': 'yesterday', accept: 'text/html' }),
          resourceType: () => 'document',
        }),
        continue: async ({ headers }) => { continuedHeaders.push(headers) },
      })
      await routeHandler({
        request: () => ({
          url: () => 'http://127.0.0.1:4173/api/collection/list',
          headers: () => ({ 'if-none-match': 'api-etag', accept: 'application/json' }),
          resourceType: () => 'fetch',
        }),
        continue: async ({ headers }) => { continuedHeaders.push(headers) },
      })
      for (const listener of listeners) {
        listener(response('http://127.0.0.1:4173/assets/app.js', 200, 'script'))
        listener(response('http://127.0.0.1:4173/assets/app.css', 200, 'stylesheet'))
      }
      return response('http://127.0.0.1:4173/collections/42', 200, 'document')
    },
  }
  assert.deepEqual(await reloadCollectionDetail(page, 42), {
    path: '/collections/42',
    documentStatus: 200,
    assets: [
      { path: '/assets/app.js', status: 200 },
      { path: '/assets/app.css', status: 200 },
    ],
  })

  assert.deepEqual(continuedHeaders, [
    { accept: 'text/html' },
    { 'if-none-match': 'api-etag', accept: 'application/json' },
  ])
  assert.equal(routeHandler, undefined)

  page.reload = async () => {
    for (const listener of listeners)
      listener(response('http://127.0.0.1:4173/collections/assets/app.js', 404, 'script'))
    return response('http://127.0.0.1:4173/collections/42', 200, 'document')
  }
  await assert.rejects(reloadCollectionDetail(page, 42), (error) => {
    assert.equal(error.actual, 404)
    assert.equal(error.expected, 200)
    assert.match(error.message, /\/collections\/assets\/app\.js returned 404/)
    return true
  })
  assert.equal(routeHandler, undefined)
})

test('P2 Provider profiles map approved acceptance keys to real protocol endpoints', async () => {
  const { buildProviderProfiles } = await import('./p2-acceptance/scenario-8.mjs')
  const profiles = buildProviderProfiles({
    ACCEPTANCE_ANTHROPIC_API_KEY: 'anthropic-secret',
    ACCEPTANCE_OPENAI_API_KEY: 'openai-secret',
    ACCEPTANCE_OPENAI_RESPONSE_API_KEY: 'response-secret',
  }, 'st6-test')
  assert.deepEqual(profiles.anthropic, {
    id: 'st6-test-anthropic',
    protocol: 'Anthropic',
    env: {
      ANTHROPIC_AUTH_TOKEN: 'anthropic-secret',
      ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic',
      ANTHROPIC_MODEL: 'deepseek-v4-pro[1m]',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'deepseek-v4-pro[1m]',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'deepseek-v4-flash[1m]',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'deepseek-v4-pro[1m]',
    },
  })
  assert.equal(profiles.openai.env.OPENAI_API_KEY, 'openai-secret')
  assert.equal(profiles.openai.env.OPENAI_BASE_URL, 'https://api.deepseek.com/v1')
  assert.equal(profiles.openaiResponses.env.OPENAI_API_KEY, 'response-secret')
  assert.equal(profiles.openaiResponses.env.OPENAI_BASE_URL, 'https://token-plan-cn.xiaomimimo.com/v1')
  assert.equal(profiles.openaiResponses.env.OPENAI_MODEL, 'mimo-v2.5-pro[1m]')
})

test('acceptance HOME exposes GitHub auth at login-shell default paths', async () => {
  const { prepareAcceptanceGitHubHome } = await import('./p2-acceptance/environment.mjs')
  assert.equal(typeof prepareAcceptanceGitHubHome, 'function')
  const root = await mkdtemp(join(tmpdir(), 'p2-github-home-'))
  try {
    const source = join(root, 'source-gh')
    const home = join(root, 'home')
    const { mkdir, readFile, stat } = await import('node:fs/promises')
    await mkdir(source)
    const hosts = 'github.com:\n  oauth_token: acceptance-canary\n'
    await writeFile(join(source, 'hosts.yml'), hosts, { mode: 0o600 })

    await prepareAcceptanceGitHubHome(home, {
      sourceGhConfigDir: source,
      sourceEnv: { HTTPS_PROXY: 'http://127.0.0.1:7897' },
    })

    assert.equal(await readFile(join(home, '.config', 'gh', 'hosts.yml'), 'utf8'), hosts)
    assert.equal((await stat(join(home, '.config', 'gh', 'hosts.yml'))).mode & 0o777, 0o600)
    const gitConfig = await readFile(join(home, '.gitconfig'), 'utf8')
    assert.match(gitConfig, /helper = !\/usr\/bin\/gh auth git-credential/)
    assert.match(gitConfig, /\[http\]\n\tproxy = http:\/\/127\.0\.0\.1:7897/)
    assert.equal((await stat(join(home, '.gitconfig'))).mode & 0o777, 0o600)

    const directHome = join(root, 'direct-home')
    await prepareAcceptanceGitHubHome(directHome, { sourceGhConfigDir: source, sourceEnv: {} })
    assert.doesNotMatch(await readFile(join(directHome, '.gitconfig'), 'utf8'), /\[http\]/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('instance RPC and Session context consume the same resolved endpoints', async () => {
  const { createServer } = await import('node:http')
  const { createRpc, encodeSessionContext } = await import('./p2-acceptance/environment.mjs')
  const requests = []
  const server = createServer((request, response) => {
    requests.push(request.url)
    request.resume()
    response.writeHead(200, { 'content-type': 'application/json', 'x-request-id': 'instance-rpc' })
    response.end('{"ok":true}')
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  try {
    const address = server.address()
    const network = {
      serverUrl: `http://127.0.0.1:${address.port}`,
      daemonUrl: 'http://127.0.0.1:21002',
    }
    const rpc = createRpc(network.serverUrl)
    assert.equal((await rpc('server/health')).requestId, 'instance-rpc')
    assert.deepEqual(requests, ['/api/server/health'])
    assert.deepEqual(
      JSON.parse(Buffer.from(encodeSessionContext(network, { sessionId: 's', agentId: 'a', taskId: 't' }), 'base64url')),
      { serverUrl: network.serverUrl, daemonUrl: network.daemonUrl, sessionId: 's', agentId: 'a', taskId: 't' },
    )
  } finally {
    await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
  }
})

test('PR scenario assigns the active Agent as the canonical executor', async () => {
  const { executorAssignmentChanges } = await import('./p2-acceptance/scenario-1.mjs')
  assert.deepEqual(executorAssignmentChanges('agent-1'), [
    { action: 'assign_agent', agentId: 'agent-1' },
    { action: 'assign_role', role: 'executor', toAgentId: 'agent-1' },
  ])
})

test('PR refresh waits for GitHub to recompute mergeability before the UI merge action', async () => {
  const { waitForGithubMergeable } = await import('./p2-acceptance/scenario-1.mjs')
  const views = [
    { state: 'OPEN', mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN' },
    { state: 'OPEN', mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN' },
  ]
  let calls = 0
  const result = await waitForGithubMergeable('https://github.test/acme/app/pull/1', async () => {
    calls += 1
    return views.shift()
  }, 1_000)
  assert.equal(calls, 2)
  assert.equal(result.mergeable, 'MERGEABLE')
})

test('GitHub cleanup waits for the closed PR to leave the open search index', async () => {
  const { waitForGithubCleanup } = await import('./p2-acceptance/scenario-1.mjs')
  const openPullRequests = [[{ number: 66 }], []]
  let calls = 0
  const result = await waitForGithubCleanup(
    async () => {
      calls += 1
      return openPullRequests.shift()
    },
    async () => [],
    1_000,
  )
  assert.equal(calls, 2)
  assert.deepEqual(result, { openPullRequests: 0, temporaryRefs: 0 })
})


test('GitHub cleanup fails after its deadline while either observation remains non-empty', async () => {
  const { waitForGithubCleanup } = await import('./p2-acceptance/scenario-1.mjs')
  await assert.rejects(
    waitForGithubCleanup(async () => [], async () => [{ ref: 'refs/heads/st6/run/base' }], 1),
    /GitHub cleanup visibility timed out/,
  )
})

test('P2 scenario sequence passes the unique run id to scenario 3 in frozen order', async () => {
  const { runP2ScenarioSequence } = await import('./p2-functional-acceptance.mjs')
  const calls = []
  const implementations = Object.fromEntries(
    [1, 2, 3, 4, 5, 6, 8, 10].map((id) => [
      `scenario${id}`,
      async (...args) => {
        calls.push({ id, args })
        return { id, ok: true }
      },
    ]),
  )
  implementations.setupWebapp = async () => calls.push({ id: 'setup' })
  const environment = { page: { goto: async (url) => calls.push({ id: 'goto', url }) }, webappUrl: 'http://webapp.test' }
  const acceptedEnvironment = { ACCEPTANCE_ANTHROPIC_API_KEY: 'profile' }
  const results = await runP2ScenarioSequence(
    environment,
    { githubRepo: 'owner/repo' },
    acceptedEnvironment,
    'unique-run-id',
    implementations,
  )
  assert.deepEqual(results.map((item) => item.id), [1, 2, 3, 4, 5, 6, 8, 10])
  assert.deepEqual(
    calls.map((call) => (call.id === 'goto' ? `goto:${call.url}` : call.id)),
    [1, 'goto:http://webapp.test', 'setup', 2, 3, 4, 5, 6, 8, 10],
  )
  assert.equal(calls.find((call) => call.id === 3).args[1], 'unique-run-id')
})

test('P2 scenario boundary preserves the scenario id and original cause', async () => {
  const { runScenario } = await import('./p2-functional-acceptance.mjs')
  const rootCause = new Error('26 !== undefined')
  await assert.rejects(
    runScenario(3, async () => { throw rootCause }),
    (error) => error.message === 'scenario #3 failed' && error.cause === rootCause,
  )
})


test('P2 scheduler consumes the canonical Comment row id', async () => {
  const { commentEventId } = await import('./p2-acceptance/scenario-5.mjs')
  assert.equal(commentEventId({ id: 26 }), 26)
})

test('output scan accepts an absent partial scenario result without masking the primary failure', () => {
  assert.doesNotThrow(() => assertSecretsAbsent(undefined, ['profile-value']))
  assert.throws(() => assertSecretsAbsent({ failure: 'profile-value' }, ['profile-value']), /provider credential/)
})

test('P2 checkpoint reads the database selected by the acceptance runtime environment', async () => {
  const { daemonDatabasePath } = await import('./p2-acceptance/environment.mjs')
  assert.equal(daemonDatabasePath('/tmp/p2-root', 'acceptance'), '/tmp/p2-root/daemon/beecodeai-acceptance.db')

  const { checkpoint } = await import('./p2-acceptance/scenario-6.mjs')
  const root = await mkdtemp(join(tmpdir(), 'p2-checkpoint-'))
  const dbPath = daemonDatabasePath(root, 'acceptance')
  const requireFromServer = createRequire(join(process.cwd(), 'server', 'package.json'))
  const Database = requireFromServer('better-sqlite3')
  await mkdir(join(root, 'daemon'), { recursive: true })
  const db = new Database(dbPath)
  try {
    db.exec('CREATE TABLE sessionCheckpoints (sessionId TEXT, runtimeSessionId TEXT, lastConsumedEventId INTEGER)')
    db.prepare('INSERT INTO sessionCheckpoints VALUES (?, ?, ?)').run('session-1', 'runtime-1', 7)
    assert.deepEqual(checkpoint({ daemonDbPath: dbPath }, 'session-1'), {
      sessionId: 'session-1', runtimeSessionId: 'runtime-1', lastConsumedEventId: 7,
    })
    assert.throws(
      () => checkpoint({ root, daemonDbPath: undefined }, 'session-1'),
      /daemonDbPath is required/,
    )
  } finally {
    db.close()
    await rm(root, { recursive: true, force: true })
  }
})
