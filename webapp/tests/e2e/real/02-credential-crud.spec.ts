import { expect, expectMutation, runPrefix, serverUrl, test } from './fixtures'

test('Credential create, update, persistence, and delete use the real Server', async ({
  page,
}, testInfo) => {
  const createdName = `${runPrefix} Credential`
  const updatedName = `${runPrefix} Credential Updated`
  const createdDescription = 'ST-5 public integration fixture'
  const updatedDescription = 'ST-5 persisted update'

  const initialListPromise = page.waitForResponse(
    (response) => response.url() === `${serverUrl}/api/credential/list`,
  )
  await page.goto('/credentials')
  const initialListResponse = await initialListPromise
  expect(initialListResponse.status()).toBe(200)
  const initialListBody = await initialListResponse.json()
  expect(initialListBody).toEqual({ items: [] })
  await expect(page.getByRole('heading', { name: '凭证' })).toBeVisible()
  await page.getByRole('button', { name: '创建凭证' }).click()

  await page.getByPlaceholder('GitHub Issues').fill(createdName)
  await page.getByPlaceholder('简短描述').fill(createdDescription)

  const credentialFileInput = page.locator('input[type="file"]')
  await credentialFileInput.setInputFiles({
    name: 'service-account.json',
    mimeType: 'application/json',
    buffer: Buffer.from('{"project":"beecodeai"}'),
  })
  await expect(page.locator('input[value="service-account.json"]')).toBeVisible()
  await page.getByTitle('删除').click()
  await expect(page.locator('input[value="service-account.json"]')).toHaveCount(0)
  await expect(page.getByText(/保存后删除/)).toHaveCount(0)

  // 再次选择同一个文件必须仍触发 change，并进入本地草稿。
  await credentialFileInput.setInputFiles({
    name: 'service-account.json',
    mimeType: 'application/json',
    buffer: Buffer.from('{"project":"beecodeai"}'),
  })
  await expect(page.locator('input[value="service-account.json"]')).toBeVisible()

  const createResponse = await expectMutation(page, 'credential/create', async () => {
    await page.getByRole('button', { name: '创建', exact: true }).click()
  })
  expect(createResponse.request().postDataJSON()).toEqual({
    name: createdName,
    description: createdDescription,
    instructions: '',
    envText: '',
    files: [
      {
        name: 'service-account.json',
        content: '{"project":"beecodeai"}',
        contentEncoding: 'utf8',
      },
    ],
  })
  const createBody = await createResponse.json()
  expect(createBody).toMatchObject({
    id: expect.any(Number),
    name: createdName,
    description: createdDescription,
  })
  const id = createBody.id as number
  expect(Number.isSafeInteger(id) && id > 0).toBe(true)

  await expect(page).toHaveURL(/\/credentials$/)
  await expect(page.getByText(createdName, { exact: true })).toBeVisible()
  await expect(page.getByText(createdDescription, { exact: true })).toBeVisible()

  const getResponsePromise = page.waitForResponse(
    (response) => response.url() === `${serverUrl}/api/credential/get`,
  )
  await page.getByRole('button', { name: createdName }).click()
  const getResponse = await getResponsePromise
  expect(getResponse.status()).toBe(200)
  expect(await getResponse.json()).toMatchObject({
    id,
    name: createdName,
    description: createdDescription,
    files: [
      {
        name: 'service-account.json',
        content: '{"project":"beecodeai"}',
        contentEncoding: 'utf8',
      },
    ],
  })

  await page.getByPlaceholder('GitHub Issues').fill(updatedName)
  await page.getByPlaceholder('简短描述').fill(updatedDescription)
  await page.getByTitle('删除').click()
  await expect(page.getByText('service-account.json（保存后删除）')).toBeVisible()
  const updateResponse = await expectMutation(page, 'credential/update', async () => {
    await page.getByRole('button', { name: '保存', exact: true }).click()
  })
  expect(updateResponse.request().postDataJSON()).toEqual({
    id,
    name: updatedName,
    description: updatedDescription,
    instructions: '',
    envText: '',
    files: [],
  })
  const updateBody = await updateResponse.json()
  expect(updateBody).toMatchObject({ id, name: updatedName, description: updatedDescription })

  await expect(page).toHaveURL(/\/credentials$/)
  await expect(page.getByText(updatedName, { exact: true })).toBeVisible()
  const updatedListPromise = page.waitForResponse(
    (response) => response.url() === `${serverUrl}/api/credential/list`,
  )
  await page.reload()
  const updatedListResponse = await updatedListPromise
  expect(updatedListResponse.status()).toBe(200)
  const updatedListBody = await updatedListResponse.json()
  expect(updatedListBody).toEqual({
    items: [
      {
        id,
        name: updatedName,
        description: updatedDescription,
        instructions: '',
        envConfigured: false,
        files: [],
        createdAt: expect.any(Number),
        updatedAt: expect.any(Number),
      },
    ],
  })
  await expect(page.getByText(updatedName, { exact: true })).toBeVisible()
  await expect(page.getByText(updatedDescription, { exact: true })).toBeVisible()
  await expect(page.getByText(createdName, { exact: true })).toHaveCount(0)

  const persistedGetPromise = page.waitForResponse(
    (response) => response.url() === `${serverUrl}/api/credential/get`,
  )
  await page.getByRole('button', { name: updatedName }).click()
  const persistedGet = await persistedGetPromise
  expect(persistedGet.status()).toBe(200)
  expect(await persistedGet.json()).toMatchObject({
    id,
    name: updatedName,
    description: updatedDescription,
  })

  await page.getByRole('button', { name: '删除凭证' }).click()
  const deleteSheet = page.getByRole('dialog')
  await expect(deleteSheet.getByText(`删除「${updatedName}」`)).toBeVisible()
  const deleteResponse = await expectMutation(page, 'credential/delete', async () => {
    await deleteSheet.getByRole('button', { name: '删除', exact: true }).click()
  })
  expect(deleteResponse.request().postDataJSON()).toEqual({ id })
  expect(await deleteResponse.json()).toEqual({ deleted: true })

  await expect(page).toHaveURL(/\/credentials$/)
  await expect(page.getByText('还没有凭证')).toBeVisible()
  const deletedListPromise = page.waitForResponse(
    (response) => response.url() === `${serverUrl}/api/credential/list`,
  )
  await page.reload()
  const deletedListResponse = await deletedListPromise
  expect(deletedListResponse.status()).toBe(200)
  const deletedListBody = await deletedListResponse.json()
  expect(deletedListBody).toEqual({ items: [] })
  await expect(page.getByText(updatedName, { exact: true })).toHaveCount(0)
  await expect(page.getByText('还没有凭证')).toBeVisible()

  await testInfo.attach('credential-wire-evidence', {
    body: Buffer.from(
      JSON.stringify(
        {
          credentialId: id,
          create: {
            url: createResponse.url(),
            httpStatus: createResponse.status(),
            body: createBody,
          },
          update: {
            url: updateResponse.url(),
            httpStatus: updateResponse.status(),
            body: updateBody,
          },
          list: {
            initial: {
              url: initialListResponse.url(),
              httpStatus: initialListResponse.status(),
              body: initialListBody,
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
