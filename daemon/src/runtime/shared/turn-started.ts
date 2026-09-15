/**
 * turn-started — 「turn 真正开始」的 framework envelope。
 *
 * 只有 Runtime adapter 在真正开始一个 turn 的位置产出它：
 * - 排队型 runtime 在从自己的输入队列取出输入、即将发起上游调用时产出（不能提前到输入被接受时）；
 * - 由 prompt() 驱动、接受即开始的 runtime 不做处理（worker 依据 `started-turn` 产出同一事实）。
 *
 * worker 路径据此落 `TurnStarted` 事实；进程内（Route S）路径据此直接推进状态。
 */

import { TURN_STARTED } from '../../session/control-facts'
import type { RuntimeOutput } from '../interface'

export function turnStartedOutput(): RuntimeOutput {
  return {
    raw: { type: TURN_STARTED },
    normalized: [],
    rawContentType: 'control_fact',
    turnStarted: true,
  }
}
