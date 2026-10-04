import { expect, test } from './fixtures'

test.beforeEach(async ({ page }) => {
  await page.request.post(`${process.env.PLAYWRIGHT_SERVER_URL}/__test/reset`)
  await page.request.post(`${process.env.PLAYWRIGHT_SERVER_URL}/__test/session-visuals`)
  await page.request.post(`${process.env.PLAYWRIGHT_SERVER_URL}/__test/message-store-missing`)
})

test('new session without a message store shows a neutral starting state and keeps real loss explicit', async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 760 })
  await page.goto('/')
  await page.getByRole('button', { name: '打开任务 Session 状态视觉验收' }).click()

  // Session 201：lastStatus=preparing，store 尚未创建 → 中性启动态，不显示错误
  await page
    .getByRole('button', { name: /超长中英文混合 Agent Alpha Engineering Assistant：启动中/ })
    .click()
  await expect(page.getByText('编程引擎启动中')).toBeVisible()
  await expect(page.getByText('本地消息记录已不存在')).toHaveCount(0)

  await page.getByLabel('返回').click()
  // Session 202：lastStatus=idle，store 确实不在 → 仍显式报错
  await page.getByRole('button', { name: /Visual Agent 2：空闲/ }).click()
  await expect(page.getByText('本地消息记录已不存在')).toBeVisible()
})
