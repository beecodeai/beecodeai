import { execFile } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import http from 'node:http'
import https from 'node:https'
import { promisify } from 'node:util'
import { _android as android } from 'playwright'
import { loadConfig } from './config.js'

const config = loadConfig()
const SCREENSHOT_DIR = './tmp/qa-acceptance'
const execFileAsync = promisify(execFile)

async function navigateInApp(page, path) {
  await page.evaluate((nextPath) => {
    window.history.pushState({}, '', nextPath)
    window.dispatchEvent(new PopStateEvent('popstate'))
  }, path)
}

async function getAndroidTapGeometry(locator) {
  const geometry = await locator.evaluate((element) => {
    const rect = element.getBoundingClientRect()
    const sheet = element.closest('[role="dialog"]')?.firstElementChild
    if (!(sheet instanceof HTMLElement)) throw new Error('Android tap target has no picker sheet')
    const optionStyle = getComputedStyle(element)
    const sheetStyle = getComputedStyle(sheet)
    return {
      rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
      viewport: { width: innerWidth, height: innerHeight },
      transitions: {
        optionDuration: optionStyle.transitionDuration,
        sheetDuration: sheetStyle.transitionDuration,
        optionAnimation: optionStyle.animationDuration,
        sheetAnimation: sheetStyle.animationDuration,
      },
    }
  })
  const { transitions } = geometry
  const disabledDurations = new Set(['0s', '0ms'])
  if (Object.values(transitions).some((duration) => !disabledDurations.has(duration))) {
    throw new Error(`Android QA motion suppression failed: ${JSON.stringify(transitions)}`)
  }
  const { rect, viewport } = geometry
  const locatorCenter = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
  for (const [label, value] of Object.entries({
    viewportWidth: viewport.width,
    viewportHeight: viewport.height,
    locatorWidth: rect.width,
    locatorHeight: rect.height,
  })) {
    if (!Number.isFinite(value) || value <= 0)
      throw new Error(`Invalid Android tap ${label}: ${value}`)
  }
  if (
    locatorCenter.x < 0 ||
    locatorCenter.x > viewport.width ||
    locatorCenter.y < 0 ||
    locatorCenter.y > viewport.height
  ) {
    throw new Error(`Android tap locator center is outside viewport: ${JSON.stringify(geometry)}`)
  }

  const { stdout } = await execFileAsync('adb', ['-s', config.deviceSerial, 'shell', 'wm', 'size'])
  const match = stdout.match(/(?:Override|Physical) size: (\d+)x(\d+)/)
  if (!match) throw new Error(`Unable to parse Android display size: ${stdout.trim()}`)
  const display = { width: Number(match[1]), height: Number(match[2]) }
  if (display.width <= 0 || display.height <= 0) {
    throw new Error(`Invalid Android display size: ${JSON.stringify(display)}`)
  }

  const scale = Math.min(display.width / viewport.width, display.height / viewport.height)
  const content = {
    width: viewport.width * scale,
    height: viewport.height * scale,
    left: (display.width - viewport.width * scale) / 2,
    top: display.height - viewport.height * scale,
  }
  const devicePoint = {
    x: Math.round(content.left + locatorCenter.x * scale),
    y: Math.round(content.top + locatorCenter.y * scale),
  }
  const inContent =
    devicePoint.x >= content.left &&
    devicePoint.x <= content.left + content.width &&
    devicePoint.y >= content.top &&
    devicePoint.y <= content.top + content.height
  const inDisplay =
    devicePoint.x >= 0 &&
    devicePoint.x < display.width &&
    devicePoint.y >= 0 &&
    devicePoint.y < display.height
  console.log(
    `  Android tap geometry: ${JSON.stringify({ viewport, display, rect, locatorCenter, scale, content, devicePoint })}`,
  )
  if (!inContent || !inDisplay) {
    throw new Error('Android tap device point is outside mapped content/display bounds')
  }

  return { viewport, display, rect, locatorCenter, scale, content, devicePoint }
}

