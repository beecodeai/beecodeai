import { describe, expect, it } from 'vitest'
import { giteaRepoName, giteaTeamName, slugName } from '../../src/slug-name.js'

describe('slugName', () => {
  it('把中文转成拼音并用 - 连接', () => {
    expect(slugName('官网', 'repo')).toBe('guan-wang')
    expect(slugName('产品团队', 'team')).toBe('chan-pin-tuan-dui')
    expect(slugName('官网 2期', 'repo')).toBe('guan-wang-2-qi')
    expect(slugName('中文ABC测试', 'repo')).toBe('zhong-wen-abc-ce-shi')
  })

  it('英文与符号归一：小写、非字母数字转 -、合并连续 -', () => {
    expect(slugName('Hello World', 'repo')).toBe('hello-world')
    expect(slugName('a/b:c', 'repo')).toBe('a-b-c')
    expect(slugName('---Web---Site---', 'repo')).toBe('web-site')
  })

  it('空或全符号用 fallback', () => {
    expect(slugName('  ', 'repo')).toBe('repo')
    expect(slugName('   ', 'team')).toBe('team')
    expect(slugName('!!!', 'repo')).toBe('repo')
  })

  it('截断 60 并去掉尾部 -', () => {
    const long = 'a'.repeat(80)
    expect(slugName(long, 'repo')).toHaveLength(60)
    const longWithDash = `${'a'.repeat(59)} 中文`
    const slug = slugName(longWithDash, 'repo')
    expect(slug.length).toBeLessThanOrEqual(60)
    expect(slug.endsWith('-')).toBe(false)
  })

  it('固定 id 后缀且中文可复现', () => {
    expect(giteaRepoName('官网', 123)).toBe('guan-wang-123')
    expect(giteaTeamName('产品团队', 7)).toBe('chan-pin-tuan-dui-7')
  })
})
