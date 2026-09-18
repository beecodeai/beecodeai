/**
 * Durable, cgroup and cross-session evidence assertions for the Claude isolation verifier.
 *
 * All checks read only observable artifacts: the per-Session Message Store, the
 * Session cgroup directory and `/proc`. Nothing is inferred from in-memory state.
 */
import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { SessionMessage } from '../../src/session/message-store/types'

/**
 * Provider credentials must never appear in the Worker root process environment:
 * Claude gets its provider config from the Worker bootstrap payload, and the login
 * environment collector only whitelists HOME/USER/SHELL/PATH/LANG/LC_*.
 */
const PROVIDER_ENV_KEYS = [
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_MODEL',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'OPENAI_MODEL',
  'CLAUDE_CODE_OAUTH_TOKEN',
] as const

function readProcessEnvironment(pid: number): string[] {
  return readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0')
}

/** Finds the Worker root process (not the gate) inside the Session cgroup. */
export function findWorkerRootPid(cgroupPath: string): number {
  const pids = readFileSync(join(cgroupPath, 'cgroup.procs'), 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map(Number)
  const workerPid = pids.find((pid) => {
    try {
      const command = readFileSync(`/proc/${pid}/cmdline`, 'utf8').replaceAll('\0', ' ')
      return command.includes('__internal worker') && !command.includes('worker-gate')
    } catch {
      return false
    }
  })
  assert(workerPid, `Worker root process missing from cgroup ${cgroupPath}`)
  return workerPid
}

export function assertWorkerRootEnvironmentIsolated(cgroupPath: string): number {
  const workerPid = findWorkerRootPid(cgroupPath)
  const environment = readProcessEnvironment(workerPid)
  for (const key of PROVIDER_ENV_KEYS) {
    assert(
      !environment.some((entry) => entry.startsWith(`${key}=`)),
      `Worker root process ${workerPid} leaked provider env ${key}`,
    )
  }
  return workerPid
}

export interface SessionIsolationEvidence {
  label: string
  messages: SessionMessage[]
  ownMarker: string
  otherMarker: string
  ownWorkdir: string
  otherWorkdir: string
  ownProviderLabel: string
  otherProviderLabel: string
}

/**
 * A Session must only observe its own settings marker, workdir and provider label.
 * The reverse direction (A cannot read B) is asserted by invoking this for both Sessions.
 */
export function assertSessionIsIsolated(evidence: SessionIsolationEvidence): void {
  const serialized = JSON.stringify(evidence.messages)
  assert(
    serialized.includes(evidence.ownMarker),
    `session ${evidence.label} probe did not report its own CLAUDE_SESSION_MARKER`,
  )
  assert(
    !serialized.includes(evidence.otherMarker),
    `session ${evidence.label} leaked the other session CLAUDE_SESSION_MARKER`,
  )
  assert(
    serialized.includes(evidence.ownWorkdir),
    `session ${evidence.label} probe did not report its own workdir`,
  )
  assert(
    !serialized.includes(evidence.otherWorkdir),
    `session ${evidence.label} leaked the other session workdir`,
  )
  assert(
    serialized.includes(evidence.ownProviderLabel),
    `session ${evidence.label} did not complete a turn through its own provider`,
  )
  assert(
    !serialized.includes(evidence.otherProviderLabel),
    `session ${evidence.label} completed a turn through the other session provider`,
  )
}

function isResultMessage(message: SessionMessage): boolean {
  return (
    message.kind === 'raw' &&
    message.contentType === 'sdk_message' &&
    (message.content as { type?: unknown } | null)?.type === 'result'
  )
}

function isTurnEndedFact(message: SessionMessage): boolean {
  return (
    message.kind === 'raw' &&
    message.contentType === 'control_fact' &&
    (message.content as { type?: unknown } | null)?.type === 'TurnEnded'
  )
}

export interface DurableCloseEvidence {
  label: string
  messages: SessionMessage[]
  maxSeq: number
  /** maxSeq captured right before the session was closed mid-turn. */
  activeCloseBoundary: number
}

/**
 * Closing an active Session must leave a durable single terminal fact at the final
 * watermark and exactly one aborted turn result + TurnEnded fact after the boundary.
 * The normalized terminal type is the Pascal `SessionTerminated` fact; the legacy
 * `session_terminated` spelling is only a control-fact alias.
 */
export function assertDurableClose(evidence: DurableCloseEvidence): void {
  const terminals = evidence.messages.filter(
    (message) => message.kind === 'normalized' && message.contentType === 'SessionTerminated',
  )
  assert.equal(
    terminals.length,
    1,
    `session ${evidence.label} expected exactly one SessionTerminated, got ${terminals.length}`,
  )
  assert.equal(
    terminals[0]?.seq,
    evidence.maxSeq,
    `session ${evidence.label} SessionTerminated is not the final watermark`,
  )

  const afterBoundary = evidence.messages.filter(
    (message) => message.seq > evidence.activeCloseBoundary,
  )
  assert.equal(
    afterBoundary.filter(isResultMessage).length,
    1,
    `session ${evidence.label} active close did not persist exactly one SDK result`,
  )
  assert.equal(
    afterBoundary.filter(isTurnEndedFact).length,
    1,
    `session ${evidence.label} active close did not persist exactly one TurnEnded fact`,
  )
}
