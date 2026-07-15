import { _android as android } from 'playwright'
import { loadConfig } from './config.js'

const config = loadConfig()

async function connectToLocalDaemon() {
  console.log('Connecting to Android device via LAN...')

  try {
    const devices = await android.devices()
    console.log(`Found ${devices.length} devices`)

    let targetPage = null
    for (const device of devices) {
      console.log(`Device: ${device.serial()}`)
      const webviews = await device.webViews()
      console.log(`Found ${webviews.length} webviews`)
      for (const webview of webviews) {
        const pkg = webview.pkg()
        console.log(`WebView package: ${pkg}`)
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

    await targetPage.screenshot({ path: './tmp/before_connect_lan.png' })
    console.log('Screenshot saved')

    const inputs = await targetPage.$$('input')
    if (inputs.length >= 2) {
      await inputs[0].click()
      await inputs[0].fill(config.lanIp)
      console.log(`Hostname changed to ${config.lanIp}`)
      await inputs[1].click()
      await inputs[1].fill(config.daemonPort)
      console.log(`Port changed to ${config.daemonPort}`)
    }

    await targetPage.screenshot({ path: './tmp/after_lan_config.png' })
    console.log('Screenshot saved')

    const connectButton = await targetPage.$('button:has-text("连接")')
    if (connectButton) {
      await connectButton.click()
      console.log('Connect button clicked')
    }

    await targetPage.waitForTimeout(5000)
    await targetPage.screenshot({ path: './tmp/after_connect_lan.png' })
    console.log(`Current URL: ${targetPage.url()}`)
  } catch (error) {
    console.error('Error:', error.message)
  }
}

connectToLocalDaemon()
