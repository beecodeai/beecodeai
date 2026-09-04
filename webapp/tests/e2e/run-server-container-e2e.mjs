import assert from 'node:assert/strict'
import { chromium } from 'playwright'

const serverUrl = process.env.BEECODEAI_SERVER_CONTAINER_URL
if (!serverUrl) throw new Error('BEECODEAI_SERVER_CONTAINER_URL is required')
const humanEmail = process.env.BEECODEAI_SERVER_CONTAINER_HUMAN_EMAIL
const humanPassword = process.env.BEECODEAI_SERVER_CONTAINER_HUMAN_PASSWORD
if (!humanEmail || !humanPassword) {
  throw new Error(
    'BEECODEAI_SERVER_CONTAINER_HUMAN_EMAIL and BEECODEAI_SERVER_CONTAINER_HUMAN_PASSWORD are required',
  )
}
const base = new URL(serverUrl).origin
const browser = await chromium.launch({ headless: true })
try {
  const page = await browser.newPage()
  const apiRequests = new Set()
  const webSockets = new Set()
  page.on('request', (request) => {
    if (request.url().startsWith(`${base}/api/`)) apiRequests.add(request.url())
  })
  page.on('websocket', (socket) => webSockets.add(socket.url()))

  const healthPromise = page.waitForResponse(`${base}/api/server/health`)
  await page.goto(base)
  const healthResponse = await healthPromise
  assert.equal(healthResponse.status(), 200)
  const health = await healthResponse.json()

  if (health.initialized === false) {
    const bootstrapCode = process.env.BEECODEAI_SERVER_CONTAINER_BOOTSTRAP_CODE
    if (!bootstrapCode) {
      throw new Error('BEECODEAI_SERVER_CONTAINER_BOOTSTRAP_CODE is required for a fresh Server')
    }
    await page.getByRole('heading', { name: '创建首位账号' }).waitFor()
    await page.getByPlaceholder('8位 Bootstrap Code').fill(bootstrapCode)
    await page.getByPlaceholder('邮箱').fill(humanEmail)
    await page.getByPlaceholder('显示名称').fill('Container Admin')
    await page.getByPlaceholder('新密码', { exact: true }).fill(humanPassword)
    await page.getByPlaceholder('再次输入新密码', { exact: true }).fill(humanPassword)
    await page.getByRole('button', { name: '创建首位账号' }).click()
  } else {
    assert.equal(health.initialized, true)
    await page.getByRole('heading', { name: '登录 BeeCodeAI' }).waitFor()
    await page.getByPlaceholder('邮箱').fill(humanEmail)
    await page.getByPlaceholder('密码').fill(humanPassword)
    await page.getByRole('button', { name: '登录 BeeCodeAI' }).click()
  }

  await page.waitForURL(`${base}/home`)
  await page.getByRole('heading', { name: '全部任务' }).waitFor()

  assert.equal(await page.title(), '艺爪编程V6')
  assert.ok(apiRequests.has(`${base}/api/server/health`))
  assert.ok(webSockets.has(`${base.replace('http:', 'ws:')}/api/ws/stream`))
  assert.equal(await page.getByText('连接失败', { exact: true }).count(), 0)
} finally {
  await browser.close()
}
