import { expect, test } from './fixtures'

test.beforeEach(async ({ page }) => {
  await page.request.post(`${process.env.PLAYWRIGHT_SERVER_URL}/__test/reset`)
})

test('shows Computer selection and the actual execution location', async ({ page }, testInfo) => {
  await page.request.post(`${process.env.PLAYWRIGHT_SERVER_URL}/__test/pr-computer-visuals`)
  await page.setViewportSize({ width: 360, height: 900 })
  await page.goto('/home/tasks/95')
  await page.getByRole('button', { name: 'GitHub PR acme/app 42' }).click()

  await expect(page.getByText('选择执行电脑')).toBeVisible()
  await expect(page.getByText('执行位置：尚未选择')).toBeVisible()
  await expect(page.getByRole('button', { name: /Office PC/ })).toBeDisabled()
  await page.getByText('选择执行电脑').scrollIntoViewIfNeeded()
  const selectionScreenshot = testInfo.outputPath('pr-computer-selection-360.png')
  await page.screenshot({ path: selectionScreenshot, fullPage: true })
  await testInfo.attach('pr-computer-selection-360', {
    path: selectionScreenshot,
    contentType: 'image/png',
  })

  await page.getByRole('button', { name: /Work MacBook/ }).click()
  await expect(page.getByText('执行位置：Work MacBook · 在线')).toBeVisible()
  await expect(page.getByText('Scope PR operations to the Human Computer')).toBeVisible()
  const executionScreenshot = testInfo.outputPath('pr-computer-execution-360.png')
  await page.screenshot({ path: executionScreenshot, fullPage: true })
  await testInfo.attach('pr-computer-execution-360', {
    path: executionScreenshot,
    contentType: 'image/png',
  })

  await page.getByRole('button', { name: '合并 PR' }).click()
  await expect(page.getByText('平台已确认合并')).toBeVisible()
  const mergedScreenshot = testInfo.outputPath('pr-computer-merged-360.png')
  await page.screenshot({ path: mergedScreenshot, fullPage: true })
  await testInfo.attach('pr-computer-merged-360', {
    path: mergedScreenshot,
    contentType: 'image/png',
  })
})

test('keeps the execution location when the merge outcome is unknown', async ({
  page,
}, testInfo) => {
  await page.request.post(`${process.env.PLAYWRIGHT_SERVER_URL}/__test/pr-computer-visuals`, {
    data: { mergeUnknown: true },
  })
  await page.setViewportSize({ width: 360, height: 900 })
  await page.goto('/home/tasks/95')
  await page.getByRole('button', { name: 'GitHub PR acme/app 42' }).click()
  await page.getByRole('button', { name: /Work MacBook/ }).click()
  await expect(page.getByText('执行位置：Work MacBook · 在线')).toBeVisible()

  await page.getByRole('button', { name: '合并 PR' }).click()
  await expect(page.getByText('合并结果待平台确认')).toBeVisible()
  await expect(page.getByText('执行位置：Work MacBook · 在线')).toBeVisible()
  await expect(page.getByRole('button', { name: '合并 PR' })).toHaveCount(0)
  const unknownScreenshot = testInfo.outputPath('pr-computer-outcome-unknown-360.png')
  await page.screenshot({ path: unknownScreenshot, fullPage: true })
  await testInfo.attach('pr-computer-outcome-unknown-360', {
    path: unknownScreenshot,
    contentType: 'image/png',
  })
})
