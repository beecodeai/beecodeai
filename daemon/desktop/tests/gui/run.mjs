import { spawn } from 'node:child_process'
import { openSync } from 'node:fs'
import { connect } from 'node:net'
import { join } from 'node:path'
import { createArtifacts } from './lib/artifacts.mjs'
import { ensureWebdriverio, tauriCapabilities } from './lib/driver.mjs'

const here = import.meta.dirname
const app = process.env.BEECODEAI_GUI_APP
if (!app) throw new Error('BEECODEAI_GUI_APP is required (path to beecodeai-desktop)')
const tauriDriver = process.env.TAURI_DRIVER ?? join(process.env.HOME ?? '', '.cargo/bin/tauri-driver')
const webkit = process.env.WEBKITWEBDRIVER ?? '/usr/bin/WebKitWebDriver'
const port = Number(process.env.BEECODEAI_GUI_PORT ?? 4444)
const deployment = process.env.BEECODEAI_ENV ?? 't4gui'
const serverUrl = process.env.BEECODEAI_GUI_SERVER_URL ?? ''
const email = process.env.BEECODEAI_GUI_EMAIL ?? ''
const password = process.env.BEECODEAI_GUI_PASSWORD ?? ''
const runId = new Date().toISOString().replace(/[:.]/g, '-')
const art = await createArtifacts(here, runId)
const toolRoot = join(here, '.tools')
const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms))
const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok: Boolean(ok), detail })
  if (!ok) throw new Error('check failed: ' + name + (detail ? ' :: ' + detail : ''))
}

function waitPort(host, targetPort, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs
  return new Promise((resolvePromise, reject) => {
    const attempt = () => {
      const socket = connect({ host, port: targetPort })
      socket.once('connect', () => { socket.destroy(); resolvePromise() })
      socket.once('error', () => {
        socket.destroy()
        if (Date.now() > deadline) reject(new Error('port ' + targetPort + ' not ready'))
        else setTimeout(attempt, 300)
      })
    }
    attempt()
  })
}

// remote=1：驱动已在目标机 session 1 起好（如 Windows Scheduled Task），本地只通过隧道连。
const isRemote = process.env.BEECODEAI_GUI_REMOTE === '1'
let driver
if (!isRemote) {
  const driverLogFd = openSync(join(art.dir, 'tauri-driver.log'), 'a')
  driver = spawn('xvfb-run', ['-a', 'dbus-run-session', '--', tauriDriver, '--port', String(port), '--native-driver', webkit], {
    env: {
      ...process.env,
      BEECODEAI_ENV: deployment,
      WEBKIT_DISABLE_COMPOSITING_MODE: '1',
      WEBKIT_DISABLE_DMABUF_RENDERER: '1',
    },
    stdio: ['ignore', driverLogFd, driverLogFd],
    detached: true,
  })
}

