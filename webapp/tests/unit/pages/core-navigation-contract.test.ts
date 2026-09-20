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
      ['src/pages/usage/components/UsageHeader.tsx', 'backButton="/home?tab=profile"'],
      ['src/pages/performance/index.tsx', 'backButton="/home?tab=profile"'],
      ['src/pages/performance/model-detail.tsx', 'backButton="/performance"'],
      ['src/pages/agents/list.tsx', 'backButton="/home?tab=profile"'],
      ['src/pages/agents/detail.tsx', 'backButton="/agents"'],
      ['src/pages/memories/management.tsx', 'backButton={'],
      ['src/components/tasks/task-detail-header.tsx', "backTarget = '/home'"],
    ])
    for (const [path, contract] of contracts) expect(source(path), path).toContain(contract)
  })

  it('keeps the About page under the persistent runtime shell and outside the bootstrap gate', () => {
    const appSource = source('src/App.tsx')
    expect(source('src/pages/profile.tsx')).toContain('label="关于"')
    expect(source('src/pages/profile.tsx')).toContain("navigate('/about')")
    expect(appSource).toContain('path="/about"')
    expect(appSource).toContain('path="/version"')
    expect(appSource.indexOf('<BrowserRouter>')).toBeLessThan(appSource.indexOf('<AppController>'))
    expect(appSource.indexOf('<AppController>')).toBeLessThan(appSource.indexOf('<PlatformShell>'))
    expect(appSource.indexOf('<PlatformShell>')).toBeLessThan(appSource.indexOf('<AppRoutes />'))
    expect(appSource.indexOf('path="/about"')).toBeLessThan(appSource.indexOf('<BootstrapGate>'))
    expect(source('src/pages/about.tsx')).toContain('backButtonReplace')
  })

  it('Collection mutations return to the Collection list without history back', () => {
    expect(source('src/pages/collections/create.tsx')).not.toContain('navigate(-1)')
    expect(source('src/pages/collections/detail.tsx')).not.toContain('navigate(-1)')
  })
})
