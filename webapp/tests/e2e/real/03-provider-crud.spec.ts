import { createServer, type Server } from 'node:http'
import type { APIResponse, Page } from '@playwright/test'
import { anchorComputer, expect, postRpc, rpc, runPrefix, test, webappUrl } from './fixtures'

let upstream: Server
let upstreamUrl: string
let upstreamMode: 'success' | 'failure' = 'success'

test.beforeAll(async () => {
  upstream = createServer(async (req, res) => {
    for await (const _chunk of req) {
      // Consume the request body before replying.
    }
    if (upstreamMode === 'failure') {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'original provider error detail' } }))
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    if (req.url === '/v1/messages') {
      res.end(
        JSON.stringify({
          id: 'message-1',
          type: 'message',
          role: 'assistant',
          model: 'self-test-model',
          stop_reason: 'end_turn',
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
          content: [{ type: 'text', text: '收到' }],
        }),
      )
      return
    }
    if (req.url === '/v1/responses') {
      res.end(
        JSON.stringify({
          id: 'response-1',
          object: 'response',
          created_at: 1,
          status: 'completed',
          model: 'self-test-model',
          output: [
            {
              id: 'output-1',
              type: 'message',
              status: 'completed',
              role: 'assistant',
              content: [{ type: 'output_text', text: '收到', annotations: [] }],
            },
          ],
        }),
      )
      return
    }
    res.end(
      JSON.stringify({
        id: 'chat-1',
        object: 'chat.completion',
        created: 1,
        model: 'self-test-model',
        choices: [
          { index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '收到' } },
        ],
      }),
    )
  })
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve))
  const address = upstream.address()
  if (!address || typeof address === 'string') throw new Error('Provider upstream address missing')
  upstreamUrl = `http://127.0.0.1:${address.port}`
})

test.afterAll(async () => new Promise<void>((resolve) => upstream.close(() => resolve())))

type ModelApi = 'anthropic.messages' | 'openai.chat' | 'openai.responses'

interface ProviderListRow {
  id: number
  name: string
  modelApis: ModelApi[]
  models: Array<{ id: string; contextWindow: number | null }>
  order: number | null
  createdAt: number
  updatedAt: number
}

interface ProviderDetailRow extends ProviderListRow {
  anthropicUrl: string | null
  openaiUrl: string | null
  geminiUrl: string | null
  isSupportResponsesApi: boolean
  hasApiKey: boolean
}

async function captureMutation(page: Page, method: string, operation: () => Promise<void>) {
  const responsePromise = page.waitForResponse(
    (response) => response.url() === `${webappUrl}/api/${method}`,
  )
  await operation()
  const response = await responsePromise
  expect(response.status(), `${method} returned ${response.status()}`).toBe(200)
  return response
}

async function expectDrawerSettled(page: Page) {
  const drawer = page.locator('[data-vaul-drawer][data-state="open"]')
  await expect(drawer).toBeVisible()
  await expect
    .poll(async () => (await drawer.boundingBox())?.y ?? Number.POSITIVE_INFINITY)
    .toBeLessThan(650)
}

async function expectProviderDetail(
  response: APIResponse,
  expected: Omit<ProviderDetailRow, 'createdAt' | 'updatedAt'>,
) {
  expect(response.status()).toBe(200)
  const body = (await response.json()) as ProviderDetailRow
  expect(body).toEqual({
    ...expected,
    ownerUserId: expect.any(Number),
    ownerName: expect.any(String),
    createdAt: expect.any(Number),
    updatedAt: expect.any(Number),
  })
  return body
}

function field(page: Page, label: string) {
  return page.getByText(label, { exact: true }).locator('..')
}

