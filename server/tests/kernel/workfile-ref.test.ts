import { describe, expect, it } from 'vitest'
import { createWorkfileRef, parseWorkfileRef, workfileExtension } from '../../src/workfile-ref.js'

describe('canonical Workfile references', () => {
  it('round-trips computer, id, and lowercase extension', () => {
    const ref = createWorkfileRef({ computerId: 12, id: 345, extension: 'md' })
    expect(ref).toBe('mention://workfile/12/345.md')
    expect(parseWorkfileRef(ref)).toEqual({ computerId: 12, id: 345, extension: 'md' })
    expect(parseWorkfileRef('12/345.md')).toEqual({ computerId: 12, id: 345, extension: 'md' })
  })

  it('uses bin when the filename has no legal extension', () => {
    expect(workfileExtension('README')).toBe('bin')
    expect(workfileExtension('report.toolongextension')).toBe('bin')
    expect(workfileExtension('SCREEN.PNG')).toBe('png')
  })

  it('rejects malformed references instead of changing their routing identity', () => {
    for (const value of [
      'mention://workfile/0/1.txt',
      'mention://workfile/1/0.txt',
      'mention://workfile/1/2.tar.gz',
      'mention://workfile/1/2.MD',
      'mention://workfile/1/2.',
    ]) {
      expect(() => parseWorkfileRef(value)).toThrow('Invalid canonical Workfile reference')
    }
  })
})
