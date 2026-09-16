import { expect, test } from './fixtures'

test.beforeEach(async ({ page }) => {
  await page.request.post(`${process.env.PLAYWRIGHT_SERVER_URL}/__test/reset`)
  await page.request.post(`${process.env.PLAYWRIGHT_SERVER_URL}/__test/task-session`)
  await page.request.post(`${process.env.PLAYWRIGHT_SERVER_URL}/__test/circuit-breaker-notice`)
})

test('renders a circuit-breaker notice as a warning terminal block', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/')
  await page.evaluate(() => history.pushState({}, '', '/home/tasks/31/sessions/41'))
  await page.evaluate(() => window.dispatchEvent(new PopStateEvent('popstate')))

  const headline = '⚠️ 系统提醒：你的会话因「进程数接近上限」被资源熔断终止。'
  await expect(page.getByText(headline, { exact: true })).toBeVisible()
  await expect(
    page.getByText('触发指标: pidsCurrent=1022, pidsMax=1024', { exact: false }),
  ).toBeVisible()
  // 被覆盖的 close 超时错误码不再作为 headline，熔断原因取代它
  await expect(page.getByText(/运行实例异常终止 · RUNTIME_WORKER_CLOSE_FAILED/)).toHaveCount(0)

  const path = testInfo.outputPath('circuit-breaker-notice.png')
  await page.screenshot({ path, fullPage: true })
  await testInfo.attach('circuit-breaker-notice', { path, contentType: 'image/png' })
})
