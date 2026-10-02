import { describe, expect, it } from 'vitest'
import { SdkError } from '@/lib/sdk/errors.js'
import { getTriggerErrorMessage } from '@/utils/trigger-error.js'

describe('getTriggerErrorMessage', () => {
  it('maps recurring trigger failures by stable Server error code', () => {
    expect(
      getTriggerErrorMessage(
        new SdkError('Task already has an active run', 409, 'RunAlreadyActive'),
      ),
    ).toBe('任务仍在执行中，本次未触发（错误码：RunAlreadyActive）')
    expect(getTriggerErrorMessage(new SdkError('Task not found', 404, 'ObjectNotFound'))).toBe(
      '任务不存在（错误码：ObjectNotFound）',
    )
  })
})
