import type { APIResponse } from '@playwright/test'
import {
  anchorComputer,
  expect,
  expectMutation,
  postRpc,
  rpc,
  runPrefix,
  test,
  webappUrl,
} from './fixtures'

interface AgentWireBody {
  id: number
  computerId: number
  name: string
  providerId: number | null
  builtinModel: string
  modelId: string | null
  modelApi: 'anthropic.messages' | 'openai.chat' | 'openai.responses' | null
  reasoningEffort: string | null
  toolsMode: 'native' | 'ptc' | null
  contextCompactionPercent: number | null
  description: string
  runtimeType: string
  order: number | null
  createdAt: number
  updatedAt: number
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
    toolsMode: null,
    contextCompactionPercent: null,
    runtimeType: 'claude',
    createdAt: expect.any(Number),
    updatedAt: expect.any(Number),
  })
  return body
}

test('Agent create, list, get, update, persistence, and delete use the real Computer', async ({
  page,
  request,
}, testInfo) => {
  test.setTimeout(60_000)
  await page.setViewportSize({ width: 390, height: 844 })
  const computer = await anchorComputer(request)
  const providerConfig = {
    apiKey: `${runPrefix}-agent-provider-key`,
    anthropicUrl: 'http://127.0.0.1:31001',
    modelId: 'st5-agent-model',
  }
  const name = '代码助手'
  const copiedName = '代码审查助手'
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
    (response) => response.url() === `${webappUrl}/api/agent/list`,
  )
  await page.goto('/agents')
  const initialListResponse = await initialListPromise
  expect(initialListResponse.status()).toBe(200)
  // 验收环境会播种 Agent；这里只确认本轮要创建的 Agent 还不存在。
  const initialListBody = (await initialListResponse.json()) as { items: Array<{ name: string }> }
  expect(initialListBody.items).not.toEqual(
    expect.arrayContaining([expect.objectContaining({ name })]),
  )

  await page.getByRole('button', { name: '创建智能体' }).click()
  await page.getByRole('button', { name: '选择电脑' }).click()
  const runtimeInfoPromise = page.waitForResponse(
    (response) => response.url() === `${webappUrl}/api/computer/runtimeInfo`,
  )
  await page.getByRole('button', { name: computer.name, exact: true }).click()
  const runtimeInfoResponse = await runtimeInfoPromise
  expect(runtimeInfoResponse.status()).toBe(200)
  const runtimeInfoBody = await runtimeInfoResponse.json()
  expect(runtimeInfoBody.items).toEqual(
    expect.arrayContaining([expect.objectContaining({ type: 'claude', registered: true })]),
  )

  await page.getByPlaceholder('例如：代码助手').fill(name)
  await page.getByPlaceholder('可选，智能体的描述信息').fill(initialDescription)
  await page.getByRole('button', { name: '选择编程引擎' }).click()
  const modelOptionsPromise = page.waitForResponse(
    (response) => response.url() === `${webappUrl}/api/agent/modelOptions`,
  )
  await page.getByText('Claude Code', { exact: true }).click()
  const modelOptionsResponse = await modelOptionsPromise
  expect(modelOptionsResponse.status()).toBe(200)
  expect(modelOptionsResponse.request().postDataJSON()).toEqual({
    computerId: computer.id,
    runtimeType: 'claude',
  })

  await page.getByRole('button', { name: '选择模型' }).click()
  const providerModelOption = page
    .getByRole('button', { name: new RegExp(`${runPrefix} Agent Provider`) })
    .first()
  await expect(providerModelOption).toBeVisible()
  await providerModelOption.scrollIntoViewIfNeeded()
  await testInfo.attach('agent-provider-model-picker', {
    body: await page.screenshot(),
    contentType: 'image/png',
  })
  await providerModelOption.click()
  await expect(page.getByText('选择模型', { exact: true })).toHaveCount(0)
  const readonlyModelApi = page.getByText('Anthropic Messages', { exact: true }).first()
  await expect(readonlyModelApi).toBeVisible()
  expect(await readonlyModelApi.evaluate((element) => element.tagName)).toBe('DIV')
  await readonlyModelApi.scrollIntoViewIfNeeded()
  await testInfo.attach('agent-single-model-api-readonly', {
    body: await page.screenshot(),
    contentType: 'image/png',
  })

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
    toolsMode: null,
    contextCompactionPercent: null,
    description: initialDescription,
    runtimeType: 'claude',
    order: null,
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
    (response) => response.url() === `${webappUrl}/api/agent/list`,
  )
  await page.goto('/agents')
  const createdListResponse = await createdListPromise
  expect(createdListResponse.status()).toBe(200)
  const createdListBody = await createdListResponse.json()
  // agent/list 在基础投影上追加 owner 状态与模型展示字段。
  expect(createdListBody.items).toEqual(
    expect.arrayContaining([
      {
        ...createBody,
        ownerStatus: 'active',
        modelKind: 'provider',
        modelName: providerConfig.modelId,
        modelProviderName: `${runPrefix} Agent Provider`,
      },
    ]),
  )
  await expect(page.getByRole('button', { name: `打开智能体 ${name}` })).toBeVisible()

  const getResponse = await postRpc(request, 'agent/get', { id })
  const getBody = await expectAgentResponse(getResponse, {
    id,
    computerId: computer.id,
    name,
    providerId,
    modelId: providerConfig.modelId,
    description: initialDescription,
    order: null,
  })

  const detailModelOptionsPromise = page.waitForResponse(
    (response) => response.url() === `${webappUrl}/api/agent/modelOptions`,
  )
  await page.getByRole('button', { name: `打开智能体 ${name}` }).click()
  await detailModelOptionsPromise
  await page.getByPlaceholder('可选，智能体的描述信息').fill(updatedDescription)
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

  // 编辑保存后留在 Agent 详情页
  await expect(page).toHaveURL(new RegExp('/agents/' + id + '$'))
  type PersistedListResult = {
    url: string
    status: number
    body: { items: AgentWireBody[] }
  }
  let resolvePersistedList: (result: PersistedListResult) => void = () => undefined
  let rejectPersistedList: (error: unknown) => void = () => undefined
  const persistedListPromise = new Promise<PersistedListResult>((resolve, reject) => {
    resolvePersistedList = resolve
    rejectPersistedList = reject
  })
  await page.route(
    `${webappUrl}/api/agent/list`,
    async (route) => {
      try {
        const upstream = await route.fetch()
        const text = await upstream.text()
        await route.fulfill({ response: upstream, body: text })
        resolvePersistedList({
          url: upstream.url(),
          status: upstream.status(),
          body: JSON.parse(text) as { items: AgentWireBody[] },
        })
      } catch (error) {
        rejectPersistedList(error)
        await route.abort()
      }
    },
    { times: 1 },
  )
  await page.reload()
  const persistedListResponse = await persistedListPromise
  expect(persistedListResponse.status).toBe(200)
  const persistedListBody = persistedListResponse.body
  // agent/list 在基础投影上追加 owner 状态与模型展示字段。
  expect(persistedListBody.items).toEqual(
    expect.arrayContaining([
      {
        ...updateBody,
        ownerStatus: 'active',
        modelKind: 'provider',
        modelName: providerConfig.modelId,
        modelProviderName: `${runPrefix} Agent Provider`,
      },
    ]),
  )
  // 保存后留在详情页，需显式回列表页再断言列表行
  await page.goto('/agents')
  await expect(page.getByRole('button', { name: `打开智能体 ${name}` })).toBeVisible()

  const persistedGetResponse = await postRpc(request, 'agent/get', { id })
  const persistedGetBody = await expectAgentResponse(persistedGetResponse, {
    id,
    computerId: computer.id,
    name,
    providerId,
    modelId: providerConfig.modelId,
    description: updatedDescription,
    order: null,
  })

  const persistedDetailModelOptionsPromise = page.waitForResponse(
    (response) => response.url() === `${webappUrl}/api/agent/modelOptions`,
  )
  await page.getByRole('button', { name: `打开智能体 ${name}` }).click()
  await persistedDetailModelOptionsPromise
  await expect(page.getByRole('button', { name: '复制智能体' })).toBeVisible()
  await expect(page.getByText(`智能体 ID：${id}`, { exact: true })).toBeVisible()
  await testInfo.attach('agent-edit-layout', {
    body: await page.screenshot(),
    contentType: 'image/png',
  })

  const copiedModelOptionsPromise = page.waitForResponse(
    (response) => response.url() === `${webappUrl}/api/agent/modelOptions`,
  )
  await page.getByRole('button', { name: '复制智能体' }).click()
  await expect(page).toHaveURL(/\/agents\/create$/)
  const copiedModelOptionsResponse = await copiedModelOptionsPromise
  expect(copiedModelOptionsResponse.status()).toBe(200)
  // 复制页先拉引擎能力；模型选择由 copySource 恢复，不再带 providerId 请求。
  expect(copiedModelOptionsResponse.request().postDataJSON()).toEqual({
    computerId: computer.id,
    runtimeType: 'claude',
  })

  const copiedNameInput = page.getByPlaceholder('例如：代码助手')
  await expect(copiedNameInput).toBeFocused()
  await expect(copiedNameInput).toHaveValue('')
  await expect(page.getByPlaceholder('可选，智能体的描述信息')).toHaveValue(updatedDescription)
  await expect(page.getByRole('spinbutton', { name: '排序' })).toHaveValue('')
  await expect(page.getByRole('button', { name: computer.name, exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Claude Code', exact: true })).toBeVisible()
  await expect(page.getByText(new RegExp(providerConfig.modelId))).toBeVisible()
  await testInfo.attach('agent-copy-create-layout', {
    body: await page.screenshot(),
    contentType: 'image/png',
  })

  await copiedNameInput.fill(copiedName)
  const copyCreateResponse = await expectMutation(page, 'agent/create', async () => {
    await page.getByRole('button', { name: '创建', exact: true }).click()
  })
  expect(copyCreateResponse.request().postDataJSON()).toEqual({
    name: copiedName,
    computerId: computer.id,
    providerId,
    builtinModel: '',
    modelId: providerConfig.modelId,
    modelApi: 'anthropic.messages',
    reasoningEffort: null,
    toolsMode: null,
    contextCompactionPercent: null,
    description: updatedDescription,
    runtimeType: 'claude',
    order: null,
  })
  const copied = (await copyCreateResponse.json()) as AgentWireBody
  expect(Number.isSafeInteger(copied.id) && copied.id > id).toBe(true)
  await expect(page).toHaveURL(new RegExp(`/agents/${copied.id}$`))
  await expect(page.getByRole('heading', { name: copiedName })).toBeVisible()

  await page.getByRole('button', { name: '删除', exact: true }).click()
  const copyDeleteResponse = await expectMutation(page, 'agent/delete', async () => {
    await page.getByRole('dialog').getByRole('button', { name: '删除', exact: true }).click()
  })
  expect(copyDeleteResponse.request().postDataJSON()).toEqual({ id: copied.id })
  expect(await copyDeleteResponse.json()).toEqual({ deleted: true })

  await expect(page).toHaveURL(/\/agents$/)
  await expect(page.getByRole('button', { name: `打开智能体 ${name}` })).toBeVisible()
  await page.getByRole('button', { name: `打开智能体 ${name}` }).click()
  await page.getByRole('button', { name: '删除', exact: true }).click()
  const deleteResponse = await expectMutation(page, 'agent/delete', async () => {
    await page.getByRole('dialog').getByRole('button', { name: '删除', exact: true }).click()
  })
  expect(deleteResponse.request().postDataJSON()).toEqual({ id })
  expect(await deleteResponse.json()).toEqual({ deleted: true })

  await expect(page).toHaveURL(/\/agents$/)
  type DeletedListResult = { url: string; status: number; body: { items: AgentWireBody[] } }
  let resolveDeletedList: (result: DeletedListResult) => void = () => undefined
  let rejectDeletedList: (error: unknown) => void = () => undefined
  const deletedListPromise = new Promise<DeletedListResult>((resolve, reject) => {
    resolveDeletedList = resolve
    rejectDeletedList = reject
  })
  await page.route(
    `${webappUrl}/api/agent/list`,
    async (route) => {
      try {
        const upstream = await route.fetch()
        const text = await upstream.text()
        await route.fulfill({ response: upstream, body: text })
        resolveDeletedList({
          url: upstream.url(),
          status: upstream.status(),
          body: JSON.parse(text) as { items: AgentWireBody[] },
        })
      } catch (error) {
        rejectDeletedList(error)
        await route.abort()
      }
    },
    { times: 1 },
  )
  await page.reload()
  const deletedListResponse = await deletedListPromise
  expect(deletedListResponse.status).toBe(200)
  // 保留播种 Agent；本轮创建的两个都必须从列表消失。
  const deletedNames = deletedListResponse.body.items.map((item) => item.name)
  expect(deletedNames).not.toContain(name)
  expect(deletedNames).not.toContain(copiedName)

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
            url: persistedListResponse.url,
            httpStatus: persistedListResponse.status,
            body: persistedListBody,
          },
          persistedGet: {
            url: persistedGetResponse.url(),
            httpStatus: persistedGetResponse.status(),
            body: persistedGetBody,
          },
          copyCreate: {
            url: copyCreateResponse.url(),
            httpStatus: copyCreateResponse.status(),
            body: copied,
          },
          copyDelete: {
            url: copyDeleteResponse.url(),
            httpStatus: copyDeleteResponse.status(),
          },
          delete: { url: deleteResponse.url(), httpStatus: deleteResponse.status() },
          deletedList: {
            url: deletedListResponse.url,
            httpStatus: deletedListResponse.status,
            body: deletedListResponse.body,
          },
        },
        null,
        2,
      ),
    ),
    contentType: 'application/json',
  })
})
