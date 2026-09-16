import { expect, expectMutation, rpc, runPrefix, test } from './fixtures'

test('Credential management is scoped to a Repo and reads back from the real Server', async ({
  page,
  request,
}, testInfo) => {
  const createdName = `${runPrefix} Credential`
  const updatedName = `${runPrefix} Credential Updated`
  const createdDescription = 'ST-5 public integration fixture'
  const updatedDescription = 'ST-5 persisted update'
  const repoName = `${runPrefix} Credential Repo`
  const copyRepoName = `${runPrefix} Credential Repo Copy`

  // 凭证归属代码库，先建两个不依赖 Computer 的「临时目录」代码库
  const repo = await rpc<{ id: number }>(request, 'repo/create', {
    name: repoName,
    repoType: 'empty',
  })
  const copyRepo = await rpc<{ id: number }>(request, 'repo/create', {
    name: copyRepoName,
    repoType: 'empty',
  })

  // 从代码库卡片的「凭证」入口进入该代码库的凭证列表
  await page.goto('/repos')
  await expect(page.getByText(repoName, { exact: true })).toBeVisible()
  await page.getByRole('button', { name: `管理凭证 ${repoName}`, exact: true }).click()
  await expect(page).toHaveURL(new RegExp(`/repos/${repo.id}/credentials$`))
  await expect(page.getByText(`代码库：${repoName}`)).toBeVisible()
  await expect(page.getByText('该代码库还没有凭证')).toBeVisible()

  // 新建：归属代码库由代码库入口预填
  await page.getByRole('button', { name: '创建凭证' }).click()
  await expect(page).toHaveURL(new RegExp(`/repos/${repo.id}/credentials/create$`))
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
    autoMaterialize: false,
    repoId: repo.id,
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
    repoId: repo.id,
  })
  const id = createBody.id as number
  expect(Number.isSafeInteger(id) && id > 0).toBe(true)

  // 保存后回到该代码库的凭证列表
  await expect(page).toHaveURL(new RegExp(`/repos/${repo.id}/credentials$`))
  await expect(page.getByText(createdName, { exact: true })).toBeVisible()
  await expect(page.getByText(createdDescription, { exact: true })).toBeVisible()

  // 编辑：内容完整读回，清空文件后统一保存
  const getResponsePromise = page.waitForResponse((response) =>
    response.url().endsWith('/api/credential/get'),
  )
  await page.getByText(createdName, { exact: true }).click()
  await expect(page).toHaveURL(new RegExp(`/credentials/${id}/edit$`))
  const getResponse = await getResponsePromise
  expect(getResponse.status()).toBe(200)
  expect(await getResponse.json()).toMatchObject({
    id,
    name: createdName,
    description: createdDescription,
    repoId: repo.id,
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
    autoMaterialize: false,
    repoId: repo.id,
    files: [],
  })
  await expect(page).toHaveURL(new RegExp(`/repos/${repo.id}/credentials$`))
  await expect(page.getByText(updatedName, { exact: true })).toBeVisible()
  await expect(page.getByText(createdName, { exact: true })).toHaveCount(0)

  // 复制到另一个代码库：标题栏「复制」入口 + 目标代码库 bottom sheet
  await page.getByText(updatedName, { exact: true }).click()
  await expect(page).toHaveURL(new RegExp(`/credentials/${id}/edit$`))
  await page.getByRole('button', { name: '复制到其他代码库' }).click()
  await expect(page).toHaveURL(new RegExp(`/credentials/${id}/copy$`))
  await page.getByRole('button', { name: '请选择代码库', exact: true }).click()
  await expect(
    page.getByRole('button', { name: `${repoName} 当前代码库`, exact: true }),
  ).toBeDisabled()
  await page.getByRole('button', { name: copyRepoName, exact: true }).click()
  const copyResponse = await expectMutation(page, 'credential/copy', async () => {
    await page.getByRole('button', { name: '复制', exact: true }).click()
  })
  expect(copyResponse.request().postDataJSON()).toEqual({
    id,
    repoId: copyRepo.id,
    name: `${updatedName} (副本)`,
    autoMaterialize: false,
  })
  const copyBody = await copyResponse.json()
  await expect(page).toHaveURL(new RegExp(`/repos/${copyRepo.id}/credentials$`))
  await expect(page.getByText(`${updatedName} (副本)`, { exact: true })).toBeVisible()

  // 删除复制出来的凭证
  await page.getByText(`${updatedName} (副本)`, { exact: true }).click()
  await page.getByRole('button', { name: '删除凭证' }).click()
  const copyDeleteSheet = page.getByRole('dialog')
  await expect(copyDeleteSheet.getByText(`删除「${updatedName} (副本)」`)).toBeVisible()
  const copyDeleteResponse = await expectMutation(page, 'credential/delete', async () => {
    await copyDeleteSheet.getByRole('button', { name: '删除', exact: true }).click()
  })
  expect(copyDeleteResponse.request().postDataJSON()).toEqual({
    id: copyBody.id,
  })
  await expect(page).toHaveURL(new RegExp(`/repos/${copyRepo.id}/credentials$`))
  await expect(page.getByText('该代码库还没有凭证')).toBeVisible()

  // 删除原凭证，并回读 Server 确认归属 Repo 的凭证为空
  await page.goto(`/repos/${repo.id}/credentials`)
  await page.getByText(updatedName, { exact: true }).click()
  await page.getByRole('button', { name: '删除凭证' }).click()
  const deleteSheet = page.getByRole('dialog')
  await expect(deleteSheet.getByText(`删除「${updatedName}」`)).toBeVisible()
  const deleteResponse = await expectMutation(page, 'credential/delete', async () => {
    await deleteSheet.getByRole('button', { name: '删除', exact: true }).click()
  })
  expect(deleteResponse.request().postDataJSON()).toEqual({ id })
  expect(await deleteResponse.json()).toEqual({ deleted: true })
  await expect(page).toHaveURL(new RegExp(`/repos/${repo.id}/credentials$`))
  await expect(page.getByText('该代码库还没有凭证')).toBeVisible()

  // 收尾：删除本轮创建的两个代码库
  await rpc(request, 'repo/delete', { id: copyRepo.id })
  await rpc(request, 'repo/delete', { id: repo.id })

  await testInfo.attach('credential-wire-evidence', {
    body: Buffer.from(
      JSON.stringify(
        {
          credentialId: id,
          repoId: repo.id,
          copyRepoId: copyRepo.id,
          create: {
            url: createResponse.url(),
            httpStatus: createResponse.status(),
            body: createBody,
          },
          update: {
            url: updateResponse.url(),
            httpStatus: updateResponse.status(),
            body: (await updateResponse.json()) as unknown,
          },
          copy: { url: copyResponse.url(), httpStatus: copyResponse.status() },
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
