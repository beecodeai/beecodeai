import { describe, expect, it } from 'vitest'
import { selectTeaLoginName } from '../../src/services/pull-request-tea-login'

const config = (logins: unknown[]) => JSON.stringify({ logins, preferences: {} })

describe('selectTeaLoginName', () => {
  it('matches a login by host', () => {
    expect(
      selectTeaLoginName(
        config([
          { name: 'other', url: 'https://gitlab.example.com', token: 'x' },
          { name: 'example', url: 'http://gitea.example.com:13300', token: 'y' },
        ]),
        'gitea.example.com:13300',
      ),
    ).toBe('example')
  })

  it('prefers the default login when multiple logins match the host', () => {
    expect(
      selectTeaLoginName(
        config([
          { name: 'secondary', url: 'https://gitea.example.com', token: 'x' },
          { name: 'primary', url: 'https://gitea.example.com', token: 'y', default: true },
        ]),
        'gitea.example.com',
      ),
    ).toBe('primary')
  })

  it('prefers a beecodeai- managed login over the user default for the same host', () => {
    expect(
      selectTeaLoginName(
        config([
          { name: 'user-default', url: 'https://gitea.example.com', token: 'x', default: true },
          { name: 'beecodeai-gitea.example.com', url: 'https://gitea.example.com', token: 'y' },
        ]),
        'gitea.example.com',
      ),
    ).toBe('beecodeai-gitea.example.com')
  })

  it('returns null for a host without a matching login', () => {
    expect(
      selectTeaLoginName(
        config([{ name: 'a', url: 'https://a.example', token: 'x' }]),
        'b.example',
      ),
    ).toBeNull()
  })

  it('returns null for malformed yaml or missing logins', () => {
    expect(selectTeaLoginName('::: not yaml :::', 'gitea.example.com')).toBeNull()
    expect(selectTeaLoginName(JSON.stringify({ preferences: {} }), 'gitea.example.com')).toBeNull()
  })
})
