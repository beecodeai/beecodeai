import { expect, test } from './fixtures'

test.beforeEach(async ({ page }) => {
  await page.request.post(`${process.env.PLAYWRIGHT_SERVER_URL}/__test/reset`)
  await page.request.post(`${process.env.PLAYWRIGHT_SERVER_URL}/__test/task-session`)
  await page.request.post(`${process.env.PLAYWRIGHT_SERVER_URL}/__test/goose-messages`)
})

test('renders Goose tool facts and Runtime recovery without claiming the Session ended', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/')
  await page.evaluate(() => history.pushState({}, '', '/home/tasks/31/sessions/41'))
  await page.evaluate(() => window.dispatchEvent(new PopStateEvent('popstate')))

  await expect(page.getByText('运行实例已恢复，Session 继续工作。')).toBeVisible()
  await expect(page.getByText('运行实例因空闲已释放，后续消息会自动恢复')).toBeVisible()
  await expect(page.getByText('会话已关闭')).toHaveCount(0)
  await expect(page.getByText('会话终止')).toHaveCount(0)
  await expect(page.getByText(/^\d{2}:\d{2}:\d{2}$/).first()).toBeVisible()
  await expect(page.getByText('~1.6K', { exact: true })).toBeVisible()

  const timelinePath = testInfo.outputPath('goose-runtime-recovery-timeline.png')
  await page.screenshot({ path: timelinePath, fullPage: true })
  await testInfo.attach('goose-runtime-recovery-timeline', {
    path: timelinePath,
    contentType: 'image/png',
  })

  await page.setViewportSize({ width: 768, height: 900 })
  const wideTimelinePath = testInfo.outputPath('goose-runtime-recovery-timeline-768.png')
  await page.screenshot({ path: wideTimelinePath, fullPage: true })
  await testInfo.attach('goose-runtime-recovery-timeline-768', {
    path: wideTimelinePath,
    contentType: 'image/png',
  })
  await page.setViewportSize({ width: 390, height: 844 })

  const readCard = page.getByRole('button', { name: /rg 'READ_MARKER' fixture\.txt/ })
  await readCard.scrollIntoViewIfNeeded()
  await expect(readCard.getByText('3.7s', { exact: true })).toHaveCount(0)
  await expect(readCard.getByText('~1.3K', { exact: true })).toBeVisible()
  await readCard.click()
  await expect(page.getByText('READ_MARKER_614', { exact: false })).toBeVisible()

  const readPath = testInfo.outputPath('goose-shell-read-result.png')
  await page.screenshot({ path: readPath, fullPage: true })
  await testInfo.attach('goose-shell-read-result', { path: readPath, contentType: 'image/png' })

  const failureCard = page.getByText("sh -c 'echo GOOSE_FAILURE >&2; exit 7'")
  await failureCard.scrollIntoViewIfNeeded()
  await failureCard.click()
  await expect(page.getByText('GOOSE_FAILURE\nexited with code 7', { exact: true })).toBeVisible()

  const failurePath = testInfo.outputPath('goose-shell-failure-result.png')
  await page.screenshot({ path: failurePath, fullPage: true })
  await testInfo.attach('goose-shell-failure-result', {
    path: failurePath,
    contentType: 'image/png',
  })

  const historicalRead = page.getByText('/workspace/legacy.txt')
  await historicalRead.scrollIntoViewIfNeeded()
  await historicalRead.click()
  await expect(page.getByText('HISTORICAL_READ_REPAIRED')).toBeVisible()

  const historicalPath = testInfo.outputPath('goose-historical-read-repaired.png')
  await page.screenshot({ path: historicalPath, fullPage: true })
  await testInfo.attach('goose-historical-read-repaired', {
    path: historicalPath,
    contentType: 'image/png',
  })
})
