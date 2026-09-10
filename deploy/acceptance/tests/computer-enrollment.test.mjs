import assert from 'node:assert/strict'
import test from 'node:test'
import {
  enrollComputerForAcceptance,
  parseDaemonInstallConfig,
} from '../environment/computer-identity.mjs'

const install = {
  serverUrl: 'http://127.0.0.1:41001',
  computerId: 42,
  enrollmentCode: 'AB7KM3Q9X2P4',
}
const daemonInstallConfig = `beecodeai_${Buffer.from(JSON.stringify(install)).toString('base64url')}`

test('parses the canonical daemon install config', () => {
  assert.deepEqual(parseDaemonInstallConfig(daemonInstallConfig), install)
})

test('enrolls through the product endpoint without exposing credentials in errors', async () => {
  let request
  const result = await enrollComputerForAcceptance({
    installConfig: { ...install, daemonInstallConfig },
    fetchImpl: async (url, init) => {
      request = { url: String(url), init }
      return Response.json({
        computerId: install.computerId,
        serverUrl: install.serverUrl,
        computerToken: `42.${'x'.repeat(43)}`,
      })
    },
  })

  assert.equal(request.url, 'http://127.0.0.1:41001/api/daemon/computer/enroll')
  assert.equal(request.init.headers.authorization, `Bearer ${install.enrollmentCode}`)
  assert.deepEqual(JSON.parse(request.init.body), { computerId: install.computerId })
  assert.equal(result.computerToken, `42.${'x'.repeat(43)}`)

  await assert.rejects(
    enrollComputerForAcceptance({
      installConfig: { ...install, daemonInstallConfig },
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
      installConfig: { ...install, daemonInstallConfig },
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
      installConfig: { ...install, daemonInstallConfig },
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
