import { expect, test } from '@playwright/test'

test('connects to the configured Server health endpoint', async ({ page }) => {
  const serverUrl = process.env.PLAYWRIGHT_SERVER_URL!
  await page.request.post(`${serverUrl}/__test/reset`)
  const apiRequests: string[] = []
  page.on('request', (request) => {
    if (request.url().includes('/api/')) apiRequests.push(request.url())
  })
  await page.goto('/')
  await expect(page.getByRole('heading', { name: '连接 BeeCodeAI Server' })).toBeVisible()
  await page.getByLabel('Server 地址').fill(serverUrl)
  await page.getByRole('button', { name: '连接' }).click()
  await expect(page.getByRole('heading', { name: '电脑' })).toBeVisible()
  expect(apiRequests).toContain(`${serverUrl}/api/server/health`)
  expect(apiRequests.every((url) => url.startsWith(serverUrl))).toBe(true)
  await expect
    .poll(async () =>
      (await page.request.get(`${serverUrl}/__test/ws`)).json().then((body) => body.connections),
    )
    .toBeGreaterThan(0)
})
