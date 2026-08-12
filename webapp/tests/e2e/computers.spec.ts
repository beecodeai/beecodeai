import { expect, test } from './fixtures'

test('Computer create, realtime capabilities, rename, offline and delete stay on Server', async ({
  page,
}) => {
  const serverUrl = process.env.PLAYWRIGHT_SERVER_URL!
  const businessRequests: string[] = []
  page.on('request', (request) => {
    if (request.url().startsWith('http') && request.url().includes('/api/'))
      businessRequests.push(request.url())
  })
  await page.goto('/computers')
  await expect(page.getByRole('heading', { name: '电脑' })).toBeVisible()
  await page.getByRole('button', { name: '添加电脑' }).click()
  await page.getByLabel('显示名称').fill('Workstation')
  await page.getByRole('button', { name: '创建并生成安装命令' }).click()
  await expect(page.getByText('computer-1')).toBeVisible()
  await expect(page.getByText(/install beecodeai/)).toBeVisible()
  await page.goto('/computers/computer-1')
  await expect(page.getByText('在线')).toBeVisible()
  await expect(page.getByText('活跃会话 0')).toBeVisible()
  await expect(page.getByText('Runtime 1 个')).toBeVisible()
  await page.getByDisplayValue('Workstation').fill('Renamed')
  await page.getByRole('button', { name: '保存名称' }).click()
  await expect(page.getByRole('heading', { name: 'Renamed' })).toBeVisible()
  await page.request.post(`${serverUrl}/__test/offline`)
  await page.getByRole('button', { name: '刷新实时状态' }).click()
  await expect(page.getByText('电脑离线')).toBeVisible()
  page.on('dialog', (dialog) => dialog.accept())
  await page.getByRole('button', { name: '删除电脑' }).click()
  await expect(page.getByText('删除已提交')).toBeVisible()
  expect(businessRequests.every((url) => url.startsWith(serverUrl))).toBe(true)
  expect(
    businessRequests.every((url) =>
      /\/api\/(server\/health|computer\/(create|list|get|rename|delete|status|resource|runtime_info))$/.test(
        new URL(url).pathname,
      ),
    ),
  ).toBe(true)
})