async function tapAndroidLocator(locator, geometry) {
  const current = await locator.evaluate((element) => {
    const rect = element.getBoundingClientRect()
    return {
      rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
      visible: getComputedStyle(element).visibility === 'visible',
      disabled: element.disabled,
    }
  })
  const currentCenter = {
    x: current.rect.left + current.rect.width / 2,
    y: current.rect.top + current.rect.height / 2,
  }
  const delta = {
    x: Math.abs(currentCenter.x - geometry.locatorCenter.x),
    y: Math.abs(currentCenter.y - geometry.locatorCenter.y),
  }
  console.log(`  Android pre-tap target: ${JSON.stringify({ current, currentCenter, delta })}`)
  if (!current.visible || current.disabled || delta.x > 1 || delta.y > 1) {
    throw new Error('Android tap target changed after evidence reset')
  }
  const { devicePoint } = geometry
  await execFileAsync('adb', [
    '-s',
    config.deviceSerial,
    'shell',
    'input',
    'tap',
    String(devicePoint.x),
    String(devicePoint.y),
  ])
}

async function requestServer(path, method = 'GET') {
  const url = new URL(path, config.serverUrl)
  const request = url.protocol === 'https:' ? https.request : http.request
  return await new Promise((resolve, reject) => {
    const req = request(url, { method }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => {
        body += chunk
      })
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          reject(new Error(`${method} ${url.pathname} failed with ${res.statusCode}: ${body}`))
          return
        }
        try {
          resolve(body ? JSON.parse(body) : null)
        } catch (error) {
          reject(error)
        }
      })
    })
    req.on('error', reject)
    req.end()
  })
}

async function waitForUsageEvidence() {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    const requests = await requestServer('/__test/requests')
    const usageRequests = requests.filter(
      (request) => request.method === 'POST' && request.path === '/api/usage/generate',
    )
    if (usageRequests.length > 0) {
      if (usageRequests.length !== 1) {
        throw new Error(`Expected one Usage request, received ${usageRequests.length}`)
      }
      const [{ body }] = usageRequests
      if (body?.computer_id !== 'computer-qa' || body?.days !== 7) {
        throw new Error(`Unexpected Usage request body: ${JSON.stringify(body)}`)
      }
      return
    }
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  throw new Error('Timed out waiting for Server Usage request evidence')
}

async function captureDeviceScreenshot(name) {
  const { stdout } = await execFileAsync(
    'adb',
    ['-s', config.deviceSerial, 'exec-out', 'screencap', '-p'],
    { encoding: 'buffer', maxBuffer: 20 * 1024 * 1024 },
  )
  await writeFile(`${SCREENSHOT_DIR}/${name}`, stdout)
}

