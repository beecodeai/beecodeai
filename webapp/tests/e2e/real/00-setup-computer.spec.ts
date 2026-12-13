import { expect, test } from '@playwright/test'
import { STORAGE_KEYS } from '@/constants/config'
import { InstallConfigResultSchema } from '@/lib/schemas/computers-api'

/**
 * 本地 `daemonInstallConfig` 解码校验（测试专用）。
 * 与 deploy/acceptance/environment/computer-identity.mjs 的解析行为一致，但硬边界下不跨模块 import。
 */
function parseDaemonInstallConfig(value: string): {
  computerId: number
  serverUrl: string
  enrollmentCode: string
} {
  if (typeof value !== 'string' || !value.startsWith('beecodeai_')) {
    throw new Error('computer/installConfig returned an invalid daemonInstallConfig')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(value.slice('beecodeai_'.length), 'base64url').toString('utf8'))
  } catch {
    throw new Error('computer/installConfig returned an invalid daemonInstallConfig')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('computer/installConfig returned an invalid daemonInstallConfig')
  }
  const record = parsed as Record<string, unknown>
  if (
    Object.keys(record).sort().join(',') !== 'computerId,enrollmentCode,serverUrl' ||
    !Number.isSafeInteger(record.computerId) ||
    (record.computerId as number) <= 0 ||
    typeof record.serverUrl !== 'string' ||
    new URL(record.serverUrl).origin !== record.serverUrl ||
    typeof record.enrollmentCode !== 'string' ||
    !/^[A-Za-z0-9_-]{12}$/.test(record.enrollmentCode)
  ) {
    throw new Error('computer/installConfig returned an invalid daemonInstallConfig')
  }
  return {
    computerId: record.computerId as number,
    serverUrl: record.serverUrl,
    enrollmentCode: record.enrollmentCode,
  }
}

const serverUrl = process.env.PLAYWRIGHT_SERVER_URL
const webappUrl = process.env.PLAYWRIGHT_BASE_URL
const runPrefix = process.env.ST5_RUN_PREFIX
const bootstrapCode = process.env.ST5_HUMAN_BOOTSTRAP_CODE
const humanPassword = process.env.ST5_HUMAN_PASSWORD
/** 认领后登录的是内置管理员；本 spec 不再需要 ST5_HUMAN_ACCOUNT。 */
const OWNER_ACCOUNT = 'admin'
if (!serverUrl || !webappUrl || !runPrefix || !bootstrapCode || !humanPassword) {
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
  // 只断言关心的字段：health 允许追加字段（验收构建会带 buildId），不能让新增字段打挂 setup。
  await expect(sameOriginHealth.json()).resolves.toEqual(
    expect.objectContaining({
      service: 'beecodeai-server',
      ready: true,
      initialized: false,
      deployment: null,
      giteaEnabled: false,
      search: { state: 'unavailable', pendingDocuments: 0, oldestPendingAt: null },
    }),
  )
  await expect(page.getByRole('heading', { name: '设置管理员密码' })).toBeVisible()
  await page.getByPlaceholder('填写 8 位登录码').fill(bootstrapCode)
  await page.getByPlaceholder('设置新密码').fill(humanPassword)
  const sameOriginWebSocketPromise = page.waitForEvent('websocket', (socket) => {
    const socketUrl = new URL(socket.url())
    return (
      socketUrl.origin === sameOriginWebSocketUrl.origin &&
      socketUrl.pathname === sameOriginWebSocketUrl.pathname
    )
  })
  await page.getByRole('button', { name: '设置密码并进入' }).click()
  await sameOriginWebSocketPromise
  await expect(page.getByTestId('onboarding-page')).toBeVisible()
  expect(
    await page.evaluate((key) => localStorage.getItem(key), STORAGE_KEYS.SERVER_URL),
  ).toBeNull()

  // 同源连接会复用 bootstrap 的本地会话；清掉它模拟新浏览器，覆盖「连接后登录」。
  await page.evaluate(
    (key) => localStorage.removeItem(key),
    `beecodeai.humanSession:${new URL(webappUrl).origin}`,
  )
  await page.evaluate((key) => localStorage.setItem(key, 'invalid'), STORAGE_KEYS.SERVER_URL)
  await page.reload()
  // 连接和登录是两个界面：先连服务器，再到登录页填账号。
  await expect(page.getByRole('heading', { name: '连接艺爪编程服务器' })).toBeVisible()

  const healthResponsePromise = page.waitForResponse(
    (response) => response.url() === `${webappUrl}/api/server/health`,
  )
  await page.getByLabel('服务器地址').fill(`${webappUrl}/`)
  await page.getByRole('button', { name: '接入', exact: true }).click()
  const healthResponse = await healthResponsePromise
  expect(healthResponse.status()).toBe(200)
  // 只断言关心的字段：health 允许追加字段（验收构建会带 buildId）。
  await expect(healthResponse.json()).resolves.toEqual(
    expect.objectContaining({
      service: 'beecodeai-server',
      ready: true,
      initialized: true,
      deployment: null,
      giteaEnabled: false,
      search: { state: 'unavailable', pendingDocuments: 0, oldestPendingAt: null },
    }),
  )
  await expect(page.getByRole('heading', { name: '登录艺爪编程' })).toBeVisible()
  await page.getByPlaceholder('填写用户名或邮箱').fill(OWNER_ACCOUNT)
  await page.getByPlaceholder('填写登录密码').fill(humanPassword)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await expect(page.getByTestId('onboarding-page')).toBeVisible()
  expect(await page.evaluate((key) => localStorage.getItem(key), STORAGE_KEYS.SERVER_URL)).toBe(
    webappUrl,
  )

  await page.reload()
  await expect(page.getByTestId('onboarding-page')).toBeVisible()
  const persistedPage = await page.context().newPage()
  await persistedPage.goto('/')
  await expect(persistedPage.getByTestId('onboarding-page')).toBeVisible()
  await persistedPage.close()

  await page.goto('/computers')
  // 精确匹配：页面里还有「管理员电脑」这类子串标题。
  await expect(page.getByRole('heading', { name: '电脑', exact: true })).toBeVisible()
  const name = `${runPrefix}-computer`
  await page.getByLabel('添加电脑').click()
  await page.getByLabel('显示名称').fill(name)
  const createResponsePromise = page.waitForResponse(
    (response) => response.url() === `${webappUrl}/api/computer/create`,
  )
  const installResponsePromise = page.waitForResponse(
    (response) => response.url() === `${webappUrl}/api/computer/installConfig`,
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
  expect(installed.expiresAt).toBeGreaterThan(Date.now())
  // 安装方式按地址一份；取与本次环境地址匹配的那一项（默认项是第一项）。
  const option =
    installed.installOptions.find((item) => item.serverUrl === serverUrl) ??
    installed.installOptions[0]
  expect(option.serverUrl).toBe(serverUrl)
  const install = parseDaemonInstallConfig(option.daemonInstallConfig)
  expect(install.serverUrl).toBe(serverUrl)
  expect(install.computerId).toBe(created.computerId)

  // 安装面板：有 Server 制品时渲染一行命令；制品缺失时给配置码粘贴入口。
  await expect(
    page
      .getByRole('button', { name: '复制命令' })
      .or(page.getByRole('button', { name: '复制配置码' })),
  ).toBeVisible()
  expect(option.daemonInstallConfig).not.toMatch(/--listen-port|--data-dir/)

  process.stdout.write(
    `ST5_COMPUTER_CREATED ${JSON.stringify({ computerId: created.computerId })}\n`,
  )
})
