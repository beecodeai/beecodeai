import { expect, test } from './fixtures'

test('Computer create, install guidance, rename, monitor page and delete stay on Server', async ({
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
  await page.getByRole('button', { name: '创建', exact: true }).click()

  // 创建成功后 replace 到详情页，安装指引默认展开
  const posixCommand = `./install.sh --server-url '${serverUrl}' --computer-id '1'`
  await expect(page.getByText(posixCommand)).toBeVisible()
  await expect(page.getByRole('button', { name: '复制安装命令' })).toBeVisible()
  await expect(page.getByText(/BeeCodeAI-Setup\.exe/).first()).toBeVisible()
  await expect(page.getByLabel('Server 地址')).toHaveText(serverUrl)
  await expect(page.getByLabel('电脑 ID', { exact: true })).toHaveText('1')

  // 收起安装面板，回到列表再进入详情
  await page.getByRole('button', { name: '安装 / 重新安装' }).click()
  await page.getByRole('button', { name: '返回' }).click()
  await page.getByRole('button', { name: '查看详情 Workstation' }).click()
  await expect(page.getByText('运行正常')).toBeVisible()
  await expect(page.getByText('Claude', { exact: true })).toBeVisible()
  await expect(page.getByText('vtest')).toBeVisible()

  // 技术信息折叠区包含 Daemon 构建号
  await page.getByText('技术信息').click()
  await expect(page.getByText('20260816051456-6a335a4155d9')).toBeVisible()

  // 重命名走底部主按钮
  await page.getByLabel('显示名称').fill('Renamed')
  await page.getByRole('button', { name: '保存' }).click()
  await expect(page.getByRole('heading', { name: 'Renamed' })).toBeVisible()

  // 电脑列表卡片同时提供版本、资源摘要和两个明确操作
  await page.getByRole('button', { name: '返回' }).click()
  const card = page.getByRole('button', { name: '查看详情 Renamed' }).locator('..').locator('..')
  await expect(card.getByText('20260816051456-6a335a4155d9')).toBeVisible()
  await expect(card.getByText('40% 已用')).toBeVisible()
  await expect(card.getByText('内存正常 · IO正常')).toBeVisible()
  await page.getByRole('button', { name: '资源监控 Renamed' }).click()
  await expect(page.getByText('资源状态')).toBeVisible()
  await expect(page.getByText('活跃会话 0')).toBeVisible()

  // 离线后手动刷新仍保留在监控页，结论横幅人话化
  await page.request.post(`${serverUrl}/__test/offline`)
  await page.getByRole('button', { name: '刷新实时资源' }).click()
  await expect(page.getByText('电脑离线').first()).toBeVisible()

  // 回到详情页执行删除
  await page.getByRole('button', { name: '返回' }).click()
  await page.getByRole('button', { name: '查看详情 Renamed' }).click()
  await page.request.post(`${serverUrl}/api/agent/create`, {
    data: { name: 'Delete impact Agent', computerId: 1, runtimeType: 'claude' },
  })
  await page.reload()
  await expect(page.getByRole('heading', { name: 'Renamed' })).toBeVisible()
  await page.getByText('技术信息').click()
  await expect(page.getByText('暂不可获取')).toBeVisible()
  page.on('dialog', async (dialog) => {
    expect(dialog.message()).toBe(
      '删除这台电脑？将结束未完成 Session，并删除这台电脑上的 1 个 Agent。历史记录和记忆池会保留；如需保留 Agent 配置，请先复制到其他电脑。',
    )
    await dialog.accept()
  })
  await page.getByRole('button', { name: '删除电脑' }).click()
  // 删除提交成功后 replace 回电脑列表，Back 不再进入已删除详情
  await page.waitForURL(/\/computers$/)
  await expect(page.getByRole('heading', { name: '电脑', exact: true })).toBeVisible()
  await page.goBack()
  await expect(page.getByRole('heading', { name: '电脑', exact: true })).toBeVisible()
  await expect(page).toHaveURL(/\/computers$/)
  expect(businessRequests.every((url) => url.startsWith(serverUrl))).toBe(true)
  const recorded = (await (
    await page.request.get(`${serverUrl}/__test/requests`)
  ).json()) as Array<{
    method: string
    path: string
    body: Record<string, unknown>
  }>
  for (const path of [
    '/api/computer/installCommand',
    '/api/computer/get',
    '/api/computer/resource',
    '/api/computer/runtimeInfo',
  ]) {
    expect(recorded.some((request) => request.method === 'POST' && request.path === path)).toBe(
      true,
    )
  }
  for (const path of ['/api/computer/resource', '/api/computer/runtimeInfo']) {
    expect(recorded.find((request) => request.path === path)?.body.computerId).toBe(1)
  }
  expect(
    businessRequests.every((url) =>
      /\/api\/(server\/health|computer\/(create|installCommand|list|get|rename|delete|status|resource|runtimeInfo)|agent\/list|repo\/list|collection\/list|modelProvider\/list|task\/list|session\/list)$/.test(
        new URL(url).pathname,
      ),
    ),
  ).toBe(true)
})
