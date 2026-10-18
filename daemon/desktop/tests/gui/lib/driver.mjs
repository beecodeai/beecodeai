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

/**
 * tauri-driver 的 WebDriver 能力：由它负责启动 app（B10）。
 * Windows 的 msedgedriver 必须显式带 browserName:'wry'（否则 tauri-driver 不下发
 * application，表现为 POST /session 超时、app 从不启动）；Linux WebKitWebDriver 则不能带。
 * 远端驱动（harness 在 Linux、driver 在 Windows）用 BEECODEAI_GUI_TARGET 指定目标平台。
 */
export function tauriCapabilities(appPath, target, args) {
  const resolvedTarget = target || (process.platform === 'win32' ? 'windows' : 'linux')
  const options = { application: appPath }
  if (args && args.length) options.args = args
  if (resolvedTarget === 'windows') {
    return {
      browserName: 'wry',
      // tauri-driver 只支持经典 WebDriver；禁用 WebdriverIO 9 默认的 BiDi(webSocketUrl)。
      'wdio:enforceWebDriverClassic': true,
      'tauri:options': options,
    }
  }
  return { 'tauri:options': options }
}
