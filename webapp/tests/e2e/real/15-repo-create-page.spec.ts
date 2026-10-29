import type { Page } from '@playwright/test'
import { expect, expectMutation, rpc, runPrefix, serverUrl, test } from './fixtures'

/**
 * 创建代码库页不配置工作区（工作子目录 / 初始化脚本 / init.sh 来源 / 工作目录缓存来源）。
 * 这四项只在详情页「工作区」Tab 配置；创建请求体不再带它们。
 */
const workspaceLabels = ['工作子目录', '初始化脚本', 'init.sh 来源', '工作目录缓存来源']

async function expectNoWorkspaceFields(page: Page) {
  for (const label of workspaceLabels) {
    await expect(page.getByText(label, { exact: true })).toHaveCount(0)
  }
  await expect(page.getByPlaceholder('留空表示仓库根目录')).toHaveCount(0)
}

test('创建 Git 代码库不配置工作区，创建后在详情页工作区保存并回读', async ({ page, request }) => {
  const repoName = `${runPrefix} create page`
  const gitUrl = 'https://github.com/example/repo.git'
  const description = `${runPrefix} 创建页`

  await page.goto('/repos')
  await page.getByRole('button', { name: '创建代码库' }).click()
  await page.getByRole('button', { name: 'Git 仓库' }).click()
  await expectNoWorkspaceFields(page)

  await page.getByPlaceholder('例如：官方网站').fill(repoName)
  await page.getByPlaceholder('代码库描述（可选）').fill(description)
  await page.getByPlaceholder('https://github.com/user/repo.git').fill(gitUrl)
  const createResponse = await expectMutation(page, 'repo/create', async () => {
    await page.getByRole('button', { name: '创建', exact: true }).click()
  })
  // 创建请求只含该类型必填的连接信息，不带工作区字段
  const createPayload = createResponse.request().postDataJSON() as Record<string, unknown>
  expect(createPayload).toMatchObject({
    name: repoName,
    repoType: 'git',
    description,
    gitUrl,
    branch: 'main',
  })
  expect(Object.keys(createPayload).sort()).toEqual([
    'branch',
    'description',
    'gitUrl',
    'name',
    'repoType',
    'teamId',
  ])

  const repoId = ((await createResponse.json()) as { id: number }).id
  expect(Number.isSafeInteger(repoId) && repoId > 0).toBe(true)
  // 创建后直接进详情页：工作区在这里配置，创建页不再出现
  await expect(page).toHaveURL(new RegExp(`/repos/${repoId}$`))
  await expect(page.getByRole('tab')).toHaveCount(2)
  await expect(page.getByRole('tab', { name: '基本信息' })).toHaveAttribute('aria-selected', 'true')
  await expectNoWorkspaceFields(page)

  await page.getByRole('tab', { name: '工作区' }).click()
  await page.getByPlaceholder('留空表示仓库根目录').fill('packages/app')
  await page.getByRole('switch').click()
  const databaseSourceRadios = page.getByRole('radio', { name: '使用代码库配置' })
  await databaseSourceRadios.nth(0).click()
  await page.getByPlaceholder('.beecodeai/init.sh 内容').fill('npm ci')
  await databaseSourceRadios.nth(1).click()
  await page
    .getByPlaceholder('.beecodeai/workdir-cache.json 内容')
    .fill('{"version":1,"entries":[]}')
  const saveButton = page.getByRole('button', { name: '保存', exact: true })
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

  // 刷新后从 Server 回读
  await page.reload()
  await page.getByRole('tab', { name: '工作区' }).click()
  await expect(page.getByPlaceholder('留空表示仓库根目录')).toHaveValue('packages/app')
  await expect(page.getByRole('switch')).toHaveAttribute('aria-checked', 'true')
  await expect(page.getByPlaceholder('.beecodeai/init.sh 内容')).toHaveValue('npm ci')
  await expect(page.getByPlaceholder('.beecodeai/workdir-cache.json 内容')).toHaveValue(
    '{"version":1,"entries":[]}',
  )
  const detail = await rpc<Record<string, unknown>>(request, 'repo/get', { id: repoId })
  expect(detail).toMatchObject({
    id: repoId,
    subdirectory: 'packages/app',
    allowInitScript: true,
    initSh: 'npm ci',
    workdirCacheJson: '{"version":1,"entries":[]}',
  })
})

test('内置 Git 创建页只留结果值，不展示工作区，也不提示去详情', async ({ page }) => {
  await page.goto('/repos')
  await page.getByRole('button', { name: '创建代码库' }).click()
  // 内置 Git 只在配置了 Gitea 的部署出现；没配置的环境没有这个类型可选。
  const builtinButton = page.getByRole('button', { name: '内置 Git' })
  test.skip((await builtinButton.count()) === 0, '本轮验收环境未配置 Gitea')
  await builtinButton.click()

  await expectNoWorkspaceFields(page)
  await expect(page.getByText('创建后自动生成', { exact: true })).toBeVisible()
  await expect(page.getByText('自动', { exact: true })).toBeVisible()
  await expect(page.getByText('可在详情查看。')).toHaveCount(0)
  await expect(page.getByText('创建后在详情里修改。')).toHaveCount(0)
})
