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
  await expect(page.getByRole('heading', { name: '1. Clone 仓库' })).toBeVisible()
  await expect(
    page.getByText('将 BeeCodeAI 仓库 clone 到目标电脑，并进入仓库根目录。'),
  ).toBeVisible()
  await expect(page.getByRole('heading', { name: '2. 执行安装命令' })).toBeVisible()
  await expect(
    page.getByText(
      "sudo bash daemon/install.sh --server-url 'http://127.0.0.1:9628' --computer-id 'computer-1'",
    ),
  ).toBeVisible()
  await expect(page.getByRole('button', { name: '复制安装命令' })).toBeVisible()
  await expect(page.getByRole('heading', { name: '3. 等待电脑上线' })).toBeVisible()
  await page.getByRole('button', { name: '返回' }).click()
  await page.getByRole('button', { name: '打开电脑 Workstation' }).click()
  await expect(page.getByText('在线')).toBeVisible()
  await expect(page.getByText('活跃会话 0')).toBeVisible()
  await expect(page.getByText('Claude', { exact: true })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Daemon 构建' })).toBeVisible()
  await expect(page.getByText('20260816051456-6a335a4155d9')).toBeVisible()
  await page.getByLabel('显示名称').fill('Renamed')
  await page.getByRole('button', { name: '保存名称' }).click()
  await expect(page.getByRole('heading', { name: 'Renamed' })).toBeVisible()
  await page.request.post(`${serverUrl}/__test/offline`)
  await page.getByRole('button', { name: '刷新实时状态' }).click()
  await expect(page.getByText('电脑离线')).toBeVisible()
  await expect(page.getByText('不可获取')).toBeVisible()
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
  for (const path of ['/api/computer/get', '/api/computer/resource', '/api/computer/runtimeInfo']) {
    expect(recorded.some((request) => request.method === 'POST' && request.path === path)).toBe(
      true,
    )
  }
  for (const path of ['/api/computer/resource', '/api/computer/runtimeInfo']) {
    expect(recorded.find((request) => request.path === path)?.body.computerId).toBe('computer-1')
  }
  expect(
    businessRequests.every((url) =>
      /\/api\/(server\/health|computer\/(create|list|get|rename|delete|status|resource|runtimeInfo)|agent\/list|repo\/list|collection\/list|modelProvider\/list|task\/list|session\/list)$/.test(
        new URL(url).pathname,
      ),
    ),
  ).toBe(true)
})
