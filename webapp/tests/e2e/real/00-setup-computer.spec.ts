import { expect, test } from '@playwright/test'
import { STORAGE_KEYS } from '@/constants/config'

const serverUrl = process.env.PLAYWRIGHT_SERVER_URL
const runPrefix = process.env.ST5_RUN_PREFIX
if (!serverUrl || !runPrefix) throw new Error('real E2E environment variables are required')

test('Setup creates the Computer whose install identity registers and becomes online', async ({
  page,
}) => {
  await page.goto('/')
  await expect(page.getByRole('heading', { name: '连接 BeeCodeAI Server' })).toBeVisible()

  const healthResponse = page.waitForResponse(
    (response) => response.url() === `${serverUrl}/api/server/health`,
  )
  await page.getByLabel('Server 地址').fill(`${serverUrl}/`)
  await page.getByRole('button', { name: '连接' }).click()
  expect((await healthResponse).status()).toBe(200)
  await expect(page.getByRole('heading', { name: '电脑' })).toBeVisible()
  await expect
    .poll(() => page.evaluate((key) => localStorage.getItem(key), STORAGE_KEYS.SERVER_URL))
    .toBe(serverUrl)

  await page.reload()
  await expect(page.getByRole('heading', { name: '电脑' })).toBeVisible()

  const displayName = `${runPrefix}-computer`
  await page.getByLabel('添加电脑').click()
  await page.getByLabel('显示名称').fill(displayName)
  const createResponsePromise = page.waitForResponse(
    (response) => response.url() === `${serverUrl}/api/computer/create`,
  )
  await page.getByRole('button', { name: '创建并生成安装命令' }).click()
  const createResponse = await createResponsePromise
  expect(createResponse.status()).toBe(200)
  const created = (await createResponse.json()) as {
    computerId: string
    installCommand: string
  }
  expect(created.computerId).toMatch(/^\S+$/)
  expect(created.installCommand).toBe(
    `sudo bash daemon/install.sh --server-url '${serverUrl}' --computer-id '${created.computerId}'`,
  )

  await expect(page.getByText(created.computerId, { exact: true })).toBeVisible()
  await expect(page.getByRole('heading', { name: '1. Clone 仓库' })).toBeVisible()
  await expect(page.getByRole('heading', { name: '2. 执行安装命令' })).toBeVisible()
  await expect(page.getByText(created.installCommand, { exact: true })).toBeVisible()
  await expect(page.getByRole('heading', { name: '3. 等待电脑上线' })).toBeVisible()
  expect(created.installCommand).not.toMatch(/curl|--listen-port|--data-dir/)

  process.stdout.write(
    `ST5_COMPUTER_CREATED ${JSON.stringify({ computerId: created.computerId })}\n`,
  )

  await page.getByRole('button', { name: '返回' }).click()
  await page.getByRole('button', { name: displayName }).click()
  await expect(page.getByText(created.computerId, { exact: true })).toBeVisible()
  await expect
    .poll(
      async () => {
        const statusResponsePromise = page.waitForResponse(
          (response) => response.url() === `${serverUrl}/api/computer/status`,
        )
        await page.getByRole('button', { name: '刷新实时状态' }).click()
        return (await statusResponsePromise).status()
      },
      {
        message: `Computer ${created.computerId} did not become online after explicit refresh`,
        timeout: 30_000,
        intervals: [250, 500, 1_000],
      },
    )
    .toBe(200)
  await expect(page.getByText('在线')).toBeVisible()
  await expect(page.getByRole('heading', { name: '实时资源' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Runtime 信息' })).toBeVisible()

  const status = await page.request.post(`${serverUrl}/api/computer/status`, {
    data: { computerId: created.computerId },
  })
  expect(status.status()).toBe(200)
  await expect(status.json()).resolves.toMatchObject({ ok: true, computerId: created.computerId })

  await page.reload()
  await expect(page.getByText(created.computerId, { exact: true })).toBeVisible()
  await expect(page.getByText('在线')).toBeVisible({ timeout: 10_000 })
})
