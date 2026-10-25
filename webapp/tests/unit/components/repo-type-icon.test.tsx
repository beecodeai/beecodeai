import { render } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { RepoTypeIcon, TYPE_ICON_COLOR } from '@/components/repo-type-icon'

describe('RepoTypeIcon', () => {
  it('covers every repo type with a color', () => {
    expect(Object.keys(TYPE_ICON_COLOR).sort()).toEqual([
      'builtin_gitea',
      'empty',
      'git',
      'local_path',
    ])
    expect(TYPE_ICON_COLOR.builtin_gitea).toBeTruthy()
  })

  it('uses the git branch icon for builtin_gitea', () => {
    const { container } = render(<RepoTypeIcon type="builtin_gitea" />)
    expect(container.querySelector('.lucide-git-branch')).toBeInTheDocument()
    expect(container.querySelector('.lucide-folder-open')).not.toBeInTheDocument()
  })

  it('keeps local_path and empty on the folder icon', () => {
    for (const type of ['local_path', 'empty'] as const) {
      const { container } = render(<RepoTypeIcon type={type} />)
      expect(container.querySelector('.lucide-folder-open')).toBeInTheDocument()
    }
  })
})
