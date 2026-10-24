import { expect, expectMutation, rpc, runPrefix, test } from './fixtures'

test('Credential personal/team scope management reads back from the real Server', async ({
  page,
  request,
}, testInfo) => {
  const createdName = runPrefix + ' Credential'
  const updatedName = runPrefix + ' Credential Updated'
  const teamName = runPrefix + ' Credential Team'
  const teamCredentialName = runPrefix + ' Team Credential'

  const team = await rpc<{ id: number }>(request, 'team/create', { name: teamName })

  // 新建凭证：归属默认不选中，未选归属时创建禁用
  await page.goto('/credentials')
  await page.getByRole('button', { name: '创建凭证' }).click()
  await expect(page).toHaveURL(/\/credentials\/create$/)
  await expect(page.getByText('请选择归属')).toBeVisible()
  await expect(page.getByRole('button', { name: '创建', exact: true })).toBeDisabled()

  // 个人凭证：显式 scope=personal，不再有 repoId
  await page.getByRole('button', { name: '仅自己', exact: true }).click()
  await page.getByPlaceholder('例如 阿里云 OSS').fill(createdName)
  await page.getByPlaceholder(/MYSQL_HOST/).fill('E2E_TOKEN=secret')
  const createResponse = await expectMutation(page, 'credential/create', async () => {
    await page.getByRole('button', { name: '创建', exact: true }).click()
  })
  expect(createResponse.request().postDataJSON()).toEqual({
    scope: 'personal',
    name: createdName,
    description: '',
    instructions: '',
    envText: 'E2E_TOKEN=secret',
    files: [],
  })
  const id = ((await createResponse.json()) as { id: number }).id
  expect(Number.isSafeInteger(id) && id > 0).toBe(true)
  // 创建后落到新凭证的详情页，不回列表
  await expect(page).toHaveURL(new RegExp('/credentials/' + id + '/detail$'))

  // 详情：默认掩码，主动查看才调 reveal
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

  // 定义卡内保存：改名称，秘密未改 → 省略 envText/files
  await page.getByPlaceholder('例如 阿里云 OSS').fill(updatedName)
  // 未保存离开守卫：点返回弹确认，取消后留在页内
  await page.getByRole('button', { name: '返回' }).click()
  const leaveDialog = page.getByRole('dialog').filter({ hasText: '有未保存的改动' })
  await expect(leaveDialog).toBeVisible()
  await leaveDialog.getByRole('button', { name: '取消', exact: true }).click()
  await expect(page).toHaveURL(new RegExp('/credentials/' + id + '/detail$'))
  const saveResponse = await expectMutation(page, 'credential/update', async () => {
    await page.getByRole('button', { name: '保存', exact: true }).click()
  })
  expect(saveResponse.request().postDataJSON()).toEqual({
    id,
    name: updatedName,
    description: '',
    instructions: '',
    expectedUpdatedAt: expect.any(Number),
  })
  await expect(page.getByText('该凭证已被其他终端修改')).toHaveCount(0)
  await expect(page.getByRole('button', { name: '保存', exact: true })).toBeDisabled()
  await page.reload()
  await expect(page.getByPlaceholder('例如 阿里云 OSS')).toHaveValue(updatedName)

  // 个人 tab 立即显示改名后的凭证
  await page.goto('/credentials')
  await expect(page.getByText(updatedName, { exact: true })).toBeVisible()

  // 团队凭证：必须选团队，创建默认 autoMaterialize=false
  await page.goto('/credentials/create')
  await page.getByRole('button', { name: '团队', exact: true }).click()
  await page.getByPlaceholder('例如 阿里云 OSS').fill(teamCredentialName)
  await expect(page.getByRole('button', { name: '创建', exact: true })).toBeDisabled()
  await page.getByText('请选择团队').click()
  const teamDialog = page.getByRole('dialog', { name: '选择团队' })
  await teamDialog.getByText(teamName, { exact: true }).click()
  const teamCreateResponse = await expectMutation(page, 'credential/create', async () => {
    await page.getByRole('button', { name: '创建', exact: true }).click()
  })
  expect(teamCreateResponse.request().postDataJSON()).toEqual({
    scope: 'team',
    teamId: team.id,
    name: teamCredentialName,
    description: '',
    instructions: '',
    envText: '',
    files: [],
  })
  const teamCredentialId = ((await teamCreateResponse.json()) as { id: number }).id

  // 自动授权是独立卡片、即时生效：只提交 autoMaterialize
  const autoResponse = await expectMutation(page, 'credential/update', async () => {
    await page.getByRole('switch', { name: '自动授权' }).click()
  })
  expect(autoResponse.request().postDataJSON()).toEqual({
    id: teamCredentialId,
    autoMaterialize: true,
  })

  // 团队 tab：团队名 + N 个任务在用 + 自动标签
  await page.goto('/credentials')
  await page.getByRole('button', { name: '团队', exact: true }).click()
  await expect(page.getByText(teamCredentialName, { exact: true })).toBeVisible()
  await expect(
    page.getByText(new RegExp(teamName + ' · \\d+ 个任务在用 · 建任务时自动带上')),
  ).toBeVisible()
  await expect(page.getByText('自动', { exact: true })).toBeVisible()

  // 删除团队凭证：回到列表，行消失
  await page.getByText(teamCredentialName, { exact: true }).click()
  await expect(page).toHaveURL(new RegExp('/credentials/' + teamCredentialId + '/detail$'))
  await page.getByRole('button', { name: '删除凭证', exact: true }).click()
  const deleteDialog = page
    .getByRole('dialog')
    .filter({ hasText: '删除「' + teamCredentialName + '」' })
  await expect(deleteDialog).toBeVisible()
  const teamDeleteResponse = await expectMutation(page, 'credential/delete', async () => {
    await deleteDialog.getByRole('button', { name: '删除', exact: true }).click()
  })
  expect(teamDeleteResponse.request().postDataJSON()).toEqual({ id: teamCredentialId })
  await expect(page).toHaveURL(/\/credentials$/)
  await page.getByRole('button', { name: '团队', exact: true }).click()
  await expect(page.getByText(teamCredentialName, { exact: true })).toHaveCount(0)

  // 删除个人凭证
  await page.getByRole('button', { name: '个人', exact: true }).click()
  await page.getByText(updatedName, { exact: true }).click()
  await page.getByRole('button', { name: '删除凭证', exact: true }).click()
  const personalDeleteDialog = page
    .getByRole('dialog')
    .filter({ hasText: '删除「' + updatedName + '」' })
  const deleteResponse = await expectMutation(page, 'credential/delete', async () => {
    await personalDeleteDialog.getByRole('button', { name: '删除', exact: true }).click()
  })
  expect(deleteResponse.request().postDataJSON()).toEqual({ id })
  await expect(page).toHaveURL(/\/credentials$/)
  await expect(page.getByText(updatedName, { exact: true })).toHaveCount(0)

  await rpc(request, 'team/delete', { id: team.id })

  await testInfo.attach('credential-wire-evidence', {
    body: Buffer.from(
      JSON.stringify(
        {
          credentialId: id,
          teamCredentialId,
          teamId: team.id,
          create: { url: createResponse.url(), httpStatus: createResponse.status() },
          reveal: { url: revealResponse.url(), httpStatus: revealResponse.status() },
          update: { url: saveResponse.url(), httpStatus: saveResponse.status() },
          autoMaterialize: { url: autoResponse.url(), httpStatus: autoResponse.status() },
          delete: { url: deleteResponse.url(), httpStatus: deleteResponse.status() },
        },
        null,
        2,
      ),
    ),
    contentType: 'application/json',
  })
})
