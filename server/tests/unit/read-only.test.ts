import { describe, expect, it } from 'vitest'
import { assertActorNotReadOnly } from '../../src/read-only.js'
import type { HandlerCtx } from '../../src/rpc.js'

function humanCtx(readOnly: boolean, qr = 'https://demo.test/qr.png'): HandlerCtx {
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

function computerCtx(ownerIsReadOnly: boolean): HandlerCtx {
  return {
    deps: {} as HandlerCtx['deps'],
    requestId: 'test',
    computerPrincipal: {
      audience: 'computer' as const,
      computerId: 1,
      ownerIsReadOnly,
    },
  }
}

describe('assertActorNotReadOnly', () => {
  it('人类只读账号放行浏览方法，拒绝写方法', () => {
    for (const method of [
      'task/list',
      'task/get',
      'session/messages',
      'session/status',
      'task/markReadThrough',
      'usage/generate',
      'user/listAccountActions',
      // 电脑详情页 / 代码库编辑页挂载即读，漏掉就会「什么都没点先弹只读提示」（task 44322）。
      'computer/giteaStatus',
      'computer/gitKeyStatus',
      'repo/pushMirrorGet',
    ])
      expect(() => assertActorNotReadOnly(humanCtx(true), method), method).not.toThrow()

    for (const method of [
      'task/create',
      'comment/create',
      'user/setReadOnly',
      'attachment/upload',
      'computer/installConfig',
    ]) {
      try {
        assertActorNotReadOnly(humanCtx(true), method)
        throw new Error(`expected ${method} to be rejected`)
      } catch (error) {
        expect((error as { code?: string }).code, method).toBe('ReadOnlyAccount')
        expect((error as { data?: unknown }).data).toEqual({
          qrImageUrl: 'https://demo.test/qr.png',
        })
      }
    }
  })

  it('普通人类账号不受影响', () => {
    expect(() => assertActorNotReadOnly(humanCtx(false), 'task/create')).not.toThrow()
  })

  it('未配置二维码时不带 data', () => {
    try {
      assertActorNotReadOnly(humanCtx(true, ''), 'task/create')
    } catch (error) {
      expect((error as { data?: unknown }).data).toBeUndefined()
    }
  })

  it('只读 owner 的电脑只放行三个状态接口', () => {
    for (const method of [
      'daemon/computer/heartbeat',
      'daemon/desktop/sync',
      'daemon/task/cleanupCandidates',
    ])
      expect(() => assertActorNotReadOnly(computerCtx(true), method), method).not.toThrow()

    for (const method of [
      'task/list',
      'daemon/task/briefingDue',
      'daemon/credential/materialize',
      'daemon/provider/materialize',
      'daemon/executionContext/get',
      'daemon/session/binding/get',
      'daemon/session/contextReset',
      'daemon/session/taskEventsCatchUp',
    ]) {
      try {
        assertActorNotReadOnly(computerCtx(true), method)
        throw new Error(`expected ${method} to be rejected`)
      } catch (error) {
        expect((error as { code?: string }).code, method).toBe('ReadOnlyAccount')
        expect((error as { data?: unknown }).data, method).toBeUndefined()
      }
    }
  })

  it('普通电脑不受影响', () => {
    expect(() =>
      assertActorNotReadOnly(computerCtx(false), 'daemon/credential/materialize'),
    ).not.toThrow()
  })
})
