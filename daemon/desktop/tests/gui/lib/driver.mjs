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
  return { 'tauri:options': { application: appPath } }
}
