import { describe, expect, it } from 'vitest'
import { phantomGuardText } from '@/pages/local/shared'

/**
 * 「解除后台进程限制」一行的文案：四种状态各一句，改文案时先看这里。
 * 关的文案必须说清因果（数量限制 → 结束 → 本机服务掉线），否则用户不知道这行跟掉线有关。
 */
describe('解除后台进程限制的说明', () => {
  const base = { enabled: false, busy: false, turningOn: false, writable: true, paired: true }

  it('关：说清数量限制、被结束和掉线', () => {
    expect(phantomGuardText(base)).toBe('系统限制后台进程数量，超出时会结束它们，本机服务可能掉线')
  })

  it('开：限定在数量限制这一条，并写明卸载后仍保持', () => {
    expect(phantomGuardText({ ...base, enabled: true })).toBe(
      '限制已解除，本机后台进程不会因此被结束；卸载 App 后仍保持',
    )
  })

  it('执行中按方向给文案，且带省略号', () => {
    expect(phantomGuardText({ ...base, busy: true, turningOn: true })).toBe('正在解除…')
    expect(phantomGuardText({ ...base, enabled: true, busy: true, turningOn: false })).toBe(
      '正在恢复…',
    )
  })

  it('不可写时：没配对引导配对，配对过只提示打开无线调试', () => {
    expect(phantomGuardText({ ...base, writable: false, paired: false })).toBe(
      '需要开启「无线调试」并配对后才能设置',
    )
    expect(phantomGuardText({ ...base, writable: false, paired: true })).toBe(
      '打开「无线调试」后才能设置',
    )
  })
})