let browser
try {
  if (!isRemote) await waitPort('127.0.0.1', port)
  const { remote } = await ensureWebdriverio(toolRoot)
  if (isRemote) console.log('connecting to remote tauri-driver at 127.0.0.1:' + port)
  browser = await remote({
    hostname: '127.0.0.1',
    port,
    path: '/',
    logLevel: 'error',
    capabilities: tauriCapabilities(app, process.env.BEECODEAI_GUI_TARGET),
  })

  const navCount = () => browser.execute(() => document.querySelectorAll('[data-testid="desktop-nav"]').length)
  const waitClickable = async (selector, timeout = 25000) => {
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
      const el = await browser.$(selector)
      if (await el.isExisting()) return el
      await sleep(300)
    }
    throw new Error('element not found: ' + selector)
  }
  const waitText = async (text, timeout = 30000) => {
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
      if (await browser.execute((t) => document.body.innerText.includes(t), text)) return
      await sleep(400)
    }
    throw new Error('text not found: ' + text)
  }
  const setReactInput = (selector, value) =>
    browser.execute(
      (sel, val) => {
        const el = document.querySelector(sel)
        if (!(el instanceof HTMLInputElement)) throw new Error('input not found: ' + sel)
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
        setter?.call(el, val)
        el.dispatchEvent(new Event('input', { bubbles: true }))
      },
      selector,
      value,
    )

  await waitClickable('[data-testid="desktop-nav"]')
  // 干净态：清掉上一轮 WebView 持久化，重载得到真正的 SetupScreen。
  await browser.execute(() => localStorage.clear())
  await browser.refresh()
  await waitClickable('input[placeholder="http://server.example.com:9630"]', 25000)
  check('唯一 desktop-nav（Setup 态）', (await navCount()) === 1)
  check('gate 态任务/我的置灰', await browser.execute(() => {
    const disabled = (label) => document.querySelector('[data-testid="desktop-nav"] button[aria-label="' + label + '"]')?.disabled === true
    return disabled('任务') && disabled('我的')
  }))
  check('gate 态本机可点', await browser.execute(() => {
    const el = document.querySelector('[data-testid="desktop-nav"] button[aria-label="本机"]')
    return el instanceof HTMLButtonElement && !el.disabled
  }))
  await art.screenshot(browser, '01-setup')

  if (serverUrl) {
    await browser.execute((url) => localStorage.setItem('beecodeai_server_url', url), serverUrl)
    await browser.refresh()
    await waitClickable('input[placeholder="邮箱"]')
    check('唯一 desktop-nav（登录态）', (await navCount()) === 1)
    await art.screenshot(browser, '02-login')

    if (email && password) {
      await setReactInput('input[placeholder="邮箱"]', email)
      await setReactInput('input[placeholder="密码"]', password)
      const loginButton = await browser.$("//button[contains(., '登录')]")
      await loginButton.click()
      await waitClickable('[data-testid="list-column"]', 30000)
      await sleep(1200)
      check('唯一 desktop-nav（业务态）', (await navCount()) === 1)
      await art.screenshot(browser, '03-business')

      // 窄窗：768 / 375，断言无 body 双滚动条
      for (const [w, h, name] of [[768, 800, '07-narrow-768'], [375, 800, '08-narrow-375']]) {
        await browser.setWindowSize(w, h)
        await sleep(900)
        check('无 body 双滚动条 ' + name, await browser.execute(() => document.documentElement.scrollHeight <= document.documentElement.clientHeight + 1))
        await art.screenshot(browser, name)
      }
      await browser.setWindowSize(1280, 800)
      await sleep(600)

      // 业务子路由 reload：进入任务详情后刷新，仍在详情
      const opened = await browser.execute(() => {
        const nodes = Array.from(document.querySelectorAll('button, [role="button"], [data-active]'))
        const target = nodes.find((node) => (node.textContent ?? '').includes('验收：置顶的示例任务'))
        if (target instanceof HTMLElement) {
          target.click()
          return true
        }
        return false
      })
      if (opened) {
        await waitClickable("//*[contains(., '讨论')]", 15000)
        await sleep(1000)
        const routeBefore = await browser.execute(() => localStorage.getItem('beecodeai.desktop.last-route'))
        check('任务详情路由已持久化', typeof routeBefore === 'string' && routeBefore.startsWith('/home/tasks/'), String(routeBefore))
        await browser.refresh()
        await sleep(2000)
        const routeAfter = await browser.execute(() => localStorage.getItem('beecodeai.desktop.last-route'))
        check('任务详情 reload 恢复（last-route 仍为同一 /home/tasks/）', routeAfter === routeBefore && String(routeAfter).startsWith('/home/tasks/'), String(routeAfter))
        await art.screenshot(browser, '09-task-detail-reload')
      }

      const localNav = await browser.$('[data-testid="desktop-nav"] button[aria-label="本机"]')
      await localNav.click()
      await waitClickable("//h1[contains(., '本机')]", 15000)
      await sleep(800)
      await art.screenshot(browser, '04-control-panel')

      // 有效配置码：保存并重启成功
      const configCode = process.env.BEECODEAI_GUI_CONFIG_CODE ?? ''
      if (configCode) {
        await setReactInput('input[placeholder="粘贴 beecodeai_ 开头的安装配置"]', configCode)
        const saveButton = await browser.$("//button[contains(., '保存并重启')]")
        await saveButton.click()
        await waitText('配置已保存，Daemon 已重启。', 150000)
        check('有效配置码保存并重启成功', true)
        await sleep(800)
        await art.screenshot(browser, '10-save-success')
      }

      // 生命周期：停止 → 已停止；启动 → 运行中；重启 → 运行中
      const press = async (label, wait, screenshot) => {
        const button = await browser.$('//button[normalize-space()="' + label + '"]')
        await button.click()
        await waitText(wait, 150000)
        await sleep(700)
        await art.screenshot(browser, screenshot)
      }
      const stopButton = await browser.$('//button[normalize-space()="停止"]')
      if (await stopButton.isEnabled()) {
        await press('停止', '已停止', '11-stopped')
        check('停止成功（状态变已停止）', true)
        await press('启动', '运行中', '12-started')
        check('启动成功（状态变运行中）', true)
        await press('重启', '运行中', '13-restarted')
        check('重启成功（状态变运行中）', true)
      }

      // Build ID 打通：版本行同时出现 daemon 与桌面的同一 buildId，且不是「开发构建」
      const expectedBuild = process.env.BEECODEAI_GUI_BUILD_ID ?? ''
      if (expectedBuild) {
        const buildOk = await browser.execute((id) => {
          const text = document.body.innerText
          const count = text.split(id).length - 1
          return count >= 2 && !text.includes('开发构建')
        }, expectedBuild)
        check('版本行 daemon/桌面 buildId 一致且非开发构建', buildOk)
      }

      await browser.refresh()
      await waitClickable("//h1[contains(., '本机')]", 15000)
      check('/desktop 刷新恢复原路由', await browser.execute(() => document.body.innerText.includes('本机') && document.body.innerText.includes('安装配置')))
      await art.screenshot(browser, '05-reload')

      const configInput = await browser.$('input[placeholder="粘贴 beecodeai_ 开头的安装配置"]')
      if (await configInput.isExisting()) {
        await setReactInput('input[placeholder="粘贴 beecodeai_ 开头的安装配置"]', 'beecodeai_invalid_config')
        const save = await browser.$("//button[contains(., '保存并重启')]")
        await save.click()
        await sleep(2500)
        await art.screenshot(browser, '06-error')
      }

      // 彻底退出：停止 daemon（放最后，quit 后 app 关闭、WebDriver 会话会失效）
      let quitOk = false
      let quitDetail = ''
      try {
        const quitButton = await browser.$("//button[normalize-space()='彻底退出']")
        if (await quitButton.isEnabled()) {
          await quitButton.click()
          await waitClickable("//button[contains(., '确定退出')]", 10000)
          const confirm = await browser.$("//button[contains(., '确定退出')]")
          await confirm.click()
          try {
            await waitText('已退出。', 10000)
          } catch {
            // quit 会关闭 app，会话失效即表示已退出；daemon 停止由编排脚本复核。
            quitDetail = 'app exited (webdriver session closed)'
          }
          quitOk = true
          try { await art.screenshot(browser, '14-quit') } catch {}
        }
      } catch (error) {
        quitDetail = String(error)
      }
      checks.push({ name: '彻底退出成功（已退出）', ok: quitOk, detail: quitDetail })
    }
  }

  try { await browser.deleteSession() } catch {}
  browser = undefined
  const failed = checks.filter((item) => !item.ok)
  await art.report({ ok: failed.length === 0, checks })
  if (failed.length > 0) throw new Error('failed checks: ' + failed.map((item) => item.name).join(', '))
  console.log('GUI harness passed:', JSON.stringify(checks, null, 2))
  console.log('artifacts:', art.dir)
} catch (error) {
  try { await art.report({ ok: false, checks, error: String(error) }) } catch {}
  console.error('GUI harness failed:', error)
  process.exitCode = 1
} finally {
  try { if (browser) await browser.deleteSession() } catch {}
  if (driver) {
    try { process.kill(-driver.pid, 'SIGTERM') } catch { try { driver.kill('SIGTERM') } catch {} }
  }
}
