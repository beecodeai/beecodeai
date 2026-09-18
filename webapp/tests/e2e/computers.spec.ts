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
  const daemonInstallConfig = `beecodeai_${Buffer.from(
    JSON.stringify({ serverUrl, computerId: 1, enrollmentCode: 'EnrollCode01' }),
  ).toString('base64url')}`
  const buildId = '20260816051456-6a335a4155d9'
  const posixCommand = `curl -fsSL '${serverUrl}/dl/${buildId}/install.sh' -o /tmp/beecodeai-install.sh && bash /tmp/beecodeai-install.sh --server '${serverUrl}' --build '${buildId}' --config '${daemonInstallConfig}' --deployment 'v7'`
  await expect(page.getByText(posixCommand)).toBeVisible()
  await expect(page.getByRole('button', { name: '复制安装命令' })).toBeVisible()
  await expect(page.getByRole('button', { name: '复制 Windows 安装命令' })).toBeVisible()
  await expect(page.getByRole('link', { name: 'BeeCodeAI-Setup.exe' })).toBeVisible()

  // 收起安装面板，回到列表再进入详情
  await page.getByRole('button', { name: '安装 / 重新安装' }).click()
  await page.getByRole('button', { name: '返回' }).click()
  await page.getByRole('button', { name: '查看详情 Workstation' }).click()
  // 详情页只承载身份：在线标识 + 状态卡，资源健康（运行正常）只在资源监控页
  await expect(page.getByText('在线', { exact: true })).toBeVisible()
  await expect(page.getByText('Claude', { exact: true })).toBeVisible()
  await expect(page.getByText('vtest')).toBeVisible()

  // 状态卡直接展示当前/最新 Daemon 版本，无需折叠展开
  await expect(page.getByText('当前版本')).toBeVisible()
  await expect(page.getByText('最新版本')).toBeVisible()
  await expect(page.getByText('20260816051456-6a335a4155d9').first()).toBeVisible()

  // 重命名走名称旁的行内编辑；改名后 Header 与状态卡同步为新名称
  await page.getByRole('button', { name: '重命名' }).click()
  await page.getByLabel('显示名称').fill('Renamed')
  await page.getByRole('button', { name: '确认名称' }).click()
  await expect(page.getByRole('heading', { name: 'Renamed' }).first()).toBeVisible()

  // 电脑列表卡片同时提供版本、资源摘要和两个明确操作
  await page.getByRole('button', { name: '返回' }).click()
  const card = page.getByRole('button', { name: '查看详情 Renamed' }).locator('..').locator('..')
  await expect(card.getByText('20260816051456-6a335a4155d9')).toBeVisible()
  await expect(card.getByText('40% 已用')).toBeVisible()
  await expect(card.getByText('内存正常 · IO正常')).toBeVisible()
  await page.getByRole('button', { name: '资源监控 Renamed' }).click()
  // 监控页：刷新按钮在标题栏右上角，关键指标与结论横幅齐备
  await expect(page.getByRole('button', { name: '刷新实时资源' })).toBeVisible()
  await expect(page.getByText('系统压力')).toBeVisible()
  await expect(page.getByText('活跃会话 0')).toBeVisible()

  // 离线后手动刷新仍保留在监控页，结论横幅人话化
  await page.request.post(`${serverUrl}/__test/offline`)
  await page.getByRole('button', { name: '刷新实时资源' }).click()
  await expect(page.getByText('电脑离线').first()).toBeVisible()

  // 回到详情页执行删除
  await page.getByRole('button', { name: '返回' }).click()
  await page.getByRole('button', { name: '查看详情 Renamed' }).click()
  await page.request.post(`${serverUrl}/api/agent/create`, {
    headers: { Authorization: 'Bearer fake-session' },
    data: { name: 'Delete impact Agent', computerId: 1, runtimeType: 'claude' },
  })
  await page.reload()
  await expect(page.getByRole('heading', { name: 'Renamed' }).first()).toBeVisible()
  await expect(page.getByText('未安装')).toBeVisible()
  await page.getByRole('button', { name: '删除电脑' }).click()
  const deleteSheet = page.getByRole('dialog')
  await expect(deleteSheet.getByText('删除「Renamed」')).toBeVisible()
  await expect(deleteSheet.getByText('Delete impact Agent', { exact: true })).toBeVisible()
  await deleteSheet.getByRole('button', { name: '删除', exact: true }).click()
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
    '/api/computer/installConfig',
    '/api/computer/get',
    '/api/computer/resource',
    '/api/computer/runtimeInfo',
  ]) {
    expect(recorded.some((request) => request.method === 'POST' && request.path === path)).toBe(
      true,
    )
  }
  for (const path of ['/api/computer/resource', '/api/computer/runtimeInfo']) {
    expect(recorded.find((request) => request.path === path)?.body.id).toBe(1)
  }
  expect(
    businessRequests.every((url) =>
      /\/api\/(server\/health|auth\/me|computer\/(create|installConfig|list|get|rename|delete|status|resource|runtimeInfo)|agent\/list|repo\/list|collection\/list|modelProvider\/list|task\/list|session\/list|user\/list|memoryPool\/list)$/.test(
        new URL(url).pathname,
      ),
    ),
  ).toBe(true)
})
