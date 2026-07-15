import { _android as android } from 'playwright'
import { loadConfig } from './config.js'

const config = loadConfig()

async function connectToDaemon() {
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

    // 截图查看当前状态
    await targetPage.screenshot({
      path: './tmp/before_connect.png',
    })
    console.log('Screenshot saved to tmp/before_connect.png')

    // 修改连接信息
    console.log('Looking for inputs...')
    const inputs = await targetPage.$$('input')
    console.log(`Found ${inputs.length} inputs`)
    if (inputs.length >= 2) {
      await inputs[0].click()
      await inputs[0].fill(config.lanIp)
      console.log(`Hostname changed to ${config.lanIp}`)

      await inputs[1].click()
      await inputs[1].fill(config.daemonPort)
      console.log(`Port changed to ${config.daemonPort}`)
    }

    // 截图查看修改后的状态
    await targetPage.screenshot({
      path: './tmp/after_port_change.png',
    })
    console.log('Screenshot saved to tmp/after_port_change.png')

    // 点击连接按钮
    console.log('Clicking connect button...')
    const connectButton = await targetPage.$('button:has-text("连接")')
    if (connectButton) {
      await connectButton.click()
      console.log('Connect button clicked')
    } else {
      console.log('Connect button not found, trying alternative...')
      const buttons = await targetPage.$$('button')
      for (const button of buttons) {
        const text = await button.textContent()
        if (text?.includes('连接')) {
          await button.click()
          console.log('Connect button clicked')
          break
        }
      }
    }

    // 等待连接
    console.log('Waiting for connection...')
    await targetPage.waitForTimeout(5000)

    // 截图查看连接后的状态
    await targetPage.screenshot({
      path: './tmp/after_connect.png',
    })
    console.log('Screenshot saved to tmp/after_connect.png')

    // 查看当前页面
    console.log(`Current URL: ${targetPage.url()}`)
    const title = await targetPage.title()
    console.log(`Page title: ${title}`)
    const content = await targetPage.content()
    console.log(`Page content length: ${content.length}`)

    const inputEls = await targetPage.$$('input')
    console.log(`Found ${inputEls.length} input elements`)
    const buttonEls = await targetPage.$$('button')
    console.log(`Found ${buttonEls.length} button elements`)
  } catch (error) {
    console.error('Error:', error.message)
    console.error('Stack:', error.stack)
  }
}

connectToDaemon()
