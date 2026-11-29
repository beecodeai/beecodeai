import { describe, expect, it } from 'vitest'
import {
  ENV_UNSUPPORTED_CODE,
  ENV_UNSUPPORTED_TEXT,
  isEnvUnsupported,
} from '../../../../src/pages/desktop/env-unsupported'

describe('isEnvUnsupported', () => {
  it('只认本次操作返回的结构化业务码', () => {
    expect(isEnvUnsupported({ code: ENV_UNSUPPORTED_CODE, message: ENV_UNSUPPORTED_TEXT })).toBe(
      true,
    )
  })

  it('同一个环境里，普通失败仍然按普通失败处理（不被环境提示改写）', () => {
    // 配置不可读、装包失败这类错误即使发生在「环境不能托管 Docker」的机器上，
    // 也必须是它自己的错误，不能显示成「换个 WSL 环境」。
    expect(
      isEnvUnsupported({
        code: 'install_failed',
        message: '配置目录不可读：先执行 sudo chown -R tester: ~/deploy/beecodeai-e2e45260 再重跑',
      }),
    ).toBe(false)
    expect(isEnvUnsupported({ code: 'docker_start_failed', message: 'Docker 没有启动起来' })).toBe(
      false,
    )
  })

  it('不靠中文文案匹配', () => {
    // 同样的中文、没有业务码：不算环境不支持，避免文案改动把普通失败改判。
    expect(isEnvUnsupported(ENV_UNSUPPORTED_TEXT)).toBe(false)
    expect(isEnvUnsupported(new Error(ENV_UNSUPPORTED_TEXT))).toBe(false)
  })
})
