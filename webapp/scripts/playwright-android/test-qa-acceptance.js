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

async function validatePickerOption(locator) {
  const geometry = await locator.evaluate((element) => {
    const rect = element.getBoundingClientRect()
    const sheet = element.closest('[role="dialog"]')?.firstElementChild
    if (!(sheet instanceof HTMLElement)) throw new Error('Computer option has no picker sheet')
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
  const disabledDurations = new Set(['0s', '0ms'])
  if (Object.values(geometry.transitions).some((duration) => !disabledDurations.has(duration))) {
    throw new Error(`Android QA motion suppression failed: ${JSON.stringify(geometry.transitions)}`)
  }
  const { rect, viewport } = geometry
  const center = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
  for (const [label, value] of Object.entries({
    viewportWidth: viewport.width,
    viewportHeight: viewport.height,
    optionWidth: rect.width,
    optionHeight: rect.height,
  })) {
    if (!Number.isFinite(value) || value <= 0) throw new Error(`Invalid picker ${label}: ${value}`)
  }
  if (center.x < 0 || center.x > viewport.width || center.y < 0 || center.y > viewport.height) {
    throw new Error(`Computer option center is outside viewport: ${JSON.stringify(geometry)}`)
  }
  console.log(
    `  Picker option: ${JSON.stringify({ ...geometry, center, input: 'playwright-locator-click' })}`,
  )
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
  const observedHttpRequests = []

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
    const appOrigin = new URL(targetPage.url()).origin
    targetPage.on('request', (request) => {
      if (/^https?:/.test(request.url())) {
        observedHttpRequests.push({ url: request.url(), resourceType: request.resourceType() })
      }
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

    // Step 6: Verify central product routes through visible product entry points.
    console.log('[6/8] Verifying central product routes...')
    await targetPage.getByRole('button', { name: '进入首页' }).click()
    await targetPage.waitForURL(/\/home(?:\?|$)/)
    await targetPage.getByRole('button', { name: '我的' }).click()
    await targetPage.waitForURL(/\/home\?tab=profile/)

    await targetPage.getByRole('button', { name: /^清单(?:\s+\d+)?$/ }).click()
    await targetPage.waitForURL(/\/collections(?:\?|$)/)
    await targetPage.getByRole('button', { name: '创建清单' }).click()
    await targetPage.waitForURL(/\/collections\/create/)
    await targetPage.getByText('创建清单', { exact: true }).waitFor({ state: 'visible' })
    await targetPage.getByRole('button', { name: '返回' }).click()
    await targetPage.waitForURL(/\/collections(?:\?|$)/)
    if (!config.collectionId)
      throw new Error('QA_COLLECTION_ID is required for Collection detail QA')
    await targetPage.getByText('BPR 5 验收清单', { exact: true }).click()
    await targetPage.waitForURL(new RegExp(`/collections/${config.collectionId}`))
    await targetPage.getByText('BPR 5 验收清单', { exact: true }).waitFor({ state: 'visible' })
    await targetPage.getByRole('button', { name: '返回' }).click()
    await targetPage.waitForURL(/\/collections(?:\?|$)/)
    await targetPage.getByRole('button', { name: '返回' }).click()
    await targetPage.waitForURL(/\/home\?tab=profile/)
    results.passed.push('Profile -> Collection list/create/detail')

    await targetPage.getByRole('button', { name: '用量分析' }).click()
    await targetPage.waitForURL(/\/usage/)
    await targetPage.getByRole('button', { name: '选择电脑' }).click()
    const computerOption = targetPage
      .getByRole('dialog', { name: '选择电脑' })
      .getByRole('button', { name: /BPR 5 验收电脑/ })
    await computerOption.waitFor({ state: 'visible' })
    if (await computerOption.isDisabled()) throw new Error('Seeded Computer option is disabled')
    await validatePickerOption(computerOption)
    await requestServer('/__test/reset-requests', 'POST')
    await computerOption.click()
    await waitForUsageEvidence()
    await targetPage.getByRole('button', { name: 'BPR 5 验收电脑' }).waitFor({ state: 'visible' })
    await targetPage.getByText('BPR 5 APK 验收', { exact: true }).waitFor({ state: 'visible' })
    await targetPage.getByRole('button', { name: '返回' }).click()
    await targetPage.waitForURL(/\/home\?tab=profile/)
    results.passed.push('Profile -> Usage with target Computer identity')

    if (!config.agentId) throw new Error('QA_AGENT_ID is required for Agent Memory QA')
    await targetPage.getByRole('button', { name: /^Agent(?:\s+\d+)?$/ }).click()
    await targetPage.waitForURL(/\/agents(?:\?|$)/)
    await targetPage.getByRole('button', { name: `打开 Agent ${config.agentId}` }).click()
    await targetPage.waitForURL(new RegExp(`/agents/${config.agentId}`))
    const memoryRegion = targetPage.getByRole('region', { name: 'Memory' })
    await memoryRegion.waitFor({ state: 'visible' })
    const memoryEntry = memoryRegion.getByRole('button', { name: '管理' })
    if ((await memoryEntry.count()) !== 1) throw new Error('Expected one Agent Memory entry')
    await memoryEntry.waitFor({ state: 'visible' })
    if (await memoryEntry.isDisabled()) throw new Error('Agent Memory entry is disabled')
    await memoryEntry.click()
    await targetPage.waitForURL(new RegExp(`/agents/${config.agentId}/memories`))
    await targetPage
      .getByText('中心 Memory 验收数据', { exact: true })
      .waitFor({ state: 'visible' })
    await targetPage.getByRole('button', { name: '返回' }).click()
    await targetPage.waitForURL(new RegExp(`/agents/${config.agentId}$`))
    await targetPage.getByRole('button', { name: '返回' }).click()
    await targetPage.waitForURL(/\/agents(?:\?|$)/)
    await targetPage.getByRole('button', { name: '返回' }).click()
    await targetPage.waitForURL(/\/home\?tab=profile/)
    results.passed.push('Profile -> Agent detail -> Memory')

    // Step 7: Verify an existing Task Attachment and BLE installation boundary.
    console.log('[7/8] Verifying Attachment and BLE installation paths...')
    if (!config.taskId) throw new Error('QA_TASK_ID is required for existing Task Attachment QA')
    await targetPage.getByRole('button', { name: '任务' }).click()
    await targetPage.waitForURL(/\/home(?:\?|$)/)
    await targetPage.getByRole('button', { name: '打开任务 BPR 5 APK 验收' }).click()
    await targetPage.waitForURL(new RegExp(`/home/tasks/${config.taskId}`))
    await targetPage.getByRole('link', { name: 'acceptance.txt' }).click()
    await targetPage.getByLabel('附件预览').waitFor({ state: 'visible' })
    await targetPage.getByLabel('关闭预览').click()
    await targetPage.getByRole('button', { name: '返回任务列表' }).click()
    await targetPage.waitForURL(/\/home(?:\?|$)/)
    results.passed.push('Task list -> existing Task canonical Attachment preview')

    await targetPage.getByRole('button', { name: '我的' }).click()
    await targetPage.waitForURL(/\/home\?tab=profile/)
    await targetPage.getByRole('button', { name: '安装电脑' }).click()
    await targetPage.waitForURL(/\/devices\/discover/)
    const installText = await targetPage.locator('body').innerText()
    for (const legacy of ['系统信息', '安全设置', '设备状态']) {
      if (installText.includes(legacy))
        throw new Error(`Legacy device management entry visible: ${legacy}`)
    }
    results.passed.push('Profile -> BLE installation assistance only')

    // Step 8: Enforce Server-only network and diagnostics.
    console.log('[8/8] Checking Server-only network and diagnostics...')
    await targetPage.waitForTimeout(1000)
    const serverOrigin = new URL(config.serverUrl).origin
    const appAssetTypes = new Set([
      'document',
      'script',
      'stylesheet',
      'image',
      'font',
      'manifest',
      'media',
    ])
    const escapedRequests = observedHttpRequests.filter(({ url, resourceType }) => {
      const origin = new URL(url).origin
      if (origin === serverOrigin) return false
      if (origin !== appOrigin) return true
      const isAppFavicon =
        resourceType === 'other' && new URL(url).pathname.endsWith('/favicon.svg')
      return !appAssetTypes.has(resourceType) && !isAppFavicon
    })
    if (escapedRequests.length > 0) {
      throw new Error(`Business requests escaped Server origin: ${JSON.stringify(escapedRequests)}`)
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
    // Android attachment transports can retain polling handles after the report.
    // Exit only after all assertions, screenshots, and the summary have completed.
    process.exit(process.exitCode ?? 0)
  })
  .catch((error) => {
    console.error(error)
    process.exitCode = 1
  })
