/**
 * Session 相关类型 — 全部为 B 类，shape 与 SDK 完全等价，直接 re-export SDK 类型。
 *
 * 之前这些都是「写了 zod schema 却从不 .parse()」的伪类型；
 * 真正的运行时校验仅在 wire 入站参数（C 类）处，由 schemas/session-options.ts 负责。
 */

export type {
  ElicitationRequest,
  ForkSessionResult,
  SDKSessionInfo,
  SessionMessage,
} from '@anthropic-ai/claude-agent-sdk'
