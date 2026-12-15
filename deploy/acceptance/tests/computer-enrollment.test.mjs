import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import {
  enrollComputerForAcceptance,
  parseDaemonInstallConfig,
} from '../environment/computer-identity.mjs'

/**
 * 跨模块契约只按文件路径读取，不 import Server 源码（顶层模块边界）。
 * fixture 归 Server（生产者）：server/tests/unit/daemon-install-config.test.ts 锁定
 * encodeDaemonInstallConfig 的真实产出就是这里的 `encoded`。
 */
const contract = JSON.parse(
  readFileSync(
    new URL('../../../server/tests/fixtures/daemon-install-config.contract.json', import.meta.url),
    'utf8',
  ),
)

const install = contract.input

/**
 * 与 Server `computer/installConfig` 的响应同形：配置码来自 Server 编码器产出的契约 fixture。
 * 手搓平铺结构会让契约漂移在单测里隐形（2026-12-14 夜间门禁就是这么红的）。
 */
function installConfigResponse() {
  return {
    computerId: contract.encoded.computerId,
    expiresAt: 1_800_000_000_000,
    buildId: null,
    installOptions: [
      {
        serverUrl: contract.encoded.serverUrl,
        daemonInstallConfig: contract.encoded.daemonInstallConfig,
        installCommand: null,
      },
    ],
  }
}

test('parses the canonical daemon install config', () => {
  const { installOptions } = installConfigResponse()
  assert.deepEqual(parseDaemonInstallConfig(installOptions[0].daemonInstallConfig), install)
})

test('enrolls through the product endpoint without exposing credentials in errors', async () => {
  const installConfig = installConfigResponse()
  let request
  const result = await enrollComputerForAcceptance({
    installConfig,
    fetchImpl: async (url, init) => {
      request = { url: String(url), init }
      return Response.json({ computerToken: `42.${'x'.repeat(43)}` })
    },
  })

  assert.equal(request.url, 'http://127.0.0.1:41001/api/daemon/computer/enroll')
  assert.equal(request.init.headers.authorization, `Bearer ${install.enrollmentCode}`)
  assert.deepEqual(JSON.parse(request.init.body), { computerId: install.computerId })
  // 精简后的 enroll 只回 token；computerId/serverUrl 由配置码补齐。
  assert.deepEqual(result, {
    computerId: install.computerId,
    serverUrl: install.serverUrl,
    computerToken: `42.${'x'.repeat(43)}`,
  })

  // 旧三字段响应不再被接受。
  await assert.rejects(
    enrollComputerForAcceptance({
      installConfig,
      fetchImpl: async () =>
        Response.json({
          computerId: install.computerId,
          serverUrl: install.serverUrl,
          computerToken: `42.${'x'.repeat(43)}`,
        }),
    }),
    /invalid final Computer config/,
  )

  // token 必须内嵌同一个 computerId。
  await assert.rejects(
    enrollComputerForAcceptance({
      installConfig,
      fetchImpl: async () => Response.json({ computerToken: `43.${'x'.repeat(43)}` }),
    }),
    /invalid final Computer config/,
  )

  await assert.rejects(
    enrollComputerForAcceptance({
      installConfig,
      fetchImpl: async () =>
        Response.json(
          { code: 'EnrollmentCodeInvalid', message: 'Enrollment code is invalid' },
          { status: 401 },
        ),
    }),
    (error) => {
      assert.match(error.message, /EnrollmentCodeInvalid/)
      assert.doesNotMatch(error.message, new RegExp(install.enrollmentCode))
      return true
    },
  )

  await assert.rejects(
    enrollComputerForAcceptance({
      installConfig,
      fetchImpl: async () =>
        Response.json(
          { code: 'EnrollmentCodeExpired', message: 'Enrollment code expired' },
          { status: 410 },
        ),
    }),
    (error) => {
      assert.equal(error.code, 'EnrollmentCodeExpired')
      assert.match(error.message, /Enrollment code expired/)
      return true
    },
  )

  await assert.rejects(
    enrollComputerForAcceptance({
      installConfig,
      fetchImpl: async () =>
        Response.json({ code: 'EnrollmentCodeExpired', message: 'Enrollment code expired' }),
    }),
    (error) => {
      assert.match(error.message, /invalid final Computer config/)
      assert.equal(error.code, undefined)
      return true
    },
  )
})

// 回归：Server 的响应只有 installOptions[]，顶层平铺字段不存在。
// 读顶层会拿到 undefined，必须在这里失败，而不是等到 L2 环境起不来。
test('rejects a flat installConfig response instead of reading top-level fields', async () => {
  const { installOptions } = installConfigResponse()
  await assert.rejects(
    enrollComputerForAcceptance({
      installConfig: {
        computerId: install.computerId,
        expiresAt: 1_800_000_000_000,
        buildId: null,
        daemonInstallConfig: installOptions[0].daemonInstallConfig,
      },
      fetchImpl: async () => Response.json({ computerToken: `42.${'x'.repeat(43)}` }),
    }),
    /invalid daemonInstallConfig/,
  )
})
