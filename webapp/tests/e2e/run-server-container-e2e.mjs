import assert from 'node:assert/strict'
import { chromium } from 'playwright'

const serverUrl = process.env.BEECODEAI_SERVER_CONTAINER_URL
if (!serverUrl) throw new Error('BEECODEAI_SERVER_CONTAINER_URL is required')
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

  await page.goto(base, { waitUntil: 'networkidle' })
  await page.waitForURL(`${base}/home`)
  await page.getByText('已连接', { exact: true }).first().waitFor()

  assert.equal(await page.title(), '艺爪编程V6')
  assert.ok(apiRequests.has(`${base}/api/server/health`))
  assert.ok(webSockets.has(`${base.replace('http:', 'ws:')}/api/ws/stream`))
  assert.equal(await page.getByText('连接失败', { exact: true }).count(), 0)
} finally {
  await browser.close()
}
