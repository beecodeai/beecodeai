import { expect, test } from './fixtures'

test('Agent tools mode defaults to PTC and keeps both subtitles on one line', async ({
  page,
}, testInfo) => {
  const serverUrl = process.env.PLAYWRIGHT_SERVER_URL!
  await page.request.post(`${serverUrl}/__test/reset`)
  await page.request.post(`${serverUrl}/api/computer/create`, {
    headers: { Authorization: 'Bearer fake-session' },
    data: { name: 'Tools Mode QA Computer' },
  })

  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/agents/create')
  await page.getByRole('button', { name: '选择电脑' }).click()
  await page.getByRole('button', { name: 'Tools Mode QA Computer', exact: true }).click()
  await expect(page.getByRole('button', { name: '选择编程引擎' })).toBeEnabled()
  await page.getByRole('button', { name: '选择编程引擎' }).click()
  const runtimePicker = page.getByRole('dialog', { name: '选择编程引擎' })
  await runtimePicker.getByRole('button', { name: /DeepSeek Harness/ }).click()

  // 候选顺序 ['ptc','native']：新 Agent 未选过工具模式时默认 PTC。
  await expect(page.getByRole('button', { name: 'PTC 模式' })).toBeVisible()
  await expect(page.getByText('模式', { exact: true })).toBeVisible()

  const fieldScreenshotPath = testInfo.outputPath('agent-tools-mode-field.png')
  await page.screenshot({ path: fieldScreenshotPath, fullPage: true })
  await testInfo.attach('agent-tools-mode-field', {
    path: fieldScreenshotPath,
    contentType: 'image/png',
  })

  await page.getByRole('button', { name: 'PTC 模式' }).click()

  const picker = page.getByRole('dialog', { name: '选择模式' })
  await expect(picker).toBeVisible()
  const standardSubtitle = picker.getByText('功能完整的编码智能体', { exact: true })
  const ptcSubtitle = picker.getByText('能力和标准模式相同，更高效更省Token', {
    exact: true,
  })
  await expect(standardSubtitle).toBeVisible()
  await expect(ptcSubtitle).toBeVisible()
  await expect(picker.getByText('已选', { exact: true })).toHaveCount(1)

  // 副标题 leading-[18px]：单行高度约 18px，折行会到 36px。
  for (const subtitle of [standardSubtitle, ptcSubtitle]) {
    const height = await subtitle.evaluate((node) => node.getBoundingClientRect().height)
    expect(height).toBeLessThan(24)
  }

  const screenshotPath = testInfo.outputPath('agent-tools-mode-picker.png')
  await picker.screenshot({ path: screenshotPath })
  await testInfo.attach('agent-tools-mode-picker', {
    path: screenshotPath,
    contentType: 'image/png',
  })
})

test('Pi Agent offers standard and code mode through the same selector as DSH', async ({
  page,
}, testInfo) => {
  const serverUrl = process.env.PLAYWRIGHT_SERVER_URL!
  await page.request.post(`${serverUrl}/__test/reset`)
  await page.request.post(`${serverUrl}/api/computer/create`, {
    headers: { Authorization: 'Bearer fake-session' },
    data: { name: 'Pi Mode QA Computer' },
  })

  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/agents/create')
  await page.getByRole('button', { name: '选择电脑' }).click()
  await page.getByRole('button', { name: 'Pi Mode QA Computer', exact: true }).click()
  await expect(page.getByRole('button', { name: '选择编程引擎' })).toBeEnabled()
  await page.getByRole('button', { name: '选择编程引擎' }).click()
  await page
    .getByRole('dialog', { name: '选择编程引擎' })
    .getByRole('button', { name: /^Pi/ })
    .click()

  // 候选顺序 ['native','codemode']：Pi 新 Agent 默认标准模式（已有 Agent 不受影响）。
  await expect(page.getByRole('button', { name: '标准模式' })).toBeVisible()
  await expect(page.getByText('模式', { exact: true })).toBeVisible()

  const fieldScreenshotPath = testInfo.outputPath('pi-tools-mode-field.png')
  await page.screenshot({ path: fieldScreenshotPath, fullPage: true })
  await testInfo.attach('pi-tools-mode-field', {
    path: fieldScreenshotPath,
    contentType: 'image/png',
  })

  await page.getByRole('button', { name: '标准模式' }).click()

  const picker = page.getByRole('dialog', { name: '选择模式' })
  await expect(picker).toBeVisible()
  const standardSubtitle = picker.getByText('功能完整的编码智能体', { exact: true })
  const codemodeSubtitle = picker.getByText('写脚本批量调用工具，更省 Token', { exact: true })
  await expect(standardSubtitle).toBeVisible()
  await expect(codemodeSubtitle).toBeVisible()
  await expect(picker.getByText('已选', { exact: true })).toHaveCount(1)

  // 副标题与 DSH 的选择器同一行高约束；折行会到 36px。
  for (const subtitle of [standardSubtitle, codemodeSubtitle]) {
    const height = await subtitle.evaluate((node) => node.getBoundingClientRect().height)
    expect(height).toBeLessThan(24)
  }

  const pickerScreenshotPath = testInfo.outputPath('pi-tools-mode-picker.png')
  await picker.screenshot({ path: pickerScreenshotPath })
  await testInfo.attach('pi-tools-mode-picker', {
    path: pickerScreenshotPath,
    contentType: 'image/png',
  })

  await picker.getByRole('button', { name: /代码模式/ }).click()
  await expect(page.getByRole('button', { name: '代码模式' })).toBeVisible()
})
