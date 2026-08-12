import { expect, test } from './fixtures'

test('Computer create, realtime capabilities, rename, offline and delete stay on Server', async ({
  page,
}) => {
  const serverUrl = process.env.PLAYWRIGHT_SERVER_URL!
  await page.request.post(`${serverUrl}/__test/reset`)
  const businessRequests: string[] = []
  page.on('request', (request) => {
    if (request.url().startsWith('http') && request.url().includes('/api/'))
      businessRequests.push(request.url())
  })
  await page.goto('/computers')
  await expect(page.getByRole('heading', { name: '电脑' })).toBeVisible()
  await page.getByLabel('添加电脑').click()
  await page.getByLabel('显示名称').fill('Workstation')
  await page.getByRole('button', { name: '创建并生成安装命令' }).click()
  await expect(page.getByText('computer-1', { exact: true })).toBeVisible()
  await expect(page.getByText(/install beecodeai/)).toBeVisible()
  await page.getByRole('button', { name: '返回' }).click()
  await page.getByRole('button', { name: /Workstation/ }).click()
  await expect(page.getByText('在线')).toBeVisible()
  await expect(page.getByText('活跃会话 0')).toBeVisible()
  await expect(page.getByText('Claude', { exact: true })).toBeVisible()
  await page.getByLabel('显示名称').fill('Renamed')
  await page.getByRole('button', { name: '保存名称' }).click()
  await expect(page.getByRole('heading', { name: 'Renamed' })).toBeVisible()
  await page.request.post(`${serverUrl}/__test/offline`)
  await page.getByRole('button', { name: '刷新实时状态' }).click()
  await expect(page.getByText('电脑离线')).toHaveCount(3)
  page.on('dialog', (dialog) => dialog.accept())
  await page.getByRole('button', { name: '删除电脑' }).click()
  await expect(page.getByText('删除已提交')).toBeVisible()
  expect(businessRequests.every((url) => url.startsWith(serverUrl))).toBe(true)
  const recorded = (await (
    await page.request.get(`${serverUrl}/__test/requests`)
  ).json()) as Array<{
    method: string
    path: string
    body: Record<string, unknown>
  }>
  for (const path of [
    '/api/computer/get',
    '/api/computer/status',
    '/api/computer/resource',
    '/api/computer/runtime_info',
  ]) {
    expect(recorded.some((request) => request.method === 'POST' && request.path === path)).toBe(
      true,
    )
  }
  for (const path of [
    '/api/computer/status',
    '/api/computer/resource',
    '/api/computer/runtime_info',
  ]) {
    expect(recorded.find((request) => request.path === path)?.body.computer_id).toBe('computer-1')
  }
  expect(
    businessRequests.every((url) =>
      /\/api\/(server\/health|computer\/(create|list|get|rename|delete|status|resource|runtime_info))$/.test(
        new URL(url).pathname,
      ),
    ),
  ).toBe(true)
})
