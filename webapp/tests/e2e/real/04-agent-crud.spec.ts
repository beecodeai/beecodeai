import { readFile } from 'node:fs/promises'
import type { APIResponse } from '@playwright/test'
import { anchorComputer, expect, expectMutation, rpc, runPrefix, serverUrl, test } from './fixtures'

async function anthropicProvider() {
  const envFile = process.env.ST5_ACCEPTANCE_ENV_FILE
  if (!envFile) throw new Error('ST5_ACCEPTANCE_ENV_FILE is required')
  const values = new Map<string, string>()
  for (const line of (await readFile(envFile, 'utf8')).split(/\r?\n/u)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const separator = trimmed.indexOf('=')
    if (separator < 1) throw new Error('Invalid acceptance env line')
    values.set(trimmed.slice(0, separator).trim(), trimmed.slice(separator + 1).trim())
  }
  const required = (name: string) => {
    const value = values.get(name)
    if (!value) throw new Error(`Missing acceptance configuration: ${name}`)
    return value
  }
  return {
    apiKey: required('ACCEPTANCE_ANTHROPIC_API_KEY'),
    anthropicUrl: required('ACCEPTANCE_ANTHROPIC_BASE_URL'),
    modelId: required('ACCEPTANCE_ANTHROPIC_MODEL'),
  }
}

interface AgentWireBody {
  id: number
  computerId: number
  name: string
  providerId: number | null
  builtinModel: string
  modelId: string | null
  modelApi: 'anthropic.messages' | 'openai.chat' | 'openai.responses' | null
  reasoningEffort: string | null
  memoryPoolId: number
  description: string
  runtimeType: string
  order: number | null
  createdAt: number
  updatedAt: number
  deletedAt: number | null
}

async function expectAgentResponse(
  response: APIResponse,
  expected: {
    id: number
    computerId: number
    name: string
    providerId: number
    modelId: string
    description: string
    order: number | null
  },
) {
  expect(response.status()).toBe(200)
  const body = (await response.json()) as AgentWireBody
  expect(body).toEqual({
    ...expected,
    builtinModel: '',
    modelId: expected.modelId,
    modelApi: 'anthropic.messages',
    reasoningEffort: null,
    memoryPoolId: expect.any(Number),
    runtimeType: 'claude',
    createdAt: expect.any(Number),
    updatedAt: expect.any(Number),
    deletedAt: null,
  })
  return body
}

