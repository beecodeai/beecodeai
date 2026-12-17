import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { useActionSheetStore } from '@/components/attachment-preview/action-sheet-store'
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
      '变更: 13 提交 · 185 文件（删除 78+） · +5731 / -13997 行',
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

    expect(screen.getByText(/变更: 暂不可用/)).toHaveTextContent(
      '变更: 暂不可用。GitLab API 返回 500 响应未包含可用的变更统计',
    )
    expect(screen.getByText(/变更: 暂不可用/)).toHaveClass('break-words')
  })

  it('桌面端合并条件链接右键弹应用内链接面板', () => {
    ;(globalThis as { isTauri?: boolean }).isTauri = true
    try {
      render(
        <SnapshotView
          snapshot={{
            ...snapshot,
            mergeConditions: [
              { level: 'success', text: 'CI checks', url: 'https://ci.example.test/run/1' },
            ],
          }}
        />,
      )
      const link = screen.getByText('CI checks')

      fireEvent.contextMenu(link)

      expect(useActionSheetStore.getState().target).toEqual({
        kind: 'link',
        href: 'https://ci.example.test/run/1',
        label: 'CI checks',
        actions: ['copy-link', 'open-in-browser'],
      })
      expect(useActionSheetStore.getState().anchor).toBe(link.closest('a'))
    } finally {
      delete (globalThis as { isTauri?: boolean }).isTauri
      useActionSheetStore.getState().close()
    }
  })

  it('弹层内合并条件链接右键走居中对话框，不贴 Modal 内触发元素', () => {
    ;(globalThis as { isTauri?: boolean }).isTauri = true
    try {
      render(
        <div role="dialog">
          <SnapshotView
            snapshot={{
              ...snapshot,
              mergeConditions: [
                { level: 'success', text: 'CI checks', url: 'https://ci.example.test/run/1' },
              ],
            }}
          />
        </div>,
      )
      const link = screen.getByText('CI checks')

      fireEvent.contextMenu(link)

      expect(useActionSheetStore.getState().target).toMatchObject({
        kind: 'link',
        href: 'https://ci.example.test/run/1',
      })
      expect(useActionSheetStore.getState().anchor).toBeNull()
    } finally {
      delete (globalThis as { isTauri?: boolean }).isTauri
      useActionSheetStore.getState().close()
    }
  })
})
