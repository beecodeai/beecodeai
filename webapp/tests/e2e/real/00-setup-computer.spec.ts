import { expect, test } from '@playwright/test'
import { STORAGE_KEYS } from '@/constants/config'

const serverUrl = process.env.PLAYWRIGHT_SERVER_URL
const runPrefix = process.env.ST5_RUN_PREFIX
if (!serverUrl || !runPrefix) throw new Error('real E2E environment variables are required')

test('@phase1 Setup persists the Server URL and creates the Computer install identity', async ({
  page,
}) => {
  await page.goto('/')
  await expect(page.getByRole('heading', { name: '连接 BeeCodeAI Server' })).toBeVisible()

  const healthResponsePromise = page.waitForResponse(
    (response) => response.url() === `${serverUrl}/api/server/health`,
  )
  await page.getByLabel('Server 地址').fill(`${serverUrl}/`)
  await page.getByRole('button', { name: '连接' }).click()
  const healthResponse = await healthResponsePromise
  expect(healthResponse.status()).toBe(200)
  await expect(healthResponse.json()).resolves.toEqual({
    service: 'beecodeai-server',
    ready: true,
  })
  await expect(page.getByRole('heading', { name: '全部任务' })).toBeVisible()
  expect(await page.evaluate((key) => localStorage.getItem(key), STORAGE_KEYS.SERVER_URL)).toBe(
    serverUrl,
  )

  await page.reload()
  await expect(page.getByRole('heading', { name: '全部任务' })).toBeVisible()
  const persistedPage = await page.context().newPage()
  await persistedPage.goto('/')
  await expect(persistedPage.getByRole('heading', { name: '全部任务' })).toBeVisible()
  await persistedPage.close()

  await page.goto('/computers')
  await expect(page.getByRole('heading', { name: '电脑' })).toBeVisible()
  const name = `${runPrefix}-computer`
  await page.getByLabel('添加电脑').click()
  await page.getByLabel('显示名称').fill(name)
  const createResponsePromise = page.waitForResponse(
    (response) => response.url() === `${serverUrl}/api/computer/create`,
  )
  await page.getByRole('button', { name: '创建并生成安装命令' }).click()
  const createResponse = await createResponsePromise
  expect(createResponse.status()).toBe(200)
  const created = (await createResponse.json()) as {
    computerId: number
    installCommand: string
  }
  expect(Number.isSafeInteger(created.computerId) && created.computerId > 0).toBe(true)
  expect(created.installCommand).toBe(
    `sudo bash daemon/install.sh --server-url '${serverUrl}' --computer-id '${created.computerId}'`,
  )

  await expect(page.getByText(String(created.computerId), { exact: true })).toBeVisible()
  await expect(page.getByRole('heading', { name: '1. Clone 仓库' })).toBeVisible()
  await expect(page.getByRole('heading', { name: '2. 执行安装命令' })).toBeVisible()
  await expect(page.getByText(created.installCommand, { exact: true })).toBeVisible()
  await expect(page.getByRole('heading', { name: '3. 等待电脑上线' })).toBeVisible()
  expect(created.installCommand).not.toMatch(/curl|--listen-port|--data-dir/)

  process.stdout.write(
    `ST5_COMPUTER_CREATED ${JSON.stringify({ computerId: created.computerId })}\n`,
  )
})
