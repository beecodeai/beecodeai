import { describe, expect, it } from 'vitest'
import { isKnownBashJobControlWarning } from '../../src/services/login-shell'

describe('isKnownBashJobControlWarning', () => {
  it('ignores the job control warning on Linux and Android', () => {
    expect(
      isKnownBashJobControlWarning(
        'bash: cannot set terminal process group (-1): Inappropriate ioctl for device\n',
      ),
    ).toBe(true)
    expect(
      isKnownBashJobControlWarning(
        'bash: cannot set terminal process group (-1): Permission denied\n',
      ),
    ).toBe(true)
    expect(isKnownBashJobControlWarning('no job control in this shell\n')).toBe(true)
  })

  it('keeps unrelated stderr', () => {
    expect(isKnownBashJobControlWarning('bash: /home/test/.bashrc: line 3: syntax error\n')).toBe(
      false,
    )
    expect(
      isKnownBashJobControlWarning(
        'cannot set terminal process group (-1): Operation not permitted',
      ),
    ).toBe(false)
  })
})
