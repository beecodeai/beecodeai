import { useSyncExternalStore } from 'react'
import type { ModelApi } from '@/lib/schemas/provider-api'

export type HostOnboardingTab = 'deepseek' | 'other'
export type HostProtocol = 'anthropic.messages' | 'openai.chat' | 'google.generative-ai'

export interface HostOnboardingDraft {
  rowType: string | null
  tab: HostOnboardingTab
  apiKey: string
  anthropicUrl: string
  openaiUrl: string
  geminiUrl: string
  modelId: string
  protocol: HostProtocol
}

const EMPTY: HostOnboardingDraft = {
  rowType: null,
  tab: 'deepseek',
  apiKey: '',
  anthropicUrl: '',
  openaiUrl: '',
  geminiUrl: '',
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
  return (
    value === 'anthropic.messages' || value === 'openai.chat' || value === 'google.generative-ai'
  )
}

export type HostRunStatus = 'idle' | 'creating' | 'created'

export interface HostOnboardingRun {
  status: HostRunStatus
  agentId: number | null
  /** 收尾交接：智能体已写进 store、尚未切到对话，用它挡住首跑门槛，避免闪出任务列表。 */
  handoff: boolean
}

let run: HostOnboardingRun = { status: 'idle', agentId: null, handoff: false }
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
  updateRun({ ...run, status: 'creating', handoff: false })
  return true
}

export function failHostOnboardingRun(): void {
  // 已经建出 agent 但后续步骤失败时保留 agentId，重试/重挂不能再建第二个。
  updateRun({ ...run, status: 'idle', handoff: false })
}

export function completeHostOnboardingRun(agentId: number): void {
  updateRun({ ...run, status: 'created', agentId })
}

export function resetHostOnboardingRun(): void {
  updateRun({ status: 'idle', agentId: null, handoff: false })
}

/** 进入收尾交接：保持首跑页挂载，直到切到对话那一次导航发生。 */
export function beginHostOnboardingHandoff(): void {
  if (!run.handoff) updateRun({ ...run, handoff: true })
}

/** 交接结束（已切到对话 / 首跑页卸载 / 流程失败）。 */
export function endHostOnboardingHandoff(): void {
  if (run.handoff) updateRun({ ...run, handoff: false })
}
