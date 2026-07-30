import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { PullRequestDetailSheet } from '@/components/tasks/pull-request-detail-sheet'

vi.mock('@/services/agent-client', () => ({
  getClient: () => null,
}))

describe('PullRequestDetailSheet', () => {
  it('identifies the exact clicked pull request in its browser link', () => {
    render(
      <PullRequestDetailSheet
        link={{
          href: 'https://github.com/acme/app/pull/42?tab=checks',
          platform: 'github',
          host: 'github.com',
          repository_path: 'acme/app',
          number: 42,
        }}
        open
        onOpenChange={vi.fn()}
      />,
    )

    expect(screen.getByRole('button', { name: /GitHub · acme\/app #42/ })).toBeInTheDocument()
  })
})
