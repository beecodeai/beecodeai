import { describe, expect, it } from 'vitest'
import { assertHumanWritable } from '../../src/read-only.js'
import type { HandlerCtx } from '../../src/rpc.js'

function ctx(readOnly: boolean, qr = 'https://demo.test/qr.png'): HandlerCtx {
  return {
    deps: { readOnlyQrUrl: qr } as HandlerCtx['deps'],
    requestId: 'test',
    ...(readOnly
      ? {
          humanPrincipal: {
            audience: 'human' as const,
            userId: 1,
            authSessionId: 1,
            isSuperAdmin: false,
            isReadOnly: true,
          },
        }
      : {}),
  }
}

describe('assertHumanWritable', () => {
  it('放行浏览方法，拒绝写方法', () => {
    for (const method of [
      'task/list',
      'task/get',
      'session/messages',
      'session/status',
      'task/markReadThrough',
      'usage/generate',
      'user/listAccountActions',
    ])
      expect(() => assertHumanWritable(ctx(true), method), method).not.toThrow()

    for (const method of [
      'task/create',
      'comment/create',
      'user/setReadOnly',
      'attachment/upload',
      'computer/installConfig',
    ]) {
      try {
        assertHumanWritable(ctx(true), method)
        throw new Error(`expected ${method} to be rejected`)
      } catch (error) {
        expect((error as { code?: string }).code, method).toBe('ReadOnlyAccount')
        expect((error as { data?: unknown }).data).toEqual({
          qrImageUrl: 'https://demo.test/qr.png',
        })
      }
    }
  })

  it('普通账号不受影响', () => {
    expect(() => assertHumanWritable(ctx(false), 'task/create')).not.toThrow()
  })

  it('未配置二维码时不带 data', () => {
    try {
      assertHumanWritable(ctx(true, ''), 'task/create')
    } catch (error) {
      expect((error as { data?: unknown }).data).toBeUndefined()
    }
  })
})
