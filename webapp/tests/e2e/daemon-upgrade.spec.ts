import { expect, test } from './fixtures'

const OLD = '20260816051456-aaaaaaaaaaaa'
const NEW = '20260816051457-bbbbbbbbbbbb'

async function prepareUpgradeComputer(
  page: import('@playwright/test').Page,
  result: 'ok' | 'failed',
) {
  const serverUrl = process.env.PLAYWRIGHT_SERVER_URL!
  await page.request.post(`${serverUrl}/__test/reset`)
  await page.request.post(`${serverUrl}/api/computer/create`, {
    headers: { Authorization: 'Bearer fake-session' },
    data: { name: 'Upgrade Workstation' },
  })
  await page.request.post(`${serverUrl}/__test/daemon-upgrade`, { data: { result } })
  return serverUrl
}

test('daemon upgrade: list tag, version picker and completed result', async ({ page }) => {
  const serverUrl = await prepareUpgradeComputer(page, 'ok')

  await page.goto('/computers')
  await expect(page.getByText('可升级')).toBeVisible()

  await page.getByRole('button', { name: '查看详情 Upgrade Workstation' }).click()
  await expect(page.getByText('当前版本')).toBeVisible()
  await expect(page.getByText('最新版本')).toBeVisible()

  await page.getByRole('button', { name: '升级 daemon' }).click()
  const upgradeButton = page.getByRole('dialog').getByRole('button', { name: '升级', exact: true })
  await expect(upgradeButton).toBeVisible()
  // 默认选中最新版本
  await expect(page.getByRole('button', { name: '选择版本' })).toContainText(NEW)

  await page.getByRole('button', { name: '选择版本' }).click()
  await expect(page.getByRole('button', { name: new RegExp(OLD) })).toBeVisible()

  await upgradeButton.click()
  await expect(page.getByText('正在处理，可以离开此页面')).toBeVisible()

  await page.request.post(`${serverUrl}/__test/daemon-upgrade-complete`)
  await expect(page.getByRole('dialog').getByText('升级完成')).toBeVisible({ timeout: 15_000 })
  await expect(page.getByRole('dialog').getByText(`已升级到 ${NEW}`)).toBeVisible()
  // 已是最新：详情页不再显示升级操作
  await expect(page.getByRole('button', { name: '升级 daemon' })).toHaveCount(0)

  // 关闭 Drawer 回列表：列表读同一份权威状态，版本=NEW 且「可升级」消失
  await page.getByRole('dialog').getByRole('button', { name: '完成' }).click()
  await page.getByRole('button', { name: '返回' }).click()
  await expect(page).toHaveURL(/\/computers$/)
  await expect(page.getByText(`版本 ${NEW}`)).toBeVisible()
  await expect(page.getByText('可升级')).toHaveCount(0)
})

test('daemon upgrade: failed result with a plain-language reason', async ({ page }) => {
  const serverUrl = await prepareUpgradeComputer(page, 'failed')

  await page.goto('/computers/1')
  await page.getByRole('button', { name: '升级 daemon' }).click()
  await page.getByRole('dialog').getByRole('button', { name: '升级', exact: true }).click()
  await expect(page.getByText('正在处理，可以离开此页面')).toBeVisible()

  await page.request.post(`${serverUrl}/__test/daemon-upgrade-complete`)
  await expect(page.getByRole('dialog').getByText('升级失败，请重试')).toBeVisible({
    timeout: 15_000,
  })
  await expect(
    page.getByRole('dialog').getByRole('button', { name: '重试', exact: true }),
  ).toBeVisible()
})
