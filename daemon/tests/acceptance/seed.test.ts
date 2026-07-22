import { describe, expect, it } from 'vitest'
import { UI_TASK_FIXTURE } from './seed'

describe('webapp acceptance fixture', () => {
  it('is a non-LLM task attached to the UI-visible git repo', () => {
    expect(UI_TASK_FIXTURE).toEqual({
      id: 'acc-ui-task',
      num: 1,
      repoId: 'acc-ui-repo',
      title: 'Acceptance UI task',
      description: 'Non-LLM fixture for webapp acceptance tests',
      stage: 'discussing',
    })
  })
})
