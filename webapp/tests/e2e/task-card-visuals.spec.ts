import type { Locator, Page } from '@playwright/test'
import { expect, test } from './fixtures'

/** 「已关闭」独立按需：展开后才拉取 closed；pinned+closed 任务随 closed 一起出现。 */
async function expandClosedGroup(page: Page) {
  await page.getByText('已关闭', { exact: true }).click()
  await expect(page.getByRole('button', { name: '打开任务 已完成的历史任务' })).toBeVisible()
}

test.beforeEach(async ({ page }) => {
  await page.request.post(`${process.env.PLAYWRIGHT_SERVER_URL}/__test/reset`)
  await page.request.post(`${process.env.PLAYWRIGHT_SERVER_URL}/__test/session-visuals`)
})

for (const key of ['Enter', 'Space']) {
  test(`keyboard ${key} triggers a waiting recurring task without opening it`, async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 900 })
    await page.goto('/')

    let triggerRequests = 0
    let finishTrigger: (() => void) | undefined
    const triggerBlocked = new Promise<void>((resolve) => {
      finishTrigger = resolve
    })
    await page.route('**/api/task/trigger', async (route) => {
      triggerRequests += 1
      await triggerBlocked
      await route.fulfill({
        status: 409,
        contentType: 'application/json',
        body: JSON.stringify({ code: 'RunAlreadyActive', message: 'keyboard fixture' }),
      })
    })

    const waitingCard = page.getByRole('button', { name: /^每日需求整理 / }).locator('..')
    const executeButton = waitingCard.getByRole('button', { name: '执行', exact: true })
    await executeButton.focus()
    await page.keyboard.press(key)

    await expect(waitingCard.getByText('触发中')).toBeVisible()
    await expect.poll(() => triggerRequests).toBe(1)
    expect(new URL(page.url()).pathname).toBe('/home')
    finishTrigger?.()
  })
}