test('Provider create, detail, update, persistence, consumers, and delete use the real Server', async ({
  page,
  request,
}, testInfo) => {
  const name = `${runPrefix} Provider`
  const apiKey = `${runPrefix}-provider-key`
  const anthropicUrl = upstreamUrl
  const openaiUrl = `${upstreamUrl}/v1`
  const models = [{ id: 'st5-real-model[128k]' }, { id: 'st5-secondary-model' }]
  // 服务端会把 [128k] 解析成 contextWindow；请求只带 id，响应多这一列。
  const modelRows = [
    { id: 'st5-real-model[128k]', contextWindow: 128000 },
    { id: 'st5-secondary-model', contextWindow: null },
  ]
  const modelApis: ModelApi[] = ['anthropic.messages', 'openai.chat', 'openai.responses']
  const computer = await anchorComputer(request)

  const initialListPromise = page.waitForResponse(
    (response) => response.url() === `${webappUrl}/api/modelProvider/list`,
  )
  await page.goto('/models')
  const initialListResponse = await initialListPromise
  expect(initialListResponse.status()).toBe(200)
  // 验收环境会播种 Provider；这里只确认本轮要创建的 Provider 还不存在。
  const initialListBody = await initialListResponse.json()
  expect(initialListBody.items).not.toEqual(
    expect.arrayContaining([expect.objectContaining({ name })]),
  )
  // 播种环境里列表非空，空态里的「创建模型配置」按钮不存在；直接进创建页。
  await page.goto('/models/create')

  await page.getByRole('textbox', { name: '名称*', exact: true }).fill(name)
  await page.locator('input[type="password"]').fill(apiKey)
  await field(page, 'Anthropic API 地址').getByRole('textbox').fill(anthropicUrl)
  await field(page, 'OpenAI API 地址').getByRole('textbox').fill(openaiUrl)
  await page.getByText('支持 OpenAI Responses API', { exact: true }).click()
  await page.getByPlaceholder(/每行一个模型/).fill(models.map((m) => m.id).join('\n'))
  await page.getByRole('spinbutton', { name: '排序' }).fill('11')

  await page.setViewportSize({ width: 360, height: 800 })
  await testInfo.attach('provider-create-mobile', {
    body: await page.screenshot(),
    contentType: 'image/png',
  })
  await page.setViewportSize({ width: 1280, height: 720 })

  await page.setViewportSize({ width: 360, height: 800 })
  await page.getByRole('button', { name: '自检', exact: true }).click()
  // 多台在线电脑时才需要先选电脑；验收环境只有一台在线电脑，会自动选中。
  const computerOption = page.getByRole('button', { name: computer.name })
  const modelOption = page.getByRole('option', { name: models[1]!.id, exact: true })
  await expect(modelOption.or(computerOption)).toBeVisible()
  if (await computerOption.isVisible()) await computerOption.click()
  await expect(modelOption).toBeVisible()
  await expectDrawerSettled(page)
  await testInfo.attach('provider-self-test-model-selection-mobile', {
    body: await page.screenshot(),
    contentType: 'image/png',
  })
  await page.setViewportSize({ width: 1280, height: 720 })
  const successfulSelfTest = await captureMutation(page, 'modelProvider/selfTest', async () => {
    await page.getByRole('option', { name: models[1]!.id, exact: true }).click()
  })
  expect(successfulSelfTest.request().postDataJSON()).toEqual({
    computerId: computer.id,
    apiKey,
    anthropicUrl,
    openaiUrl,
    geminiUrl: null,
    isSupportResponsesApi: true,
    modelId: models[1]!.id,
  })
  expect(await successfulSelfTest.json()).toMatchObject({
    results: [
      { modelApi: 'anthropic.messages', modelId: models[1]!.id, status: 'success' },
      { modelApi: 'openai.chat', modelId: models[1]!.id, status: 'success' },
      { modelApi: 'openai.responses', modelId: models[1]!.id, status: 'success' },
    ],
  })
  await expect(page.getByText('OpenAI Responses', { exact: true })).toBeVisible()
  await testInfo.attach('provider-unsaved-self-test-success', {
    body: await page.screenshot(),
    contentType: 'image/png',
  })
  await page.setViewportSize({ width: 360, height: 800 })
  await testInfo.attach('provider-unsaved-self-test-success-mobile', {
    body: await page.screenshot(),
    contentType: 'image/png',
  })
  await page.setViewportSize({ width: 1280, height: 720 })

  upstreamMode = 'failure'
  const failedSelfTest = await captureMutation(page, 'modelProvider/selfTest', async () => {
    await page.getByRole('button', { name: '重新自检' }).click()
  })
  expect(await failedSelfTest.json()).toMatchObject({
    results: [
      {
        modelApi: 'anthropic.messages',
        status: 'failed',
        error: { httpStatus: 400 },
      },
      { modelApi: 'openai.chat', status: 'failed', error: { httpStatus: 400 } },
      { modelApi: 'openai.responses', status: 'failed', error: { httpStatus: 400 } },
    ],
  })
  await expect(page.getByText(/original provider error detail/).first()).toBeVisible()
  await expect(page.getByRole('button', { name: '复制全部' })).toBeVisible()
  await testInfo.attach('provider-unsaved-self-test-failure', {
    body: await page.screenshot(),
    contentType: 'image/png',
  })
  await page.setViewportSize({ width: 360, height: 800 })
  await testInfo.attach('provider-unsaved-self-test-failure-mobile', {
    body: await page.screenshot(),
    contentType: 'image/png',
  })
  await page.setViewportSize({ width: 1280, height: 720 })
  upstreamMode = 'success'
  await page.keyboard.press('Escape')

  const createResponse = await captureMutation(page, 'modelProvider/create', async () => {
    await page.getByRole('button', { name: '创建', exact: true }).click()
  })
  expect(createResponse.request().postDataJSON()).toEqual({
    name,
    apiKey,
    anthropicUrl,
    openaiUrl,
    geminiUrl: null,
    isSupportResponsesApi: true,
    models,
    order: 11,
  })
  const created = (await createResponse.json()) as ProviderDetailRow
  const id = created.id
  expect(Number.isSafeInteger(id) && id > 0).toBe(true)
  expect(created).toEqual({
    id,
    name,
    ownerUserId: expect.any(Number),
    ownerName: expect.any(String),
    modelApis,
    models: modelRows,
    order: 11,
    anthropicUrl,
    openaiUrl,
    geminiUrl: null,
    isSupportResponsesApi: true,
    hasApiKey: true,
    createdAt: expect.any(Number),
    updatedAt: expect.any(Number),
  })
  expect(created).not.toHaveProperty('apiKey')
  await expect(page).toHaveURL(new RegExp(`/models/${id}/edit$`))

  const getResponse = await postRpc(request, 'modelProvider/get', { id })
  const getBody = await expectProviderDetail(getResponse, {
    id,
    name,
    modelApis,
    models: modelRows,
    order: 11,
    anthropicUrl,
    openaiUrl,
    geminiUrl: null,
    isSupportResponsesApi: true,
    hasApiKey: true,
  })
  const revealResponse = await postRpc(request, 'modelProvider/reveal', { id })
  expect(await revealResponse.json()).toMatchObject({ id, apiKey, hasApiKey: true })

  // 默认掩码：主动查看才取回库存密钥
  await expect(page.getByRole('button', { name: '查看', exact: true })).toBeVisible()
  await testInfo.attach('provider-api-key-masked', {
    body: await page.screenshot(),
    contentType: 'image/png',
  })
  await page.getByRole('button', { name: '查看', exact: true }).click()
  const keyInput = page.getByRole('textbox', { name: 'API Key*', exact: true })
  await expect(keyInput).toHaveAttribute('type', 'password')
  await expect(keyInput).toHaveValue(apiKey)
  await page.getByRole('button', { name: '显示API Key' }).click()
  await expect(keyInput).toHaveAttribute('type', 'text')
  await testInfo.attach('provider-api-key-visible', {
    body: await page.screenshot(),
    contentType: 'image/png',
  })
  await page.getByRole('button', { name: '隐藏API Key' }).click()

  const createdListPromise = page.waitForResponse(
    (response) => response.url() === `${webappUrl}/api/modelProvider/list`,
  )
  await page.goto('/models')
  const createdListResponse = await createdListPromise
  const createdListBody = await createdListResponse.json()
  // 播种 Provider 与这条并存；只校验本轮 Provider 的完整投影。
  expect(createdListBody.items).toEqual(
    expect.arrayContaining([
      {
        id,
        name,
        ownerUserId: expect.any(Number),
        ownerName: expect.any(String),
        modelApis,
        models: modelRows,
        order: 11,
        createdAt: expect.any(Number),
        updatedAt: expect.any(Number),
      },
    ]),
  )
  await expect(page.getByRole('button', { name: `打开模型 ${name}`, exact: true })).toBeVisible()
  await expect(page.getByText('2 个模型', { exact: true })).toBeVisible()
  await expect(page.locator('.animate-page-enter')).toHaveCSS('opacity', '1')
  await testInfo.attach('provider-models-page', {
    body: await page.screenshot(),
    contentType: 'image/png',
  })

  const profileListPromise = page.waitForResponse(
    (response) => response.url() === `${webappUrl}/api/modelProvider/list`,
  )
  await page.goto('/home?tab=profile')
  const profileListResponse = await profileListPromise
  expect(await profileListResponse.json()).toEqual(createdListBody)
  const profileModelsButton = page.getByRole('button', {
    name: '模型',
    exact: true,
  })
  await expect(
    profileModelsButton.getByText(String(createdListBody.items.length), { exact: true }),
  ).toBeVisible()
  await testInfo.attach('profile-provider-count', {
    body: await page.screenshot(),
    contentType: 'image/png',
  })

  const agentSelectorListPromise = page.waitForResponse(
    (response) => response.url() === `${webappUrl}/api/modelProvider/list`,
  )
  await page.goto('/agents/create')
  const agentSelectorListResponse = await agentSelectorListPromise
  expect(await agentSelectorListResponse.json()).toEqual(createdListBody)

  await page.goto('/models')
  await page.getByRole('button', { name: `打开模型 ${name}`, exact: true }).click()
  await field(page, '排序').getByRole('spinbutton').fill('7')
  await page.getByPlaceholder(/每行一个模型/).fill(models[0]!.id)
  const updateResponse = await captureMutation(page, 'modelProvider/update', async () => {
    await page.getByRole('button', { name: '保存', exact: true }).click()
  })
  expect(updateResponse.request().postDataJSON()).toEqual({
    id,
    name,
    anthropicUrl,
    openaiUrl,
    geminiUrl: null,
    isSupportResponsesApi: true,
    models: [models[0]],
    order: 7,
  })
  await expect(page).toHaveURL(new RegExp(`/models/${id}/edit$`))
  await expect(page.getByText('保存成功')).toBeVisible()
  await page.setViewportSize({ width: 360, height: 800 })
  await testInfo.attach('provider-save-stays-on-edit-mobile', {
    body: await page.screenshot(),
    contentType: 'image/png',
  })
  await page.setViewportSize({ width: 1280, height: 720 })

  const updatedGetResponse = await postRpc(request, 'modelProvider/get', { id })
  const updatedGetBody = await expectProviderDetail(updatedGetResponse, {
    id,
    name,
    modelApis,
    models: [modelRows[0]],
    order: 7,
    anthropicUrl,
    openaiUrl,
    geminiUrl: null,
    isSupportResponsesApi: true,
    hasApiKey: true,
  })

  await page.getByRole('button', { name: '返回' }).click()
  await expect(page).toHaveURL(/\/models$/)
  const persistedListPromise = page.waitForResponse(
    (response) => response.url() === `${webappUrl}/api/modelProvider/list`,
  )
  await page.reload()
  const persistedListResponse = await persistedListPromise
  // 播种 Provider 与这条并存；只校验本轮 Provider 的完整投影。
  expect((await persistedListResponse.json()).items).toEqual(
    expect.arrayContaining([
      {
        id,
        name,
        ownerUserId: expect.any(Number),
        ownerName: expect.any(String),
        modelApis,
        models: [modelRows[0]],
        order: 7,
        createdAt: expect.any(Number),
        updatedAt: expect.any(Number),
      },
    ]),
  )

  await page.getByRole('button', { name: `打开模型 ${name}`, exact: true }).click()
  const brokenAgent = await rpc<{ id: number }>(request, 'agent/create', {
    name: `${runPrefix} Broken Provider Agent`,
    computerId: computer.id,
    runtimeType: 'claude',
    providerId: id,
    modelId: models[0]!.id,
    modelApi: 'anthropic.messages',
  })
  await page.setViewportSize({ width: 360, height: 800 })
  await page.getByRole('button', { name: '删除', exact: true }).click()
  await expect(page.getByText(`删除「${name}」`)).toBeVisible()
  await expectDrawerSettled(page)
  await testInfo.attach('provider-delete-sheet-mobile', {
    body: await page.screenshot(),
    contentType: 'image/png',
  })
  await page.setViewportSize({ width: 1280, height: 720 })
  const deleteResponse = await captureMutation(page, 'modelProvider/delete', async () => {
    await page.getByRole('button', { name: '删除', exact: true }).last().click()
  })
  expect(deleteResponse.request().postDataJSON()).toEqual({ id })
  await expect(page).toHaveURL(/\/models$/)
  await expect(page.getByRole('button', { name: `打开模型 ${name}`, exact: true })).toHaveCount(0)

  const brokenAgentListPromise = page.waitForResponse(
    (response) => response.url() === `${webappUrl}/api/agent/list`,
  )
  await page.goto(`/agents/${brokenAgent.id}`)
  expect((await brokenAgentListPromise).status()).toBe(200)
  await expect(page.getByText(`自配模型配置不可用（请重新选择） · ${models[0]!.id}`)).toBeVisible()
  const descriptionInput = page.getByPlaceholder('可选，智能体的描述信息')
  const saveButton = page.getByRole('button', { name: '保存', exact: true })
  let brokenAgentUpdate: APIResponse | undefined
  // Page load fetches Computer, which re-triggers agent/list and re-syncs the
  // form state. Retry the edit until agent/update is actually dispatched so a background
  // refresh landing mid-edit cannot leave Save disabled forever.
  await expect(async () => {
    await descriptionInput.fill('坏引用仍可编辑非模型字段')
    await expect(descriptionInput).toHaveValue('坏引用仍可编辑非模型字段')
    const updateResponse = page.waitForResponse(
      (response) => response.url() === `${webappUrl}/api/agent/update`,
      { timeout: 5_000 },
    )
    await saveButton.click({ timeout: 3_000 })
    brokenAgentUpdate = await updateResponse
    expect(brokenAgentUpdate.status()).toBe(200)
  }).toPass({ timeout: 30_000 })
  expect(brokenAgentUpdate!.request().postDataJSON()).toEqual({
    id: brokenAgent.id,
    description: '坏引用仍可编辑非模型字段',
  })
  // 编辑保存后留在 Agent 详情页
  await expect(page).toHaveURL(new RegExp('/agents/' + brokenAgent.id + '$'))
  await page.goto(`/agents/${brokenAgent.id}`)
  await expect(page.getByText(`自配模型配置不可用（请重新选择） · ${models[0]!.id}`)).toBeVisible()
  await expect(page.getByPlaceholder('可选，智能体的描述信息')).toHaveValue(
    '坏引用仍可编辑非模型字段',
  )
  await page
    .getByText(`自配模型配置不可用（请重新选择） · ${models[0]!.id}`)
    .scrollIntoViewIfNeeded()
  await testInfo.attach('broken-provider-agent', {
    body: await page.screenshot(),
    contentType: 'image/png',
  })
  await rpc(request, 'agent/delete', { id: brokenAgent.id })

  await testInfo.attach('provider-wire-evidence', {
    body: Buffer.from(
      JSON.stringify(
        {
          providerId: id,
          create: {
            url: createResponse.url(),
            httpStatus: createResponse.status(),
          },
          get: {
            url: getResponse.url(),
            httpStatus: getResponse.status(),
            body: getBody,
          },
          update: {
            url: updateResponse.url(),
            httpStatus: updateResponse.status(),
          },
          updatedGet: {
            url: updatedGetResponse.url(),
            httpStatus: updatedGetResponse.status(),
            body: updatedGetBody,
          },
          delete: {
            url: deleteResponse.url(),
            httpStatus: deleteResponse.status(),
          },
        },
        null,
        2,
      ),
    ),
    contentType: 'application/json',
  })
})
