import { expect, test } from './fixtures'

test.beforeEach(async ({ page }) => {
  await page.request.post(`${process.env.PLAYWRIGHT_SERVER_URL}/__test/reset`)
  await page.request.post(`${process.env.PLAYWRIGHT_SERVER_URL}/__test/session-visuals`)
})

test('shows task workflow metadata and keeps recurring states distinct', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 360, height: 900 })
  await page.goto('/')

  const waitingCard = page.getByText('每日需求整理').locator('..').locator('..')
  await expect(waitingCard).toBeVisible()
  await expect(waitingCard.getByText('讨论')).toBeVisible()
  await expect(waitingCard.getByLabel('特权模式已开启')).toBeVisible()
  await expect(waitingCard.getByLabel('自动跟进已开启')).toBeVisible()
  await expect(waitingCard.getByRole('button', { name: '执行', exact: true })).toBeVisible()
  await expect(waitingCard.locator('.agent-status-row')).toHaveCount(0)

  const runningCard = page.getByText('每周质量巡检').locator('..').locator('..')
  await expect(runningCard).toBeVisible()
  await expect(runningCard.getByText('实施')).toBeVisible()
  await expect(runningCard.getByLabel('自动跟进已开启')).toBeVisible()
  await expect(runningCard.locator('.agent-status-row')).toBeVisible()
  await expect(runningCard.getByRole('button', { name: '执行', exact: true })).toHaveCount(0)

  const regularCard = page.getByRole('button', { name: '打开任务 Session 状态视觉验收' })
  await expect(regularCard.getByText('审查')).toBeVisible()
  await expect(regularCard.getByLabel('特权模式已开启')).toBeVisible()
  await expect(regularCard.getByLabel('自动跟进已开启')).toBeVisible()

  const noAgentCard = page.getByRole('button', { name: '打开任务 暂无 Agent 的待办任务' })
  await expect(noAgentCard).toBeVisible()
  await expect(noAgentCard.getByText('讨论')).toBeVisible()
  await expect(noAgentCard.locator('.agent-status-row')).toHaveCount(0)
  await expect(noAgentCard.locator('div').last()).toHaveText(/\d{2}:\d{2}/)

  await expect(page.getByText(/central event|Comment preview/i)).toHaveCount(0)

  const screenshot = testInfo.outputPath('task-card-workflow-metadata-360.png')
  await page.screenshot({ path: screenshot, fullPage: true })
  await testInfo.attach('task-card-workflow-metadata-360', {
    path: screenshot,
    contentType: 'image/png',
  })
})