test('shows task workflow metadata and keeps recurring states distinct', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 360, height: 900 })
  await page.goto('/')
  await expandClosedGroup(page)

  const pinnedGroup = page.getByText('置顶', { exact: true }).locator('../..')
  await expect(pinnedGroup.getByText('Session 状态视觉验收')).toBeVisible()
  await expect(pinnedGroup.getByText('每日需求整理')).toBeVisible()
  await expect(pinnedGroup.getByText('已完成的历史任务')).toBeVisible()

  const waitingCard = page.getByRole('button', { name: /^每日需求整理 / }).locator('..')
  await expect(waitingCard).toBeVisible()
  await expect(waitingCard.getByText('讨论')).toBeVisible()
  await expect(waitingCard.getByLabel('特权模式已开启')).toBeVisible()
  await expect(waitingCard.getByLabel('自动跟进已开启')).toBeVisible()
  await expect(waitingCard.getByRole('button', { name: '执行', exact: true })).toBeVisible()
  await expect(waitingCard.locator('.agent-status-row')).toHaveCount(0)
  await expect(waitingCard.locator('.task-card-trigger-row')).toContainText('待触发')

  const runningCard = page
    .getByRole('button', {
      name: /^每周质量巡检与跨仓依赖健康状态跟踪 /,
    })
    .locator('..')
  await expect(runningCard).toBeVisible()
  await expect(runningCard.getByText('实施')).toBeVisible()
  await expect(runningCard.getByLabel('自动跟进已开启')).toBeVisible()
  await expect(runningCard.locator('.agent-status-row')).toBeVisible()
  await expect(runningCard.getByRole('button', { name: '执行', exact: true })).toHaveCount(0)
  await expect(runningCard.getByTestId('task-unread-dot')).toHaveCSS(
    'background-color',
    'rgb(0, 122, 255)',
  )
  const [runningTitleBox, runningDotBox] = await Promise.all([
    runningCard.getByText('每周质量巡检与跨仓依赖健康状态跟踪').boundingBox(),
    runningCard.getByTestId('task-unread-dot').boundingBox(),
  ])
  expect(runningTitleBox).not.toBeNull()
  expect(runningDotBox).not.toBeNull()
  expect(runningTitleBox!.x + runningTitleBox!.width).toBeLessThan(runningDotBox!.x)

  const regularCard = page.getByRole('button', { name: '打开任务 Session 状态视觉验收' })
  await expect(regularCard.getByText('审查')).toBeVisible()
  await expect(regularCard.getByLabel('特权模式已开启')).toBeVisible()
  await expect(regularCard.getByLabel('自动跟进已开启')).toBeVisible()
  await expect(regularCard.getByTestId('task-unread-dot')).toHaveCSS(
    'background-color',
    'rgb(0, 122, 255)',
  )

  const regularMetadata = regularCard.locator('.task-card-metadata-row > span').first()
  const regularTitle = regularCard.getByText('Session 状态视觉验收')
  const recurringMetadata = waitingCard.locator('.task-card-metadata-row > span').first()
  const recurringTitle = waitingCard.getByText('每日需求整理')
  const recurringTrigger = waitingCard.locator('.task-card-trigger-row > span')
  const [
    regularTitleBox,
    regularMetadataBox,
    recurringTitleBox,
    recurringMetadataBox,
    recurringTriggerBox,
  ] = await Promise.all([
    regularTitle.boundingBox(),
    regularMetadata.boundingBox(),
    recurringTitle.boundingBox(),
    recurringMetadata.boundingBox(),
    recurringTrigger.boundingBox(),
  ])
  expect(regularTitleBox).not.toBeNull()
  expect(regularMetadataBox).not.toBeNull()
  expect(recurringTitleBox).not.toBeNull()
  expect(recurringMetadataBox).not.toBeNull()
  expect(recurringTriggerBox).not.toBeNull()
  const regularDotBox = await regularCard.getByTestId('task-unread-dot').boundingBox()
  expect(regularDotBox).not.toBeNull()
  expect(regularTitleBox!.x + regularTitleBox!.width).toBeLessThan(regularDotBox!.x)
  expect(regularTitleBox!.x).toBe(regularMetadataBox!.x)
  expect(recurringTitleBox!.x).toBe(regularMetadataBox!.x)
  expect(recurringMetadataBox!.x).toBe(regularMetadataBox!.x)
  expect(recurringTriggerBox!.x).toBe(regularMetadataBox!.x)

  // 负责人/未指派与 Agent 同排视觉对齐：字号、字重、行高一致，图标同尺寸同线重，负责人保持灰色。
  const responsibleName = regularCard.locator(
    '.task-card-responsible-row > span:first-child > span',
  )
  const responsibleIcon = regularCard.locator('.task-card-responsible-row > span:first-child svg')
  const agentName = regularCard.locator('.task-card-agent-row .agent-status-name').first()
  const agentIcon = regularCard.locator('.task-card-agent-row .agent-status-icon').first()
  const textMetrics = (locator: Locator) =>
    locator.evaluate((el) => {
      const style = getComputedStyle(el)
      return {
        fontSize: style.fontSize,
        fontWeight: style.fontWeight,
        lineHeight: style.lineHeight,
      }
    })
  const [responsibleNameMetrics, agentNameMetrics] = await Promise.all([
    textMetrics(responsibleName),
    textMetrics(agentName),
  ])
  expect(responsibleNameMetrics).toEqual(agentNameMetrics)
  const [responsibleNameColor, metadataColor] = await Promise.all([
    responsibleName.evaluate((el) => getComputedStyle(el).color),
    regularMetadata.evaluate((el) => getComputedStyle(el).color),
  ])
  expect(responsibleNameColor).toBe(metadataColor)
  const [responsibleIconBox, agentIconBox] = await Promise.all([
    responsibleIcon.boundingBox(),
    agentIcon.boundingBox(),
  ])
  expect(responsibleIconBox?.width).toBe(14)
  expect(responsibleIconBox?.height).toBe(14)
  expect(agentIconBox?.width).toBe(14)
  await expect(responsibleIcon).toHaveCSS('stroke-width', '1.8px')

  const noAgentCard = page.getByRole('button', { name: '打开任务 暂无 Agent 的待办任务' })
  await expect(noAgentCard).toBeVisible()
  await expect(noAgentCard.getByText('讨论')).toBeVisible()
  await expect(noAgentCard.locator('.agent-status-row')).toHaveCount(0)
  await expect(noAgentCard.locator('.task-card-agent-row')).toHaveCount(0)
  await expect(noAgentCard.getByTestId('task-unread-dot')).toHaveCount(0)
  await expect(noAgentCard.locator('.task-card-metadata-row')).toContainText(/\d{2}:\d{2}/)

  // 未指派分支与负责人分支来自同一次改动，必须锁同一组计算样式。
  const unassignedName = noAgentCard.locator('.task-card-responsible-row > span:first-child > span')
  const unassignedIcon = noAgentCard.locator('.task-card-responsible-row > span:first-child svg')
  await expect(unassignedName).toHaveText('未指派')
  const unassignedNameMetrics = await textMetrics(unassignedName)
  expect(unassignedNameMetrics).toEqual(responsibleNameMetrics)
  expect(unassignedNameMetrics).toEqual(agentNameMetrics)
  const [unassignedNameColor, unassignedIconBox] = await Promise.all([
    unassignedName.evaluate((el) => getComputedStyle(el).color),
    unassignedIcon.boundingBox(),
  ])
  expect(unassignedNameColor).toBe(metadataColor)
  expect(unassignedIconBox?.width).toBe(14)
  expect(unassignedIconBox?.height).toBe(14)
  await expect(unassignedIcon).toHaveCSS('stroke-width', '1.8px')

  const pausedAgentCard = page.getByRole('button', { name: '打开任务 已停用 Agent 的任务' })
  const pausedAgentBadge = pausedAgentCard.locator('[data-state="closed"]')
  await expect(pausedAgentBadge).toContainText('Visual Agent 8')
  await expect(pausedAgentBadge).toHaveAttribute('data-reachability', 'offline')
  await expect(pausedAgentCard.locator('.task-card-agent-row')).toBeVisible()

  const closedCard = page.getByRole('button', { name: '打开任务 已完成的历史任务' })
  await expect(closedCard.getByText('完成', { exact: true })).toBeVisible()
  await expect(closedCard.locator('.task-card-agent-row')).toHaveCount(0)
  await expect(closedCard.getByTestId('task-unread-dot')).toHaveCount(0)

  await expect(page.getByText(/central event|Comment preview/i)).toHaveCount(0)

  const screenshot = testInfo.outputPath('task-card-workflow-metadata-360.png')
  await page.screenshot({ path: screenshot, fullPage: true })
  await testInfo.attach('task-card-workflow-metadata-360', {
    path: screenshot,
    contentType: 'image/png',
  })

  await page.setViewportSize({ width: 320, height: 900 })
  await expect(waitingCard.getByText('#82')).toBeVisible()
  await expect(waitingCard.getByText('讨论')).toBeVisible()
  const screenshot320 = testInfo.outputPath('task-card-workflow-metadata-320.png')
  await page.screenshot({ path: screenshot320, fullPage: true })
  await testInfo.attach('task-card-workflow-metadata-320', {
    path: screenshot320,
    contentType: 'image/png',
  })

  let finishTrigger: (() => void) | undefined
  const triggerBlocked = new Promise<void>((resolve) => {
    finishTrigger = resolve
  })
  await page.route('**/api/task/trigger', async (route) => {
    await triggerBlocked
    await route.fulfill({
      status: 409,
      contentType: 'application/json',
      body: JSON.stringify({ code: 'RunAlreadyActive', message: 'visual fixture' }),
    })
  })
  await waitingCard.getByRole('button', { name: '执行', exact: true }).click()
  await expect(waitingCard.getByText('触发中')).toBeVisible()
  await expect(waitingCard.locator('.agent-status-row')).toHaveCount(0)
  const triggeringScreenshot = testInfo.outputPath('task-card-triggering-320.png')
  await page.screenshot({ path: triggeringScreenshot, fullPage: true })
  await testInfo.attach('task-card-triggering-320', {
    path: triggeringScreenshot,
    contentType: 'image/png',
  })
  finishTrigger?.()
})

