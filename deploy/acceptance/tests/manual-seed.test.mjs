import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildProviderEnvValues,
  loadManualProviderConfigs,
  seedManualAcceptance,
  writeProviderEnv,
} from '../environment/manual-seed.mjs'
import { ProductClient } from '../verifier/product-client.mjs'

const providerValues = {
    ACCEPTANCE_ANTHROPIC_API_KEY: 'sentinel-key',
    ACCEPTANCE_ANTHROPIC_BASE_URL: 'sentinel-url',
    ACCEPTANCE_ANTHROPIC_MODEL: 'sentinel-model',
    ACCEPTANCE_OPENAI_API_KEY: 'openai-key',
    ACCEPTANCE_OPENAI_BASE_URL: 'openai-url',
    ACCEPTANCE_OPENAI_MODEL: 'openai-model',
    ACCEPTANCE_OPENAI_RESPONSE_API_KEY: 'responses-key',
    ACCEPTANCE_OPENAI_RESPONSE_BASE_URL: 'responses-url',
    ACCEPTANCE_OPENAI_RESPONSE_MODEL: 'responses-model',
    dskey: 'deepseek-key',
    dsurl_anthropic: 'deepseek-url',
    dsmodel: 'deepseek-model',
}

test('buildProviderEnvValues extracts the accepted Provider keys and rejects missing ones', () => {
  const values = buildProviderEnvValues({
    ...providerValues,
    ignored: 'value',
  })
  assert.deepEqual(values, providerValues)

  assert.throws(
    () => buildProviderEnvValues({ ACCEPTANCE_ANTHROPIC_API_KEY: 'k' }),
    /ACCEPTANCE_ANTHROPIC_BASE_URL/,
  )
})

