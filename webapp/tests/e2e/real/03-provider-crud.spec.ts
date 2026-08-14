import type { APIResponse } from '@playwright/test'
import { expect, expectMutation, runPrefix, serverUrl, test } from './fixtures'

interface ProviderWireBody {
  id: string
  env: Record<string, string>
  order: number | null
  createdAt: number
  updatedAt: number
}

function publicProviderFields(body: ProviderWireBody) {
  return {
    id: body.id,
    order: body.order,
    createdAt: body.createdAt,
    updatedAt: body.updatedAt,
  }
}

async function expectProviderResponse(response: APIResponse, id: string, order: number) {
  expect(response.status()).toBe(200)
  const body = (await response.json()) as ProviderWireBody
  expect(body).toEqual({
    id,
    env: {},
    order,
    createdAt: expect.any(Number),
    updatedAt: expect.any(Number),
  })
  return body
}

test('Provider create, detail, update, persistence, and delete use the real Server', async ({
  page,
}, testInfo) => {
  const id = `${runPrefix}-provider`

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

  await page.getByPlaceholder('my-provider').fill(id)
  await page.getByPlaceholder('留空则按 ID 排序').fill('11')
  const createResponse = await expectMutation(page, 'modelProvider/create', async () => {
    await page.getByRole('button', { name: '创建', exact: true }).click()
  })
  expect(createResponse.request().postDataJSON()).toEqual({ id, order: 11 })
  const createBody = await expectProviderResponse(createResponse, id, 11)

  await expect(page).toHaveURL(/\/models$/)
  await expect(page.getByRole('button', { name: new RegExp(id) })).toBeVisible()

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
        order: 11,
        createdAt: expect.any(Number),
        updatedAt: expect.any(Number),
      },
    ],
  })
  await expect(page.getByRole('button', { name: new RegExp(id) })).toBeVisible()

  const getResponsePromise = page.waitForResponse(
    (response) => response.url() === `${serverUrl}/api/modelProvider/get`,
  )
  await page.getByRole('button', { name: new RegExp(id) }).click()
  const getResponse = await getResponsePromise
  const getBody = await expectProviderResponse(getResponse, id, 11)

  await page.getByPlaceholder('留空则按 ID 排序').fill('7')
  const updateResponse = await expectMutation(page, 'modelProvider/update', async () => {
    await page.getByRole('button', { name: '保存', exact: true }).click()
  })
  expect(updateResponse.request().postDataJSON()).toEqual({ id, env: {}, order: 7 })
  const updateBody = await expectProviderResponse(updateResponse, id, 7)

  await expect(page).toHaveURL(/\/models$/)
  await expect(page.getByRole('button', { name: new RegExp(id) })).toBeVisible()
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
        order: 7,
        createdAt: expect.any(Number),
        updatedAt: expect.any(Number),
      },
    ],
  })
  await expect(page.getByRole('button', { name: new RegExp(id) })).toBeVisible()

  const persistedGetPromise = page.waitForResponse(
    (response) => response.url() === `${serverUrl}/api/modelProvider/get`,
  )
  await page.getByRole('button', { name: new RegExp(id) }).click()
  const persistedGetResponse = await persistedGetPromise
  const persistedGetBody = await expectProviderResponse(persistedGetResponse, id, 7)

  await page.getByRole('button', { name: '删除模型配置' }).click()
  await expect(page.getByRole('dialog')).toBeVisible()
  const deleteResponse = await expectMutation(page, 'modelProvider/delete', async () => {
    await page.getByRole('dialog').getByRole('button', { name: '删除', exact: true }).click()
  })
  expect(deleteResponse.request().postDataJSON()).toEqual({ id })
  expect(await deleteResponse.json()).toEqual({ deleted: true })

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
  await expect(page.getByText(id, { exact: true })).toHaveCount(0)
  await expect(page.getByText('暂无模型配置')).toBeVisible()

  await testInfo.attach('provider-wire-evidence', {
    body: Buffer.from(
      JSON.stringify(
        {
          providerId: id,
          create: {
            url: createResponse.url(),
            httpStatus: createResponse.status(),
            body: publicProviderFields(createBody),
          },
          get: {
            url: getResponse.url(),
            httpStatus: getResponse.status(),
            body: publicProviderFields(getBody),
          },
          update: {
            url: updateResponse.url(),
            httpStatus: updateResponse.status(),
            body: publicProviderFields(updateBody),
          },
          persistedGet: {
            url: persistedGetResponse.url(),
            httpStatus: persistedGetResponse.status(),
            body: publicProviderFields(persistedGetBody),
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
            body: { deleted: true },
          },
        },
        null,
        2,
      ),
    ),
    contentType: 'application/json',
  })
})
