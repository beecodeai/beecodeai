import { stat } from 'node:fs/promises'
import { parseArgs } from 'node:util'

export const APPIUM_VERSION = '3.7.0'
export const XCUITEST_VERSION = '12.10.0'
export const WEBDRIVERIO_VERSION = '9.31.5'

export function parseRunnerArgs(args) {
  const { values } = parseArgs({
    args,
    strict: true,
    options: {
      udid: { type: 'string' },
      'bundle-id': { type: 'string' },
      'server-url': { type: 'string' },
      'account-file': { type: 'string' },
      'password-file': { type: 'string' },
      'output-dir': { type: 'string' },
      'appium-port': { type: 'string' },
      'delete-inputs': { type: 'boolean', default: false },
    },
  })
  const required = [
    'udid',
    'bundle-id',
    'server-url',
    'account-file',
    'password-file',
    'output-dir',
    'appium-port',
  ]
  for (const name of required) {
    if (!values[name]) throw new Error(`Missing required option --${name}`)
  }
  if (!/^[0-9A-F-]{8,}$/i.test(values.udid)) throw new Error('Invalid --udid')
  if (!/^[A-Za-z0-9.-]+$/.test(values['bundle-id'])) throw new Error('Invalid --bundle-id')
  const serverUrl = new URL(values['server-url'])
  if (!['http:', 'https:'].includes(serverUrl.protocol)) throw new Error('Invalid --server-url')
  const appiumPort = Number(values['appium-port'])
  if (!Number.isSafeInteger(appiumPort) || appiumPort < 1024 || appiumPort > 65535) {
    throw new Error('Invalid --appium-port')
  }
  return {
    udid: values.udid,
    bundleId: values['bundle-id'],
    serverUrl: serverUrl.href.replace(/\/$/, ''),
    accountFile: values['account-file'],
    passwordFile: values['password-file'],
    outputDir: values['output-dir'],
    appiumPort,
    deleteInputs: values['delete-inputs'],
  }
}

export async function assertSecretFile(file) {
  const info = await stat(file)
  if (!info.isFile()) throw new Error(`Secret input is not a file: ${file}`)
  if ((info.mode & 0o777) !== 0o600) throw new Error(`Secret input must have mode 0600: ${file}`)
}

export function buildCapabilities({ udid, bundleId, derivedDataPath }) {
  return {
    platformName: 'iOS',
    'appium:automationName': 'XCUITest',
    'appium:udid': udid,
    'appium:bundleId': bundleId,
    'appium:noReset': true,
    'appium:forceAppLaunch': false,
    'appium:shouldTerminateApp': false,
    'appium:derivedDataPath': derivedDataPath,
  }
}
