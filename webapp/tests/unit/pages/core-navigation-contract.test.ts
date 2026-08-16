import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

function source(path: string): string {
  return readFileSync(resolve(process.cwd(), path), 'utf8')
}

describe('APK core route parent contracts', () => {
  it('declares every verified product parent explicitly', () => {
    const contracts = new Map([
      ['src/pages/collections/list.tsx', 'backButton="/home?tab=profile"'],
      ['src/pages/collections/create.tsx', 'backButton="/collections"'],
      ['src/pages/collections/detail.tsx', 'backButton="/collections"'],
      ['src/pages/usage.tsx', 'backButton="/home?tab=profile"'],
      ['src/pages/agents/list.tsx', 'backButton="/home?tab=profile"'],
      ['src/pages/agents/detail.tsx', 'backButton="/agents"'],
      ['src/pages/agents/memories.tsx', 'backButton={agentId ? `/agents/'],
      ['src/components/tasks/task-detail-header.tsx', "navigate('/home')"],
      ['src/pages/devices/discover.tsx', "navigate('/home?tab=profile')"],
      ['src/pages/devices/connect.tsx', "navigate('/devices/discover')"],
    ])
    for (const [path, contract] of contracts) expect(source(path), path).toContain(contract)
  })

  it('exposes the version page from My and outside the Server initialization gate', () => {
    expect(source('src/pages/profile.tsx')).toContain('label="版本信息"')
    expect(source('src/pages/profile.tsx')).toContain("navigate('/version')")
    expect(source('src/App.tsx')).toContain('path="/version"')
    expect(source('src/App.tsx').indexOf('<BrowserRouter>')).toBeLessThan(
      source('src/App.tsx').indexOf("status === 'setup'"),
    )
  })

  it('Collection mutations return to the Collection list without history back', () => {
    expect(source('src/pages/collections/create.tsx')).not.toContain('navigate(-1)')
    expect(source('src/pages/collections/detail.tsx')).not.toContain('navigate(-1)')
  })
})
