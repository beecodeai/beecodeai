import { expect, test } from './fixtures'

test('two Computers preserve Agent and localPath ownership without Daemon routing', async ({
  page,
}) => {
  const serverUrl = process.env.PLAYWRIGHT_SERVER_URL!
  await page.request.post(`${serverUrl}/__test/reset`)
  await page.request.post(`${serverUrl}/__test/ownership`)

  await page.goto('/agents')
  await expect(page.getByRole('heading', { name: 'Agent' })).toBeVisible()
  await page.getByRole('button', { name: '创建 Agent' }).click()
  await expect(page.getByRole('heading', { name: '创建 Agent' })).toBeVisible()
  await page.getByRole('button', { name: '选择 Computer' }).click()
  await expect(page.getByRole('button', { name: 'Alpha' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Beta Offline' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Retired' })).toHaveCount(0)
  await page.getByRole('button', { name: 'Alpha' }).click()
  await page.getByPlaceholder('例如：代码助手').fill('Remote Agent')
  await page.getByRole('button', { name: '选择 Runtime' }).click()
  await page.getByText('Claude Code', { exact: true }).click()
  await page.getByRole('button', { name: '选择模型' }).click()
  await page.getByRole('button', { name: '内置模型' }).click()
  await page.getByText('Claude Default', { exact: true }).click()
  await page.getByRole('button', { name: '创建' }).click()
  await expect(page).toHaveURL(/\/agents\/101$/)

  await page.goto('/repos')
  await expect(page.getByRole('heading', { name: '代码库' })).toBeVisible()
  await page.getByRole('button', { name: '创建代码库' }).click()
  await page.getByRole('button', { name: '本地路径' }).click()
  await page.getByRole('button', { name: '选择 Computer' }).click()
  await page.getByRole('button', { name: 'Beta Offline' }).click()
  await page.getByPlaceholder('例如：官方网站').fill('Local Repo')
  await page.getByPlaceholder(/my-project/).fill('/srv/repo')
  await page.getByRole('button', { name: '创建' }).click()

  const recorded = (await (
    await page.request.get(`${serverUrl}/__test/requests`)
  ).json()) as Array<{ path: string; body: Record<string, unknown> }>
  expect(recorded.find((request) => request.path === '/api/agent/create')?.body.computerId).toBe(1)
  const repoCreate = recorded.find((request) => request.path === '/api/repo/create')?.body
  expect(repoCreate).toMatchObject({
    repoType: 'local_path',
    computerId: 2,
    localPath: '/srv/repo',
  })
  expect(recorded.every((request) => !request.path.includes('/daemon/'))).toBe(true)
})

test('Agent Runtime models stay scoped to the selected Computer', async ({ page }) => {
  const serverUrl = process.env.PLAYWRIGHT_SERVER_URL!
  await page.request.post(`${serverUrl}/__test/reset`)
  await page.request.post(`${serverUrl}/__test/ownership`)

  await page.goto('/agents')
  await page.getByRole('button', { name: '创建 Agent' }).click()
  await page.getByRole('button', { name: '选择 Computer' }).click()
  await page.getByRole('button', { name: 'Alpha' }).click()
  await page.getByRole('button', { name: 'Alpha' }).click()
  await page.getByRole('button', { name: 'Beta Offline' }).click()
  await expect(page.getByText('电脑离线', { exact: true })).toBeVisible()
  await page.waitForTimeout(300)
  await expect(page.getByRole('button', { name: '选择 Runtime' })).toBeVisible()

  await page.getByRole('button', { name: 'Beta Offline' }).click()
  await page.getByRole('button', { name: 'Alpha' }).click()
  await page.getByRole('button', { name: '选择 Runtime' }).click()
  await page.getByText('Claude Code', { exact: true }).click()
  await expect(page.getByRole('button', { name: '选择模型' })).toBeVisible()

  const recorded = (await (
    await page.request.get(`${serverUrl}/__test/requests`)
  ).json()) as Array<{ path: string; body: Record<string, unknown> }>
  expect(
    recorded
      .filter((request) => request.path === '/api/computer/runtimeInfo')
      .map((request) => request.body.id),
  ).toEqual([1, 2, 1])
  expect(
    recorded
      .filter((request) => request.path === '/api/agent/modelOptions')
      .map((request) => request.body),
  ).toEqual([{ computerId: 1, runtimeType: 'claude' }])
})

test('CodeBuddy login offers two sites and refreshes official model IDs', async ({ page }) => {
  const serverUrl = process.env.PLAYWRIGHT_SERVER_URL!
  await page.request.post(`${serverUrl}/__test/reset`)
  await page.request.post(`${serverUrl}/__test/ownership`)

  await page.goto('/agents')
  await page.getByRole('button', { name: '创建 Agent' }).click()
  await page.getByRole('button', { name: '选择 Computer' }).click()
  await page.getByRole('button', { name: 'Alpha' }).click()
  await page.getByRole('button', { name: '选择 Runtime' }).click()
  await page.getByText('CodeBuddy', { exact: true }).click()
  await page.getByRole('button', { name: '选择模型' }).click()
  await page.getByRole('button', { name: '内置模型' }).click()
  await page.getByRole('button', { name: '登录/切换 CodeBuddy' }).click()

  await expect(page.getByText('国内站', { exact: true })).toBeVisible()
  await expect(page.getByText('国际站', { exact: true })).toBeVisible()
  await expect(page.getByText(/企业|iOA|自托管/)).toHaveCount(0)

  const popupPromise = page.waitForEvent('popup')
  await page.getByText('国内站', { exact: true }).click()
  const popup = await popupPromise
  await popup.close()

  await expect(page.getByText('CodeBuddy Auto', { exact: true })).toBeVisible()
  await expect(page.getByText('hy4-preview · 自动选择模型', { exact: true })).toBeVisible()
  await expect(page.getByText('GLM 5.3', { exact: true })).toBeVisible()
  await expect(page.getByText('glm-5.3', { exact: true })).toBeVisible()
  await expect(page.getByText('默认模型', { exact: true })).toHaveCount(0)

  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: '选择模型' }).click()

  const recorded = (await (
    await page.request.get(`${serverUrl}/__test/requests`)
  ).json()) as Array<{ path: string; body: Record<string, unknown> }>
  expect(recorded.find((request) => request.path === '/api/codebuddy/authStart')?.body).toEqual({
    computerId: 1,
    attemptId: expect.any(String),
    environment: 'internal',
  })
  expect(
    recorded
      .filter((request) => request.path === '/api/agent/modelOptions')
      .map((request) => request.body),
  ).toEqual([
    { computerId: 1, runtimeType: 'codebuddy' },
    { computerId: 1, runtimeType: 'codebuddy' },
    { computerId: 1, runtimeType: 'codebuddy' },
    { computerId: 1, runtimeType: 'codebuddy' },
  ])
})