test('Agent create, list, get, update, persistence, and delete use the real Computer', async ({
  page,
  request,
}, testInfo) => {
  const computer = await anchorComputer(request)
  const providerConfig = await anthropicProvider()
  const name = `${runPrefix} Agent`
  const provider = await rpc<{ id: number }>(request, 'modelProvider/create', {
    name: `${runPrefix} Agent Provider`,
    apiKey: providerConfig.apiKey,
    anthropicUrl: providerConfig.anthropicUrl,
    models: [{ id: providerConfig.modelId }],
    order: 23,
  })
  const providerId = provider.id
  const initialDescription = 'ST-5 real Agent'
  const updatedDescription = 'ST-5 real Agent updated'

  const initialListPromise = page.waitForResponse(
    (response) => response.url() === `${serverUrl}/api/agent/list`,
  )
  await page.goto('/agents')
  const initialListResponse = await initialListPromise
  expect(initialListResponse.status()).toBe(200)
  expect(await initialListResponse.json()).toEqual({ items: [] })
  await expect(page.getByText('还没有 Agent，点击右上角创建')).toBeVisible()

  await page.getByRole('button', { name: '创建 Agent' }).click()
  await page.getByRole('button', { name: '选择 Computer' }).click()
  const runtimeInfoPromise = page.waitForResponse(
    (response) => response.url() === `${serverUrl}/api/computer/runtimeInfo`,
  )
  await page.getByRole('button', { name: computer.name, exact: true }).click()
  const runtimeInfoResponse = await runtimeInfoPromise
  expect(runtimeInfoResponse.status()).toBe(200)
  const runtimeInfoBody = await runtimeInfoResponse.json()
  expect(runtimeInfoBody.items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ type: 'claude', name: 'Claude Code', registered: true }),
    ]),
  )

  await page.getByPlaceholder('例如：代码助手').fill(name)
  await page.getByPlaceholder('可选，Agent 的描述信息').fill(initialDescription)
  await page.getByRole('button', { name: '选择 Runtime' }).click()
  const modelOptionsPromise = page.waitForResponse(
    (response) => response.url() === `${serverUrl}/api/agent/modelOptions`,
  )
  await page.getByText('Claude Code', { exact: true }).click()
  const modelOptionsResponse = await modelOptionsPromise
  expect(modelOptionsResponse.status()).toBe(200)
  expect(modelOptionsResponse.request().postDataJSON()).toEqual({
    computerId: computer.id,
    runtimeType: 'claude',
  })

  await page.getByRole('button', { name: '选择模型' }).click()
  await page
    .getByRole('button', { name: new RegExp(`${runPrefix} Agent Provider`) })
    .first()
    .click()

  const createResponse = await expectMutation(page, 'agent/create', async () => {
    await page.getByRole('button', { name: '创建', exact: true }).click()
  })
  expect(createResponse.request().postDataJSON()).toEqual({
    name,
    computerId: computer.id,
    providerId,
    builtinModel: '',
    modelId: providerConfig.modelId,
    modelApi: 'anthropic.messages',
    reasoningEffort: null,
    description: initialDescription,
    runtimeType: 'claude',
  })
  const created = (await createResponse.json()) as AgentWireBody
  const id = created.id
  expect(Number.isSafeInteger(id) && id > 0).toBe(true)
  const createBody = await expectAgentResponse(createResponse, {
    id,
    computerId: computer.id,
    name,
    providerId,
    modelId: providerConfig.modelId,
    description: initialDescription,
    order: null,
  })
  await expect(page).toHaveURL(new RegExp(`/agents/${id}$`))
  await expect(page.getByRole('heading', { name })).toBeVisible()

  const createdListPromise = page.waitForResponse(
    (response) => response.url() === `${serverUrl}/api/agent/list`,
  )
  await page.goto('/agents')
  const createdListResponse = await createdListPromise
  expect(createdListResponse.status()).toBe(200)
  const createdListBody = await createdListResponse.json()
  expect(createdListBody).toEqual({ items: [createBody] })
  await expect(page.getByRole('button', { name: `打开 Agent ${name}` })).toBeVisible()

  const getResponse = await request.post(`${serverUrl}/api/agent/get`, { data: { id } })
  const getBody = await expectAgentResponse(getResponse, {
    id,
    computerId: computer.id,
    name,
    providerId,
    modelId: providerConfig.modelId,
    description: initialDescription,
    order: null,
  })

  await page.getByRole('button', { name: `打开 Agent ${name}` }).click()
  await page.getByPlaceholder('可选，Agent 的描述信息').fill(updatedDescription)
  const updateResponse = await expectMutation(page, 'agent/update', async () => {
    await page.getByRole('button', { name: '保存', exact: true }).click()
  })
  expect(updateResponse.request().postDataJSON()).toEqual({
    id,
    description: updatedDescription,
  })
  const updateBody = await expectAgentResponse(updateResponse, {
    id,
    computerId: computer.id,
    name,
    providerId,
    modelId: providerConfig.modelId,
    description: updatedDescription,
    order: null,
  })

  await expect(page).toHaveURL(/\/agents$/)
  const persistedListPromise = page.waitForResponse(
    (response) => response.url() === `${serverUrl}/api/agent/list`,
  )
  await page.reload()
  const persistedListResponse = await persistedListPromise
  expect(persistedListResponse.status()).toBe(200)
  const persistedListBody = await persistedListResponse.json()
  expect(persistedListBody).toEqual({ items: [updateBody] })
  await expect(page.getByRole('button', { name: `打开 Agent ${name}` })).toBeVisible()

  const persistedGetResponse = await request.post(`${serverUrl}/api/agent/get`, { data: { id } })
  const persistedGetBody = await expectAgentResponse(persistedGetResponse, {
    id,
    computerId: computer.id,
    name,
    providerId,
    modelId: providerConfig.modelId,
    description: updatedDescription,
    order: null,
  })

  await page.getByRole('button', { name: `打开 Agent ${name}` }).click()
  page.once('dialog', (dialog) => dialog.accept())
  const deleteResponse = await expectMutation(page, 'agent/delete', async () => {
    await page.getByRole('button', { name: '删除 Agent' }).click()
  })
  expect(deleteResponse.request().postDataJSON()).toEqual({ id })
  expect(await deleteResponse.json()).toEqual({ deleted: true })

  await expect(page).toHaveURL(/\/agents$/)
  const deletedListPromise = page.waitForResponse(
    (response) => response.url() === `${serverUrl}/api/agent/list`,
  )
  await page.reload()
  const deletedListResponse = await deletedListPromise
  expect(deletedListResponse.status()).toBe(200)
  const deletedListBody = await deletedListResponse.json()
  expect(deletedListBody).toEqual({ items: [] })
  await expect(page.getByText('还没有 Agent，点击右上角创建')).toBeVisible()

  await rpc(request, 'modelProvider/delete', { id: providerId })

  await testInfo.attach('agent-wire-evidence', {
    body: Buffer.from(
      JSON.stringify(
        {
          agentId: id,
          computerId: computer.id,
          runtimeInfo: {
            url: runtimeInfoResponse.url(),
            httpStatus: runtimeInfoResponse.status(),
          },
          agentModelOptions: {
            url: modelOptionsResponse.url(),
            httpStatus: modelOptionsResponse.status(),
            request: modelOptionsResponse.request().postDataJSON(),
          },
          create: {
            url: createResponse.url(),
            httpStatus: createResponse.status(),
            body: createBody,
          },
          createdList: {
            url: createdListResponse.url(),
            httpStatus: createdListResponse.status(),
            body: createdListBody,
          },
          get: { url: getResponse.url(), httpStatus: getResponse.status(), body: getBody },
          update: {
            url: updateResponse.url(),
            httpStatus: updateResponse.status(),
            body: updateBody,
          },
          persistedList: {
            url: persistedListResponse.url(),
            httpStatus: persistedListResponse.status(),
            body: persistedListBody,
          },
          persistedGet: {
            url: persistedGetResponse.url(),
            httpStatus: persistedGetResponse.status(),
            body: persistedGetBody,
          },
          delete: { url: deleteResponse.url(), httpStatus: deleteResponse.status() },
          deletedList: {
            url: deletedListResponse.url(),
            httpStatus: deletedListResponse.status(),
            body: deletedListBody,
          },
        },
        null,
        2,
      ),
    ),
    contentType: 'application/json',
  })
})
