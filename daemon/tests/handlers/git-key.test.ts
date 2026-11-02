/**
 * git-key handler 的错误透传：已知失败（有口令 / 读不到公钥）必须让用户看到可行动的文案，
 * 未知失败保持泛化。
 */
import { describe, expect, it, vi } from 'vitest'
import { makeHandlerCtx } from '../../src/rpc'
import { createGitKeyHandlers } from '../../src/handlers/git-key'
import { GitKeyError } from '../../src/services/git-key'

const mocks = vi.hoisted(() => ({ ensureGitKey: vi.fn() }))

vi.mock('../../src/services/git-key', async () => {
  const actual = await vi.importActual<typeof import('../../src/services/git-key')>(
    '../../src/services/git-key',
  )
  return { ...actual, ensureGitKey: mocks.ensureGitKey }
})

vi.mock('../../src/services/login-shell', () => ({
  getLoginEnvironment: vi.fn(async () => ({ HOME: '/home/tester' })),
}))

const ctx = makeHandlerCtx({} as never, 'request')

describe('gitKey/generate error messages', () => {
  it('passes the actionable passphrase message through to the RPC error', async () => {
    const message = '这把 SSH 密钥有口令，后台无法使用；请换成一把无口令的密钥'
    mocks.ensureGitKey.mockRejectedValueOnce(new GitKeyError('passphrase', message))

    await expect(createGitKeyHandlers().generate(ctx, {})).rejects.toMatchObject({
      code: 'GitKeyGenerateFailed',
      message,
    })
  })

  it('passes the unreadable message through', async () => {
    const message = '无法读取这台电脑的 SSH 公钥；请检查 ~/.ssh 下的密钥文件'
    mocks.ensureGitKey.mockRejectedValueOnce(new GitKeyError('unreadable', message))

    await expect(createGitKeyHandlers().generate(ctx, {})).rejects.toMatchObject({
      code: 'GitKeyGenerateFailed',
      message,
    })
  })

  it('keeps unknown failures generic', async () => {
    mocks.ensureGitKey.mockRejectedValueOnce(new Error('spawn ssh-keygen ENOENT'))

    await expect(createGitKeyHandlers().generate(ctx, {})).rejects.toMatchObject({
      code: 'GitKeyGenerateFailed',
      message: '生成 SSH 密钥失败，请查看电脑端日志',
    })
  })
})
