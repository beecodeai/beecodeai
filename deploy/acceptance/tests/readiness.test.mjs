import assert from 'node:assert/strict'
import test from 'node:test'
import { waitForComputer } from '../environment/readiness.mjs'

const network = { daemonServerUrl: 'http://127.0.0.1:1' }

function statuses(values) {
  let index = 0
  return async () => {
    const value = values[Math.min(index, values.length - 1)]
    index += 1
    return value
  }
}

test('waits for the daemon tunnel instead of the first computer/status 200', async () => {
  const offline = { ok: true, computerId: 7, online: false }
  const online = { ok: true, computerId: 7, online: true }
  const request = statuses([offline, offline, online])
  let time = 0
  const waits = []
  const result = await waitForComputer(network, 7, 'token', {
    request,
    now: () => time,
    wait: async (ms) => {
      waits.push(ms)
      time += ms
    },
  })
  assert.equal(result.online, true)
  assert.deepEqual(waits, [100, 100])
})

test('reports a tunnel that never comes online at the readiness deadline', async () => {
  const request = statuses([{ ok: true, computerId: 7, online: false }])
  let time = 0
  await assert.rejects(
    waitForComputer(network, 7, 'token', {
      request,
      now: () => time,
      wait: async (ms) => {
        time += ms
      },
    }),
    /Daemon register\/online readiness deadline exceeded: Daemon tunnel is not online yet/,
  )
})

test('keeps rejecting a computer/status response for another computer', async () => {
  const request = statuses([{ ok: true, computerId: 8, online: true }])
  let time = 0
  await assert.rejects(
    waitForComputer(network, 7, 'token', {
      request,
      now: () => time,
      wait: async (ms) => {
        time += ms
      },
    }),
    /computer\/status response does not match the created Computer/,
  )
})
