import assert from 'node:assert/strict'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { assertSecretFile, buildCapabilities, parseRunnerArgs } from './config.mjs'

test('capabilities attach by bundle id without app install path', () => {
  const capabilities = buildCapabilities({
    udid: 'A-B-C-D',
    bundleId: 'com.example.app',
    derivedDataPath: '/safe/wda',
  })
  assert.equal(capabilities['appium:bundleId'], 'com.example.app')
  assert.equal(capabilities['appium:forceAppLaunch'], false)
  assert.equal(capabilities['appium:shouldTerminateApp'], false)
  assert.deepEqual(Object.keys(capabilities).sort(), [
    'appium:automationName',
    'appium:bundleId',
    'appium:derivedDataPath',
    'appium:forceAppLaunch',
    'appium:noReset',
    'appium:shouldTerminateApp',
    'appium:udid',
    'platformName',
  ])
})

test('runner requires explicit validated parameters', () => {
  const valid = [
    '--udid',
    'AAAA-BBBB',
    '--bundle-id',
    'com.example.app',
    '--server-url',
    'http://127.0.0.1:18080',
    '--account-file',
    '/secure/account',
    '--password-file',
    '/secure/password',
    '--output-dir',
    '/output',
    '--appium-port',
    '14723',
  ]
  const parsed = parseRunnerArgs(valid)
  assert.equal(parsed.appiumPort, 14723)
  assert.equal(parsed.bundleId, 'com.example.app')
  assert.throws(() => parseRunnerArgs([]), /Missing required option/)
  assert.throws(() => parseRunnerArgs(valid.with(1, 'bad value')), /Invalid --udid/)
})

test('secret files must be regular 0600 files', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'appium-ios-config-'))
  test.after(() => rm(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'secret')
  await writeFile(file, 'canary', { mode: 0o600 })
  await assert.doesNotReject(assertSecretFile(file))
  await chmod(file, 0o644)
  await assert.rejects(assertSecretFile(file), /0600/)
})
