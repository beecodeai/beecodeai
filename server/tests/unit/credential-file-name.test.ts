import { describe, expect, it } from 'vitest'
import { temporaryCredentialFileName } from '../../src/credential-file-name.js'

describe('temporaryCredentialFileName', () => {
  it('粘贴文本：展示名 .txt → tmp-credential.txt', () => {
    expect(temporaryCredentialFileName('临时凭证.txt')).toBe('tmp-credential.txt')
  })

  it('选择文件：固定英文主体 + 原后缀', () => {
    expect(temporaryCredentialFileName('secret.env')).toBe('tmp-credential.env')
    expect(temporaryCredentialFileName('证书.pem')).toBe('tmp-credential.pem')
    expect(temporaryCredentialFileName('archive.tar.gz')).toBe('tmp-credential.tar.gz')
  })

  it('dotfile 整个作为后缀', () => {
    expect(temporaryCredentialFileName('.env')).toBe('tmp-credential.env')
  })

  it('无后缀不猜 .txt/.bin', () => {
    expect(temporaryCredentialFileName('Makefile')).toBe('tmp-credential')
  })

  it('后缀小写并去掉不安全字符', () => {
    expect(temporaryCredentialFileName('Secret.ENV')).toBe('tmp-credential.env')
  })

  it('超长 dotfile 不把整段塞进文件名', () => {
    expect(temporaryCredentialFileName(`.${'a'.repeat(300)}`)).toBe('tmp-credential')
  })
})