test('writeProviderEnv writes a 0600 file with only accepted Provider keys', async () => {
  const root = mkdtempSync(join(tmpdir(), 'manual-seed-'))
  try {
    const path = await writeProviderEnv(root, { ...providerValues, ignored: 'must-not-leak' })
    const contents = readFileSync(path, 'utf8')
    assert.match(contents, /ACCEPTANCE_ANTHROPIC_API_KEY=sentinel-key/)
    assert.match(contents, /ACCEPTANCE_OPENAI_API_KEY=openai-key/)
    assert.match(contents, /dskey=deepseek-key/)
    assert.doesNotMatch(contents, /ignored|must-not-leak/)
    assert.equal(statSync(path).mode & 0o077, 0, 'provider env file must not be group/other readable')
    const configs = await loadManualProviderConfigs(path)
    const openAi = configs.find((config) => config.profile === 'openai')
    const deepSeek = configs.find((config) => config.profile === 'deepseek')
    assert.equal(configs.length, 4)
    assert.equal(openAi.modelId, 'openai-model')
    assert.equal(deepSeek.modelId, 'deepseek-model')
    assert.equal(deepSeek.modelApi, 'openai.chat')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('accepts the explicit DeepSeek URL template', () => {
  const values = buildProviderEnvValues({
    ...providerValues,
    dsurl_anthropic: 'deepseek-anthropic-url',
    dsurl_openai: 'deepseek-openai-url',
  })
  assert.equal(values.dsurl_anthropic, 'deepseek-anthropic-url')
  assert.equal(values.dsurl_openai, 'deepseek-openai-url')
})

test('writeProviderEnv + loadManualProviderConfigs carry explicit DeepSeek URLs', async () => {
  const root = mkdtempSync(join(tmpdir(), 'manual-seed-'))
  try {
    const { dsurl_anthropic: _dsurl, ...rest } = providerValues
    const path = await writeProviderEnv(root, {
      ...rest,
      dsurl_anthropic: 'https://ds.invalid/anthropic',
      dsurl_openai: 'https://ds.invalid/v1',
    })
    const configs = await loadManualProviderConfigs(path)
    const claude = configs.find((config) => config.profile === 'anthropic')
    const deepSeek = configs.find((config) => config.profile === 'deepseek')
    assert.equal(claude.anthropicUrl, 'https://ds.invalid/anthropic')
    assert.equal(deepSeek.openaiUrl, 'https://ds.invalid/v1')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

const providerConfigs = [
  { apiKey: 'a', anthropicUrl: 'https://a.invalid', modelId: 'a-model', modelApi: 'anthropic.messages' },
  { apiKey: 'o', openaiUrl: 'https://o.invalid', modelId: 'o-model', modelApi: 'openai.chat' },
  { apiKey: 'r', openaiUrl: 'https://r.invalid', modelId: 'r-model', modelApi: 'openai.responses' },
  { profile: 'deepseek', apiKey: 'd', openaiUrl: 'https://d.invalid', modelId: 'd-model', modelApi: 'openai.chat' },
]

test('seedManualAcceptance creates all Providers and Runtime Agents plus the example Task', async () => {
  const calls = []
  const authHeaders = []
  const client = new ProductClient({
    serverUrl: 'http://127.0.0.1:41002',
    token: 'session-token',
    fetchImpl: async (url, init) => {
      const { pathname } = new URL(url)
      authHeaders.push(init.headers.authorization)
      if (pathname.endsWith('/attachment/upload')) {
        const index = calls.filter(([p]) => p.endsWith('/attachment/upload')).length + 1
        calls.push([pathname, { multipart: true }])
        return Response.json({
          id: index,
          attachmentRef: 'mention://attachment/' + index + '.' + ['png', 'md', 'zip'][index - 1],
          filename: ['t5-preview.png', 't5-export.md', 't5-download.zip'][index - 1],
        })
      }
      const body = JSON.parse(init.body)
      calls.push([pathname, body])
      if (pathname.endsWith('/modelProvider/create'))
        return Response.json({ id: 4 + calls.filter(([p]) => p.endsWith('/modelProvider/create')).length, name: body.name })
      if (pathname.endsWith('/agent/create'))
        return Response.json({ id: calls.filter(([p]) => p.endsWith('/agent/create')).length, ...body })
      if (pathname.endsWith('/team/create'))
        return Response.json({
          id: 29 + calls.filter(([p]) => p.endsWith('/team/create')).length,
          ...body,
        })
      if (pathname.endsWith('/team/addAgent'))
        return Response.json({ teamId: body.teamId, agentId: body.agentId, added: true })
      if (pathname.endsWith('/repo/create')) return Response.json({ id: 9, ...body })
      if (pathname.endsWith('/credential/create')) return Response.json({ id: 20, ...body })
      if (pathname.endsWith('/task/create')) return Response.json({ id: 12, ...body })
      if (pathname.endsWith('/task/setPinned'))
        return Response.json({ id: body.id })
      if (pathname.endsWith('/repo/setPinned'))
        return Response.json({ id: body.id })
      if (pathname.endsWith('/task/close')) return Response.json({ id: body.id, status: 'closed' })
      if (pathname.endsWith('/comment/create')) return Response.json({ id: 13, ...body })
      return Response.json({ code: 'InvalidParams', message: `unexpected ${pathname}` }, { status: 400 })
    },
  })

  const seeded = await seedManualAcceptance({
    client,
    computerId: 3,
    fixtureRepoRoot: '/fixture/repo',
    providerConfigs,
    taskTitle: '验收：智能体分配原子操作',
    externalLinkUrl: 'http://127.0.0.1:41003/',
  })

  assert.deepEqual(seeded, {
    providerIds: { 'anthropic.messages': 5, 'openai.chat': 6, 'openai.responses': 7, deepseek: 8 },
    agentIds: { claude: 2, codex: 3, opencode: 4, codebuddy: 5, goose: 6, mimocode: 7, qwencode: 8, kimicode: 9, pi: 10, deepseekharness: 11 },
    executorAgentId: 1,
    reviewerAgentId: 2,
    repoId: 9,
    repoIds: { main: 9, github: 9, gitee: 9, scp: 9, empty: 9 },
    credentialId: 20,
    teamId: 30,
    teamIds: { main: 30, second: 31 },
    taskId: 12,
    taskIds: { primary: 12, backlog: 12, pinned: 12, closed: 12, noRepo: 12 },
  })

  const methods = calls.map(([pathname]) => pathname.split('/api/')[1])
  assert.deepEqual(methods, [
    'modelProvider/create', 'modelProvider/create', 'modelProvider/create', 'modelProvider/create',
    'agent/create', 'agent/create', 'agent/create', 'agent/create', 'agent/create',
    'agent/create', 'agent/create', 'agent/create', 'agent/create', 'agent/create',
    'agent/create',
    'team/create',
    'team/create',
    'team/addAgent',
    'team/addAgent',
    'team/addAgent',
    'team/addAgent',
    'team/addAgent',
    'team/addAgent',
    'team/addAgent',
    'team/addAgent',
    'team/addAgent',
    'team/addAgent',
    'team/addAgent',
    'repo/create',
    'repo/setPinned',
    'repo/create',
    'repo/create',
    'repo/create',
    'repo/create',
    'credential/create',
    'task/create',
    'comment/create',
    'task/create',
    'task/create',
    'task/setPinned',
    'attachment/upload',
    'attachment/upload',
    'attachment/upload',
    'comment/create',
    'task/create',
    'task/close',
    'task/create',
  ])
  const credentialCall = calls.find(([pathname]) => pathname.endsWith('/credential/create'))[1]
  assert.equal(credentialCall.scope, 'team')
  assert.equal(typeof credentialCall.teamId, 'number')
  assert.equal(credentialCall.name, '验收演示凭证')
  const pinnedCall = calls.find(([pathname]) => pathname.endsWith('/task/setPinned'))[1]
  assert.equal(pinnedCall.pinned, true)
  const closeCall = calls.find(([pathname]) => pathname.endsWith('/task/close'))[1]
  assert.equal(closeCall.id, 12)
  assert.ok(authHeaders.every((value) => value === 'Bearer session-token'))
  const agentCalls = calls.filter(([pathname]) => pathname.endsWith('/agent/create'))
  assert.equal(agentCalls.length, 11)
  for (const [, body] of agentCalls) {
    assert.equal(body.computerId, 3)
    assert.ok([5, 6, 7, 8].includes(body.providerId))
  }
  const codeBuddy = agentCalls.find(([, body]) => body.runtimeType === 'codebuddy')[1]
  assert.equal(codeBuddy.providerId, 6)
  assert.equal(codeBuddy.modelId, 'o-model')
  assert.equal(codeBuddy.modelApi, 'openai.chat')
  const goose = agentCalls.find(([, body]) => body.runtimeType === 'goose')[1]
  assert.equal(goose.providerId, 6)
  assert.equal(goose.modelId, 'o-model')
  assert.equal(goose.modelApi, 'openai.chat')
  const deepSeekHarness = agentCalls.find(([, body]) => body.runtimeType === 'deepseekharness')[1]
  assert.equal(deepSeekHarness.providerId, 8)
  assert.equal(deepSeekHarness.modelId, 'd-model')
  assert.equal(deepSeekHarness.modelApi, 'openai.chat')
  assert.notEqual(deepSeekHarness.providerId, codeBuddy.providerId)
  assert.notEqual(deepSeekHarness.modelId, codeBuddy.modelId)
  assert.deepEqual(calls.find(([pathname]) => pathname.endsWith('/repo/create'))[1], {
    teamId: 30,
    name: '验收代码库',
    repoType: 'local_path',
    computerId: 3,
    localPath: '/fixture/repo',
  })
  const commentBody = calls.find(([pathname]) => pathname.endsWith('/comment/create'))[1]
  assert.equal(commentBody.taskId, 12)
  assert.match(commentBody.content, /mention:\/\/agent\/1/)
  assert.match(commentBody.content, /mention:\/\/agent\/2/)
  const pinnedComment = calls.filter(([pathname]) => pathname.endsWith('/comment/create'))[1]
  assert.match(pinnedComment[1].content, /\[t5-link\]\(http:\/\/127\.0\.0\.1:41003\/\)/)
})

test('seedManualAcceptance rejects a missing externalLinkUrl', async () => {
  await assert.rejects(
    () =>
      seedManualAcceptance({
        client: {},
        computerId: 3,
        fixtureRepoRoot: '/fixture/repo',
        providerConfigs,
      }),
    /externalLinkUrl/,
  )
})

test('seedManualAcceptance output never contains provider values', async () => {
  const sentinelSecret = 'super-secret-credential-value'
  const client = new ProductClient({
    serverUrl: 'http://127.0.0.1:41003',
    token: 'session-token',
    fetchImpl: async (url, init) => {
      const { pathname } = new URL(url)
      if (pathname.endsWith('/attachment/upload')) {
        const index = calls.filter(([p]) => p.endsWith('/attachment/upload')).length + 1
        return Response.json({
          id: index,
          attachmentRef: 'mention://attachment/' + index + '.' + ['png', 'md', 'zip'][index - 1],
        })
      }
      const body = JSON.parse(init.body)
      if (pathname.endsWith('/modelProvider/create'))
        return Response.json({ id: 5, ...body })
      if (pathname.endsWith('/agent/create'))
        return Response.json({ id: calls.filter(([p]) => p.endsWith('/agent/create')).length, ...body })
      if (pathname.endsWith('/team/create'))
        return Response.json({
          id: 29 + calls.filter(([p]) => p.endsWith('/team/create')).length,
          ...body,
        })
      if (pathname.endsWith('/team/addAgent'))
        return Response.json({ teamId: body.teamId, agentId: body.agentId, added: true })
      if (pathname.endsWith('/repo/create')) return Response.json({ id: 9, ...body })
      if (pathname.endsWith('/credential/create')) return Response.json({ id: 20, ...body })
      if (pathname.endsWith('/task/create')) return Response.json({ id: 12, ...body })
      if (pathname.endsWith('/task/setPinned'))
        return Response.json({ id: body.id })
      if (pathname.endsWith('/repo/setPinned'))
        return Response.json({ id: body.id })
      if (pathname.endsWith('/task/close')) return Response.json({ id: body.id, status: 'closed' })
      if (pathname.endsWith('/comment/create')) return Response.json({ id: 13, ...body })
      return Response.json({}, { status: 400 })
    },
  })
  const calls = []
  const seeded = await seedManualAcceptance({
    client,
    computerId: 3,
    fixtureRepoRoot: '/fixture/repo',
    providerConfigs: providerConfigs.map((config) => ({ ...config, apiKey: sentinelSecret })),
    externalLinkUrl: 'http://127.0.0.1:41003/',
  })
  calls.push(JSON.stringify(seeded))
  for (const call of calls) {
    assert.ok(!call.includes(sentinelSecret))
    assert.ok(!call.includes('sentinel-model'))
  }
})