import assert from 'node:assert/strict'
import test from 'node:test'
import { detectReachableHost, resolveAcceptanceNetwork } from '../environment/public.mjs'

let allocated = 0

function tailscaleStatus(dnsName, addresses = []) {
  return JSON.stringify({ Self: { DNSName: dnsName, TailscaleIPs: addresses } })
}

function fakeRun({ tailscale, route } = {}) {
  return async (command) => {
    if (command === 'tailscale') {
      if (tailscale === undefined) throw new Error('tailscale: not found')
      return tailscale
    }
    if (command === 'ip') {
      if (route === undefined) throw new Error('ip: no route')
      return `1.1.1.1 via 192.0.2.1 dev eth0 src ${route} uid 1000`
    }
    throw new Error(`unexpected command: ${command}`)
  }
}

test('detectReachableHost prefers the Tailscale MagicDNS name', async () => {
  const host = await detectReachableHost({
    run: fakeRun({
      tailscale: tailscaleStatus('acceptance-host.tailnet.example.', ['100.64.0.10']),
      route: '192.0.2.10',
    }),
    resolves: async () => true,
  })
  assert.equal(host, 'acceptance-host.tailnet.example')
})

test('detectReachableHost falls back to the Tailscale IPv4 when the name does not resolve', async () => {
  const host = await detectReachableHost({
    run: fakeRun({ tailscale: tailscaleStatus('acceptance-host.tailnet.example.', ['100.64.0.10']) }),
    resolves: async () => false,
  })
  assert.equal(host, '100.64.0.10')
})

test('detectReachableHost uses the default route address when Tailscale is unavailable', async () => {
  const host = await detectReachableHost({
    run: fakeRun({ route: '192.0.2.10' }),
    resolves: async () => false,
  })
  assert.equal(host, '192.0.2.10')
})

test('detectReachableHost falls back to loopback when nothing is reachable', async () => {
  const host = await detectReachableHost({ run: fakeRun(), resolves: async () => false })
  assert.equal(host, '127.0.0.1')
})

test('resolveAcceptanceNetwork detects the host only when it is unspecified', async () => {
  const detected = await resolveAcceptanceNetwork(
    { host: undefined, serverPort: 20001 },
    async () => 21001 + allocated++,
    async () => '192.0.2.20',
  )
  assert.equal(detected.daemonPort, 21001)
  assert.equal(detected.webappPort, 21002)
  assert.equal(detected.publicHost, '192.0.2.20')
  assert.equal(detected.serverBindHost, '0.0.0.0')
  assert.equal(detected.serverUrl, 'http://192.0.2.20:20001')
  assert.equal(detected.webappUrl, 'http://192.0.2.20:21002')

  const explicit = await resolveAcceptanceNetwork(
    { host: '127.0.0.1', serverPort: 20001, daemonPort: 21003, webappPort: 21004 },
    async () => assert.fail('explicit ports must not be allocated'),
    async () => assert.fail('explicit host must not be detected'),
  )
  assert.equal(explicit.publicHost, '127.0.0.1')
  assert.equal(explicit.serverBindHost, '127.0.0.1')
})
