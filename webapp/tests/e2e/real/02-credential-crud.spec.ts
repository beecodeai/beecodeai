import { expect, expectMutation, rpc, runPrefix, test } from './fixtures'

test('Credential two-scope management reads back from the real Server', async ({
  page,
  request,
}, testInfo) => {
  const createdName = runPrefix + ' Credential'
  const updatedName = runPrefix + ' Credential Updated'
  const repoName = runPrefix + ' Credential Repo'

  const repo = await rpc<{ id: number }>(request, 'repo/create', {
    name: repoName,
    repoType: 'empty',
  })

  // 从代码库列表点行进详情，再从详情「凭证」入口进入代码库凭证区
  await page.goto('/repos')
  await expect(page.getByText(repoName, { exact: true }).first()).toBeVisible()
  await page.getByText(repoName, { exact: true }).first().click()
  await expect(page).toHaveURL((url) => url.pathname === '/repos/' + String(repo.id))
  await page.getByRole('button', { name: /可用凭证/ }).click()
  await expect(page).toHaveURL(new RegExp('/repos/' + repo.id + '/credentials$'))
  await expect(page.getByText('该代码库还没有可用凭证')).toBeVisible()

  // 新建库内凭证：/credentials/create?repoId=..，归属预填
  await page.getByRole('button', { name: '创建凭证' }).click()
  await expect(page).toHaveURL(
    (url) =>
      url.pathname === '/credentials/create' && url.searchParams.get('repoId') === String(repo.id),
  )
  await page.getByPlaceholder('例如 阿里云 OSS').fill(createdName)
  await page.getByPlaceholder(/MYSQL_HOST/).fill('E2E_TOKEN=secret')
  const createResponse = await expectMutation(page, 'credential/create', async () => {
    await page.getByRole('button', { name: '创建', exact: true }).click()
  })
  expect(createResponse.request().postDataJSON()).toEqual({
    name: createdName,
    description: '',
    instructions: '',
    envText: 'E2E_TOKEN=secret',
    files: [],
    repoId: repo.id,
  })
  const createBody = await createResponse.json()
  const id = createBody.id as number
  expect(Number.isSafeInteger(id) && id > 0).toBe(true)
  // 创建后落到新凭证的编辑页，不回列表
  await expect(page).toHaveURL(new RegExp('/credentials/' + id + '/detail$'))

  // 代码库凭证区：打开「自动带上」
  await page.goto('/repos/' + repo.id + '/credentials')
  await expect(page.getByText(createdName, { exact: true })).toBeVisible()
  const autoResponse = await expectMutation(page, 'repo/setCredentialAutoMaterialize', async () => {
    await page.getByRole('switch').click()
  })
  expect(autoResponse.request().postDataJSON()).toEqual({
    repoId: repo.id,
    credentialId: id,
    enabled: true,
  })

  // 详情：默认掩码，主动查看才调 reveal
  await page.getByText(createdName, { exact: true }).click()
  await expect(page).toHaveURL(new RegExp('/credentials/' + id + '/detail$'))
  await expect(page.getByRole('button', { name: '查看', exact: true })).toBeVisible()
  await expect(page.getByPlaceholder(/MYSQL_HOST/)).toHaveCount(0)
  await page.setViewportSize({ width: 360, height: 800 })
  await testInfo.attach('credential-detail-masked', {
    body: await page.screenshot(),
    contentType: 'image/png',
  })
  await page.setViewportSize({ width: 1280, height: 720 })
  const revealResponse = await expectMutation(page, 'credential/reveal', async () => {
    await page.getByRole('button', { name: '查看', exact: true }).click()
  })
  await expect(page.getByPlaceholder(/MYSQL_HOST/)).toHaveValue('E2E_TOKEN=secret')
  await page.setViewportSize({ width: 360, height: 800 })
  await testInfo.attach('credential-detail-revealed', {
    body: await page.screenshot(),
    contentType: 'image/png',
  })
  await page.setViewportSize({ width: 1280, height: 720 })
  // 改名称（秘密未改 → 保存省略 envText/files）
  await page.getByPlaceholder('例如 阿里云 OSS').fill(updatedName)
  // 未保存离开守卫：点返回弹确认，取消后留在页内
  await page.getByRole('button', { name: '返回' }).click()
  const leaveDialog = page.getByRole('dialog')
  await expect(leaveDialog.getByText('有未保存的改动，确定离开吗？')).toBeVisible()
  await leaveDialog.getByRole('button', { name: '取消', exact: true }).click()
  await expect(page).toHaveURL(new RegExp('/credentials/' + id + '/detail$'))
  // 一次 credential/save 提交内容；已查看但未改的秘密字段省略
  const saveResponse = await expectMutation(page, 'credential/save', async () => {
    await page.getByRole('button', { name: '保存', exact: true }).click()
  })
  expect(saveResponse.request().postDataJSON()).toEqual({
    id,
    name: updatedName,
    description: '',
    instructions: '',
    expectedUpdatedAt: expect.any(Number),
  })
  // 保存成功后的界面状态：无错误 / 无 TypeError、保存禁用（dirty 清除）、刷新后值一致
  await expect(page.getByText('该凭证已被其他终端修改')).toHaveCount(0)
  await expect(page.getByText(/Cannot read properties/)).toHaveCount(0)
  await expect(page.getByRole('button', { name: '保存', exact: true })).toBeDisabled()
  await page.reload()
  await expect(page.getByPlaceholder('例如 阿里云 OSS')).toHaveValue(updatedName)

  // SSOT：改名写回 store，全局凭证列表立即显示新名。
  await page.goto('/credentials')
  await expect(page.getByText(updatedName, { exact: true })).toBeVisible()

  // 删除：回到全局凭证列表
  await page.goto('/credentials/' + id + '/detail')
  await page.getByRole('button', { name: '删除', exact: true }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByText('删除「' + updatedName + '」')).toBeVisible()
  const deleteResponse = await expectMutation(page, 'credential/delete', async () => {
    await dialog.getByRole('button', { name: '删除', exact: true }).click()
  })
  expect(deleteResponse.request().postDataJSON()).toEqual({ id })
  await expect(page).toHaveURL(/\/credentials$/)
  // SSOT：删除写回 store，列表立即不含该项（无需等待重连刷新）。
  await expect(page.getByText(updatedName, { exact: true })).toHaveCount(0)

  // 个人凭证：不传 repoId
  await page.goto('/credentials/create')
  await page.getByRole('button', { name: '仅自己', exact: true }).click()
  await page.getByPlaceholder('例如 阿里云 OSS').fill(runPrefix + ' Personal')
  const personalResponse = await expectMutation(page, 'credential/create', async () => {
    await page.getByRole('button', { name: '创建', exact: true }).click()
  })
  expect(personalResponse.request().postDataJSON()).toEqual({
    name: runPrefix + ' Personal',
    description: '',
    instructions: '',
    envText: '',
    files: [],
  })

  // SSOT：新建写回 store，全局凭证列表立即显示该个人凭证。
  await page.goto('/credentials')
  await expect(page.getByText(runPrefix + ' Personal', { exact: true })).toBeVisible()

  await rpc(request, 'repo/delete', { id: repo.id })

  await testInfo.attach('credential-wire-evidence', {
    body: Buffer.from(
      JSON.stringify(
        {
          credentialId: id,
          repoId: repo.id,
          create: { url: createResponse.url(), httpStatus: createResponse.status() },
          reveal: { url: revealResponse.url(), httpStatus: revealResponse.status() },
          save: { url: saveResponse.url(), httpStatus: saveResponse.status() },
          delete: { url: deleteResponse.url(), httpStatus: deleteResponse.status() },
        },
        null,
        2,
      ),
    ),
    contentType: 'application/json',
  })
})
