import { expect, test } from './fixtures'

test.beforeEach(async ({ page }) => {
  await page.request.post(`${process.env.PLAYWRIGHT_SERVER_URL}/__test/reset`)
  await page.request.post(`${process.env.PLAYWRIGHT_SERVER_URL}/__test/task-session`)
  await page.request.post(`${process.env.PLAYWRIGHT_SERVER_URL}/__test/dsh-messages`)
})

test('renders DSH run_code and native tools with friendly titles and unwrapped output', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/')
  await page.evaluate(() => history.pushState({}, '', '/home/tasks/31/sessions/41'))
  await page.evaluate(() => window.dispatchEvent(new PopStateEvent('popstate')))

  // 折叠态：run_code 标题是工具自带的 description，不再显示原始 JSON
  const runCodeCard = page.getByRole('button', { name: /Apply server formatting/ })
  await expect(runCodeCard).toBeVisible()
  await expect(page.getByText(/run_code: \{/)).toHaveCount(0)

  // DSH 原生小写 bash 命中既有 Bash 视图（标题是命令）
  const bashCard = page.getByRole('button', { name: /ls -la/ })
  await expect(bashCard).toBeVisible()

  await runCodeCard.scrollIntoViewIfNeeded()
  await runCodeCard.click()

  // 展开态：TypeScript 代码 + 解包后的输出正文，且无 DSH 信封
  await expect(page.getByText(/npm run format 2>&1/, { exact: false })).toBeVisible()
  await expect(page.getByText('Formatted 204 files in 61ms', { exact: false })).toBeVisible()
  await expect(page.getByText('"type":"content"', { exact: false })).toHaveCount(0)

  const runCodePath = testInfo.outputPath('dsh-run-code-expanded.png')
  await page.screenshot({ path: runCodePath, fullPage: true })
  await testInfo.attach('dsh-run-code-expanded', {
    path: runCodePath,
    contentType: 'image/png',
  })

  await bashCard.scrollIntoViewIfNeeded()
  await bashCard.click()
  await expect(page.getByText('total 0', { exact: false })).toBeVisible()

  const bashPath = testInfo.outputPath('dsh-native-bash-expanded.png')
  await page.screenshot({ path: bashPath, fullPage: true })
  await testInfo.attach('dsh-native-bash-expanded', {
    path: bashPath,
    contentType: 'image/png',
  })
})
