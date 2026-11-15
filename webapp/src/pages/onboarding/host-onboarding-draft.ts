import { useSyncExternalStore } from 'react'
import type { ModelApi } from '@/lib/schemas/provider-api'

export type HostOnboardingTab = 'deepseek' | 'other'
export type HostProtocol = 'anthropic.messages' | 'openai.chat'

export interface HostOnboardingDraft {
  rowType: string | null
  tab: HostOnboardingTab
  apiKey: string
  anthropicUrl: string
  openaiUrl: string
  modelId: string
  protocol: HostProtocol
}

const EMPTY: HostOnboardingDraft = {
  rowType: null,
  tab: 'deepseek',
  apiKey: '',
  anthropicUrl: '',
  openaiUrl: '',
  modelId: '',
  protocol: 'anthropic.messages',
}

/**
 * 主机首跑表单的内存草稿：组件外保存，React 子树重挂后还能恢复。
 * 只存在 JS 内存，不写 localStorage/sessionStorage，也不落盘；成功/退出时清空。
 */
export const hostOnboardingDraft: HostOnboardingDraft = { ...EMPTY }

export function resetHostOnboardingDraft(): void {
  Object.assign(hostOnboardingDraft, EMPTY)
}

export function isHostProtocol(value: ModelApi): value is HostProtocol {
  return value === 'anthropic.messages' || value === 'openai.chat'
}

export type HostRunStatus = 'idle' | 'creating' | 'created'

export interface HostOnboardingRun {
  status: HostRunStatus
  agentId: number | null
}

let run: HostOnboardingRun = { status: 'idle', agentId: null }
const runListeners = new Set<() => void>()

function updateRun(next: HostOnboardingRun): void {
  run = next
  for (const listener of runListeners) listener()
}

export function getHostOnboardingRun(): HostOnboardingRun {
  return run
}

function subscribeRun(listener: () => void): () => void {
  runListeners.add(listener)
  return () => runListeners.delete(listener)
}

/** 组件外创建状态；用 useSyncExternalStore 订阅，重挂后仍能拿到最新状态。 */
export function useHostOnboardingRun(): HostOnboardingRun {
  return useSyncExternalStore(subscribeRun, getHostOnboardingRun, getHostOnboardingRun)
}

export function beginHostOnboardingRun(): boolean {
  if (run.status !== 'idle') return false
  updateRun({ status: 'creating', agentId: run.agentId })
  return true
}

export function failHostOnboardingRun(): void {
  // 已经建出 agent 但后续步骤失败时保留 agentId，重试/重挂不能再建第二个。
  updateRun({ status: 'idle', agentId: run.agentId })
}

export function completeHostOnboardingRun(agentId: number): void {
  updateRun({ status: 'created', agentId })
}

export function resetHostOnboardingRun(): void {
  updateRun({ status: 'idle', agentId: null })
}
