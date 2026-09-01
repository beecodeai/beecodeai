import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildClaudeEnvValues,
  seedManualAcceptance,
  writeClaudeProviderEnv,
} from '../environment/manual-seed.mjs'
import { ProductClient } from '../verifier/product-client.mjs'

test('buildClaudeEnvValues extracts only the three Anthropic keys and rejects missing ones', () => {
  const values = buildClaudeEnvValues({
    ACCEPTANCE_ANTHROPIC_API_KEY: 'sentinel-key',
    ACCEPTANCE_ANTHROPIC_BASE_URL: 'sentinel-url',
    ACCEPTANCE_ANTHROPIC_MODEL: 'sentinel-model',
    dskey: 'ignored',
    dsurl: 'ignored',
  })
  assert.deepEqual(values, {
    ACCEPTANCE_ANTHROPIC_API_KEY: 'sentinel-key',
    ACCEPTANCE_ANTHROPIC_BASE_URL: 'sentinel-url',
    ACCEPTANCE_ANTHROPIC_MODEL: 'sentinel-model',
  })

  assert.throws(
    () => buildClaudeEnvValues({ ACCEPTANCE_ANTHROPIC_API_KEY: 'k' }),
    /ACCEPTANCE_ANTHROPIC_BASE_URL/,
  )
})

test('writeClaudeProviderEnv writes a 0600 file with only Anthropic keys', async () => {
  const root = mkdtempSync(join(tmpdir(), 'manual-seed-'))
  try {
    const path = await writeClaudeProviderEnv(root, {
      ACCEPTANCE_ANTHROPIC_API_KEY: 'sentinel-key',
      ACCEPTANCE_ANTHROPIC_BASE_URL: 'sentinel-url',
      ACCEPTANCE_ANTHROPIC_MODEL: 'sentinel-model',
      ACCEPTANCE_OPENAI_API_KEY: 'must-not-leak',
    })
    const contents = readFileSync(path, 'utf8')
    assert.match(contents, /ACCEPTANCE_ANTHROPIC_API_KEY=sentinel-key/)
    assert.doesNotMatch(contents, /OPENAI|dskey|dsurl/)
    assert.equal(statSync(path).mode & 0o077, 0, 'provider env file must not be group/other readable')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('seedManualAcceptance creates provider, two claude agents, repo, task and member comment', async () => {
  const calls = []
  const client = new ProductClient({
    serverUrl: 'http://127.0.0.1:41002',
    fetchImpl: async (url, init) => {
      const { pathname } = new URL(url)
      const body = JSON.parse(init.body)
      calls.push([pathname, body])
      if (pathname.endsWith('/modelProvider/create'))
        return Response.json({ id: 5, name: body.name })
      if (pathname.endsWith('/agent/create'))
        return Response.json({ id: calls.filter(([p]) => p.endsWith('/agent/create')).length, ...body })
      if (pathname.endsWith('/repo/create')) return Response.json({ id: 9, ...body })
      if (pathname.endsWith('/task/create')) return Response.json({ id: 12, ...body })
      if (pathname.endsWith('/comment/create')) return Response.json({ id: 13, ...body })
      return Response.json({ code: 'InvalidParams', message: `unexpected ${pathname}` }, { status: 400 })
    },
  })

  const seeded = await seedManualAcceptance({
    client,
    computerId: 3,
    fixtureRepoRoot: '/fixture/repo',
    providerConfig: { env: { OPENAI_API_KEY: 'irrelevant' } },
    taskTitle: '验收：智能体分配原子操作',
  })

  assert.deepEqual(seeded, {
    providerId: 5,
    executorAgentId: 1,
    reviewerAgentId: 2,
    repoId: 9,
    taskId: 12,
  })

  const methods = calls.map(([pathname]) => pathname.split('/api/')[1])
  assert.deepEqual(methods, [
    'modelProvider/create',
    'agent/create',
    'agent/create',
    'repo/create',
    'task/create',
    'comment/create',
  ])
  const agentCalls = calls.filter(([pathname]) => pathname.endsWith('/agent/create'))
  for (const [, body] of agentCalls) {
    assert.equal(body.runtimeType, 'claude')
    assert.equal(body.computerId, 3)
    assert.equal(body.providerId, 5)
  }
  assert.deepEqual(calls.find(([pathname]) => pathname.endsWith('/repo/create'))[1], {
    name: '验收代码库',
    repoType: 'local_path',
    computerId: 3,
    localPath: '/fixture/repo',
  })
  const commentBody = calls.find(([pathname]) => pathname.endsWith('/comment/create'))[1]
  assert.equal(commentBody.taskId, 12)
  assert.match(commentBody.content, /mention:\/\/agent\/1/)
  assert.match(commentBody.content, /mention:\/\/agent\/2/)
})

test('seedManualAcceptance output never contains provider values', async () => {
  const sentinelSecret = 'super-secret-credential-value'
  const client = new ProductClient({
    serverUrl: 'http://127.0.0.1:41003',
    fetchImpl: async (url, init) => {
      const { pathname } = new URL(url)
      const body = JSON.parse(init.body)
      if (pathname.endsWith('/modelProvider/create'))
        return Response.json({ id: 5, ...body })
      if (pathname.endsWith('/agent/create'))
        return Response.json({ id: calls.filter(([p]) => p.endsWith('/agent/create')).length, ...body })
      if (pathname.endsWith('/repo/create')) return Response.json({ id: 9, ...body })
      if (pathname.endsWith('/task/create')) return Response.json({ id: 12, ...body })
      if (pathname.endsWith('/comment/create')) return Response.json({ id: 13, ...body })
      return Response.json({}, { status: 400 })
    },
  })
  const calls = []
  const seeded = await seedManualAcceptance({
    client,
    computerId: 3,
    fixtureRepoRoot: '/fixture/repo',
    providerConfig: { env: { ANTHROPIC_AUTH_TOKEN: sentinelSecret, ANTHROPIC_MODEL: 'sentinel-model' } },
  })
  calls.push(JSON.stringify(seeded))
  for (const call of calls) {
    assert.ok(!call.includes(sentinelSecret))
    assert.ok(!call.includes('sentinel-model'))
  }
})
