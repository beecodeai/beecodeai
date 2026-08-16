import type { APIResponse, Page } from '@playwright/test'
import { expect, runPrefix, serverUrl, test } from './fixtures'

interface ProviderWireBody {
  id: number
  name: string
  env: Record<string, string>
  order: number | null
  createdAt: number
  updatedAt: number
}

async function captureMutation(page: Page, method: string, operation: () => Promise<void>) {
  const responsePromise = page.waitForResponse(
    (response) => response.url() === `${serverUrl}/api/${method}`,
  )
  await operation()
  const response = await responsePromise
  expect(response.status(), `${method} returned ${response.status()}`).toBe(200)
  return response
}

async function expectProviderResponse(
  response: APIResponse,
  body: ProviderWireBody,
  id: number,
  name: string,
  env: Record<string, string>,
  order: number,
) {
  expect(response.status()).toBe(200)
  expect(body).toEqual({
    id,
    name,
    env,
    order,
    createdAt: expect.any(Number),
    updatedAt: expect.any(Number),
  })
  return body
}

test('Provider create, detail, update, persistence, and delete use the real Server', async ({
  page,
  request,
}, testInfo) => {
  const name = `${runPrefix} Provider`
  const env = { ANTHROPIC_MODEL: 'st5-real-model[128k]' }

  const initialListPromise = page.waitForResponse(
    (response) => response.url() === `${serverUrl}/api/modelProvider/list`,
  )
  await page.goto('/models')
  const initialListResponse = await initialListPromise
  expect(initialListResponse.status()).toBe(200)
  const initialListBody = await initialListResponse.json()
  expect(initialListBody).toEqual({ items: [] })
  await expect(page.getByText('暂无模型配置')).toBeVisible()
  await page.getByRole('button', { name: '创建模型配置' }).click()

  await page.getByPlaceholder('例如：Claude 主模型').fill(name)
  await page.getByPlaceholder('留空则按 ID 排序').fill('11')
  await page
    .getByRole('heading', { name: 'Anthropic 协议' })
    .locator('xpath=../..')
    .getByRole('textbox')
    .last()
    .fill(env.ANTHROPIC_MODEL)
  const createResponse = await captureMutation(page, 'modelProvider/create', async () => {
    await page.getByRole('button', { name: '创建', exact: true }).click()
  })
  expect(createResponse.request().postDataJSON()).toEqual({ name, env, order: 11 })
  const created = (await createResponse.json()) as ProviderWireBody
  const id = created.id
  expect(Number.isSafeInteger(id) && id > 0).toBe(true)
  const createdGetResponse = await request.post(`${serverUrl}/api/modelProvider/get`, {
    data: { id },
  })
  const createBody = await expectProviderResponse(
    createdGetResponse,
    (await createdGetResponse.json()) as ProviderWireBody,
    id,
    name,
    env,
    11,
  )

  await expect(page).toHaveURL(/\/models$/)
  await expect(page.getByRole('button', { name: `打开模型 ${id}`, exact: true })).toBeVisible()

  const createdListPromise = page.waitForResponse(
    (response) => response.url() === `${serverUrl}/api/modelProvider/list`,
  )
  await page.reload()
  const createdListResponse = await createdListPromise
  expect(createdListResponse.status()).toBe(200)
  const createdListBody = await createdListResponse.json()
  expect(createdListBody).toEqual({
    items: [
      {
        id,
        name,
        env,
        order: 11,
        createdAt: expect.any(Number),
        updatedAt: expect.any(Number),
      },
    ],
  })
  await expect(page.getByRole('button', { name: `打开模型 ${id}`, exact: true })).toBeVisible()
  await expect(page.getByText('st5-real-model', { exact: true })).toBeVisible()
  await testInfo.attach('provider-models-page', {
    body: await page.screenshot(),
    contentType: 'image/png',
  })

  const profileListPromise = page.waitForResponse(
    (response) => response.url() === `${serverUrl}/api/modelProvider/list`,
  )
  await page.goto('/home?tab=profile')
  const profileListResponse = await profileListPromise
  expect(profileListResponse.status()).toBe(200)
  expect(await profileListResponse.json()).toEqual(createdListBody)
  const profileModelsButton = page.getByRole('button', { name: '模型', exact: true })
  await expect(profileModelsButton).toBeVisible()
  await expect(profileModelsButton.getByText('1', { exact: true })).toBeVisible()
  await testInfo.attach('provider-profile-page', {
    body: await page.screenshot(),
    contentType: 'image/png',
  })

  const agentSelectorListPromise = page.waitForResponse(
    (response) => response.url() === `${serverUrl}/api/modelProvider/list`,
  )
  await page.goto('/agents/create')
  const agentSelectorListResponse = await agentSelectorListPromise
  expect(agentSelectorListResponse.status()).toBe(200)
  expect(await agentSelectorListResponse.json()).toEqual(createdListBody)
  await page.getByRole('button', { name: '选择模型' }).click()
  await expect(
    page.getByRole('button', { name: new RegExp(`${name}.*st5-real-model`) }),
  ).toBeVisible()

  const sessionListPromise = page.waitForResponse(
    (response) => response.url() === `${serverUrl}/api/modelProvider/list`,
  )
  await page.goto('/home/tasks/999999/sessions/999999')
  const sessionListResponse = await sessionListPromise
  expect(sessionListResponse.status()).toBe(200)
  expect(await sessionListResponse.json()).toEqual(createdListBody)
  await expect(page.getByText('暂无消息')).toBeVisible()
  await testInfo.attach('provider-session-page', {
    body: await page.screenshot(),
    contentType: 'image/png',
  })

  await page.goto('/models')
  await page.getByRole('button', { name: `打开模型 ${id}`, exact: true }).click()
  const copyListPromise = page.waitForResponse(
    (response) => response.url() === `${serverUrl}/api/modelProvider/list`,
  )
  await page.getByRole('button', { name: '创建副本' }).click()
  const copyListResponse = await copyListPromise
  expect(copyListResponse.status()).toBe(200)
  expect(await copyListResponse.json()).toEqual(createdListBody)
  await expect(page.getByText('创建模型')).toBeVisible()
  await expect(
    page
      .getByRole('heading', { name: 'Anthropic 协议' })
      .locator('xpath=../..')
      .getByRole('textbox')
      .last(),
  ).toHaveValue(env.ANTHROPIC_MODEL)
  await testInfo.attach('provider-copy-page', {
    body: await page.screenshot(),
    contentType: 'image/png',
  })

  const getResponse = await request.post(`${serverUrl}/api/modelProvider/get`, { data: { id } })
  const getBody = await expectProviderResponse(
    getResponse,
    (await getResponse.json()) as ProviderWireBody,
    id,
    name,
    env,
    11,
  )
  await page.goto('/models')
  await page.getByRole('button', { name: `打开模型 ${id}`, exact: true }).click()

  await page.getByPlaceholder('留空则按 ID 排序').fill('7')
  const updateResponse = await captureMutation(page, 'modelProvider/update', async () => {
    await page.getByRole('button', { name: '保存', exact: true }).click()
  })
  expect(updateResponse.request().postDataJSON()).toEqual({ id, name, env, order: 7 })
  const updatedGetResponse = await request.post(`${serverUrl}/api/modelProvider/get`, {
    data: { id },
  })
  const updateBody = await expectProviderResponse(
    updatedGetResponse,
    (await updatedGetResponse.json()) as ProviderWireBody,
    id,
    name,
    env,
    7,
  )

  await expect(page).toHaveURL(/\/models$/)
  await expect(page.getByRole('button', { name: `打开模型 ${id}`, exact: true })).toBeVisible()
  const updatedListPromise = page.waitForResponse(
    (response) => response.url() === `${serverUrl}/api/modelProvider/list`,
  )
  await page.reload()
  const updatedListResponse = await updatedListPromise
  expect(updatedListResponse.status()).toBe(200)
  const updatedListBody = await updatedListResponse.json()
  expect(updatedListBody).toEqual({
    items: [
      {
        id,
        name,
        env,
        order: 7,
        createdAt: expect.any(Number),
        updatedAt: expect.any(Number),
      },
    ],
  })
  await expect(page.getByRole('button', { name: `打开模型 ${id}`, exact: true })).toBeVisible()

  const persistedGetResponse = await request.post(`${serverUrl}/api/modelProvider/get`, {
    data: { id },
  })
  const persistedGetBody = await expectProviderResponse(
    persistedGetResponse,
    (await persistedGetResponse.json()) as ProviderWireBody,
    id,
    name,
    env,
    7,
  )
  await page.getByRole('button', { name: `打开模型 ${id}`, exact: true }).click()

  await page.getByRole('button', { name: '删除模型配置' }).click()
  await expect(page.getByRole('dialog')).toBeVisible()
  const deleteResponse = await captureMutation(page, 'modelProvider/delete', async () => {
    await page.getByRole('dialog').getByRole('button', { name: '删除', exact: true }).click()
  })
  expect(deleteResponse.request().postDataJSON()).toEqual({ id })

  await expect(page).toHaveURL(/\/models$/)
  await expect(page.getByText('暂无模型配置')).toBeVisible()
  const deletedListPromise = page.waitForResponse(
    (response) => response.url() === `${serverUrl}/api/modelProvider/list`,
  )
  await page.reload()
  const deletedListResponse = await deletedListPromise
  expect(deletedListResponse.status()).toBe(200)
  const deletedListBody = await deletedListResponse.json()
  expect(deletedListBody).toEqual({ items: [] })
  await expect(page.getByText(name, { exact: true })).toHaveCount(0)
  await expect(page.getByText('暂无模型配置')).toBeVisible()

  await testInfo.attach('provider-wire-evidence', {
    body: Buffer.from(
      JSON.stringify(
        {
          providerId: id,
          create: {
            url: createResponse.url(),
            httpStatus: createResponse.status(),
            request: createResponse.request().postDataJSON(),
          },
          createdGet: {
            url: createdGetResponse.url(),
            httpStatus: createdGetResponse.status(),
            body: createBody,
          },
          get: {
            url: getResponse.url(),
            httpStatus: getResponse.status(),
            body: getBody,
          },
          update: {
            url: updateResponse.url(),
            httpStatus: updateResponse.status(),
            request: updateResponse.request().postDataJSON(),
          },
          updatedGet: {
            url: updatedGetResponse.url(),
            httpStatus: updatedGetResponse.status(),
            body: updateBody,
          },
          persistedGet: {
            url: persistedGetResponse.url(),
            httpStatus: persistedGetResponse.status(),
            body: persistedGetBody,
          },
          consumers: {
            profile: {
              url: profileListResponse.url(),
              httpStatus: profileListResponse.status(),
              body: createdListBody,
            },
            agentSelector: {
              url: agentSelectorListResponse.url(),
              httpStatus: agentSelectorListResponse.status(),
              body: createdListBody,
            },
            session: {
              url: sessionListResponse.url(),
              httpStatus: sessionListResponse.status(),
              body: createdListBody,
            },
            copy: {
              url: copyListResponse.url(),
              httpStatus: copyListResponse.status(),
              body: createdListBody,
            },
          },
          list: {
            initial: {
              url: initialListResponse.url(),
              httpStatus: initialListResponse.status(),
              body: initialListBody,
            },
            afterCreateReload: {
              url: createdListResponse.url(),
              httpStatus: createdListResponse.status(),
              body: createdListBody,
            },
            afterUpdateReload: {
              url: updatedListResponse.url(),
              httpStatus: updatedListResponse.status(),
              body: updatedListBody,
            },
            afterDeleteReload: {
              url: deletedListResponse.url(),
              httpStatus: deletedListResponse.status(),
              body: deletedListBody,
            },
          },
          delete: {
            url: deleteResponse.url(),
            httpStatus: deleteResponse.status(),
            request: deleteResponse.request().postDataJSON(),
          },
        },
        null,
        2,
      ),
    ),
    contentType: 'application/json',
  })
})
