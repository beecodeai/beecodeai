/**
 * turn-started — 适配器 → 框架的运行时信号构造器。
 *
 * 信号一律以 raw control fact 形式挂在 RuntimeOutput 的 `raw` 上
 * （`rawContentType: 'control_fact'`），框架在 worker / 进程内 sink 边界按 `raw.type` 识别：
 * - `TurnStarted`：一个 turn 真正开始；框架分配 turnId 并落 durable 事实。
 * - `InputConsumed`：某条输入被真实取队/送达；框架落 durable 回执，driver 据此提交水位。
 * - `ContinuationRequested`：本 turn 终态后要入队的合成 prompt；框架缓存后并入 `TurnEnded`。
 * - `SubagentActivityChanged`：会话是否有活跃后台子代理；回合结束后据此进入
 *   background_running，并让无 turn 时的中断能投递给子代理。
 * - `JobActivityChanged`：会话是否有活跃后台命令（DSH job）；回合结束后据此进入
 *   background_running，并让无 turn 时的中断能投递给后台命令。
 *
 * **不要给 RuntimeOutput 加字段**（历史教训：turnStarted / continuationPrompt 曾作为信封字段）。
 */

import {
  CONTINUATION_REQUESTED,
  INPUT_CONSUMED,
  JOB_ACTIVITY_CHANGED,
  SUBAGENT_ACTIVITY_CHANGED,
  TURN_STARTED,
} from '../../session/control-facts'
import type { RuntimeOutput } from '../interface'

export function turnStartedOutput(): RuntimeOutput {
  return {
    raw: { type: TURN_STARTED },
    normalized: [],
    rawContentType: 'control_fact',
  }
}

export function inputConsumedOutput(inputId: string): RuntimeOutput {
  return {
    raw: { type: INPUT_CONSUMED, inputId },
    normalized: [],
    rawContentType: 'control_fact',
  }
}

export function subagentActivityOutput(active: boolean): RuntimeOutput {
  return {
    raw: { type: SUBAGENT_ACTIVITY_CHANGED, active },
    normalized: [],
    rawContentType: 'control_fact',
  }
}

export function jobActivityOutput(active: boolean): RuntimeOutput {
  return {
    raw: { type: JOB_ACTIVITY_CHANGED, active },
    normalized: [],
    rawContentType: 'control_fact',
  }
}

export function continuationRequestedOutput(text: string): RuntimeOutput {
  return {
    raw: { type: CONTINUATION_REQUESTED, text },
    normalized: [],
    rawContentType: 'control_fact',
  }
}
