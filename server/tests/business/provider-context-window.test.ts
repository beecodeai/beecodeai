import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { createServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'
import { createTestDaemonTransport } from '../fixtures/daemon-transport.js'
import { humanHeaders, seedHumanSession } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

let root: string
let target: OpenTestDatabase
let server: Server
let baseUrl: string
let humanToken: string

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'provider-context-window-'))
  target = await openTestDatabase('provider_context_window')
  humanToken = await seedHumanSession(target.database, 'provider-context-window')
  const deps = createServerDependencies(target.database, {
    daemonTransport: createTestDaemonTransport(target.database),
    publicUrl: 'https://center.example.test',
    attachmentDir: join(root, 'attachments'),
  })
  server = createServer(
    toNodeHandler(buildApp({ deps, router: createRouter(), version: 'test' }), deps),
  )
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing address')
  baseUrl = `http://127.0.0.1:${address.port}`
})

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await target.cleanup()
  rmSync(root, { recursive: true, force: true })
})

async function rpc(method: string, params: unknown = {}) {
  const response = await fetch(`${baseUrl}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...humanHeaders(humanToken) },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}

it('returns raw model ids with parsed context windows', async () => {
  const created = await rpc('modelProvider/create', {
    name: 'P',
    apiKey: 'key',
    anthropicUrl: 'https://provider.example',
    models: [
      { id: 'deepseek-v4.1-flash[1m]' },
      { id: 'deepseek-v4.1-flash[700k]' },
      { id: 'deepseek-v4.1-flash[1.5m]' },
      { id: 'plain-model' },
      { id: 'deepseek-flash[1m]' },
      { id: 'bad[abc]' },
    ],
  })
  expect(created.response.status).toBe(200)
  const models = created.body.models as Array<{ id: string; contextWindow: number | null }>
  expect(models).toEqual([
    { id: 'deepseek-v4.1-flash[1m]', contextWindow: 1_000_000 },
    { id: 'deepseek-v4.1-flash[700k]', contextWindow: 700_000 },
    { id: 'deepseek-v4.1-flash[1.5m]', contextWindow: 1_500_000 },
    { id: 'plain-model', contextWindow: null },
    { id: 'deepseek-flash[1m]', contextWindow: 1_000_000 },
    { id: 'bad[abc]', contextWindow: null },
  ])

  const list = await rpc('modelProvider/list')
  const item = (list.body.items as Array<Record<string, unknown>>)[0]
  expect(item?.models).toEqual(models)
})
