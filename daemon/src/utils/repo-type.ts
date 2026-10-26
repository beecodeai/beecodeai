/** daemon 认识的代码库来源类型；与 Server 的 repos.repoType CHECK 对齐。 */
export const REPO_TYPES = ['git', 'builtin_gitea', 'local_path', 'empty'] as const
export type RepoType = (typeof REPO_TYPES)[number]

/** git 语义：外部 Git 与内置 Git（Gitea）走同一套 clone / 引用 / init 流程。 */
export function isGitLike(repoType: string): boolean {
  return repoType === 'git' || repoType === 'builtin_gitea'
}
