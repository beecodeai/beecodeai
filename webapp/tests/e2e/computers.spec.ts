import type { Page } from '@playwright/test'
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

  // 创建成功后 replace 到详情页：默认「未安装」，安装指引常驻展开
  const daemonInstallConfig = `beecodeai_${Buffer.from(
    JSON.stringify({ serverUrl, computerId: 1, enrollmentCode: 'EnrollCode01' }),
  ).toString('base64url')}`
  const posixCommand = `curl -fsSL '${serverUrl}/install.sh' -o /tmp/beecodeai.sh && bash /tmp/beecodeai.sh --config '${daemonInstallConfig}'`
  await expect(page.getByText('未安装', { exact: true })).toBeVisible()
  await expect(page.getByText(posixCommand)).toBeVisible()
  await expect(page.getByRole('button', { name: '复制命令' })).toBeVisible()

  // Windows 的下载与配置码在自己的 tab，默认 macOS/Linux 不显示
  await page.getByRole('tab', { name: 'Windows' }).click()
  await expect(page.getByRole('button', { name: '下载艺爪编程安装程序.exe' })).toBeVisible()
  await expect(page.getByRole('button', { name: '复制配置码' })).toBeVisible()
  await page.getByRole('tab', { name: 'macOS / Linux' }).click()

  // 显式上线（安装完成）→ 已安装在线；安装面板轮询到后自动刷新页面
  await page.request.post(`${serverUrl}/__test/computer-online`)
  await expect(page.getByText('在线', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: '重新安装' })).toBeVisible()
  await expect(page.getByText('Claude Code', { exact: true })).toBeVisible()
  await expect(page.getByText('vtest')).toBeVisible()

  // 状态卡只展示「版本」，不再有「最新版本」行
  await expect(page.getByText('版本', { exact: true })).toBeVisible()
  await expect(page.getByText('最新版本')).toHaveCount(0)
  await expect(page.getByText('20260816051456-6a335a4155d9').first()).toBeVisible()

  // 重命名改用对话框；改名后 Header 与状态卡同步为新名称
  await page.getByRole('button', { name: '重命名' }).click()
  const renameDialog = page.getByRole('dialog')
  await renameDialog.getByLabel('显示名称').fill('Renamed')
  await renameDialog.getByRole('button', { name: '保存' }).click()
  await expect(page.getByRole('heading', { name: 'Renamed' }).first()).toBeVisible()

  // 电脑列表卡片提供版本、资源摘要与资源监控入口，整卡可点进详情
  await page.getByRole('button', { name: '返回' }).click()
  const card = page.getByRole('button', { name: '打开电脑 Renamed' })
  await expect(card.getByText('20260816051456-6a335a4155d9')).toBeVisible()
  await expect(card.getByText('已用 39.1 KiB')).toBeVisible()
  await expect(card.getByText('已用 4.6 GiB')).toBeVisible()
  await page.getByRole('button', { name: '资源监控 Renamed' }).click()
  // 监控页：刷新按钮在标题栏右上角，关键指标与结论横幅齐备
  await expect(page.getByRole('button', { name: '刷新实时资源' })).toBeVisible()
  await expect(page.getByText('系统压力')).toBeVisible()
  await expect(page.getByText('进行中对话 0')).toBeVisible()

  // 离线后手动刷新仍保留在监控页，结论横幅人话化
  await page.request.post(`${serverUrl}/__test/offline`)
  await page.getByRole('button', { name: '刷新实时资源' }).click()
  await expect(page.getByText('离线').first()).toBeVisible()

  // 回到详情页执行删除
  await page.getByRole('button', { name: '返回' }).click()
  await page.getByRole('button', { name: '打开电脑 Renamed' }).click()
  await page.request.post(`${serverUrl}/api/agent/create`, {
    headers: { Authorization: 'Bearer fake-session' },
    data: { name: 'Delete impact Agent', computerId: 1, runtimeType: 'claude' },
  })
  await page.reload()
  await expect(page.getByRole('heading', { name: 'Renamed' }).first()).toBeVisible()
  // 离线但已安装：显示「离线」而不是「未安装」
  await expect(page.getByText('离线', { exact: true })).toBeVisible()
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
  const unmatched = businessRequests.filter(
    // Profile 列会拉取当前用户的记忆计数，memory/list 属于电脑页的预期请求
    (url) =>
      !/\/api\/(server\/health|server\/backup\/status|auth\/me|computer\/(create|installConfig|list|get|rename|delete|status|resource|runtimeInfo|gitKeyStatus)|agent\/list|repo\/list|team\/list|computer\/giteaStatus|modelProvider\/list|task\/list|session\/list|user\/list|memory\/list|credential\/list)$/.test(
        new URL(url).pathname,
      ),
  )
  expect(unmatched).toEqual([])
})

