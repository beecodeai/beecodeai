import { describe, expect, it } from 'vitest'
import { parseDarwinCloneSupport } from '../../src/services/cow-support'

describe('parseDarwinCloneSupport', () => {
  it('returns true when the device backing the path is APFS', () => {
    const df = [
      'Filesystem   512-blocks      Used Available Capacity  Mounted on',
      '/dev/disk3s5  965595304 634309192 275742744    70%    /System/Volumes/Data',
      '',
    ].join('\n')
    const mount = [
      '/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)',
      '/dev/disk3s5 on /System/Volumes/Data (apfs, local, journaled, nobrowse, protect, root data)',
      '',
    ].join('\n')

    expect(parseDarwinCloneSupport(df, mount)).toBe(true)
  })

  it('returns false for a non-APFS volume (for example NFS)', () => {
    const df = [
      'Filesystem         512-blocks     Used Available Capacity  Mounted on',
      'OrbStack:/OrbStack  286167376 24448616 261718760     9%    /Users/user/OrbStack',
      '',
    ].join('\n')
    const mount = 'OrbStack:/OrbStack on /Users/user/OrbStack (nfs, nodev, nosuid, noatime)\n'

    expect(parseDarwinCloneSupport(df, mount)).toBe(false)
  })

  it('returns false for empty output', () => {
    expect(parseDarwinCloneSupport('', '')).toBe(false)
  })
})
