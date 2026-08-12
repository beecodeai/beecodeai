/**
 * Control 协议返回类型 — 从 SDK re-export
 *
 * 这些类型属于 SDK 透传响应，daemon 不深校；类型来源唯一权威是 SDK。
 */

export type {
  RewindFilesResult,
  SDKControlGetContextUsageResponse,
  SDKControlInitializeResponse,
  SDKControlReadFileResponse,
  SDKControlReloadPluginsResponse,
} from '@anthropic-ai/claude-agent-sdk'
