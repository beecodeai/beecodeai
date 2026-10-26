import { pinyin } from 'pinyin-pro'

/**
 * Gitea 对象名：拼音 slug + 固定本地 id 后缀。
 *
 * 规则（设计 v8 §四）：
 * - 中文转拼音（不带声调，连续非中文原样保留），转小写；
 * - 非 [a-z0-9] 一律转 '-'，连续 '-' 合并，去首尾；
 * - 截断 60（给 '-' + id 留空间，Gitea 上限 100）；
 * - 结果为空用 fallback（repo / team），保证名字非空。
 *
 * Gitea 团队名 / 仓库名只接受 ASCII 字母数字与 - . 等，所以中文必须在这里转掉；
 * 名字里固定带本地 id，映射唯一，不依赖冲突回退。
 */
const MAX_SLUG_LENGTH = 60

export function slugName(input: string, fallback: 'repo' | 'team'): string {
  const romanized = pinyin(input.trim(), { toneType: 'none', nonZh: 'consecutive' })
  const slug = romanized
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, MAX_SLUG_LENGTH)
    .replace(/-+$/, '')
  return slug === '' ? fallback : slug
}

/** Gitea 仓库名：slug(代码库显示名)-<repos.id>。 */
export function giteaRepoName(name: string, repoId: number): string {
  return `${slugName(name, 'repo')}-${repoId}`
}

/** Gitea 团队名：slug(团队名)-<teams.id>。 */
export function giteaTeamName(name: string, teamId: number): string {
  return `${slugName(name, 'team')}-${teamId}`
}