async function runQATest() {
  await mkdir(SCREENSHOT_DIR, { recursive: true })
  console.log('=== QA Acceptance Test ===')
  console.log(`Device: ${config.deviceSerial}`)
  console.log(`Package: ${config.appPkg}`)
  console.log(`Server: ${config.serverUrl}`)
  console.log()

  const results = { passed: [], failed: [], warnings: [] }
  const consoleErrors = []
  const mixedContentErrors = []
  const businessRequests = []

  try {
    // Step 1: Connect to device
    console.log('[1/8] Connecting to Android device...')
    if (!config.appPkg) throw new Error('QA_APP_PKG is required')
    const devices = await android.devices()
    const device = devices.find((d) => d.serial() === config.deviceSerial)
    if (!device) {
      throw new Error(
        `Device ${config.deviceSerial} not found. Available: ${devices.map((d) => d.serial()).join(', ')}`,
      )
    }
    console.log(`  Connected to ${device.serial()}`)
    results.passed.push('Device connection')

    // Step 2: Get WebView
    console.log('[2/8] Getting WebView...')
    const webviews = await device.webViews()
    console.log(`  Found ${webviews.length} webviews`)
    for (const wv of webviews) console.log(`  WebView: ${wv.pkg()}`)
    const targetWebviews = webviews.filter((wv) => wv.pkg() === config.appPkg)
    if (targetWebviews.length !== 1) {
      throw new Error(
        `Expected one WebView for production package ${config.appPkg}, found ${targetWebviews.length}`,
      )
    }
    const targetPage = await targetWebviews[0].page()
    console.log(`  Found WebView: ${targetPage.url()}`)
    await targetPage.addStyleTag({
      content: '*,*::before,*::after { transition: none !important; animation: none !important; }',
    })
    results.passed.push('WebView connection')

    // Set up console monitoring
    targetPage.on('console', (msg) => {
      const text = msg.text()
      if (msg.type() === 'error') {
        consoleErrors.push(text)
      }
      if (text.includes('Mixed Content') || text.includes('mixed content')) {
        mixedContentErrors.push(text)
      }
    })
    targetPage.on('pageerror', (error) => {
      consoleErrors.push(`PAGE_ERROR: ${error.message}`)
    })
    targetPage.on('request', (request) => {
      if (/^https?:/.test(request.url())) businessRequests.push(request.url())
    })

    // Step 3: Screenshot initial state (setup page)
    console.log('[3/8] Capturing setup page...')
    await targetPage.waitForTimeout(2000)
    await captureDeviceScreenshot('01-setup-page.png')
    console.log('  Screenshot: 01-setup-page.png')

    // Step 4: Configure Server connection
    console.log('[4/8] Configuring Server connection...')
    const serverInput = await targetPage.$('#server-url')
    if (!serverInput) throw new Error('Server URL input not found')
    if (!config.serverUrl) throw new Error('QA_SERVER_URL is required')
    await serverInput.fill(config.serverUrl)
    console.log(`  Server URL changed to ${config.serverUrl}`)

    await captureDeviceScreenshot('02-server-config.png')
    console.log('  Screenshot: 02-server-config.png')

    // Step 5: Click connect
    console.log('[5/8] Connecting to Server...')
    const connectButton = await targetPage.$('button:has-text("连接")')
    if (connectButton) {
      await connectButton.click()
      console.log('  Connect button clicked')
    } else {
      const buttons = await targetPage.$$('button')
      for (const btn of buttons) {
        const text = await btn.textContent()
        if (text?.includes('连接') || text?.includes('Connect')) {
          await btn.click()
          console.log('  Connect button clicked')
          break
        }
      }
    }

    // Wait for connection
    console.log('  Waiting for connection...')
    await targetPage.waitForTimeout(5000)
    await captureDeviceScreenshot('03-after-connect.png')
    console.log('  Screenshot: 03-after-connect.png')

    // Check if connected
    const currentUrl = targetPage.url()
    console.log(`  Current URL: ${currentUrl}`)
    if (
      currentUrl.includes('/home') ||
      currentUrl.includes('/messages') ||
      !currentUrl.includes('setup')
    ) {
      results.passed.push('Server connection')
      console.log('  PASS: Connected to Server')
    } else {
      results.warnings.push('May not have connected to Server (still on setup page)')
      console.log('  WARN: Still on setup page')
    }

    // Step 6: Verify central product routes through real UI entry points.
    console.log('[6/8] Verifying central product routes...')
    await navigateInApp(targetPage, '/home?tab=profile')
    await targetPage.getByText('清单', { exact: true }).click()
    await targetPage.waitForURL(/\/collections(?:\?|$)/)
    await targetPage.getByRole('button', { name: '创建清单' }).click()
    await targetPage.waitForURL(/\/collections\/create/)
    await targetPage.getByText('创建清单', { exact: true }).waitFor({ state: 'visible' })
    await targetPage.goBack()
    if (!config.collectionId)
      throw new Error('QA_COLLECTION_ID is required for Collection detail QA')
    await targetPage.getByText('BPR 5 验收清单', { exact: true }).click()
    await targetPage.waitForURL(new RegExp(`/collections/${config.collectionId}`))
    await targetPage.getByText('BPR 5 验收清单', { exact: true }).waitFor({ state: 'visible' })
    results.passed.push('Profile -> Collection list/create/detail')

    await navigateInApp(targetPage, '/home?tab=profile')
    await targetPage.getByText('用量分析', { exact: true }).click()
    await targetPage.waitForURL(/\/usage/)
    await targetPage.getByRole('button', { name: '选择电脑' }).click()
    const computerOption = targetPage
      .getByRole('dialog', { name: '选择电脑' })
      .getByRole('button', { name: /BPR 5 验收电脑/ })
    await computerOption.waitFor({ state: 'visible' })
    if (await computerOption.isDisabled()) throw new Error('Seeded Computer option is disabled')
    const tapGeometry = await getAndroidTapGeometry(computerOption)
    await requestServer('/__test/reset-requests', 'POST')
    await tapAndroidLocator(computerOption, tapGeometry)
    await waitForUsageEvidence()
    await targetPage.getByRole('button', { name: 'BPR 5 验收电脑' }).waitFor({ state: 'visible' })
    await targetPage.getByText('BPR 5 APK 验收', { exact: true }).waitFor({ state: 'visible' })
    results.passed.push('Profile -> Usage with target Computer identity')

    if (!config.agentId) throw new Error('QA_AGENT_ID is required for Agent Memory QA')
    await navigateInApp(targetPage, `/agents/${encodeURIComponent(config.agentId)}`)
    await targetPage.getByText('记忆', { exact: true }).click()
    await targetPage.waitForURL(new RegExp(`/agents/${config.agentId}/memories`))
    await targetPage
      .getByText('中心 Memory 验收数据', { exact: true })
      .waitFor({ state: 'visible' })
    results.passed.push('Agent detail -> Memory')

    // Step 7: Verify an existing Task Attachment and BLE installation boundary.
    console.log('[7/8] Verifying Attachment and BLE installation paths...')
    if (!config.taskId) throw new Error('QA_TASK_ID is required for existing Task Attachment QA')
    await navigateInApp(targetPage, `/home/tasks/${encodeURIComponent(config.taskId)}`)
    const attachment = targetPage
      .locator('a[href*="/api/attachment/download"], button img[src*="/api/attachment/download"]')
      .first()
    await attachment.waitFor({ state: 'visible' })
    await attachment.click()
    await targetPage
      .getByLabel(/附件预览|关闭预览/)
      .first()
      .waitFor({ state: 'visible' })
    results.passed.push('Existing Task canonical Attachment preview')

    await navigateInApp(targetPage, '/home?tab=profile')
    await targetPage.getByText('安装电脑', { exact: true }).click()
    await targetPage.waitForURL(/\/devices\/discover/)
    const installText = await targetPage.locator('body').innerText()
    for (const legacy of ['系统信息', '安全设置', '设备状态']) {
      if (installText.includes(legacy))
        throw new Error(`Legacy device management entry visible: ${legacy}`)
    }
    results.passed.push('BLE exposes installation assistance only')

    // Step 8: Enforce Server-only network and diagnostics.
    console.log('[8/8] Checking Server-only network and diagnostics...')
    await targetPage.waitForTimeout(1000)
    const serverOrigin = new URL(config.serverUrl).origin
    const foreignBusinessRequests = businessRequests.filter((url) => {
      const parsed = new URL(url)
      return parsed.origin !== serverOrigin && !['capacitor:', 'ionic:'].includes(parsed.protocol)
    })
    if (foreignBusinessRequests.length > 0) {
      throw new Error(
        `Business requests escaped Server origin: ${foreignBusinessRequests.join(', ')}`,
      )
    }
    results.passed.push('All observed business HTTP requests use Server origin')

    const diagnostics = await targetPage.evaluate(() => ({
      errors: window.__APP_DIAGNOSTICS__?.errors || [],
      eventLog: window.__APP_DIAGNOSTICS__?.getEventLog()?.length || 0,
    }))
    console.log(`  Diagnostic errors: ${diagnostics.errors.length}`)
    console.log(`  Event log entries: ${diagnostics.eventLog}`)
    if (mixedContentErrors.length > 0)
      throw new Error(`Mixed Content errors: ${mixedContentErrors.join('; ')}`)
    const reactErrors = consoleErrors.filter(
      (error) =>
        error.includes('Cannot convert') ||
        error.includes('undefined or null') ||
        error.includes('React'),
    )
    if (reactErrors.length > 0) throw new Error(`React errors: ${reactErrors.join('; ')}`)
    results.passed.push('No Mixed Content or React errors')

    await captureDeviceScreenshot('05-final-state.png')
    if (consoleErrors.length > 0) {
      console.log(`\n=== All Console Errors (${consoleErrors.length}) ===`)
      for (const e of consoleErrors) console.log(`  ${e}`)
    }
  } catch (error) {
    results.failed.push(`Test execution error: ${error.message}`)
    console.error(`\nFATAL: ${error.message}`)
    console.error(error.stack)
    process.exitCode = 1
  }

  // Print summary
  console.log('\n========================================')
  console.log('        QA TEST RESULTS SUMMARY')
  console.log('========================================')
  console.log(`\nPASSED (${results.passed.length}):`)
  for (const r of results.passed) console.log(`  + ${r}`)
  if (results.warnings.length > 0) {
    console.log(`\nWARNINGS (${results.warnings.length}):`)
    for (const r of results.warnings) console.log(`  ~ ${r}`)
  }
  if (results.failed.length > 0) {
    console.log(`\nFAILED (${results.failed.length}):`)
    for (const r of results.failed) console.log(`  - ${r}`)
  }
  console.log('\n========================================')
  console.log(
    `Total: ${results.passed.length} passed, ${results.warnings.length} warnings, ${results.failed.length} failed`,
  )
  console.log(`Screenshots saved to: ${SCREENSHOT_DIR}/`)
  console.log('========================================')
}

runQATest()
  .then(() => {
    // A failed QA step must fail the command used by acceptance automation.
  })
  .catch((error) => {
    console.error(error)
    process.exitCode = 1
  })
