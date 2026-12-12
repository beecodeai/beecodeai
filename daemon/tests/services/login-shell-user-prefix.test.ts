import { describe, expect, it } from 'vitest'
import { withUserCommandPrefix } from '../../src/services/login-shell'

const android = 'android' as NodeJS.Platform
const userPrefix = '/data/user/0/com.bee/files/data/termux/rootfs/data/data/com.termux/files/usr'
const corePrefix = '/data/user/0/com.bee/files/runtime/usr'
const home = '/data/user/0/com.bee/files/data/home'

describe('withUserCommandPrefix', () => {
  it('points npm globalconfig at the core npmrc while switching PREFIX', () => {
    expect(withUserCommandPrefix({ HOME: home, PREFIX: corePrefix }, android, userPrefix)).toEqual({
      HOME: home,
      PREFIX: userPrefix,
      npm_config_globalconfig: `${corePrefix}/etc/npmrc`,
    })
  })

  it('leaves non-Android environments untouched', () => {
    expect(withUserCommandPrefix({ HOME: home, PREFIX: corePrefix }, 'linux', userPrefix)).toEqual({
      HOME: home,
      PREFIX: corePrefix,
    })
  })

  it('leaves environments without a user prefix untouched', () => {
    expect(withUserCommandPrefix({ HOME: home, PREFIX: corePrefix }, android, undefined)).toEqual({
      HOME: home,
      PREFIX: corePrefix,
    })
  })

  it('does not guess a core prefix when PREFIX is already the user prefix', () => {
    expect(withUserCommandPrefix({ PREFIX: userPrefix }, android, userPrefix)).toEqual({
      PREFIX: userPrefix,
    })
  })
})
