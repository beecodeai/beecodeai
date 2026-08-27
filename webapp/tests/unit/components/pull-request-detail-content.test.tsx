import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { SnapshotView } from '@/components/tasks/pull-request-detail-content'
import type { PullRequestSnapshot } from '@/lib/schemas/pull-request'

const snapshot: PullRequestSnapshot = {
  title: 'Large PR',
  state: 'open',
  author: 'dev',
  isDraft: false,
  head: { label: 'feature', sha: 'abc1234' },
  base: { label: 'main' },
  updatedAt: 1,
  mergeable: true,
  mergeState: 'mergeable',
  mergeConditions: [],
  changeSummary: {
    status: 'available',
    commitCount: 13,
    changedFileCount: 185,
    deletedFileCount: 78,
    addedLineCount: 5731,
    deletedLineCount: 13997,
    lowerBoundFields: ['deletedFileCount'],
  },
  lastRefreshedAt: 1,
}

describe('pull request change summary', () => {
  it('keeps exact totals and marks only lower-bound fields with a plus sign', () => {
    render(<SnapshotView snapshot={snapshot} />)

    expect(screen.getByText(/13 提交 · 185 文件/)).toHaveTextContent(
      '变更: 13 提交 · 185 文件（删除 78+） · 新增 5731 / 删除 13997 行',
    )
  })

  it('replaces the summary with a wrapping unavailable reason', () => {
    render(
      <SnapshotView
        snapshot={{
          ...snapshot,
          changeSummary: {
            status: 'unavailable',
            reason: 'GitLab API 返回 500\n响应未包含可用的变更统计',
          },
        }}
      />,
    )

    expect(screen.getByText('变更: 暂不可用')).toBeInTheDocument()
    expect(screen.getByText(/GitLab API 返回 500/)).toHaveClass(
      'whitespace-pre-wrap',
      'break-words',
    )
  })
})
