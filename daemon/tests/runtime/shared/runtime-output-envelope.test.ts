/**
 * `RuntimeOutput` 信封守卫：**只有 raw / normalized / rawContentType 三个字段**。
 *
 * 生命周期/框架信号一律走 raw control fact，禁止在信封上加字段
 * （历史教训：turnStarted / continuationPrompt 曾作为信封字段）。
 * 新增信号时这里会失败，提醒先定义 SignalType 而不是加字段。
 */

import { describe, expect, it } from 'vitest'
import {
  continuationRequestedOutput,
  inputConsumedOutput,
  turnStartedOutput,
} from '../../../src/runtime/shared/turn-started'

const ENVELOPE_KEYS = ['normalized', 'raw', 'rawContentType']

describe('runtime output envelope', () => {
  it.each([
    ['turnStartedOutput', turnStartedOutput()],
    ['inputConsumedOutput', inputConsumedOutput('evt:1')],
    ['continuationRequestedOutput', continuationRequestedOutput('next')],
  ])('%s uses exactly the three envelope fields', (_name, output) => {
    expect(Object.keys(output).sort()).toEqual(ENVELOPE_KEYS)
    expect(output.rawContentType).toBe('control_fact')
    expect(output.normalized).toEqual([])
  })

  it.each([
    ['turnStartedOutput', turnStartedOutput(), { type: 'TurnStarted' }],
    [
      'inputConsumedOutput',
      inputConsumedOutput('evt:1'),
      { type: 'InputConsumed', inputId: 'evt:1' },
    ],
    [
      'continuationRequestedOutput',
      continuationRequestedOutput('next'),
      { type: 'ContinuationRequested', text: 'next' },
    ],
  ])('%s carries the signal in raw, not in envelope fields', (_name, output, raw) => {
    expect(output.raw).toEqual(raw)
  })
})
