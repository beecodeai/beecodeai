import { afterEach, describe, expect, it, vi } from 'vitest'
import { errorCodeToHttpStatus, RpcError } from '../../src/errors.js'
import { INVALID_DAEMON_RESPONSE_MESSAGE, publicRpcError } from '../../src/http-observability.js'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('publicRpcError — InvalidDaemonResponse 用户文案', () => {
  it('统一替换所有来源的 InvalidDaemonResponse 文案，并保持 502', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const messages = [
      'Daemon returned invalid JSON',
      'Daemon returned an invalid error',
      'Daemon returned an invalid success response',
      '电脑端返回的数据异常，请升级电脑端后重试；仍然失败请联系管理员',
    ]
    for (const message of messages) {
      const mapped = publicRpcError(
        new RpcError('InvalidDaemonResponse', message, { issues: ['sessions', 7] }),
        'rid',
        '/api/computer/resource',
      )
      expect(mapped.code).toBe('InvalidDaemonResponse')
      expect(mapped.message).toBe(INVALID_DAEMON_RESPONSE_MESSAGE)
      expect(mapped.data).toEqual({ issues: ['sessions', 7] })
      expect(errorCodeToHttpStatus(mapped.code)).toBe(502)
    }
    expect(log).toHaveBeenCalled()
  })

  it('原始 message 进日志，便于管理员定位', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    publicRpcError(
      new RpcError('InvalidDaemonResponse', 'Daemon returned invalid JSON'),
      'rid-x',
      '/api/computer/resource',
    )
    const logged = log.mock.calls.flat().map(String).join('\n')
    expect(logged).toContain('rid-x')
    expect(logged).toContain('Daemon returned invalid JSON')
  })

  it('其它业务错误原样透传，InternalError 仍然隐藏细节', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    expect(
      publicRpcError(new RpcError('ComputerOffline', '电脑离线'), 'rid', '/api/computer/resource'),
    ).toMatchObject({ code: 'ComputerOffline', message: '电脑离线' })
    expect(
      publicRpcError(new RpcError('InternalError', '数据库连接失败'), 'rid', '/api/x'),
    ).toMatchObject({ code: 'InternalError', message: '服务器内部错误，请稍后重试' })
    expect(log).toHaveBeenCalled()
  })
})
