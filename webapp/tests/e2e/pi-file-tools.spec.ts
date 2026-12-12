import { expect, test } from './fixtures'

test.beforeEach(async ({ page }) => {
  await page.request.post(`${process.env.PLAYWRIGHT_SERVER_URL}/__test/reset`)
  await page.request.post(`${process.env.PLAYWRIGHT_SERVER_URL}/__test/task-session`)
  await page.request.post(`${process.env.PLAYWRIGHT_SERVER_URL}/__test/pi-messages`)
})

test('renders pi file tools with path titles and expanded content', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/')
  await page.evaluate(() => history.pushState({}, '', '/home/tasks/31/sessions/41'))
  await page.evaluate(() => window.dispatchEvent(new PopStateEvent('popstate')))

  // 折叠态：pi 的 path 入参也要显示成路径标题，而不是空白。
  const readCard = page.getByRole('button', { name: /docs\/plan\.md/ })
  await expect(readCard).toBeVisible()
  await expect(readCard.getByTestId('event-title')).toHaveText('/home/ubuntu/project/docs/plan.md')

  await readCard.scrollIntoViewIfNeeded()
  await readCard.click()
  await expect(page.getByText('第一步：读代码', { exact: false })).toBeVisible()

  const readPath = testInfo.outputPath('pi-read-expanded.png')
  await page.screenshot({ path: readPath })
  await testInfo.attach('pi-read-expanded', { path: readPath, contentType: 'image/png' })

  const writeCard = page.getByRole('button', { name: /answer\.ts/ })
  await expect(writeCard.getByTestId('event-title')).toHaveText(
    '/home/ubuntu/project/src/answer.ts（写入 1 行）',
  )
  await writeCard.scrollIntoViewIfNeeded()
  await writeCard.click()
  await expect(page.getByText('const answer = 42', { exact: false })).toBeVisible()

  const writePath = testInfo.outputPath('pi-write-expanded.png')
  await page.screenshot({ path: writePath })
  await testInfo.attach('pi-write-expanded', { path: writePath, contentType: 'image/png' })

  // 收起前两张卡，给多段编辑的 diff 留出完整可视区域。
  await writeCard.click()
  await readCard.click()

  const editCard = page.getByRole('button', { name: /config\.ts/ })
  await expect(editCard.getByTestId('event-title')).toHaveText(
    '/home/ubuntu/project/src/config.ts（编辑 2 行）',
  )
  await editCard.scrollIntoViewIfNeeded()
  await editCard.click()
  await expect(page.getByText('-const oldA = 1', { exact: false })).toBeVisible()
  await expect(page.getByText('+const newA = 2', { exact: false })).toBeVisible()
  await expect(page.getByText('-const oldB = 3', { exact: false })).toBeVisible()
  await expect(page.getByText('+const newB = 4', { exact: false })).toBeVisible()
  // 虚拟列表会回收滚出视口的节点：滚到目标行后可能已脱离 DOM，重试直到滚定。
  await expect(async () => {
    await page.getByText('+const newB = 4', { exact: false }).scrollIntoViewIfNeeded()
  }).toPass()

  const editPath = testInfo.outputPath('pi-edit-expanded.png')
  await page.screenshot({ path: editPath })
  await testInfo.attach('pi-edit-expanded', { path: editPath, contentType: 'image/png' })

  // 收起编辑卡，给代码模式的脚本与输出留出完整可视区域。
  await editCard.click()

  // 代码模式：折叠标题是脚本首行，展开是 JS 代码 + 输出，不再落 JSON 兜底。
  const codemodeCard = page.getByRole('button', { name: /const files = await tools\.bash/ })
  await expect(codemodeCard).toBeVisible()
  await expect(page.getByText(/codemode: \{/)).toHaveCount(0)

  await codemodeCard.scrollIntoViewIfNeeded()
  await codemodeCard.click()
  await expect(
    page.getByText('const files = await tools.bash', { exact: false }).first(),
  ).toBeVisible()
  await expect(page.getByText('Script completed', { exact: false }).first()).toBeVisible()
  await expect(page.getByText('参数', { exact: true })).toHaveCount(0)

  const codemodePath = testInfo.outputPath('pi-codemode-expanded.png')
  await page.screenshot({ path: codemodePath, fullPage: true })
  await testInfo.attach('pi-codemode-expanded', {
    path: codemodePath,
    contentType: 'image/png',
  })
})
