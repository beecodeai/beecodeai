/**
 * 状态机公共工具函数
 *
 * 所有函数接受 SessionData + StateMachineContext（Zustand store 的 Immer draft）。
 */
import type {
  AssistantResponse,
  SessionData,
  StateMachineContext,
  Turn,
} from '@/services/chat-agent-data.js'

/** 生成同一次构建内唯一且稳定的 ID */
export function nextId(ctx: StateMachineContext, prefix: string): string {
  ctx.idCounter += 1
  return `${prefix}-${ctx.idCounter}`
}

/** 获取当前 turn（最新的 turn） */
export function getCurrentTurn(session: SessionData): Turn | undefined {
  return session.turns[session.turns.length - 1]
}

/** 确保 turn 有 assistantResponse，如果没有则创建 */
export function ensureAssistantResponse(
  turn: Turn,
  _session: SessionData,
  ctx: StateMachineContext,
): AssistantResponse {
  if (!turn.assistantResponse) {
    turn.assistantResponse = {
      id: nextId(ctx, 'asst'),
      blocks: [],
      status: 'streaming',
      startedAt: Date.now(),
    }
  }
  return turn.assistantResponse
}

/** 创建 orphan turn（无前序用户输入）并加入 session */
export function createOrphanTurn(session: SessionData, ctx: StateMachineContext): Turn {
  const turn: Turn = {
    id: nextId(ctx, 'turn'),
    createdAt: Date.now(),
  }
  session.turns.push(turn)
  return turn
}

/** 获取当前 turn，如果不存在则创建 orphan turn */
export function getOrCreateCurrentTurn(session: SessionData, ctx: StateMachineContext): Turn {
  return getCurrentTurn(session) || createOrphanTurn(session, ctx)
}

// Re-export factory functions
export { createInitialSessionData, createInitialSMContext } from '@/services/chat-agent-data.js'
