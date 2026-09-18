import { describe, expect, it } from 'vitest'
import { findMissingBom, listTrackedPowerShellFiles } from '../../scripts/check-file-encodings.mjs'

describe('check-file-encodings', () => {
  it('受版本控制的 PowerShell 脚本都带 UTF-8 BOM', () => {
    const files = listTrackedPowerShellFiles()
    expect(files.length).toBeGreaterThan(0)
    expect(findMissingBom(files)).toEqual([])
  })
})
