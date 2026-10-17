import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
export const WEBDRIVERIO_VERSION = '9.19.1'

/** 在 toolRoot 按需安装 webdriverio（不写入仓库依赖）。 */
export async function ensureWebdriverio(toolRoot) {
  const { mkdir } = await import('node:fs/promises')
  await mkdir(toolRoot, { recursive: true })
  await execFileAsync('npm', ['install', '--no-audit', '--no-fund', '--no-save', '--package-lock=false',
    'webdriverio@' + WEBDRIVERIO_VERSION], { cwd: toolRoot })
  const requireFromTools = createRequire(toolRoot + '/package.json')
  const entry = requireFromTools.resolve('webdriverio')
  return import(pathToFileURL(entry).href)
}

/** tauri-driver 的 WebDriver 能力：由它负责启动 app（B10）。 */
export function tauriCapabilities(appPath) {
  // browserName 必须是 wry：Windows 的 msedgedriver 据此把 app 交给 tauri-driver 启动，
  // 缺了它 tauri-driver 不会下发 application（表现为 POST /session 超时、app 从不启动）。
  return {
    browserName: 'wry',
    // tauri-driver 只支持经典 WebDriver；禁用 WebdriverIO 9 默认的 BiDi(webSocketUrl)。
    'wdio:enforceWebDriverClassic': true,
    'tauri:options': { application: appPath },
  }
}
