import assert from 'node:assert/strict'
import { readFile, stat } from 'node:fs/promises'
import { test } from 'node:test'
import {
  assertDaemonStatus,
  assertPortAvailable,
  buildProducts,
  startLocalAcceptanceEnvironment,
} from '../../environment/public.mjs'

const defaultOptions = {
  keepData: false,
  host: '127.0.0.1',
  serverPort: undefined,
  daemonPort: undefined,
  webappPort: undefined,
}

test('two complete local acceptance environments run concurrently without sharing ports', async () => {
  await buildProducts()
  const environments = []
  try {
    const [first, second] = await Promise.all(
      [defaultOptions, defaultOptions].map((options) =>
        startLocalAcceptanceEnvironment(options, { build: false }).then((environment) => {
          environments.push(environment)
          return environment
        }),
      ),
    )
    const ports = [
      first.network.serverPort,
      first.network.daemonPort,
      first.network.webappPort,
      second.network.serverPort,
      second.network.daemonPort,
      second.network.webappPort,
    ]
    assert.equal(new Set(ports).size, 6)
    assert.equal(first.computerId > 0, true)
    assert.equal(second.computerId > 0, true)
    const firstManifest = JSON.parse(await readFile(first.manifestPath, 'utf8'))
    const secondManifest = JSON.parse(await readFile(second.manifestPath, 'utf8'))
    assert.notEqual(firstManifest.databaseName, secondManifest.databaseName)
    assert.notEqual(firstManifest.environmentRoot, secondManifest.environmentRoot)

    for (const environment of [first, second]) {
      const daemonStatusUrl = `${environment.network.daemonUrl}/api/daemon/status`
      const response = await fetch(daemonStatusUrl)
      assert.equal(response.status, 200)
      assert.equal(Number(new URL(response.url).port), environment.network.daemonPort)
      assertDaemonStatus(await response.json())
      assert.equal((await fetch(`${environment.network.daemonUrl}/api/status`)).status, 404)
    }
  } finally {
    await Promise.all(environments.map((environment) => environment.cleanup()))
  }

  assert.equal(environments.length, 2)
  for (const environment of environments) {
    await assert.rejects(stat(environment.root), { code: 'ENOENT' })
    await Promise.all(
      [
        environment.network.serverPort,
        environment.network.daemonPort,
        environment.network.webappPort,
      ].map(assertPortAvailable),
    )
  }
})
