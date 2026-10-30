import {
  anchorComputer,
  createTeam,
  expect,
  expectMutation,
  postRpc,
  runPrefix,
  test,
} from './fixtures'

const gitUrl = 'https://github.com/example/repo.git'

async function createRepo(
  request: Parameters<typeof postRpc>[0],
  teamId: number,
  data: Record<string, unknown>,
): Promise<number> {
  const response = await postRpc(request, 'repo/create', { teamId, ...data })
  expect(response.status(), `repo/create failed: ${await response.text()}`).toBe(200)
  const repoId = ((await response.json()) as { id: number }).id
  expect(Number.isSafeInteger(repoId) && repoId > 0).toBe(true)
  return repoId
}

test('Git repo detail saves basic and workspace tabs independently', async ({ page, request }) => {
  const team = await createTeam(request, 'Repo Tabs Team')
  const repoName = `${runPrefix} git tabs`
  const initialDescription = `${runPrefix} git description`
  const repoId = await createRepo(request, team.id, {
    name: repoName,
    repoType: 'git',
    gitUrl,
    branch: 'develop',
    description: initialDescription,
  })

  await page.goto(`/repos/${repoId}`)
  await expect(page.getByRole('tab')).toHaveCount(2)
  await expect(page.getByRole('tab', { name: '基本信息' })).toHaveAttribute('aria-selected', 'true')
  const saveButton = page.getByRole('button', { name: '保存', exact: true })
  // 同一时刻只有一个「保存」按钮，且未改动时禁用
  await expect(saveButton).toHaveCount(1)
  await expect(saveButton).toBeDisabled()

  // 工作区改「工作子目录」，先不保存
  await page.getByRole('tab', { name: '工作区' }).click()
  await expect(saveButton).toHaveCount(1)
  await page.getByPlaceholder('留空表示仓库根目录').fill('packages/app')
  await expect(saveButton).toBeEnabled()

  // 回基本信息保存：请求体只含本卡字段
  await page.getByRole('tab', { name: '基本信息' }).click()
  const updatedDescription = `${initialDescription} updated`
  await page.getByPlaceholder('代码库描述（可选）').fill(updatedDescription)
  await expect(saveButton).toHaveCount(1)
  const basicSaved = await expectMutation(page, 'repo/update', async () => {
    await saveButton.click()
  })
  expect(basicSaved.request().postDataJSON()).toEqual({
    id: repoId,
    name: repoName,
    gitUrl,
    branch: 'develop',
    description: updatedDescription,
  })

  // 工作区未保存的编辑不丢
  await page.getByRole('tab', { name: '工作区' }).click()
  await expect(page.getByPlaceholder('留空表示仓库根目录')).toHaveValue('packages/app')
  await expect(saveButton).toBeEnabled()

  // 补齐工作区字段后保存：请求体只含本卡字段
  await page.getByRole('switch').click()
  const databaseSourceRadios = page.getByRole('radio', { name: '使用代码库配置' })
  await databaseSourceRadios.nth(0).click()
  await page.getByPlaceholder('.beecodeai/init.sh 内容').fill('npm ci')
  await databaseSourceRadios.nth(1).click()
  await page
    .getByPlaceholder('.beecodeai/workdir-cache.json 内容')
    .fill('{"version":1,"entries":[]}')
  const workspaceSaved = await expectMutation(page, 'repo/update', async () => {
    await saveButton.click()
  })
  expect(workspaceSaved.request().postDataJSON()).toEqual({
    id: repoId,
    subdirectory: 'packages/app',
    allowInitScript: true,
    initSh: 'npm ci',
    workdirCacheJson: '{"version":1,"entries":[]}',
  })

  // 刷新后从 Server 回读，两个 Tab 的值都持久化
  await page.reload()
  await expect(page.getByRole('tab')).toHaveCount(2)
  await page.getByRole('tab', { name: '工作区' }).click()
  await expect(page.getByPlaceholder('留空表示仓库根目录')).toHaveValue('packages/app')
  await expect(page.getByRole('switch')).toHaveAttribute('aria-checked', 'true')
  await expect(page.getByPlaceholder('.beecodeai/init.sh 内容')).toHaveValue('npm ci')
  await expect(page.getByPlaceholder('.beecodeai/workdir-cache.json 内容')).toHaveValue(
    '{"version":1,"entries":[]}',
  )
  await page.getByRole('tab', { name: '基本信息' }).click()
  await expect(page.getByPlaceholder('代码库描述（可选）')).toHaveValue(updatedDescription)
})

test('Non-git repo detail hides the tab bar', async ({ page, request }) => {
  const computer = await anchorComputer(request)
  const team = await createTeam(request, 'Local Tabs Team')
  const localPathId = await createRepo(request, team.id, {
    name: `${runPrefix} local tabs`,
    repoType: 'local_path',
    computerId: computer.id,
    localPath: `/tmp/${runPrefix}-local-tabs`,
    description: `${runPrefix} local description`,
  })
  const secondLocalId = await createRepo(request, team.id, {
    name: `${runPrefix} local tabs 2`,
    repoType: 'local_path',
    computerId: computer.id,
    localPath: `/tmp/${runPrefix}-local-tabs-2`,
    description: `${runPrefix} local description 2`,
  })

  for (const repoId of [localPathId, secondLocalId]) {
    await page.goto(`/repos/${repoId}`)
    await expect(page.getByRole('button', { name: '保存', exact: true })).toHaveCount(1)
    await expect(page.getByRole('tab')).toHaveCount(0)
  }
})
