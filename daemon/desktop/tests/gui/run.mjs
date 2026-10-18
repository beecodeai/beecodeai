import { execFile, spawn } from 'node:child_process'
import { openSync } from 'node:fs'
import { mkdir, readdir, readFile } from 'node:fs/promises'
import { connect } from 'node:net'
import { join } from 'node:path'
import { promisify } from 'node:util'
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
const harnessSaveDir = process.env.BEECODEAI_DESKTOP_HARNESS_SAVE_DIR ?? ''
const harnessBuildId =
  process.env.BEECODEAI_GUI_HARNESS_BUILD_ID ?? process.env.BEECODEAI_GUI_BUILD_ID ?? ''
const execFileAsync = promisify(execFile)
let display = process.env.DISPLAY ?? ''
let xauthority = process.env.XAUTHORITY ?? ''
let dbusAddress = process.env.DBUS_SESSION_BUS_ADDRESS ?? ''
async function sh(command, args = []) {
  const { stdout } = await execFileAsync(command, args, {
    env: {
      ...process.env,
      ...(display ? { DISPLAY: display } : {}),
      ...(xauthority ? { XAUTHORITY: xauthority } : {}),
      ...(dbusAddress ? { DBUS_SESSION_BUS_ADDRESS: dbusAddress } : {}),
    },
  })
  return stdout
}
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
  driver = spawn('xvfb-run', ['-a', '-s', '-ac', 'dbus-run-session', '--', 'sh', '-c', 'echo "$DISPLAY" > "$1"; printf "%s" "${XAUTHORITY:-}" > "$2"; printf "%s" "${DBUS_SESSION_BUS_ADDRESS:-}" > "$3"; shift 3; openbox >/dev/null 2>&1 & exec "$@"', 'sh', join(art.dir, 'display'), join(art.dir, 'xauthority'), join(art.dir, 'dbus'), tauriDriver, '--port', String(port), '--native-driver', webkit], {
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
  if (!isRemote) {
    await waitPort('127.0.0.1', port)
    // 记录 xvfb-run 实际分配的 DISPLAY，供 xdotool/import 操作原生窗口。
    for (let i = 0; i < 50 && !display; i += 1) {
      try {
        display = (await readFile(join(art.dir, 'display'), 'utf8')).trim()
      } catch {
        // 尚未写入
      }
      try {
        xauthority = (await readFile(join(art.dir, 'xauthority'), 'utf8')).trim()
      } catch {
        // 尚未写入
      }
      try {
        dbusAddress = (await readFile(join(art.dir, 'dbus'), 'utf8')).trim()
      } catch {
        // 尚未写入
      }
      if (!display) await sleep(200)
    }
  }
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

  const navigate = async (route) => {
    await browser.execute((r) => localStorage.setItem('beecodeai.desktop.last-route', r), route)
    await browser.refresh()
    await sleep(1500)
  }
  const clickLinkByText = (text) =>
    browser.execute((t) => {
      const target = Array.from(document.querySelectorAll('a')).find(
        (anchor) => (anchor.textContent ?? '').trim() === t,
      )
      if (!target) return false
      target.scrollIntoView({ block: 'center' })
      target.click()
      return true
    }, text)
  const clickButtonByText = (text) =>
    browser.execute((t) => {
      const target = Array.from(document.querySelectorAll('button')).find(
        (button) => (button.textContent ?? '').trim() === t,
      )
      if (!target) return false
      target.click()
      return true
    }, text)
  const waitButtonText = async (text, timeout = 15000) => {
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
      const exists = await browser.execute(
        (t) =>
          Array.from(document.querySelectorAll('button')).some(
            (button) => (button.textContent ?? '').trim() === t,
          ),
        text,
      )
      if (exists) return
      await sleep(300)
    }
    throw new Error('button not found: ' + text)
  }
  const freshFileIn = async (dir, before, timeout = 25000) => {
    const known = before ?? new Set(await readdir(dir).catch(() => []))
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
      const fresh = (await readdir(dir).catch(() => [])).filter((file) => !known.has(file))
      if (fresh.length > 0) return join(dir, fresh.sort().at(-1))
      await sleep(400)
    }
    throw new Error('no new file in ' + dir)
  }
  const searchVisibleMain = async () => {
    try {
      return (await sh('xdotool', ['search', '--onlyvisible', '--name', 'BeeCodeAI'])).trim()
    } catch {
      // xdotool search 无匹配时退出码为 1
      return ''
    }
  }
  const processAlive = async () => {
    try {
      return (await sh('pgrep', ['-f', 'beecodeai-desktop'])).trim().length > 0
    } catch {
      // pgrep 无匹配时退出码为 1
      return false
    }
  }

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

      // ==== T5 桌面平台服务：真实点击 / 真实文件 / 剪贴板读回 ====
      if (process.env.BEECODEAI_GUI_DIALOG_PROBE !== '1') {
      if (!harnessSaveDir) throw new Error('BEECODEAI_DESKTOP_HARNESS_SAVE_DIR is required for the T5 section')
      await mkdir(harnessSaveDir, { recursive: true })
      await browser.execute(() => window.__APP_DIAGNOSTICS__?.clear())

      // 附件下载（真实 fixture，走 action sheet 的「下载」）
      const beforeDownload = new Set(await readdir(harnessSaveDir).catch(() => []))
      check('T5 附件下载链接存在', await clickLinkByText('t5-download'))
      await waitButtonText('下载')
      check('T5 点击下载', await clickButtonByText('下载'))
      const downloadedPath = await freshFileIn(harnessSaveDir, beforeDownload)
      check(
        'T5 download_file 落盘内容与 fixture 一致',
        (await readFile(downloadedPath, 'utf8')) === 'T5_DOWNLOAD_FIXTURE_V1',
        downloadedPath,
      )
      await art.screenshot(browser, '20-t5-download')

      // 外链（离线，指向 acceptance Server）→ open_webview
      check('T5 外链链接存在', await clickLinkByText('t5-link'))
      await waitButtonText('访问网页')
      check('T5 点击访问网页', await clickButtonByText('访问网页'))
      await sleep(2000)
      let linkIds = ''
      try {
        linkIds = (await sh('xdotool', ['search', '--name', '127.0.0.1'])).trim()
      } catch {
        // 无匹配窗口时 xdotool 退出码为 1
      }
      check('T5 open_webview 打开内嵌窗口', linkIds.length > 0, linkIds)
      await sh('import', ['-window', 'root', join(art.dir, '21-t5-link-window.png')])
      for (const id of linkIds.split('\n').filter(Boolean)) {
        try {
          await sh('xdotool', ['windowclose', id])
        } catch {
          // 窗口可能已关闭
        }
      }
      await sleep(800)

      // 图片附件预览（应用内预览面板）
      const imageClicked = await browser.execute(() => {
        const image = document.querySelector('img[alt="t5-preview"]')
        if (!(image instanceof HTMLImageElement)) return false
        image.scrollIntoView({ block: 'center' })
        image.click()
        return true
      })
      check('T5 图片附件可点击', imageClicked)
      await sleep(1500)
      check(
        'T5 图片预览面板打开',
        await browser.execute(() => Boolean(document.querySelector('[role="dialog"]'))),
      )
      await art.screenshot(browser, '22-t5-image-preview')
      await browser.keys(['Escape'])
      await sleep(600)

      // 剪贴板（About 复制 build id → 读回）
      await navigate('/about')
      const copyButton = await waitClickable('button[aria-label="复制客户端版本号"]', 20000)
      await copyButton.click()
      let appCopied = false
      for (let i = 0; i < 15 && !appCopied; i += 1) {
        appCopied = await browser.execute(() =>
          Boolean(document.querySelector('button[aria-label="已复制客户端版本号"]')),
        )
        if (!appCopied) await sleep(200)
      }
      check('T5 复制按钮进入已复制态', appCopied)
      let copied = null
      // WebKitGTK 默认拒绝 navigator.clipboard.readText，直接从 X CLIPBOARD selection 读。
      try {
        copied = (await sh('xclip', ['-selection', 'clipboard', '-o'])).trim()
      } catch {
        // xclip 不可用时回退到页面剪贴板 API
      }
      if (!copied) {
        try {
          copied = (await sh('xclip', ['-selection', 'primary', '-o'])).trim()
        } catch {
          // primary selection 也可能不可用
        }
      }
      if (!copied) {
        copied = await browser.execute(async () => {
          try {
            if (navigator.clipboard?.readText) return await navigator.clipboard.readText()
          } catch {
            return null
          }
          return null
        })
      }
      check('T5 剪贴板复制读回一致', copied === harnessBuildId, String(copied))
      await art.screenshot(browser, '23-t5-clipboard')

      // 诊断导出（成功路径，真实文件；取消/失败见单测 + 人工截图）
      await navigate('/diagnostics')
      await browser.execute(() => console.info('T5_DIAGNOSTIC_MARKER'))
      await sleep(1200)
      const beforeExport = new Set(await readdir(harnessSaveDir).catch(() => []))
      const exportButton = await browser.$("//button[contains(., '导出日志')]")
      await exportButton.click()
      const exportPath = await freshFileIn(harnessSaveDir, beforeExport)
      check(
        'T5 诊断导出真实文件且含标记',
        (await readFile(exportPath, 'utf8')).includes('T5_DIAGNOSTIC_MARKER'),
        exportPath,
      )
      await sleep(500)
      await art.screenshot(browser, '24-t5-diagnostics')

      const t5Errors = await browser.execute(() => {
        const api = window.__APP_DIAGNOSTICS__
        return api ? api.getErrors().map((entry) => entry.message) : []
      })
      check('T5 无未处理错误', t5Errors.length === 0, JSON.stringify(t5Errors).slice(0, 300))
      }

      // BEECODEAI_GUI_DIALOG_PROBE=1：不设 HARNESS_SAVE_DIR，让 rfd 弹真实 GTK 保存对话框，
      // 截图后用 Escape 取消，证明取消路径不报错、不落盘。
      if (process.env.BEECODEAI_GUI_DIALOG_PROBE === '1') {
        await navigate('/diagnostics')
        await browser.execute(() => console.info('T5_DIAGNOSTIC_MARKER'))
        await sleep(1200)
        const dialogExportButton = await browser.$("//button[contains(., '导出日志')]")
        await dialogExportButton.click()
        await sleep(3500)
        await sh('import', ['-window', 'root', join(art.dir, '30-t5-gtk-save-dialog.png')])
        await sh('xdotool', ['key', '--clearmodifiers', 'Escape'])
        await sleep(1500)
        await art.screenshot(browser, '31-t5-dialog-canceled')
        const dialogErrors = await browser.execute(() => {
          const api = window.__APP_DIAGNOSTICS__
          return api ? api.getErrors().map((entry) => entry.message) : []
        })
        check(
          'T5 GTK 保存对话框可取消且无未处理错误',
          dialogErrors.length === 0,
          JSON.stringify(dialogErrors).slice(0, 200),
        )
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

      // ==== T5 生命周期：关闭窗口 = 最小化到托盘（xdotool 真实关窗）====
      // 隐藏主窗口会让 WebKitWebDriver 会话失效，只能整体最后跑；
      // 此时跳过「彻底退出」（T4 已单独验证，两者无法在同一会话内共存）。
      if (process.env.BEECODEAI_GUI_LIFECYCLE === '1') {
        const visibleBefore = await searchVisibleMain()
        check('T5 关闭前主窗口可见', visibleBefore.length > 0, visibleBefore)
        for (const id of visibleBefore.split('\n').filter(Boolean)) {
          await sh('xdotool', ['windowclose', id])
        }
        await sleep(1500)
        const visibleAfter = await searchVisibleMain()
        const alive = await processAlive()
        check(
          'T5 关闭窗口=最小化到托盘（进程存活、窗口隐藏）',
          alive && visibleAfter.length === 0,
          'alive=' + alive + ' visibleAfter=' + JSON.stringify(visibleAfter),
        )
        await sh('import', ['-window', 'root', join(art.dir, '25-t5-minimized-to-tray.png')])
        // 再次启动触发单实例回调 show_main_window，恢复被隐藏的窗口。
        const second = spawn(app, [], {
          env: {
            ...process.env,
            BEECODEAI_ENV: deployment,
            ...(display ? { DISPLAY: display } : {}),
            ...(xauthority ? { XAUTHORITY: xauthority } : {}),
            ...(dbusAddress ? { DBUS_SESSION_BUS_ADDRESS: dbusAddress } : {}),
          },
          stdio: 'ignore',
          detached: true,
        })
        second.unref()
        let restored = false
        for (let i = 0; i < 30 && !restored; i += 1) {
          await sleep(400)
          restored = (await searchVisibleMain()).length > 0
        }
        check('T5 再次启动可恢复窗口', restored)
        await sh('import', ['-window', 'root', join(art.dir, '26-t5-tray-restored.png')])
      }

      // 彻底退出：停止 daemon（放最后，quit 后 app 关闭、WebDriver 会话会失效）
      if (process.env.BEECODEAI_GUI_LIFECYCLE !== '1') {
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