test('shows workflow, privilege and auto follow-up markers in the task detail title bar', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 360, height: 900 })
  await page.goto('/')

  await page.getByRole('button', { name: '打开任务 Session 状态视觉验收' }).click()
  const titleBar = page.getByRole('button', { name: '返回任务列表' }).locator('..')

  await expect(titleBar.getByText('审查', { exact: true })).toBeVisible()
  await expect(titleBar.getByLabel('特权模式已开启')).toBeVisible()
  await expect(titleBar.getByLabel('自动跟进已开启')).toBeVisible()

  const screenshot = testInfo.outputPath('task-detail-title-workflow-markers-360.png')
  await page.screenshot({ path: screenshot, fullPage: true })
  await testInfo.attach('task-detail-title-workflow-markers-360', {
    path: screenshot,
    contentType: 'image/png',
  })
})

test('pins and unpins from the task detail title bar', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 360, height: 900 })
  await page.goto('/')
  await expandClosedGroup(page)

  const pinnedGroup = page.getByText('置顶', { exact: true }).locator('../..')
  await expect(pinnedGroup).toContainText('Session 状态视觉验收')
  await expect(pinnedGroup).toContainText('每日需求整理')
  await expect(pinnedGroup).toContainText('已完成的历史任务')
  await expect(page.getByRole('button', { name: '置顶任务', exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '取消置顶', exact: true })).toHaveCount(0)

  const homepageScreenshot = testInfo.outputPath('task-pinned-group-360.png')
  await page.screenshot({ path: homepageScreenshot, fullPage: true })
  await testInfo.attach('task-pinned-group-360', {
    path: homepageScreenshot,
    contentType: 'image/png',
  })

  await page.getByRole('button', { name: '打开任务 暂无 Agent 的待办任务' }).click()
  const pinButton = page.getByRole('button', { name: '置顶任务', exact: true })
  await expect(pinButton).toBeVisible()

  const unpinnedDetailScreenshot = testInfo.outputPath('task-detail-unpinned-360.png')
  await page.screenshot({ path: unpinnedDetailScreenshot, fullPage: true })
  await testInfo.attach('task-detail-unpinned-360', {
    path: unpinnedDetailScreenshot,
    contentType: 'image/png',
  })

  await pinButton.click()
  await expect(page.getByRole('button', { name: '取消置顶', exact: true })).toBeVisible()

  const pinnedDetailScreenshot = testInfo.outputPath('task-detail-pinned-360.png')
  await page.screenshot({ path: pinnedDetailScreenshot, fullPage: true })
  await testInfo.attach('task-detail-pinned-360', {
    path: pinnedDetailScreenshot,
    contentType: 'image/png',
  })

  await page.getByRole('button', { name: '返回任务列表' }).click()
  await expect(page.getByText('置顶', { exact: true }).locator('../..')).toContainText(
    '暂无 Agent 的待办任务',
  )

  await page.getByRole('button', { name: '打开任务 暂无 Agent 的待办任务' }).click()
  await page.getByRole('button', { name: '取消置顶', exact: true }).click()
  await expect(page.getByRole('button', { name: '置顶任务', exact: true })).toBeVisible()
  await page.getByRole('button', { name: '返回任务列表' }).click()
  await expect(page.getByText('置顶', { exact: true }).locator('../..')).not.toContainText(
    '暂无 Agent 的待办任务',
  )
  await expect(page.getByText('待办', { exact: true }).locator('../..')).toContainText(
    '暂无 Agent 的待办任务',
  )
})
