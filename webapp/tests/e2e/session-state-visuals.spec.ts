import { expect, test } from './fixtures'

const states = [
  'starting',
  'idle',
  'running',
  'background',
  'stopping',
  'closed',
  'ended',
  'failed',
  'unknown',
] as const

test.beforeEach(async ({ page }) => {
  await page.request.post(`${process.env.PLAYWRIGHT_SERVER_URL}/__test/reset`)
  await page.request.post(`${process.env.PLAYWRIGHT_SERVER_URL}/__test/session-visuals`)
})

test('renders nine icon-only Session states and keeps long names inside narrow layouts', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 360, height: 760 })
  await page.goto('/')

  const taskCardIndicator = page.locator('.agent-status-row').first()
  await expect(taskCardIndicator).toBeVisible()
  await expect(taskCardIndicator).not.toContainText('启动中')
  const taskCardName = taskCardIndicator.locator('.agent-status-name')
  expect(await taskCardName.evaluate((element) => getComputedStyle(element).maxWidth)).toBe('128px')
  expect(await taskCardName.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(
    true,
  )

  const taskCardScreenshot = testInfo.outputPath('session-state-task-card-360.png')
  await page.screenshot({ path: taskCardScreenshot, fullPage: true })
  await testInfo.attach('session-state-task-card-360', {
    path: taskCardScreenshot,
    contentType: 'image/png',
  })

  await page.getByRole('button', { name: '打开任务 Session 状态视觉验收' }).click()
  const indicators = page.locator('.agent-status-row:visible')
  await expect(indicators).toHaveCount(states.length)
  const renderedStates = await indicators.evaluateAll((items) =>
    items.map((item) => item.getAttribute('data-state')).toSorted(),
  )
  expect(renderedStates).toEqual([...states].toSorted())

  // 会话栏高度回归：chip 自带 44px 触控目标（min-h-11），外层滚动行不得再叠加纵向 padding
  const sessionBarHeight = await indicators
    .first()
    .evaluate((element) => element.parentElement?.getBoundingClientRect().height ?? 0)
  expect(sessionBarHeight).toBeLessThanOrEqual(45)

  // 8 个状态图标渲染互不相同（以 SVG 内容指纹判定，同时覆盖 lucide 组件与自绘 path 两种形态）
  const iconFingerprints = await indicators
    .locator('.agent-status-icon svg')
    .evaluateAll((icons) => icons.map((icon) => icon.outerHTML))
  expect(new Set(iconFingerprints).size).toBe(states.length)
  expect(await indicators.locator('svg:not([aria-hidden="true"])').count()).toBe(0)

  const visibleCanonicalLabels = await indicators.evaluateAll((items) =>
    items.flatMap((item) =>
      [
        '启动中',
        '空闲',
        '运行中',
        '后台任务',
        '停止中',
        '已关闭',
        '已结束',
        '异常',
        '状态未知',
      ].filter((label) => item.textContent?.includes(label)),
    ),
  )
  expect(visibleCanonicalLabels).toEqual([])

  const longDetailIndicator = indicators.filter({
    hasText: '超长中英文混合 Agent Alpha Engineering Assistant',
  })
  const longDetailName = longDetailIndicator.locator('.agent-status-name')
  expect(await longDetailName.evaluate((element) => getComputedStyle(element).maxWidth)).toBe(
    '128px',
  )
  expect(
    await longDetailName.evaluate((element) => element.scrollWidth > element.clientWidth),
  ).toBe(true)

  for (const state of ['starting', 'running', 'stopping']) {
    expect(
      await page
        .locator(`.agent-status-row:visible[data-state="${state}"] .agent-status-icon`)
        .evaluate((element) => getComputedStyle(element).animationName),
    ).not.toBe('none')
  }
  for (const state of ['idle', 'closed', 'ended', 'failed', 'unknown']) {
    expect(
      await page
        .locator(`.agent-status-row:visible[data-state="${state}"] .agent-status-icon`)
        .evaluate((element) => getComputedStyle(element).animationName),
    ).toBe('none')
  }

  await longDetailIndicator.scrollIntoViewIfNeeded()
  const detailScreenshot = testInfo.outputPath('session-state-task-detail-360.png')
  await page.screenshot({ path: detailScreenshot, fullPage: true })
  await testInfo.attach('session-state-task-detail-360', {
    path: detailScreenshot,
    contentType: 'image/png',
  })

  await page.setViewportSize({ width: 1500, height: 500 })
  const stripScreenshot = testInfo.outputPath('session-state-eight-icons.png')
  await page.screenshot({ path: stripScreenshot, fullPage: true })
  await testInfo.attach('session-state-eight-icons', {
    path: stripScreenshot,
    contentType: 'image/png',
  })

  await page.setViewportSize({ width: 360, height: 760 })
  await page
    .getByRole('button', {
      name: /超长中英文混合 Agent Alpha Engineering Assistant：启动中/,
    })
    .click()
  const longHeaderInfoButton = page.getByRole('button', {
    name: /超长中英文混合 Agent Alpha Engineering Assistant.*Session 状态视觉验收/,
  })
  await expect(longHeaderInfoButton).toBeVisible()
  await expect(longHeaderInfoButton).not.toContainText('启动中')
  expect(
    await longHeaderInfoButton
      .getByText('超长中英文混合 Agent Alpha Engineering Assistant')
      .evaluate((element) => element.scrollWidth > element.clientWidth),
  ).toBe(true)
  await expect(page.getByLabel('返回')).toBeVisible()
  await expect(page.getByText('feature/session-state-visual-layout')).toHaveCount(0)
  // 进入会话详情页即自动加载上下文用量；Git 分支仍等打开详情 Sheet 后才读取
  await expect(page.getByLabel(/上下文用量/)).toBeVisible()

  await page.getByLabel('返回').click()
  await page.getByRole('button', { name: /Visual Agent 2：空闲/ }).click()
  const headerInfoButton = page.getByRole('button', {
    name: /Visual Agent 2.*Session 状态视觉验收/,
  })
  await headerInfoButton.click()
  const sessionInfoDialog = page.getByRole('dialog', { name: 'Session 状态视觉验收' })
  await expect(sessionInfoDialog).toBeVisible()
  await expect(sessionInfoDialog.getByText('feature/session-state-visual-layout')).toBeVisible()
  await expect(page.getByLabel(/上下文用量/)).toBeVisible()
  await expect(page.getByText('期望状态')).toBeVisible()
  await expect(page.getByText('观测状态')).toBeVisible()
  await expect(page.getByText('电脑状态')).toBeVisible()
  await expect(page.getByText('实际模型')).toBeVisible()
  await expect(page.getByText('实际推理强度')).toBeVisible()
  await expect(sessionInfoDialog.getByText('128.0 MiB')).toBeVisible()
  await expect(sessionInfoDialog.getByRole('button', { name: '复制工作目录' })).toBeVisible()
  await expect(sessionInfoDialog.getByText('改动文件')).toBeVisible()
  await expect(
    sessionInfoDialog.getByText('webapp/src/components/chat/session-info-sheet.tsx'),
  ).toBeVisible()
  await expect(page.getByText('最后观测')).toHaveCount(0)
  await expect(page.getByText('观测时间')).toHaveCount(0)
  await expect(page.getByText('展示状态')).toHaveCount(0)

  const sheetScreenshot = testInfo.outputPath('session-info-sheet-360.png')
  await sessionInfoDialog.screenshot({ path: sheetScreenshot })
  await testInfo.attach('session-info-sheet-360', {
    path: sheetScreenshot,
    contentType: 'image/png',
  })

  // 内容滚动区是弹层自带 body（Modal content 变体）。滚到底拍第二张：详情必须能看全。
  await sessionInfoDialog.locator('.overflow-y-auto').evaluate((element) => {
    element.scrollTop = element.scrollHeight
  })
  const sheetBottomScreenshot = testInfo.outputPath('session-info-sheet-bottom-360.png')
  await sessionInfoDialog.screenshot({ path: sheetBottomScreenshot })
  await testInfo.attach('session-info-sheet-bottom-360', {
    path: sheetBottomScreenshot,
    contentType: 'image/png',
  })

  await page.keyboard.press('Escape')
  await expect(sessionInfoDialog).toBeHidden()
  const headerScreenshot = testInfo.outputPath('session-state-header-360.png')
  await page.screenshot({ path: headerScreenshot, fullPage: true })
  await testInfo.attach('session-state-header-360', {
    path: headerScreenshot,
    contentType: 'image/png',
  })
})
