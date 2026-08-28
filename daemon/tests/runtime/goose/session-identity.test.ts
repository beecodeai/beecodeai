import { describe, expect, it } from 'vitest'
import {
  decodeGooseSessionIdentity,
  encodeGooseSessionIdentity,
} from '../../../src/runtime/goose/session-identity'

describe('Goose session identity', () => {
  it('namespaces a native Goose id by Task and decodes it for ACP', () => {
    const identity = encodeGooseSessionIdentity(1019, '20260826_1')

    expect(identity).toBe('beecodeai-task:1019:20260826_1')
    expect(decodeGooseSessionIdentity(1019, identity)).toBe('20260826_1')
  })

  it('keeps legacy unscoped checkpoints resumable', () => {
    expect(decodeGooseSessionIdentity(1019, '20260826_1')).toBe('20260826_1')
  })

  it('rejects a scoped identity owned by another Task', () => {
    expect(() => decodeGooseSessionIdentity(1020, 'beecodeai-task:1019:20260826_1')).toThrow(
      'belongs to task 1019',
    )
  })
})
