import { describe, expect, it } from 'vitest'
import { shouldAutoEnterProduct } from '@/pages/local/auto-enter'

const ready = {
  service: 'beecodeai-server' as const,
  state: 'ready' as const,
  ready: true,
  initialized: true,
}
const databaseDown = {
  service: 'beecodeai-server' as const,
  state: 'database_unavailable' as const,
  ready: false,
  initialized: null,
}
const base = {
  standalone: true,
  runtimeStatus: 'error',
  serverState: 'running',
  health: null,
  healthFailing: false,
  loopbackUrl: 'http://127.0.0.1:9630',
}

describe('本机页自动进业务', () => {
  it('服务在跑、数据库不可用：停在本机页', () => {
    expect(shouldAutoEnterProduct({ ...base, health: databaseDown })).toBe(false)
  })

  it('连续两次连不上：停在本机页', () => {
    expect(shouldAutoEnterProduct({ ...base, healthFailing: true })).toBe(false)
  })

  it('health 就绪：进业务', () => {
    expect(shouldAutoEnterProduct({ ...base, health: ready })).toBe(true)
  })

  it('刚启动服务（还没有 health 结论）：照常进业务', () => {
    expect(shouldAutoEnterProduct({ ...base, runtimeStatus: 'setup' })).toBe(true)
  })

  it('不是开机落地页、服务没跑、没有回环地址：都不进', () => {
    expect(shouldAutoEnterProduct({ ...base, standalone: false })).toBe(false)
    expect(shouldAutoEnterProduct({ ...base, serverState: 'idle' })).toBe(false)
    expect(shouldAutoEnterProduct({ ...base, loopbackUrl: null })).toBe(false)
  })
})
