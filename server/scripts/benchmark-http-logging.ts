import { performance } from 'node:perf_hooks'
import { serializeJson } from '../src/json-response.js'

const targetBytes = 3_800_000
const item = {
  id: 1,
  title: 'Task snapshot benchmark',
  description: '中'.repeat(256),
  status: 'open',
}
const itemBytes = Buffer.byteLength(JSON.stringify(item), 'utf8') + 1
const itemCount = Math.ceil(targetBytes / itemBytes)
const items = Array.from({ length: itemCount }, (_, index) => ({ ...item, id: index + 1 }))
const payload = { items }

function measure(label: string, iterations: number, run: () => number) {
  const started = performance.now()
  let checksum = 0
  for (let index = 0; index < iterations; index += 1) checksum += run()
  return { label, durationMs: Number((performance.now() - started).toFixed(2)), checksum }
}

const iterations = 20
const single = measure('single serialization', iterations, () => serializeJson(payload).bytes)
const duplicated = measure('legacy duplicated serialization', iterations, () => {
  const logBody = JSON.stringify(payload)
  const wireBody = JSON.stringify(payload)
  return Buffer.byteLength(logBody, 'utf8') + Buffer.byteLength(wireBody, 'utf8')
})
const wire = serializeJson(payload)

console.log(
  JSON.stringify(
    {
      payloadBytes: wire.bytes,
      iterations,
      single,
      duplicated,
      encodedBytesPerRequest: {
        single: single.checksum / iterations,
        duplicated: duplicated.checksum / iterations,
      },
    },
    null,
    2,
  ),
)
