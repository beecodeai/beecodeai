import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const source = readFileSync('src/pages/tasks/list.tsx', 'utf8')

describe('首页团队切换契约', () => {
  it('只有左上角抽屉，不再有平铺 chip 行', () => {
    expect(source).not.toContain('团队 chip')
    expect(source).not.toContain('aria-pressed={isActive}')
    expect(source).toContain('切换团队')
    // 虚拟团队 id 也要有标题，否则新装首屏/切到「我的」会显示「全部任务」
    expect(source).toContain('activeTeamId === MINE_TEAM_ID')
    expect(source).toContain('? MINE_TEAM_NAME')
  })

  it('抽屉包含我的/全部任务/创建团队，且没有清单文案', () => {
    expect(source).toContain('{ id: MINE_TEAM_ID, name: MINE_TEAM_NAME }')
    // 名称走 team-store 的常量，不再写死「全部任务」
    expect(source).toContain('{ id: DEFAULT_TEAM_ID, name: DEFAULT_TEAM_NAME }')
    expect(source).toContain('创建团队')
    expect(source).not.toContain('创建清单')
    expect(source).not.toContain('切换清单')
  })
})
