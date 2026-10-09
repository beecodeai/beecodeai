import { describe, expect, it } from 'vitest'
import { HOP_BY_HOP_HEADERS, stripHopByHopHeaders } from '../../src/transport/hop-by-hop'

describe('hop-by-hop headers', () => {
  it('strips hop-by-hop but keeps content-length and business headers', () => {
    const headers = new Headers()
    for (const name of HOP_BY_HOP_HEADERS) headers.set(name, 'x')
    headers.set('content-length', '11')
    headers.set('content-type', 'text/event-stream')
    headers.set('x-request-id', 'r1')
    const out = stripHopByHopHeaders(headers)
    for (const name of HOP_BY_HOP_HEADERS) expect(out.has(name)).toBe(false)
    expect(out.get('content-length')).toBe('11')
    expect(out.get('content-type')).toBe('text/event-stream')
    expect(out.get('x-request-id')).toBe('r1')
  })
})
