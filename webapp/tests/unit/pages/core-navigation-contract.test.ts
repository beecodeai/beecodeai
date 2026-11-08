import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

function source(path: string): string {
  return readFileSync(resolve(process.cwd(), path), 'utf8')
}

describe('APK core route parent contracts', () => {
  it('declares every verified product parent explicitly', () => {
    const contracts = new Map([
      ['src/pages/teams/list.tsx', 'backButton="/home?tab=profile"'],
      ['src/pages/teams/form.tsx', 'backButton="/teams"'],
      ['src/pages/performance/index.tsx', 'backButton="/home?tab=profile"'],
      ['src/pages/admin.tsx', 'backButton="/home?tab=profile"'],
      ['src/pages/account-detail.tsx', 'backButton="/account"'],
      ['src/pages/performance/model-detail.tsx', 'backButton="/performance"'],
      ['src/pages/agents/list.tsx', 'backButton="/home?tab=profile"'],
      ['src/pages/agents/form.tsx', 'backButton="/agents"'],
      ['src/pages/memories/list.tsx', 'backButton={'],
      ['src/components/tasks/task-detail-header.tsx', "backTarget = '/home'"],
    ])
    for (const [path, contract] of contracts) expect(source(path), path).toContain(contract)
  })

  it('keeps the About page under the persistent runtime shell and outside the bootstrap gate', () => {
    const appSource = source('src/App.tsx')
    expect(source('src/pages/profile.tsx')).toContain('label="关于·下载"')
    expect(source('src/pages/profile.tsx')).toContain("go('/about')")
    expect(appSource).toContain('path="/about"')
    expect(appSource).toContain('path="/version"')
    expect(appSource.indexOf('<BrowserRouter>')).toBeLessThan(appSource.indexOf('<AppController>'))
    expect(appSource.indexOf('<AppController>')).toBeLessThan(appSource.indexOf('<PlatformShell>'))
    expect(appSource.indexOf('<PlatformShell>')).toBeLessThan(appSource.indexOf('<AppRoutes />'))
    expect(appSource.indexOf('path="/about"')).toBeLessThan(appSource.indexOf('<BootstrapGate>'))
    expect(source('src/pages/about.tsx')).toContain('backButtonReplace')
  })

  it('系统管理子页用默认返回（回上一屏），不写死父级', () => {
    for (const path of [
      'src/pages/git-config.tsx',
      'src/pages/search-management.tsx',
      'src/pages/audit-log.tsx',
    ]) {
      // 不带路径 = navigate(-1)：和系统返回键同一条历史后退。写死路径会把「返回」变成打开新页面，
      // 之后按系统返回键会弹回刚离开的子页。
      expect(source(path), path).toMatch(/<PageHeader[^>]*\sbackButton(?=[\s/>])/)
    }
  })

  it('Team mutations do not use history back', () => {
    expect(source('src/pages/teams/form.tsx')).not.toContain('navigate(-1)')
  })
})