const noopResource = (systemMemory?: {
  totalBytes: number
  availableBytes: number
  usedPercent: number
}) => ({
  isolation: 'noop',
  fallbackReason: null,
  ...(systemMemory ? { systemMemory } : {}),
  guard: {
    psi: { memory: 'unavailable', io: 'unavailable' },
    limits: { cpuCores: 0, memoryHighBytes: 0, memoryMaxBytes: 0 },
  },
  disk: {
    status: 'ok',
    path: '/',
    totalBytes: 100_000,
    availableBytes: 43_000,
    usedBytes: 57_000,
    warningPercent: 80,
    blockPercent: 95,
    usedPercent: 57,
  },
  btrfs: { health: { status: 'not_btrfs', path: '/' } },
  thermal: { sensors: [] },
  activeSessionCount: 0,
  sessions: [],
  heavyWorkloads: [],
})

async function openNoopComputerList(page: Page, serverUrl: string, resource: unknown) {
  await page.request.post(serverUrl + '/__test/reset')
  await page.request.post(serverUrl + '/api/computer/create', {
    headers: { Authorization: 'Bearer fake-session' },
    data: { name: 'Noop Mac' },
  })
  // 新建默认未安装；这里要验证资源 pill，先显式上线
  await page.request.post(serverUrl + '/__test/computer-online')
  await page.route('**/api/computer/resource', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(resource) }),
  )
  await page.goto('/computers')
  return page.getByRole('button', { name: '打开电脑 Noop Mac' })
}

test('noop 平台 + 有 systemMemory：展示内存值并显示「运行正常」', async ({ page }) => {
  const serverUrl = process.env.PLAYWRIGHT_SERVER_URL!
  const card = await openNoopComputerList(
    page,
    serverUrl,
    noopResource({ totalBytes: 8_000_000_000, availableBytes: 2_160_000_000, usedPercent: 73 }),
  )
  await expect(card.getByText('运行正常')).toBeVisible()
  await expect(card.getByText('已用 5.4 GiB')).toBeVisible()
  await expect(card.getByText('暂不可获取')).toHaveCount(0)
})

test('noop 平台 + 旧 daemon 缺 systemMemory：「暂不可获取」，不出现裸 —', async ({ page }) => {
  const serverUrl = process.env.PLAYWRIGHT_SERVER_URL!
  const card = await openNoopComputerList(page, serverUrl, noopResource())
  await expect(card.getByText('运行正常')).toBeVisible()
  await expect(card.getByText('暂不可获取')).toBeVisible()
  await expect(card.getByText('—', { exact: true })).toHaveCount(0)
})

test('键盘可达：整卡 Enter 进详情，卡片内「资源监控」Enter 进监控页', async ({ page }) => {
  const serverUrl = process.env.PLAYWRIGHT_SERVER_URL!
  await page.request.post(serverUrl + '/__test/reset')
  await page.request.post(serverUrl + '/api/computer/create', {
    headers: { Authorization: 'Bearer fake-session' },
    data: { name: 'Keyboard Mac' },
  })
  await page.request.post(serverUrl + '/__test/computer-online')
  await page.goto('/computers')

  // 卡片自身聚焦：Enter 进详情
  const card = page.getByRole('button', { name: '打开电脑 Keyboard Mac' })
  await card.focus()
  await page.keyboard.press('Enter')
  await expect(page).toHaveURL(/\/computers\/1$/)
  await page.getByRole('button', { name: '返回' }).click()

  // 内层「资源监控」聚焦：Enter 进监控页，不冒泡成整卡详情
  const resource = page.getByRole('button', { name: '资源监控 Keyboard Mac' })
  await resource.focus()
  await page.keyboard.press('Enter')
  await expect(page).toHaveURL(/\/resources\/1$/)
})
