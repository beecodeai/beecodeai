import { describe, expect, it } from 'vitest'
import { embeddedAndroidInvocation } from '../../src/services/self-invocation.ts'

// ART 受管进程里的 daemon 由 libbun 跑：process.execPath 是系统的 app_process64，
// 拿它 spawn 会把 App 自己拉起来。宿主导入 BEECODEAI_SELF_EXEC + Bun.main 才是正确入口。
describe('self invocation in ART managed process', () => {
  it('uses the injected launcher and the real bundle entry', () => {
    const resolved = embeddedAndroidInvocation(
      '/data/user/0/com.beecodeai.app.acc45630.server/files/runtime/daemon/index.js',
      'android',
      '/data/user/0/com.beecodeai.app.acc45630.server/files/runtime/usr/bin/bun',
      '/system/bin/app_process64',
    )
    expect(resolved).toEqual({
      executable: '/data/user/0/com.beecodeai.app.acc45630.server/files/runtime/usr/bin/bun',
      argsPrefix: ['/data/user/0/com.beecodeai.app.acc45630.server/files/runtime/daemon/index.js'],
    })
  })

  it('falls back to execPath when the host did not inject a launcher', () => {
    const resolved = embeddedAndroidInvocation(
      '/data/runtime/daemon/index.js',
      'android',
      undefined,
      '/system/bin/app_process64',
    )
    expect(resolved).toEqual({
      executable: '/system/bin/app_process64',
      argsPrefix: ['/data/runtime/daemon/index.js'],
    })
  })

  it('stays out of the way on desktop and when there is no Bun.main', () => {
    expect(
      embeddedAndroidInvocation('/data/runtime/daemon/index.js', 'linux', '/usr/local/bin/bun'),
    ).toBeNull()
    expect(embeddedAndroidInvocation('', 'android', '/data/runtime/usr/bin/bun')).toBeNull()
  })
})
