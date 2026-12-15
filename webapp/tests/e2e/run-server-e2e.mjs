import assert from 'node:assert/strict'
import { readFile, stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { chromium } from '@playwright/test'

function requiredFileOption(name) {
  const prefix = `--${name}=`
  const matches = process.argv.slice(2).filter((argument) => argument.startsWith(prefix))
  if (matches.length !== 1) throw new Error(`--${name} is required exactly once`)
  const path = matches[0].slice(prefix.length)
  if (!isAbsolute(path)) throw new Error(`--${name} must be an absolute path`)
  return path
}

async function loadBootstrapCode(path) {
  const file = await stat(path)
  if ((file.mode & 0o077) !== 0) {
    throw new Error('Server env file permissions must be 0600 or stricter')
  }
  let bootstrapCode
  for (const line of (await readFile(path, 'utf8')).split(/\r?\n/u)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const separator = trimmed.indexOf('=')
    if (separator < 1) throw new Error('Invalid Server env line')
    if (trimmed.slice(0, separator).trim() !== 'BEECODEAI_SERVER_BOOTSTRAP_CODE') continue
    if (bootstrapCode !== undefined) throw new Error('Duplicate Server Bootstrap Code')
    bootstrapCode = trimmed.slice(separator + 1).trim()
  }
  if (!bootstrapCode) throw new Error('Server env file must define BEECODEAI_SERVER_BOOTSTRAP_CODE')
  return bootstrapCode
}

/**
 * 本地 0600 Human 凭据解析（测试专用）。
 * 与 deploy/acceptance/verifier/human-credentials.mjs 行为一致，但硬边界下不跨模块 import。
 */
async function loadHumanCredentials(path) {
  const file = await stat(path)
  if ((file.mode & 0o077) !== 0) {
    throw new Error('Human acceptance env file permissions must be 0600 or stricter')
  }
  const fields = new Set([
    'BEECODEAI_ACCEPTANCE_HUMAN_ACCOUNT',
    'BEECODEAI_ACCEPTANCE_HUMAN_PASSWORD',
  ])
  const values = Object.create(null)
  for (const line of (await readFile(path, 'utf8')).split(/\r?\n/u)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const separator = trimmed.indexOf('=')
    if (separator < 1) throw new Error('Invalid Human acceptance env line')
    const name = trimmed.slice(0, separator).trim()
    const value = trimmed.slice(separator + 1).trim()
    if (!fields.has(name)) throw new Error(`Unknown Human acceptance env key: ${name}`)
    if (Object.hasOwn(values, name)) throw new Error(`Duplicate Human acceptance env key: ${name}`)
    if (!value) throw new Error(`Human acceptance env key is empty: ${name}`)
    values[name] = value
  }
  for (const name of fields) {
    if (!Object.hasOwn(values, name)) throw new Error(`Missing Human acceptance env key: ${name}`)
  }
  return {
    account: values.BEECODEAI_ACCEPTANCE_HUMAN_ACCOUNT,
    password: values.BEECODEAI_ACCEPTANCE_HUMAN_PASSWORD,
  }
}

const serverUrl = process.env.BEECODEAI_SERVER_URL
if (!serverUrl) throw new Error('BEECODEAI_SERVER_URL is required')
const humanEnvFile = requiredFileOption('human-env-file')
const serverEnvFile = requiredFileOption('server-env-file')
if (process.argv.length !== 4) throw new Error('Unknown Server E2E option')
/** 认领后登录的是内置管理员；human-env 里的账号 只用于验收环境配置。 */
const OWNER_ACCOUNT = 'admin'
const [{ password: humanPassword }, bootstrapCode] = await Promise.all([
  loadHumanCredentials(humanEnvFile),
  loadBootstrapCode(serverEnvFile),
])
const base = new URL(serverUrl).origin
const deployment = process.env.BEECODEAI_SERVER_DEPLOYMENT
if (!deployment) throw new Error('BEECODEAI_SERVER_DEPLOYMENT is required')
const websocketUrl = `${base.replace('http:', 'ws:')}/api/ws/stream`
const browser = await chromium.launch({ headless: true })
try {
  const page = await browser.newPage()
  const apiRequests = new Set()
  page.on('request', (request) => {
    if (request.url().startsWith(`${base}/api/`)) apiRequests.add(request.url())
  })

  // SDK 会在 WS URL 上追加 ?requestId=...（ws-transport.ts），按前缀匹配。
  const websocketPromise = page.waitForEvent('websocket', (socket) =>
    socket.url().startsWith(websocketUrl),
  )
  const healthPromise = page.waitForResponse(`${base}/api/server/health`)
  await page.goto(base)
  const healthResponse = await healthPromise
  assert.equal(healthResponse.status(), 200)
  const health = await healthResponse.json()
  assert.equal(health.deployment, deployment)

  if (health.initialized === false) {
    await page.getByRole('heading', { name: '设置管理员密码' }).waitFor()
    await page.getByPlaceholder('填写 8 位登录码').fill(bootstrapCode)
    await page.getByPlaceholder('设置新密码').fill(humanPassword)
    await page.getByRole('button', { name: '设置密码并进入' }).click()
  } else {
    assert.equal(health.initialized, true)
    await page.getByRole('heading', { name: '登录艺爪编程' }).waitFor()
    await page.getByPlaceholder('填写用户名或邮箱').fill(OWNER_ACCOUNT)
    await page.getByPlaceholder('填写登录密码').fill(humanPassword)
    await page.getByRole('button', { name: '登录', exact: true }).click()
  }

  await page.waitForURL(`${base}/home`)
  await websocketPromise
  await page.getByRole('button', { name: '我的', exact: true }).waitFor()

  const expectedTitle = deployment === 'prod' ? '艺爪编程' : `艺爪编程${deployment.toUpperCase()}`
  assert.equal(await page.title(), expectedTitle)
  assert.ok(apiRequests.has(`${base}/api/server/health`))
  assert.equal(await page.getByText('连接失败', { exact: true }).count(), 0)
} finally {
  await browser.close()
}
