import { describe, expect, it } from 'vitest'
import { withUserCommandPrefix } from '../../src/services/login-shell'

const android = 'android' as NodeJS.Platform
const userPrefix = '/data/user/0/com.bee/files/data/termux/rootfs/data/data/com.termux/files/usr'
const home = '/data/user/0/com.bee/files/data/home'

describe('withUserCommandPrefix', () => {
  it('switches PREFIX and keeps npm global installs in $HOME/.local', () => {
    expect(withUserCommandPrefix({ HOME: home, PREFIX: '/core' }, android, userPrefix)).toEqual({
      HOME: home,
      PREFIX: userPrefix,
      npm_config_prefix: `${home}/.local`,
    })
  })

  it('leaves non-Android environments untouched', () => {
    expect(withUserCommandPrefix({ HOME: home, PREFIX: '/core' }, 'linux', userPrefix)).toEqual({
      HOME: home,
      PREFIX: '/core',
    })
  })

  it('leaves environments without a user prefix untouched', () => {
    expect(withUserCommandPrefix({ HOME: home, PREFIX: '/core' }, android, undefined)).toEqual({
      HOME: home,
      PREFIX: '/core',
    })
  })

  it('does not add npm_config_prefix when HOME is missing', () => {
    expect(withUserCommandPrefix({ PREFIX: '/core' }, android, userPrefix)).toEqual({
      PREFIX: userPrefix,
    })
  })
})
