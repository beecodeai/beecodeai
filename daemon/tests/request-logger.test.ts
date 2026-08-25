import { afterEach, describe, expect, it, vi } from 'vitest'
import { logHttpIn, logHttpOut } from '../src/request-logger'

afterEach(() => vi.restoreAllMocks())

describe('request logger', () => {
  it('logs request metadata without request body content', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)

    logHttpIn('request-id', 'POST', '/api/daemon/session/ensure', 37, '127.0.0.1')

    expect(log.mock.calls[0]?.[0]).toBe(
      '[INFO] rid=request-id http=in method=POST path=/api/daemon/session/ensure reqBytes=37 client=127.0.0.1',
    )
  })

  it('logs successful response metadata without a body preview', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)

    logHttpOut('request-id', 'POST', '/api/task/list', 200, 12, 3_800_000)

    expect(log.mock.calls[0]?.[0]).toBe(
      '[INFO] rid=request-id http=out method=POST path=/api/task/list status=200 durationMs=12 respBytes=3800000',
    )
  })

  it('keeps a small error response including data', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const body = '{"code":"InvalidParams","data":{"field":"name"}}'

    logHttpOut('request-id', 'POST', '/api/task/get', 400, 2, Buffer.byteLength(body), body)

    const line = String(warn.mock.calls[0]?.[0])
    expect(line).toContain(`body=${body}`)
    expect(line).toContain('bodyTruncated=false')
  })

  it('limits an error preview to 1 KiB without cutting UTF-8 characters', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const body = JSON.stringify({ code: 'InvalidParams', data: '界'.repeat(1_000) })

    logHttpOut('request-id', 'POST', '/api/task/get', 400, 2, Buffer.byteLength(body), body)

    const line = String(warn.mock.calls[0]?.[0])
    const preview = line.slice(
      line.indexOf(' body=') + ' body='.length,
      line.indexOf(' bodyTruncated='),
    )
    expect(Buffer.byteLength(preview)).toBeLessThanOrEqual(1024)
    expect(preview).not.toContain('\uFFFD')
    expect(line).toContain('bodyTruncated=true')
    expect(line).not.toContain(body)
  })
})
