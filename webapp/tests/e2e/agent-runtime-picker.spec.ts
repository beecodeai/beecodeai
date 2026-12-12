import { expect, test } from './fixtures'

test('Agent Runtime picker shows an unavailable Runtime as disabled with its installation state', async ({
  page,
}, testInfo) => {
  const serverUrl = process.env.PLAYWRIGHT_SERVER_URL!
  await page.request.post(`${serverUrl}/__test/reset`)
  await page.request.post(`${serverUrl}/api/computer/create`, {
    headers: { Authorization: 'Bearer fake-session' },
    data: { name: 'Runtime QA Computer' },
  })

  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/agents/create')
  await page.getByRole('button', { name: '选择电脑' }).click()
  await page.getByRole('button', { name: 'Runtime QA Computer', exact: true }).click()
  await expect(page.getByRole('button', { name: '选择编程引擎' })).toBeEnabled()
  await page.getByRole('button', { name: '选择编程引擎' }).click()

  const picker = page.getByRole('dialog', { name: '选择编程引擎' })
  await expect(picker).toBeVisible()
  await expect(picker.getByRole('button', { name: /Claude.*vtest/ })).toBeEnabled()
  // 不可用引擎渲染成静态行（不是禁用按钮）：看得见安装状态，但点不动。
  const unavailable = picker.locator('[data-picker-disabled="true"]')
  await expect(unavailable).toHaveCount(1)
  await expect(unavailable).toContainText('Codex')
  await expect(unavailable).toContainText('未安装')
  await expect(picker.getByText('未安装', { exact: true })).toHaveCount(1)
  await picker.screenshot({ path: testInfo.outputPath('agent-runtime-picker.png') })
})
