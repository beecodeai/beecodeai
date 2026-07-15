import { _android as android } from 'playwright'
import { loadConfig } from './config.js'
const config = loadConfig()

async function checkConsoleErrors() {
  console.log('Connecting to Android device...')

  try {
    // 获取所有连接的设备
    const devices = await android.devices()
    console.log(`Found ${devices.length} devices`)

    // 找到我们的APP
    let targetPage = null
    for (const device of devices) {
      console.log(`Device: ${device.serial()}`)

      // 获取所有WebView
      const webviews = await device.webViews()
      console.log(`Found ${webviews.length} webviews`)

      for (const webview of webviews) {
        const pkg = webview.pkg()
        console.log(`WebView package: ${pkg}`)

        // 找到我们的APP WebView
        if (pkg === config.appPkgDev) {
          targetPage = await webview.page()
          console.log(`Found our APP WebView: ${targetPage.url()}`)
          break
        }
      }
      if (targetPage) break
    }

    if (!targetPage) {
      console.error('Could not find our APP WebView')
      return
    }

    // 监听控制台消息
    const consoleMessages = []
    targetPage.on('console', (msg) => {
      consoleMessages.push({
        type: msg.type(),
        text: msg.text(),
      })
    })

    // 监听页面错误
    const pageErrors = []
    targetPage.on('pageerror', (error) => {
      pageErrors.push(error.message)
    })

    // 等待一段时间收集错误
    console.log('Waiting for console messages...')
    await targetPage.waitForTimeout(3000)

    // 截图
    await targetPage.screenshot({
      path: '/home/ubuntu/.ezpanel/bee/dev2/beecodeai-web/tmp/console_check.png',
    })
    console.log('Screenshot saved to tmp/console_check.png')

    // 输出控制台消息
    console.log(`\\n=== Console Messages (${consoleMessages.length}) ===`)
    for (const msg of consoleMessages) {
      console.log(`[${msg.type}] ${msg.text}`)
    }

    // 输出页面错误
    console.log(`\\n=== Page Errors (${pageErrors.length}) ===`)
    for (const error of pageErrors) {
      console.log(error)
    }

    // 尝试获取APP诊断信息
    console.log('\\n=== APP Diagnostics ===')
    try {
      const diagnostics = await targetPage.evaluate(() => {
        return {
          errors: window.__APP_DIAGNOSTICS__?.errors || [],
          eventLog: window.__APP_DIAGNOSTICS__?.getEventLog() || [],
        }
      })
      console.log(`Errors: ${diagnostics.errors.length}`)
      for (const error of diagnostics.errors.slice(0, 5)) {
        console.log(`  - ${error.message}`)
      }
      console.log(`Event log entries: ${diagnostics.eventLog.length}`)
    } catch (e) {
      console.log(`Could not access diagnostics: ${e.message}`)
    }

    // 尝试导航到其他页面
    console.log('\\n=== Trying to navigate ===')
    try {
      // 尝试点击底部导航
      const messagesNav = await targetPage.$('a[href="/messages"], button:has-text("消息")')
      if (messagesNav) {
        console.log('Found messages nav, clicking...')
        await messagesNav.click()
        await targetPage.waitForTimeout(2000)
        await targetPage.screenshot({
          path: '/home/ubuntu/.ezpanel/bee/dev2/beecodeai-web/tmp/after_nav_messages.png',
        })
        console.log('Screenshot saved to tmp/after_nav_messages.png')
      }
    } catch (e) {
      console.log(`Navigation error: ${e.message}`)
    }
  } catch (error) {
    console.error('Error:', error.message)
    console.error('Stack:', error.stack)
  }
}

checkConsoleErrors()
