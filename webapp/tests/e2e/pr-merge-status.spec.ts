import type { Page } from '@playwright/test'
import { expect, test } from './fixtures'

async function enablePrVisuals(page: Page, data: Record<string, unknown>) {
  await page.request.post(`${process.env.PLAYWRIGHT_SERVER_URL}/__test/pr-computer-visuals`, {
    data,
  })
}

test.beforeEach(async ({ page }) => {
  await page.request.post(`${process.env.PLAYWRIGHT_SERVER_URL}/__test/reset`)
})

test('keeps concurrent PR merges independent', async ({ page }, testInfo) => {
  await enablePrVisuals(page, {
    twoLinks: true,
    skipComputerSelection: true,
    mergeDelayMs: 3000,
  })
  await page.setViewportSize({ width: 360, height: 900 })
  await page.goto('/home/tasks/95')

  const pr42 = page.getByRole('button', { name: 'GitHub 变更 acme/app 42' })
  const pr43 = page.getByRole('button', { name: 'GitHub 变更 acme/app 43' })
  await expect(pr42).toBeVisible()
  await expect(pr43).toBeVisible()
  await expect(pr42).toContainText('进行中')
  await expect(pr43).toContainText('进行中')

  // PR42 发起合并（服务端延迟 3s）
  await pr42.click()
  await page.getByRole('button', { name: '合并变更' }).click()
  await page.keyboard.press('Escape')

  // 关掉弹层后，讨论流里的 PR42 链接继续显示「合并中」
  await expect(pr42).toContainText('合并中')
  const merging = testInfo.outputPath('pr-merge-status-merging-360.png')
  await page.screenshot({ path: merging, fullPage: true })
  await testInfo.attach('pr-merge-status-merging-360', { path: merging, contentType: 'image/png' })

  // PR42 合并进行中：打开 PR43，弹层完整展开后截图，清楚看到「合并变更」按钮可用
  await pr43.click()
  const merge43 = page.getByRole('button', { name: '合并变更' })
  await expect(merge43).toBeEnabled()
  await expect(page.getByText('Scope PR operations to the Human Computer')).toBeVisible()
  await page.waitForTimeout(700)
  await merge43.scrollIntoViewIfNeeded()
  const independent = testInfo.outputPath('pr-merge-status-pr2-independent-360.png')
  await page.screenshot({ path: independent, fullPage: true })
  await testInfo.attach('pr-merge-status-pr2-independent-360', {
    path: independent,
    contentType: 'image/png',
  })
  await page.keyboard.press('Escape')

  // PR42 完成后只有它变「已合并」，PR43 不受影响
  await expect(pr42).toContainText('已合并', { timeout: 10000 })
  await expect(pr43).toContainText('进行中')
  const merged = testInfo.outputPath('pr-merge-status-merged-360.png')
  await page.screenshot({ path: merged, fullPage: true })
  await testInfo.attach('pr-merge-status-merged-360', { path: merged, contentType: 'image/png' })
})

test('shows the same merging state for a PR link inside a markdown attachment', async ({
  page,
}, testInfo) => {
  await enablePrVisuals(page, {
    twoLinks: true,
    skipComputerSelection: true,
    mergeDelayMs: 6000,
  })
  await page.setViewportSize({ width: 360, height: 900 })
  await page.goto('/home/tasks/95')

  // 从讨论流发起 PR42 合并
  const pr42 = page.getByRole('button', { name: 'GitHub 变更 acme/app 42' })
  await pr42.click()
  await page.getByRole('button', { name: '合并变更' }).click()
  await page.keyboard.press('Escape')
  await expect(pr42).toContainText('合并中')

  // 打开含同一个 PR 链接的 markdown 附件：预览里的链接也显示「合并中」
  await page.getByRole('link', { name: '合并报告' }).click()
  const preview = page.locator('section[aria-label="附件预览"]')
  await expect(preview.getByRole('heading', { name: '合并报告' })).toBeVisible()
  const previewChip = preview.getByRole('button', { name: 'GitHub 变更 acme/app 42' })
  await expect(previewChip).toContainText('合并中')
  // 与讨论流一致：同一个 PR 在讨论流也仍是「合并中」
  await expect(pr42).toContainText('合并中')

  const screenshot = testInfo.outputPath('pr-merge-status-attachment-360.png')
  await page.screenshot({ path: screenshot, fullPage: true })
  await testInfo.attach('pr-merge-status-attachment-360', {
    path: screenshot,
    contentType: 'image/png',
  })
})

test('keeps the merge failure reason after closing and reopening the drawer', async ({
  page,
}, testInfo) => {
  await enablePrVisuals(page, { skipComputerSelection: true, mergeFail: true })
  await page.setViewportSize({ width: 360, height: 900 })
  await page.goto('/home/tasks/95')

  const pr42 = page.getByRole('button', { name: 'GitHub 变更 acme/app 42' })
  await pr42.click()
  await page.getByRole('button', { name: '合并变更' }).click()
  await expect(page.getByText('合并未完成')).toBeVisible()
  await page.waitForTimeout(600)
  const failedOpen = testInfo.outputPath('pr-merge-status-failure-open-360.png')
  await page.screenshot({ path: failedOpen, fullPage: true })
  await testInfo.attach('pr-merge-status-failure-open-360', {
    path: failedOpen,
    contentType: 'image/png',
  })

  // 关闭再打开：失败原因仍在（PR 仍未合并）
  await page.keyboard.press('Escape')
  await pr42.click()
  await expect(page.getByText('合并未完成')).toBeVisible()
  await page.waitForTimeout(600)

  const screenshot = testInfo.outputPath('pr-merge-status-failure-retained-360.png')
  await page.screenshot({ path: screenshot, fullPage: true })
  await testInfo.attach('pr-merge-status-failure-retained-360', {
    path: screenshot,
    contentType: 'image/png',
  })
})

test('clears the retained failure once the platform reports merged', async ({ page }, testInfo) => {
  await enablePrVisuals(page, { skipComputerSelection: true, mergeFail: true })
  await page.setViewportSize({ width: 360, height: 900 })
  await page.goto('/home/tasks/95')

  const pr42 = page.getByRole('button', { name: 'GitHub 变更 acme/app 42' })
  await pr42.click()
  await page.getByRole('button', { name: '合并变更' }).click()
  await expect(page.getByText('合并未完成')).toBeVisible()

  // 平台变成已合并后刷新：旧失败原因消失，链接与弹层都变「已合并」
  await page.request.post(`${process.env.PLAYWRIGHT_SERVER_URL}/__test/pr-merge-state`, {
    data: { url: 'https://github.com/acme/app/pull/42', state: 'merged' },
  })
  await page.getByRole('button', { name: '刷新平台状态' }).click()
  await expect(page.getByText('合并未完成')).toHaveCount(0)
  await expect(page.getByRole('dialog').getByText('已合并')).toBeVisible()
  await page.waitForTimeout(600)

  const screenshot = testInfo.outputPath('pr-merge-status-terminal-clears-error-360.png')
  await page.screenshot({ path: screenshot, fullPage: true })
  await testInfo.attach('pr-merge-status-terminal-clears-error-360', {
    path: screenshot,
    contentType: 'image/png',
  })
})
