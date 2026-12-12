import { expect, test } from '@playwright/test'
import { STORAGE_KEYS } from '@/constants/config'

test('connects to the configured Server health endpoint', async ({ page }) => {
  const serverUrl = process.env.PLAYWRIGHT_SERVER_URL!
  await page.request.post(`${serverUrl}/__test/reset`)
  const apiRequests: string[] = []
  page.on('request', (request) => {
    if (request.url().includes('/api/')) apiRequests.push(request.url())
  })
  await page.addInitScript(
    ({ key, host }) => {
      localStorage.setItem(key, 'invalid')
      localStorage.setItem(`beecodeai.humanSession:${new URL(host).origin}`, 'fake-session')
    },
    { key: STORAGE_KEYS.SERVER_URL, host: serverUrl },
  )
  await page.goto('/')
  await expect(page.getByRole('heading', { name: '连接艺爪编程服务器' })).toBeVisible()
  await page.getByLabel('服务器地址').fill(serverUrl)
  await page.getByRole('button', { name: '接入' }).click()
  await expect(page).toHaveURL(/\/home$/)
  await expect(page.getByTestId('desktop-nav').getByRole('button', { name: '我的' })).toBeVisible()
  for (const path of [
    'server/health',
    'computer/list',
    'agent/list',
    'repo/list',
    'team/list',
    'modelProvider/list',
    'task/list',
  ]) {
    expect(apiRequests).toContain(`${serverUrl}/api/${path}`)
  }
  expect(apiRequests.every((url) => url.startsWith(serverUrl))).toBe(true)

  const providerRequestsBeforeModels = apiRequests.filter((url) =>
    url.endsWith('/api/modelProvider/list'),
  ).length
  await page.getByTestId('desktop-nav').getByRole('button', { name: '我的' }).click()
  await page.getByRole('button', { name: '模型', exact: true }).click()
  await expect(page.getByRole('heading', { name: '模型' })).toBeVisible()
  await expect
    .poll(
      () =>
        apiRequests.filter((url) => url.endsWith('/api/modelProvider/list')).length -
        providerRequestsBeforeModels,
    )
    .toBe(0)
  await expect
    .poll(async () =>
      (await page.request.get(`${serverUrl}/__test/ws`)).json().then((body) => body.connections),
    )
    .toBeGreaterThan(0)
})

test('shows local and connected Server build information on a direct visit', async ({ page }) => {
  const serverUrl = process.env.PLAYWRIGHT_SERVER_URL!
  await page.addInitScript(({ key, url }) => localStorage.setItem(key, url), {
    key: STORAGE_KEYS.SERVER_URL,
    url: serverUrl,
  })
  await page.goto('/version')

  await expect(page.getByRole('heading', { name: '关于' })).toBeVisible()
  await expect(page.getByRole('listitem').filter({ hasText: '客户端' })).toBeVisible()
  await expect(page.getByRole('listitem').filter({ hasText: '服务器' })).toBeVisible()
  await expect(page.getByText('开发构建')).toHaveCount(2)
})
