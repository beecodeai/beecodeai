import { execFile, spawn } from 'node:child_process'
import { existsSync, openSync, readFileSync } from 'node:fs'
import { chmod, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { connect } from 'node:net'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { createArtifacts } from './lib/artifacts.mjs'
import { ensureWebdriverio, tauriCapabilities } from './lib/driver.mjs'

const here = import.meta.dirname
// 窗口标题 = Tauri productName；测试不再写第二份中文硬编码。
const appTitle = JSON.parse(
  readFileSync(join(here, '../../src-tauri/tauri.conf.json'), 'utf8'),
).productName
const app = process.env.BEECODEAI_GUI_APP
if (!app) throw new Error('BEECODEAI_GUI_APP is required (path to beecodeai-desktop)')
const tauriDriver = process.env.TAURI_DRIVER ?? join(process.env.HOME ?? '', '.cargo/bin/tauri-driver')
const webkit = process.env.WEBKITWEBDRIVER ?? '/usr/bin/WebKitWebDriver'
const port = Number(process.env.BEECODEAI_GUI_PORT ?? 4444)
const deployment = process.env.BEECODEAI_ENV ?? 't4gui'
const serverUrl = process.env.BEECODEAI_GUI_SERVER_URL ?? ''
const account = process.env.BEECODEAI_GUI_ACCOUNT ?? ''
const password = process.env.BEECODEAI_GUI_PASSWORD ?? ''
// 透传给 app 的启动参数（空格分隔），如 --autostart；用于覆盖 autostart 隐藏启动路径。
const appArgs = (process.env.BEECODEAI_GUI_APP_ARGS ?? '').split(' ').filter(Boolean)
// 默认 1280x1024；小屏回归用 BEECODEAI_GUI_SCREEN=1366x720 / 1093x614 / 911x480。
const [screenWidth, screenHeight] = (process.env.BEECODEAI_GUI_SCREEN ?? '1280x1024')
  .split('x')
  .map((value) => Number(value))
const runId = new Date().toISOString().replace(/[:.]/g, '-')
const art = await createArtifacts(here, runId)
const toolRoot = join(here, '.tools')
const harnessSaveDir = process.env.BEECODEAI_DESKTOP_HARNESS_SAVE_DIR ?? ''
const harnessBuildId =
  process.env.BEECODEAI_GUI_HARNESS_BUILD_ID ?? process.env.BEECODEAI_GUI_BUILD_ID ?? ''
const localServerPort = process.env.BEECODEAI_GUI_LOCAL_SERVER_PORT ?? '9630'
const runMeta = { buildId: harnessBuildId || null, screen: screenWidth + 'x' + screenHeight }
const execFileAsync = promisify(execFile)
let display = ''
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
  driver = spawn('xvfb-run', ['-a', '-s', '-screen 0 ' + screenWidth + 'x' + screenHeight + 'x24 -ac', 'dbus-run-session', '--', 'sh', '-c', 'echo "$DISPLAY" > "$1"; printf "%s" "${XAUTHORITY:-}" > "$2"; printf "%s" "${DBUS_SESSION_BUS_ADDRESS:-}" > "$3"; shift 3; openbox >/dev/null 2>&1 & exec "$@"', 'sh', join(art.dir, 'display'), join(art.dir, 'xauthority'), join(art.dir, 'dbus'), tauriDriver, '--port', String(port), '--native-driver', webkit], {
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
// MIN_ONLY 哨兵：放模块顶部，throw 时已初始化（class 会 TDZ）。
const MIN_ONLY_COMPLETE = Symbol('min-only-complete')
try {
  if (!isRemote) {
    await waitPort('127.0.0.1', port)
    // 始终以 xvfb-run 实际分配的 DISPLAY/XAUTHORITY/DBUS 为准：开发机自带 DISPLAY 时
    // 若沿用父进程的值，xdotool/import 会操作到错误的 X server。
    for (let i = 0; i < 50; i += 1) {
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
      if (display) break
      await sleep(200)
    }
  }
  const { remote } = await ensureWebdriverio(toolRoot)
  if (isRemote) console.log('connecting to remote tauri-driver at 127.0.0.1:' + port)
  browser = await remote({
    hostname: '127.0.0.1',
    port,
    path: '/',
    logLevel: 'error',
    capabilities: tauriCapabilities(app, process.env.BEECODEAI_GUI_TARGET, appArgs),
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
  const rightClickLinkByText = (text) =>
    browser.execute((t) => {
      const target = Array.from(document.querySelectorAll('a')).find(
        (anchor) => (anchor.textContent ?? '').trim() === t,
      )
      if (!target) return false
      target.scrollIntoView({ block: 'center' })
      const rect = target.getBoundingClientRect()
      target.dispatchEvent(
        new MouseEvent('contextmenu', {
          bubbles: true,
          cancelable: true,
          view: window,
          button: 2,
          buttons: 2,
          clientX: rect.left + rect.width / 2,
          clientY: rect.top + rect.height / 2,
        }),
      )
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
  const waitButtonGone = async (text, timeout = 5000) => {
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
      const exists = await browser.execute(
        (t) =>
          Array.from(document.querySelectorAll('button')).some(
            (button) => (button.textContent ?? '').trim() === t,
          ),
        text,
      )
      if (!exists) return true
      await sleep(200)
    }
    return false
  }
  const dismissActionSheet = async () => {
    await browser.execute(() => {
      const target = document.elementFromPoint(5, 500) || document.body
      target.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          cancelable: true,
          clientX: 5,
          clientY: 500,
          pointerId: 1,
          pointerType: 'mouse',
          isPrimary: true,
        }),
      )
      target.dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: 5, clientY: 500 }),
      )
      target.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true, clientX: 5, clientY: 500 }),
      )
    })
    await sleep(600)
  }
  const waitForFile = async (dir, name, timeout = 25000) => {
    const target = join(dir, name)
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
      if (existsSync(target)) return target
      await sleep(300)
    }
    throw new Error('file not found: ' + target)
  }
  const waitForMatch = async (dir, predicate, timeout = 25000) => {
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
      const found = (await readdir(dir).catch(() => [])).filter(predicate)
      if (found.length > 0) return join(dir, found.sort().at(-1))
      await sleep(300)
    }
    throw new Error('no matching file in ' + dir)
  }
  const imageStdDev = async (file) => {
    const out = await sh('convert', [
      file,
      '-colorspace',
      'Gray',
      '-format',
      '%[fx:standard_deviation]',
      'info:',
    ])
    return Number(out.trim())
  }
  const hasContent = async (file) => {
    try {
      // 纯白/纯黑截图标准差为 0；有文字/图形则 > 0。
      return (await imageStdDev(file)) > 0.002
    } catch {
      return false
    }
  }
  const searchWindows = async (pattern) => {
    try {
      return (await sh('xdotool', ['search', '--name', pattern])).trim()
    } catch {
      return ''
    }
  }
  const allWindows = async () => {
    try {
      return (await sh('xdotool', ['search', '--name', '.'])).trim().split('\n').filter(Boolean)
    } catch {
      return []
    }
  }
  const searchVisibleMain = async () => {
    try {
      return (await sh('xdotool', ['search', '--onlyvisible', '--name', appTitle])).trim()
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
  const netWmState = async (id) => {
    try {
      return (await sh('xprop', ['-id', id, '_NET_WM_STATE'])).trim()
    } catch {
      return ''
    }
  }
  const isMaximized = async (id) => {
    const state = await netWmState(id)
    return state.includes('_NET_WM_STATE_MAXIMIZED_HORZ') && state.includes('_NET_WM_STATE_MAXIMIZED_VERT')
  }

  // 导航水平对齐 +「本机」沉底回归（app-nav.tsx）：顶部两项是 nav 的直接 flex 子项，
  // wrapper 里的「本机」必须与它们同宽（64px）居中；只改 CSS、不加这条断言不通过。
  const navGeometry = () =>
    browser.execute(() => {
      const nav = document.querySelector('[data-testid="desktop-nav"]')
      if (!(nav instanceof HTMLElement)) return null
      const centerX = (rect) => rect.left + rect.width / 2
      const read = (label) => {
        const button = nav.querySelector('button[aria-label="' + label + '"]')
        if (!(button instanceof HTMLElement)) return null
        const icon = button.querySelector('svg')
        const text = button.querySelector('span')
        const rect = button.getBoundingClientRect()
        return {
          center: centerX(rect),
          icon: icon ? centerX(icon.getBoundingClientRect()) : null,
          text: text ? centerX(text.getBoundingClientRect()) : null,
          top: rect.top,
          bottom: rect.bottom,
        }
      }
      const navRect = nav.getBoundingClientRect()
      return {
        navCenter: centerX(navRect),
        navBottom: navRect.bottom,
        tasks: read('任务'),
        profile: read('我的'),
        desktop: read('本机'),
      }
    })

  const assertNavAlign = async (state) => {
    const g = await navGeometry()
    if (!g || !g.tasks || !g.profile || !g.desktop) {
      check('导航三项可测量（' + state + '）', false, JSON.stringify(g))
      return
    }
    const spread = (values) => Math.max(...values) - Math.min(...values)
    const buttons = [g.tasks.center, g.profile.center, g.desktop.center]
    const icons = [g.tasks.icon, g.profile.icon, g.desktop.icon]
    const texts = [g.tasks.text, g.profile.text, g.desktop.text]
    const iconSpread = spread(icons)
    const textSpread = spread(texts)
    const centerDiff = Math.max(...buttons.map((value) => Math.abs(value - g.navCenter)))
    const alignDetail = JSON.stringify({ state, navCenter: g.navCenter, buttons, icons, texts, iconSpread, textSpread, centerDiff })
    check('导航三项图标中心一致（' + state + '）', iconSpread <= 1, alignDetail)
    check('导航三项文字中心一致（' + state + '）', textSpread <= 1, alignDetail)
    check('导航按钮中心与 nav 中心一致（' + state + '）', centerDiff <= 1, alignDetail)
    // 「本机」沉底是设计：必须在「我的」下方，且距 nav 底 = wrapper pb-2 = 8px。
    const bottomGap = g.navBottom - g.desktop.bottom
    const bottomDetail = JSON.stringify({ state, profileBottom: g.profile.bottom, desktopTop: g.desktop.top, desktopBottom: g.desktop.bottom, navBottom: g.navBottom, bottomGap })
    check('「本机」沉底且在「我的」下方（' + state + '）', g.desktop.top >= g.profile.bottom - 1, bottomDetail)
    check('「本机」距 nav 底 = 8px（pb-2）（' + state + '）', Math.abs(bottomGap - 8) <= 1, bottomDetail)
  }

  // 本机服务端 sidecar 验收：直接进 /desktop，点「一键安装」，等 health 就绪后核对部署代号/buildId 并截图。
  async function runLocalServerFlow() {
    await waitClickable('[data-testid="desktop-nav"]', 30000)
    await waitClickable("//h1[contains(., '本机')]", 30000)
    const localHealth = async () => {
      try {
        const response = await fetch('http://127.0.0.1:' + localServerPort + '/api/server/health', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        })
        return response.ok ? await response.json() : null
      } catch {
        return null
      }
    }
    await art.screenshot(browser, '20-local-before-install')
    const installButton = await browser.$("//button[contains(., '一键安装')]")
    check('本机页显示一键安装', await installButton.isExisting())
    await installButton.click()
    let healthBody = null
    const deadline = Date.now() + 420000
    while (Date.now() < deadline) {
      healthBody = await localHealth()
      if (healthBody?.ready) break
      const pageText = await browser.execute(() => document.body.innerText)
      if (pageText.includes('安装失败') || pageText.includes('退出码')) {
        throw new Error('安装失败：' + pageText.slice(-1500))
      }
      await sleep(1000)
    }
    check('本机服务端 health ready', Boolean(healthBody?.ready), JSON.stringify(healthBody))
    check('本机服务端 deployment 一致', healthBody?.deployment === deployment, JSON.stringify(healthBody))
    if (harnessBuildId) {
      check('本机服务端 buildId 一致', healthBody?.buildId === harnessBuildId, JSON.stringify(healthBody))
    }
    const deployEnv = readFileSync(
      join(process.env.HOME ?? '', 'deploy', 'beecodeai-' + deployment, 'config', 'deploy.env'),
      'utf8',
    )
    // 只把选中的非敏感字段写进报告：deploy.env 里还有数据库口令等本机秘密。
    const deployEnvDetail = deployEnv
      .split('\n')
      .filter((line) => /^(DEPLOYMENT|PORT|SERVER_BUILD_ID)=/.test(line))
      .join('\n')
    check('部署配置 DEPLOYMENT 一致', deployEnv.includes('DEPLOYMENT=' + deployment), deployEnvDetail)
    if (harnessBuildId) {
      check('部署配置 SERVER_BUILD_ID 一致', deployEnv.includes('SERVER_BUILD_ID=' + harnessBuildId), deployEnvDetail)
    }
    await browser.execute(() => localStorage.setItem('beecodeai.desktop.last-route', '/desktop'))
    await browser.refresh()
    await waitClickable("//h1[contains(., '本机')]", 15000)
    await waitText('运行中', 30000)
    await art.screenshot(browser, '21-local-running')
  }

  if (process.env.BEECODEAI_GUI_AUTOSTART === '1') {
    // app 由 tauri-driver 带 --autostart 启动：首启必须隐藏；第二实例显示 + 消费哨兵最大化。
    await sleep(2000)
    check('--autostart 首启无可见主窗口', (await searchVisibleMain()) === '')
    const second = spawn(app, [], {
      env: {
        ...process.env,
        BEECODEAI_ENV: deployment,
        ...(display ? { DISPLAY: display } : {}),
        ...(xauthority ? { XAUTHORITY: xauthority } : {}),
        ...(dbusAddress ? { DBUS_SESSION_BUS_ADDRESS: dbusAddress } : {}),
      },
      stdio: 'ignore',
    })
    second.unref()
    let visibleId = ''
    for (let i = 0; i < 40 && !visibleId; i += 1) {
      await sleep(500)
      visibleId = (await searchVisibleMain()).split('\n').filter(Boolean)[0] ?? ''
    }
    check('第二实例后主窗口可见', visibleId !== '', 'visibleId=' + visibleId)
    check('窄工作区 autostart 显示后最大化（哨兵被消费）', await isMaximized(visibleId), await netWmState(visibleId))
    await sleep(500)
    const maxState = await browser.execute(() => ({
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      availWidth: window.screen.availWidth,
      availHeight: window.screen.availHeight,
    }))
    check('autostart 最大化后 client 铺满工作区宽', maxState.innerWidth >= maxState.availWidth - 1, JSON.stringify(maxState))
    await art.screenshot(browser, '12-autostart-max-' + maxState.innerWidth + 'x' + maxState.innerHeight)
    throw MIN_ONLY_COMPLETE
  }

  if (process.env.BEECODEAI_GUI_LOCAL_SERVER === '1') {
    await runLocalServerFlow()
    throw MIN_ONLY_COMPLETE
  }

  await waitClickable('[data-testid="desktop-nav"]')
  // 干净态：清掉上一轮 WebView 持久化，重载得到真正的 SetupScreen。
  await browser.execute(() => localStorage.clear())
  await browser.refresh()
  await waitClickable("//h1[contains(., '开始使用')]", 25000)
  check('唯一 desktop-nav（Setup 态）', (await navCount()) === 1)
  check('gate 态任务/我的可点', await browser.execute(() => {
    const clickable = (label) => {
      const el = document.querySelector('[data-testid="desktop-nav"] button[aria-label="' + label + '"]')
      return el instanceof HTMLButtonElement && !el.disabled
    }
    return clickable('任务') && clickable('我的')
  }))
  check('gate 态本机可点', await browser.execute(() => {
    const el = document.querySelector('[data-testid="desktop-nav"] button[aria-label="本机"]')
    return el instanceof HTMLButtonElement && !el.disabled
  }))

  // 进「本机」后必须能回到 Setup（修复「进本机回不去」）
  {
    const localButton = await browser.$('[data-testid="desktop-nav"] button[aria-label="本机"]')
    await localButton.click()
    await waitClickable("//h1[contains(., '本机')]", 15000)


    const tasksButton = await browser.$('[data-testid="desktop-nav"] button[aria-label="任务"]')
    await tasksButton.click()
    await waitClickable("//h1[contains(., '开始使用')]", 15000)
    check('从「本机」点「任务」回到 Setup', true)
  }
  await assertNavAlign('Setup')
  await art.screenshot(browser, '01-setup')

  if (serverUrl) {
    await browser.execute((url) => localStorage.setItem('beecodeai_server_url', url), serverUrl)
    await browser.refresh()
    await waitClickable('input[placeholder="填写用户名或邮箱"]')
    check('唯一 desktop-nav（登录态）', (await navCount()) === 1)
    await art.screenshot(browser, '02-login')

    if (account && password) {
      await setReactInput('input[placeholder="填写用户名或邮箱"]', account)
      await setReactInput('input[placeholder="填写登录密码"]', password)
      const loginButton = await browser.$("//button[contains(., '登录')]")
      await loginButton.click()
      await waitClickable('[data-testid="list-column"]', 30000)
      await sleep(1200)
      check('唯一 desktop-nav（业务态）', (await navCount()) === 1)
      await assertNavAlign('业务')
      await art.screenshot(browser, '03-business')

      // 首启窗口状态：窄工作区 [1024,1040) 产品走 maximize 分支；其余按 min(1280, work-16) 放置。
      const initial = await browser.execute(() => ({
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight,
        outerWidth: window.outerWidth,
        outerHeight: window.outerHeight,
        screenX: window.screenX,
        screenY: window.screenY,
        availWidth: window.screen.availWidth,
        availHeight: window.screen.availHeight,
      }))
      const narrowMax = initial.availWidth >= 1024 && initial.availWidth < 1040
      if (narrowMax) {
        check('窄工作区首启自动最大化', initial.innerWidth >= initial.availWidth - 1, JSON.stringify(initial))
        const mainId = (await searchVisibleMain()).split('\n').filter(Boolean)[0] ?? ''
        check('窄工作区首启 _NET_WM_STATE 最大化', mainId !== '' && (await isMaximized(mainId)), await netWmState(mainId))
        await art.screenshot(browser, '09-narrow-max-' + initial.availWidth + 'x' + initial.availHeight)
        // WebDriver 没有 unmaximize；openbox「标题栏双击」在 GTK CSD 下点不中（实测仍最大化），
        // 这里用 Set Window Rect 退出最大化并显式设尺寸。position 仍来自产品在 maximize() 前
        // set_position 的 restore 几何（x=-8 是 16px 外框预算的一半）；产品 restore 的尺寸由
        // winops t4-min-size 在 Windows 上覆盖，这里只断言标题栏在屏内、client 宽与 work area。
        await browser.setWindowSize(1024, 704)
        await sleep(900)
        const restored = await browser.execute(() => ({
          innerWidth: window.innerWidth,
          innerHeight: window.innerHeight,
          outerWidth: window.outerWidth,
          outerHeight: window.outerHeight,
          screenX: window.screenX,
          screenY: window.screenY,
          availWidth: window.screen.availWidth,
          availHeight: window.screen.availHeight,
        }))
        check('窄工作区还原后标题栏在屏内', restored.screenY >= -1, JSON.stringify(restored))
        check('窄工作区还原后 client 宽=1024 且在 work area（≤16 外框预算）', restored.innerWidth === 1024 && restored.screenX >= -16 && restored.screenX + restored.outerWidth <= restored.availWidth + 16, JSON.stringify(restored))
        await art.screenshot(browser, '10-narrow-restore-' + restored.innerWidth + 'x' + restored.innerHeight)
      } else if (initial.availWidth >= 1040) {
        check('普通工作区首启按 min(1280, work-16) 放置', initial.innerWidth === Math.min(1280, initial.availWidth - 16), JSON.stringify(initial))
      } else {
        check('小工作区首启按 work-16 放置', initial.innerWidth === Math.max(1, initial.availWidth - 16), JSON.stringify(initial))
      }

      // 最小尺寸：请求远小于 min 的尺寸，窗口管理器按 min 钳位。
      // 期望值按工作区（Xvfb+openbox 无面板时 = 屏幕）减产品同一套外框预算。
      await browser.setWindowSize(375, 240)
      await sleep(900)
      const minState = await browser.execute(() => {
        const detail = Array.from(document.querySelectorAll('p')).find(
          (node) => (node.textContent ?? '').trim() === '选择一个任务查看详情',
        )
        const listColumn = document.querySelector('[data-testid="list-column"]')
        const visible = (el) => el instanceof HTMLElement && el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0
        return {
          innerWidth: window.innerWidth,
          innerHeight: window.innerHeight,
          availWidth: window.screen.availWidth,
          availHeight: window.screen.availHeight,
          outerWidth: window.outerWidth,
          outerHeight: window.outerHeight,
          lg: window.matchMedia('(min-width: 1024px)').matches,
          listColumn: visible(listColumn),
          detailPane: visible(detail),
          doubleScroll: document.documentElement.scrollHeight <= document.documentElement.clientHeight + 1,
        }
      })
      // 与产品 gui/mod.rs 的 FRAME_*_BUDGET 对齐（16 / 48）；Windows 由 winops 步骤断言，不复用这里。
      // work_width >= 1024 时产品保持 min 1024（宽度装不下 1024+16 的窄带由 maximize 处理），仅更窄时收敛。
      const expectedMinWidth = minState.availWidth >= 1024 ? 1024 : Math.max(1, minState.availWidth - 16)
      const expectedMinHeight = Math.min(640, minState.availHeight - 48)
      const expectLg = expectedMinWidth >= 1024
      check('缩到最小后 innerWidth 命中 min', minState.innerWidth === expectedMinWidth, JSON.stringify(minState))
      check('缩到最小后 innerHeight 命中 min', minState.innerHeight === expectedMinHeight, JSON.stringify(minState))
      check('缩到最小后布局命中断点', minState.lg === expectLg && minState.listColumn && minState.detailPane === expectLg, JSON.stringify(minState))
      check('缩到最小后无 body 双滚动条', minState.doubleScroll, JSON.stringify(minState))
      check('缩到最小后 outer 在 work area 内', minState.outerWidth <= minState.availWidth && minState.outerHeight <= minState.availHeight, JSON.stringify(minState))
      check('缩到最小后 outer-inner ≤ 预算', minState.outerWidth - minState.innerWidth <= 16 && minState.outerHeight - minState.innerHeight <= 48, JSON.stringify(minState))
      await art.screenshot(browser, '07-min-' + minState.innerWidth + 'x' + minState.innerHeight)
      if (process.env.BEECODEAI_GUI_MIN_ONLY === '1') {
        // 抛哨兵让既有 finally 统一收尾（deleteSession / 杀 driver），不复制清理逻辑。
        throw MIN_ONLY_COMPLETE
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
      // 每轮清空：固定目标文件名 + 上一轮残留会让「等待新文件」逻辑失效。
      await mkdir(harnessSaveDir, { recursive: true })
      for (const leftover of await readdir(harnessSaveDir).catch(() => [])) {
        await rm(join(harnessSaveDir, leftover), { recursive: true, force: true })
      }
      await browser.execute(() => window.__APP_DIAGNOSTICS__?.clear())

      // 附件下载（真实 fixture，走 action sheet 的「下载」）：等固定最终路径，不把 .part 当成品。
      check('T5 附件下载链接存在', await clickLinkByText('t5-download'))
      await waitButtonText('下载')
      check('T5 点击下载', await clickButtonByText('下载'))
      const downloadedPath = await waitForFile(harnessSaveDir, 't5-download.zip')
      check(
        'T5 download_file 落盘内容与 fixture 一致',
        (await readFile(downloadedPath, 'utf8')) === 'T5_DOWNLOAD_FIXTURE_V1',
        downloadedPath,
      )
      check(
        'T5 下载后无 .part 残留',
        (await readdir(harnessSaveDir)).every((file) => !file.endsWith('.part')),
      )
      await art.screenshot(browser, '20-t5-download')

      // 外链（seed 指向本地 webapp URL）→ 访问网页 → 系统默认浏览器（不再开应用内 link 窗口）。
      // seed 的链接 host 跟随验收环境 --host（回环或 LAN/Tailscale），不能写死 127.0.0.1。
      const linkInfo = await browser.execute(() => {
        const target = Array.from(document.querySelectorAll('a')).find(
          (anchor) => (anchor.textContent ?? '').trim() === 't5-link',
        )
        if (!(target instanceof HTMLAnchorElement)) return { href: '', host: '' }
        return { href: target.href, host: new URL(target.href).hostname }
      })
      const linkHost = linkInfo.host
      const normalizeUrl = (value) => {
        try {
          return new URL(String(value).trim()).href
        } catch {
          return ''
        }
      }
      const expectedLinkUrl = normalizeUrl(linkInfo.href)
      const windowsBeforeLink = await allWindows()
      check('T5 外链链接存在（右键面板）', await rightClickLinkByText('t5-link'))
      await waitButtonText('访问网页')
      await waitButtonText('复制链接')
      await art.screenshot(browser, '20b-t5-link-context-menu')
      check('T5 点击访问网页', await clickButtonByText('访问网页'))
      let windowsAfterLink = await allWindows()
      let newLinkWindows = windowsAfterLink.filter((id) => !windowsBeforeLink.includes(id))
      for (let i = 0; i < 30 && newLinkWindows.length === 0; i += 1) {
        await sleep(500)
        windowsAfterLink = await allWindows()
        newLinkWindows = windowsAfterLink.filter((id) => !windowsBeforeLink.includes(id))
      }
      const newLinkNames = []
      for (const id of newLinkWindows) {
        try {
          newLinkNames.push((await sh('xdotool', ['getwindowname', id])).trim())
        } catch {
          // 窗口可能已关闭
        }
      }
      check(
        'T5 访问网页拉起系统浏览器',
        newLinkWindows.length > 0,
        JSON.stringify({ host: linkHost, newLinkNames }),
      )
      // 核对系统浏览器实际加载的 URL：取浏览器窗口地址栏文本（Ctrl+L/Ctrl+C + X clipboard），
      // 与 t5-link 的 href 比对；同时处理 Chrome 首次启动的条款弹窗，避免只凭新窗口放行。
      let browserWindowId = newLinkWindows[0] ?? ''
      let browserWindowName = ''
      let browserUrl = ''
      for (let attempt = 0; attempt < 30 && normalizeUrl(browserUrl) !== expectedLinkUrl; attempt += 1) {
        const named = []
        for (const id of await allWindows()) {
          try {
            named.push({ id, name: (await sh('xdotool', ['getwindowname', id])).trim() })
          } catch {
            // 窗口可能已关闭
          }
        }
        const terms = named.find((entry) => /Additional Terms of Service/i.test(entry.name))
        if (terms) {
          try {
            await sh('xdotool', ['windowactivate', '--sync', terms.id])
          } catch {
            // 无窗口管理器时激活可能失败，仍尝试发送按键
          }
          await sh('xdotool', ['key', '--clearmodifiers', 'Return']).catch(() => {})
          await sleep(1200)
          continue
        }
        const page = named.find((entry) =>
          /(?: - Google Chrome| - Mozilla Firefox| - Chromium)$/i.test(entry.name),
        )
        if (page) {
          browserWindowId = page.id
          browserWindowName = page.name
          try {
            await sh('xdotool', ['windowactivate', '--sync', page.id])
          } catch {
            // 无窗口管理器时激活可能失败
          }
          await sleep(300)
          try {
            await sh('xdotool', ['key', '--clearmodifiers', 'ctrl+l'])
            await sleep(250)
            await sh('xdotool', ['key', '--clearmodifiers', 'ctrl+c'])
            await sleep(300)
            browserUrl = (await sh('xclip', ['-selection', 'clipboard', '-o'])).trim()
          } catch {
            browserUrl = ''
          }
          await sh('xdotool', ['key', '--clearmodifiers', 'Escape']).catch(() => {})
          if (normalizeUrl(browserUrl) === expectedLinkUrl) break
        }
        await sleep(400)
      }
      check(
        'T5 系统浏览器实际加载目标外链 URL',
        normalizeUrl(browserUrl) === expectedLinkUrl,
        JSON.stringify({ expected: expectedLinkUrl, actual: browserUrl, windowName: browserWindowName }),
      )
      if (browserWindowId) {
        try {
          await sh('xdotool', ['windowactivate', '--sync', browserWindowId])
        } catch {
          // 激活失败不阻塞
        }
        await sleep(1200)
        try {
          await sh('import', ['-window', 'root', join(art.dir, '21-t5-link-browser.png')])
        } catch {
          // 截图失败不影响断言
        }
      }
      for (const id of newLinkWindows) {
        try {
          await sh('xdotool', ['windowclose', id])
        } catch {
          // 浏览器窗口可能已关闭
        }
      }
      await sleep(800)

      // 左键仍进内容区 iframe 预览（不弹面板、不开应用内 link 窗口）。
      check('T5 左键点击外链', await clickLinkByText('t5-link'))
      let linkPreviewReady = false
      for (let i = 0; i < 30 && !linkPreviewReady; i += 1) {
        linkPreviewReady = await browser.execute(() => {
          const iframe = document.querySelector('iframe')
          return Boolean(iframe && document.querySelector('button[aria-label="关闭预览"]'))
        })
        if (!linkPreviewReady) await sleep(300)
      }
      check('T5 左键外链打开内容区预览', linkPreviewReady)
      await art.screenshot(browser, '21b-t5-link-preview')
      const closeLinkPreview = await browser.$('button[aria-label="关闭预览"]')
      if (await closeLinkPreview.isExisting()) await closeLinkPreview.click()
      await sleep(800)

      // 文件链接右键只弹应用内文件面板（下载/复制链接/复制引用）。
      check('T5 文件链接存在（右键面板）', await rightClickLinkByText('t5-export'))
      await waitButtonText('下载')
      await waitButtonText('复制链接')
      await waitButtonText('复制引用')
      await art.screenshot(browser, '21c-t5-file-context-menu')
      await dismissActionSheet()
      check('T5 文件右键面板可关闭', await waitButtonGone('复制引用'))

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
        await browser.execute(() => Boolean(document.querySelector('[aria-label="附件预览"]'))),
      )
      let imageLoaded = false
      for (let i = 0; i < 25 && !imageLoaded; i += 1) {
        imageLoaded = await browser.execute(() => {
          const img = document.querySelector('img[alt="t5-preview"]')
          return img instanceof HTMLImageElement && img.naturalWidth > 1
        })
        if (!imageLoaded) await sleep(300)
      }
      check('T5 预览图已加载且非 1x1', imageLoaded)
      await art.screenshot(browser, '22-t5-image-preview')
      await browser.keys(['Escape'])
      await sleep(600)

      // PDF 导出：点 .md 附件 → 预览 → 导出 PDF → WebKitGTK 原生打印对话框
      check('T5 .md 附件链接存在', await clickLinkByText('t5-export'))
      await sleep(1500)
      check(
        'T5 .md 预览面板打开',
        await browser.execute(() => Boolean(document.querySelector('[aria-label="附件预览"]'))),
      )
      const moreButton = await browser.$('button[aria-label="更多操作"]')
      await moreButton.click()
      await waitButtonText('导出 PDF')
      // 用 setTimeout 触发：window.print() 在 WebKitGTK 会阻塞 JS，不能让 WebDriver 请求一起挂住。
      const exportTriggered = await browser.execute(() => {
        const target = Array.from(document.querySelectorAll('button')).find(
          (button) => (button.textContent ?? '').trim() === '导出 PDF',
        )
        if (!target) return false
        setTimeout(() => target.click(), 50)
        return true
      })
      check('T5 触发导出 PDF', exportTriggered)
      await sleep(6000)
      await sh('import', ['-window', 'root', join(art.dir, '27-t5-print-dialog.png')])
      // 原生 GTK 打印对话框标题是 '打印'（本机中文 locale）或 'Print'；用锚定匹配，
      // 避免误配导出 webview 窗口标题「打印导出」。
      const printIds = (await searchWindows('^Print$')) || (await searchWindows('^打印$'))
      const printDiag = await browser.execute(() => {
        const api = window.__APP_DIAGNOSTICS__
        return api ? api.getErrors().map((entry) => entry.message) : []
      })
      const windowNames = []
      for (const id of await allWindows()) {
        try {
          windowNames.push((await sh('xdotool', ['getwindowname', id])).trim())
        } catch {
          // 窗口可能已消失
        }
      }
      check(
        'T5 原生打印对话框出现',
        printIds.length > 0,
        printIds + ' :: errors=' + JSON.stringify(printDiag) + ' :: windows=' + JSON.stringify(windowNames),
      )
      // 打印窗口本身必须有导出内容，不能只是弹了对话框而页面空白。
      const exportIds = await searchWindows('^打印导出$')
      if (exportIds) {
        const exportId = exportIds.split('\n').filter(Boolean)[0]
        await sh('import', ['-window', exportId, join(art.dir, '27b-t5-print-content.png')])
        check(
          'T5 打印窗口有导出内容',
          await hasContent(join(art.dir, '27b-t5-print-content.png')),
          exportIds,
        )
      } else {
        check('T5 打印窗口有导出内容', false, exportIds)
      }
      await sh('xdotool', ['key', '--clearmodifiers', 'Escape'])
      await sleep(2000)
      const printGone =
        (await searchWindows('^Print$')) === '' && (await searchWindows('^打印$')) === ''
      check('T5 打印对话框可关闭', printGone)
      await art.screenshot(browser, '28-t5-print-canceled')
      const afterPrintErrors = await browser.execute(() => {
        const api = window.__APP_DIAGNOSTICS__
        return api ? api.getErrors().map((entry) => entry.message) : []
      })
      check(
        'T5 打印取消后无未处理错误',
        afterPrintErrors.length === 0,
        JSON.stringify(afterPrintErrors).slice(0, 200),
      )
      await browser.keys(['Escape'])
      await sleep(600)

      // 剪贴板（About 复制 build id → 读回）
      await navigate('/about')
      let copyReady = await browser.execute(() =>
        Boolean(document.querySelector('button[aria-label="复制客户端版本号"]')),
      )
      if (!copyReady) {
        // PDF/外链步骤可能残留弹窗；兜底 Esc 后再刷新一次。
        await browser.keys(['Escape'])
        await sleep(800)
        await navigate('/about')
        copyReady = await browser.execute(() =>
          Boolean(document.querySelector('button[aria-label="复制客户端版本号"]')),
        )
      }
      await waitClickable('button[aria-label="复制客户端版本号"]', 25000)
      const copyButton = await browser.$('button[aria-label="复制客户端版本号"]')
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
      // 种一份真实桌面日志：导出必须带上「本机日志」块与这段内容（task 45536）。
      const desktopLogsDir = join(process.env.HOME ?? '', '.beecodeai-' + deployment, 'logs')
      await mkdir(desktopLogsDir, { recursive: true })
      await writeFile(join(desktopLogsDir, 'daemon.log'), 'T5_LOCAL_LOG_MARKER' + String.fromCharCode(10), 'utf8')
      await navigate('/diagnostics')
      await browser.execute(() => console.info('T5_DIAGNOSTIC_MARKER'))
      await sleep(1200)
      const exportButton = await browser.$("//button[contains(., '导出日志')]")
      await exportButton.click()
      const exportPath = await waitForMatch(
        harnessSaveDir,
        (file) => file.startsWith('beecodeai-diagnostics-') && file.endsWith('.txt'),
      )
      const exportedText = await readFile(exportPath, 'utf8')
      check('T5 诊断导出真实文件且含客户端标记', exportedText.includes('T5_DIAGNOSTIC_MARKER'), exportPath)
      check('T5 诊断导出含本机日志块', exportedText.includes('===== 本机日志 ====='), exportPath)
      check('T5 诊断导出含桌面日志原文', exportedText.includes('T5_LOCAL_LOG_MARKER'), exportPath)
      await sleep(500)
      await art.screenshot(browser, '24-t5-diagnostics')

      // 写盘失败：保存目录只读 → toast「导出失败」，目录里没有新文件。
      const beforeFailure = new Set(await readdir(harnessSaveDir))
      await chmod(harnessSaveDir, 0o500)
      await exportButton.click()
      await sleep(2500)
      check(
        'T5 写盘失败 toast 可见',
        await browser.execute(() => document.body.innerText.includes('导出失败')),
        'toast 未出现',
      )
      const afterFailure = await readdir(harnessSaveDir)
      check(
        'T5 写盘失败不产生新文件',
        afterFailure.every((file) => beforeFailure.has(file)),
        JSON.stringify(afterFailure),
      )
      await chmod(harnessSaveDir, 0o755)

      const t5Errors = await browser.execute(() => {
        const api = window.__APP_DIAGNOSTICS__
        return api ? api.getErrors().map((entry) => entry.message) : []
      })
      // 只读目录那次保存失败是本用例故意注入的；它必须被业务捕获并只弹 toast，
      // 这里只排除这条预期错误，其余任何记录都算未处理错误。
      const unexpectedT5Errors = t5Errors.filter((message) => !message.includes('保存失败：Permission denied'))
      check('T5 无未处理错误', unexpectedT5Errors.length === 0, JSON.stringify(t5Errors).slice(0, 300))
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
        const reconfig = await browser.$("//button[normalize-space()='重新配置']")
        if (await reconfig.isExisting()) {
          await reconfig.click()
          await sleep(400)
        }
        await setReactInput('input[placeholder="粘贴配置码（beecodeai_ 开头）"]', configCode)
        const saveButton = await browser.$("//button[contains(., '保存并重启')]")
        await saveButton.click()
        await waitText('配置已保存，接入器已重启。', 150000)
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
      // 读取中态只渲染运行状态卡，等运行状态出现再断言（四态渲染后的首屏时序）。
      await waitText('运行状态', 15000)
      check('/desktop 刷新恢复原路由', await browser.execute(() => document.body.innerText.includes('本机') && document.body.innerText.includes('运行状态')))
      await art.screenshot(browser, '05-reload')

      const reconfigAfterReload = await browser.$("//button[normalize-space()='重新配置']")
      if (await reconfigAfterReload.isExisting()) {
        await reconfigAfterReload.click()
        await sleep(400)
      }
      const configInput = await browser.$('input[placeholder="粘贴配置码（beecodeai_ 开头）"]')
      if (await configInput.isExisting()) {
        await setReactInput('input[placeholder="粘贴配置码（beecodeai_ 开头）"]', 'beecodeai_invalid_config')
        const save = await browser.$("//button[contains(., '保存并重启')]")
        await save.click()
        await waitText('保存配置失败', 150000)
        await sleep(500)
        await art.screenshot(browser, '06-error')
        // 失败弹窗是模态的：关掉再继续，否则后面的按钮全被 actionsDisabled 挡住。
        const closeError = await browser.$("//button[normalize-space()='关闭']")
        if (await closeError.isExisting()) await closeError.click()
        await sleep(600)
      }

      // ==== T5 生命周期：关闭窗口 = 最小化到托盘（xdotool 真实关窗）====
      // 隐藏主窗口会让 WebKitWebDriver 会话失效，只能整体最后跑；
      // 此时跳过「停止服务并退出」（T4 已单独验证，两者无法在同一会话内共存）。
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
        await sleep(2500)
        const restoredIds = await searchVisibleMain()
        const restoredId = restoredIds.split('\n').filter(Boolean)[0]
        check(
          'T5 恢复后窗口有 id',
          typeof restoredId === 'string' && restoredId.length > 0,
          restoredIds,
        )
        await sh('import', ['-window', restoredId, join(art.dir, '26-t5-tray-restored.png')])
        check('T5 恢复后 webview 有渲染内容', await hasContent(join(art.dir, '26-t5-tray-restored.png')))
      }

      // 停止服务并退出：停止 daemon（放最后，quit 后 app 关闭、WebDriver 会话会失效）
      if (process.env.BEECODEAI_GUI_LIFECYCLE !== '1') {
        let quitOk = false
      let quitDetail = ''
      try {
        const quitButton = await browser.$("//button[normalize-space()='停止服务并退出']")
        if (await quitButton.isEnabled()) {
          await quitButton.click()
          await waitClickable("//button[contains(., '确定退出')]", 10000)
          const confirm = await browser.$("//button[contains(., '确定退出')]")
          await confirm.click()
          try {
            await waitText('正在退出…', 10000)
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
        checks.push({ name: '停止服务并退出成功（已退出）', ok: quitOk, detail: quitDetail })
      }
    }
  }

  try { await browser.deleteSession() } catch {}
  browser = undefined
  const failed = checks.filter((item) => !item.ok)
  await art.report({ ok: failed.length === 0, checks, ...runMeta })
  if (failed.length > 0) throw new Error('failed checks: ' + failed.map((item) => item.name).join(', '))
  console.log('GUI harness passed:', JSON.stringify(checks, null, 2))
  console.log('artifacts:', art.dir)
} catch (error) {
  if (error === MIN_ONLY_COMPLETE) {
    const failed = checks.filter((item) => !item.ok)
    await art.report({ ok: failed.length === 0, checks, ...runMeta })
    if (failed.length > 0) {
      console.error('GUI harness (min-only) failed:', JSON.stringify(checks, null, 2))
      process.exitCode = 1
    } else {
      console.log('GUI harness (min-only) passed:', JSON.stringify(checks, null, 2))
    }
  } else {
    try { await art.report({ ok: false, checks, error: String(error), ...runMeta }) } catch {}
    console.error('GUI harness failed:', error)
    process.exitCode = 1
  }
} finally {
  try { if (browser) await browser.deleteSession() } catch {}
  if (driver) {
    try { process.kill(-driver.pid, 'SIGTERM') } catch { try { driver.kill('SIGTERM') } catch {} }
  }
}
