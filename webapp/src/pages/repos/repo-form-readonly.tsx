/**
 * 已归档代码库的只读视图
 *
 * 归档即只读：只展示信息卡，动作只有「恢复」与「删除」两段（由外层传入）。
 */
import { Archive, Check, Copy, FolderOpen, GitBranch } from 'lucide-react'
import type { ReactNode } from 'react'
import { FormCard } from '@/components/ui'
import { useClipboard } from '@/hooks/use-clipboard'
import type { Computer } from '@/lib/schemas/computers-api'
import { getComputerLabel } from '@/services/computer-ownership'
import type { RepoConfig } from '@/services/repo-store'
import { formatDateTime } from '@/utils/time-format'
import { CardDivider, InfoRow } from './repo-form-shared'

interface RepoFormReadonlyProps {
  repo: RepoConfig
  archived: boolean
  isEmpty: boolean
  isLocalPath: boolean
  isBuiltin: boolean
  isGitLike: boolean
  typeLabel: string
  /** 电脑下拉的数据源；只读展示用它与 id 拼出电脑名。 */
  computers: Computer[]
  /** 非归档态才可能出现的 Gitea 状态横幅（归档态传 null）。 */
  statusBanner: ReactNode
  restoreSection: ReactNode
  deleteSection: ReactNode
}

export function RepoFormReadonly({
  repo,
  archived,
  isEmpty,
  isLocalPath,
  isBuiltin,
  isGitLike,
  typeLabel,
  computers,
  statusBanner,
  restoreSection,
  deleteSection,
}: RepoFormReadonlyProps) {
  const { copy, copied } = useClipboard()

  return (
    <>
      {archived ? (
        <div className="mx-4 mt-4 flex items-start gap-2.5 rounded-xl bg-muted px-3.5 py-3">
          <Archive size={18} className="mt-0.5 shrink-0 text-muted-foreground" />
          <p className="text-[13px] leading-[19px] text-muted-foreground">
            <span className="font-medium text-foreground">此代码库已归档</span>
            <br />
            不能再新建任务；历史任务和对话仍可查看。
          </p>
        </div>
      ) : (
        statusBanner
      )}
      <FormCard className="mt-4">
        <InfoRow label="归属团队" value={repo.teamName ?? '—'} />
        <CardDivider />
        <InfoRow label="名称" value={repo.name} />
        <CardDivider />
        <InfoRow label="描述" value={repo.description || '—'} />
        <CardDivider />
        <InfoRow label="类型" value={typeLabel} valueIcon={isGitLike ? GitBranch : FolderOpen} />
        {isEmpty ? null : isLocalPath ? (
          <>
            <CardDivider />
            <InfoRow
              label="电脑"
              value={repo.computerId ? getComputerLabel(repo.computerId, computers) : '—'}
            />
            <CardDivider />
            <InfoRow label="本地路径" value={repo.localPath ?? '—'} />
          </>
        ) : isBuiltin ? (
          <>
            <CardDivider />
            <div className="flex min-h-[52px] items-center gap-3 px-4 py-3.5">
              <span className="shrink-0 text-[15px] text-muted-foreground">Gitea 仓库</span>
              <div className="min-w-0 flex-1 text-scroll text-[15px] text-foreground">
                {repo.gitUrl ?? (repo.giteaRepoName ? 'Gitea 仓库不可用' : '创建后自动生成')}
              </div>
              {repo.gitUrl && (
                <button
                  type="button"
                  onClick={() => void copy(repo.gitUrl ?? '')}
                  className="inline-flex shrink-0 items-center gap-1 text-xs text-primary"
                >
                  {copied ? <Check size={12} /> : <Copy size={12} />}
                  {copied ? '已复制' : '复制地址'}
                </button>
              )}
            </div>
            <CardDivider />
            <InfoRow label="分支" value={repo.branch || 'main'} />
          </>
        ) : (
          <>
            <CardDivider />
            {/* 只读展示不能把标签挤成两行：地址单行横向滚动，长地址仍可读全 */}
            <div className="flex min-h-[52px] items-center gap-3 px-4 py-3.5">
              <span className="shrink-0 text-[15px] text-muted-foreground">Git 仓库地址</span>
              <div className="min-w-0 flex-1 text-scroll text-[14px] text-foreground">
                {repo.gitUrl ?? '—'}
              </div>
            </div>
            <CardDivider />
            <InfoRow label="分支" value={repo.branch || 'main'} />
          </>
        )}
        {archived && (
          <>
            <CardDivider />
            <InfoRow
              label="归档时间"
              value={repo.archivedAt === null ? '—' : formatDateTime(repo.archivedAt)}
            />
          </>
        )}
      </FormCard>
      {archived ? restoreSection : null}
      {archived ? deleteSection : null}
    </>
  )
}
