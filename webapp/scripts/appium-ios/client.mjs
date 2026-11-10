import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { buildCapabilities } from './config.mjs'
import { waitForWebViewContext } from './lifecycle.mjs'
import { hasVisibleEmailLikeIdentity } from './ui.mjs'

const { values } = parseArgs({
  strict: true,
  options: {
    action: { type: 'string' },
    udid: { type: 'string' },
    'bundle-id': { type: 'string' },
    'server-url': { type: 'string' },
    'appium-port': { type: 'string' },
    'tool-root': { type: 'string' },
    'derived-data': { type: 'string' },
  },
})

const requireFromTools = createRequire(`${values['tool-root']}/package.json`)
const webdriverioEntry = requireFromTools.resolve('webdriverio')
const { remote } = await import(pathToFileURL(webdriverioEntry).href)
const client = await remote({
  hostname: '127.0.0.1',
  port: Number(values['appium-port']),
  path: '/',
  logLevel: 'error',
  capabilities: buildCapabilities({
    udid: values.udid,
    bundleId: values['bundle-id'],
    derivedDataPath: values['derived-data'],
  }),
})

async function exactVisible(selector, text) {
  for (const element of await client.$$(selector)) {
    if ((await element.isDisplayed()) && (await element.getText()).trim() === text) return element
  }
  throw new Error(`Visible element not found: ${text}`)
}

async function waitForExactVisible(selector, text, timeout = 10_000) {
  let found
  await client.waitUntil(
    async () => {
      try {
        found = await exactVisible(selector, text)
        return true
      } catch {
        return false
      }
    },
    { timeout, timeoutMsg: `Visible element did not become ready: ${text}` },
  )
  return found
}

async function stdinValue() {
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  const value = Buffer.concat(chunks)
    .toString('utf8')
    .replace(/[\r\n]+$/, '')
  if (!value) throw new Error('Secret input on stdin is empty')
  return value
}

try {
  await waitForWebViewContext({
    getContexts: () => client.getContexts(),
    switchContext: (context) => client.switchContext(context),
  })
  const action = values.action
  if (action === 'connect') {
    const password = await client.$('input[type="password"]')
    if (!(await password.isExisting())) {
      const input = await client.$('input')
      await input.waitForDisplayed({ timeout: 10_000 })
      await input.setValue(values['server-url'])
      await (await exactVisible('button', '连接')).click()
      await client.$('input[type="password"]').waitForDisplayed({ timeout: 10_000 })
    }
  } else if (action === 'precheck') {
    await exactVisible('button', '登录艺爪编程')
    const account = await client.$('input[placeholder="填写用户名或邮箱"]')
    const password = await client.$('input[type="password"]')
    if (
      (await account.getValue()) !== '' ||
      (await client.execute((element) => element.value.length, password)) !== 0
    ) {
      throw new Error('Login fields are not empty')
    }
  } else if (action === 'account') {
    const value = await stdinValue()
    const account = await client.$('input[placeholder="填写用户名或邮箱"]')
    await account.setValue(value)
    if ((await account.getValue()).length !== value.length)
      throw new Error('Account length mismatch')
  } else if (action === 'password') {
    const value = await stdinValue()
    const password = await client.$('input[type="password"]')
    await password.setValue(value)
    if ((await client.execute((element) => element.value.length, password)) !== value.length) {
      throw new Error('Password length mismatch')
    }
  } else if (action === 'login') {
    await (await exactVisible('button', '登录艺爪编程')).click()
    await client.waitUntil(
      async () => {
        try {
          await exactVisible('button', '添加项目')
          await exactVisible('button', '添加 Agent')
          return true
        } catch {
          return false
        }
      },
      {
        timeout: 15_000,
        timeoutMsg: 'Home did not become visible',
      },
    )
  } else if (action === 'home') {
    await waitForExactVisible('button', '添加项目')
    await waitForExactVisible('button', '添加 Agent')
  } else if (action === 'profile') {
    await (await exactVisible('button', '我的')).click()
    await client.waitUntil(
      async () => {
        if (!(await client.getUrl()).includes('tab=profile')) return false
        const account = await client.$('[role="button"][aria-label="账号管理"]')
        const logout = await client.$('[role="button"][aria-label="退出登录"]')
        const identity = await client.$$('div.text-sm.text-muted-foreground')
        const hasVisibleIdentity = await hasVisibleEmailLikeIdentity(identity)
        return (await account.isDisplayed()) && (await logout.isDisplayed()) && hasVisibleIdentity
      },
      {
        timeout: 10_000,
        timeoutMsg: 'Profile identity and controls did not become visibly active',
      },
    )
  } else if (action === 'logout') {
    const logout = await client.$('[role="button"][aria-label="退出登录"]')
    if (!(await logout.isDisplayed())) throw new Error('Visible logout control not found')
    await logout.click()
    await exactVisible('button', '登录艺爪编程')
  } else if (action === 'login-state') {
    await waitForExactVisible('button', '登录艺爪编程')
  } else {
    throw new Error(`Unsupported action: ${action}`)
  }
  process.stdout.write(JSON.stringify({ action: values.action, passed: true }))
} finally {
  await client.deleteSession()
}
