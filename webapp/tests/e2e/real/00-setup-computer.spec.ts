import { expect, test } from '@playwright/test'
import { STORAGE_KEYS } from '@/constants/config'
import { InstallConfigResultSchema } from '@/lib/schemas/computers-api'
import { parseDaemonInstallConfig } from '../../../../deploy/acceptance/environment/computer-identity.mjs'

const serverUrl = process.env.PLAYWRIGHT_SERVER_URL
const webappUrl = process.env.PLAYWRIGHT_BASE_URL
const runPrefix = process.env.ST5_RUN_PREFIX
const bootstrapCode = process.env.ST5_HUMAN_BOOTSTRAP_CODE
const humanEmail = process.env.ST5_HUMAN_EMAIL
const humanPassword = process.env.ST5_HUMAN_PASSWORD
if (!serverUrl || !webappUrl || !runPrefix || !bootstrapCode || !humanEmail || !humanPassword) {
  throw new Error('real E2E environment variables are required')
}
const sameOriginWebSocketUrl = new URL('/api/ws/stream', webappUrl)
sameOriginWebSocketUrl.protocol = sameOriginWebSocketUrl.protocol === 'https:' ? 'wss:' : 'ws:'

test('@phase1 Same-origin fallback and Setup create the Computer install identity', async ({
  page,
}) => {
  const sameOriginHealthPromise = page.waitForResponse(
    (response) => response.url() === `${webappUrl}/api/server/health`,
  )
  await page.goto('/')
  const sameOriginHealth = await sameOriginHealthPromise
  expect(sameOriginHealth.status()).toBe(200)
  await expect(sameOriginHealth.json()).resolves.toEqual({
    service: 'beecodeai-server',
    ready: true,
    initialized: false,
    search: { state: 'unavailable', pendingDocuments: 0, oldestPendingAt: null },
  })
  await expect(page.getByRole('heading', { name: '创建首位账号' })).toBeVisible()
  await page.getByPlaceholder('8位 Bootstrap Code').fill(bootstrapCode)
  await page.getByPlaceholder('邮箱').fill(humanEmail)
  await page.getByPlaceholder('显示名称').fill('ST5 Admin')
  await page.getByPlaceholder('新密码', { exact: true }).fill(humanPassword)
  await page.getByPlaceholder('再次输入新密码', { exact: true }).fill(humanPassword)
  const sameOriginWebSocketPromise = page.waitForEvent(
    'websocket',
    (socket) => socket.url() === sameOriginWebSocketUrl.href,
  )
  await page.getByRole('button', { name: '创建首位账号' }).click()
  await sameOriginWebSocketPromise
  await expect(page.getByRole('heading', { name: '全部任务' })).toBeVisible()
  expect(
    await page.evaluate((key) => localStorage.getItem(key), STORAGE_KEYS.SERVER_URL),
  ).toBeNull()

  await page.evaluate((key) => localStorage.setItem(key, 'invalid'), STORAGE_KEYS.SERVER_URL)
  await page.reload()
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
    initialized: true,
    search: { state: 'unavailable', pendingDocuments: 0, oldestPendingAt: null },
  })
  await expect(page.getByRole('heading', { name: '登录 BeeCodeAI' })).toBeVisible()
  await page.getByPlaceholder('邮箱').fill(humanEmail)
  await page.getByPlaceholder('密码').fill(humanPassword)
  await page.getByRole('button', { name: '登录 BeeCodeAI' }).click()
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
  const installResponsePromise = page.waitForResponse(
    (response) => response.url() === `${serverUrl}/api/computer/installConfig`,
  )
  await page.getByRole('button', { name: '创建', exact: true }).click()
  const createResponse = await createResponsePromise
  expect(createResponse.status()).toBe(200)
  const created = (await createResponse.json()) as { computerId: number }
  expect(Number.isSafeInteger(created.computerId) && created.computerId > 0).toBe(true)
  const installResponse = await installResponsePromise
  expect(installResponse.status()).toBe(200)
  const installed = InstallConfigResultSchema.parse(await installResponse.json())
  expect(installed.computerId).toBe(created.computerId)
  expect(installed.serverUrl).toBe(serverUrl)
  expect(installed.expiresAt).toBeGreaterThan(Date.now())
  const install = parseDaemonInstallConfig(installed.daemonInstallConfig)
  expect(install.serverUrl).toBe(serverUrl)
  expect(install.computerId).toBe(created.computerId)

  await expect(page.getByRole('heading', { name: '1. 下载安装包' })).toBeVisible()
  await expect(page.getByRole('heading', { name: '2. Linux / macOS：执行安装命令' })).toBeVisible()
  await expect(
    page.getByText(`./install.sh --config ${installed.daemonInstallConfig}`, { exact: true }),
  ).toBeVisible()
  await expect(page.getByLabel('安装配置')).toHaveText(installed.daemonInstallConfig)
  await expect(page.getByRole('heading', { name: '4. 等待上线' })).toBeVisible()
  expect(installed.daemonInstallConfig).not.toMatch(/curl|--listen-port|--data-dir/)

  process.stdout.write(
    `ST5_COMPUTER_CREATED ${JSON.stringify({ computerId: created.computerId })}\n`,
  )
})
