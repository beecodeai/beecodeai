import type { Computer } from '@/lib/schemas/computers-api'
import { errorText, isSdkError } from '@/lib/sdk'
import type { HumanUser } from '@/lib/sdk/modules/auth'
import { getClient } from '@/services/agent-client'
import { type ControlPlaneStatus, controlPlane } from '@/services/control-plane'

export type RemoteConnectFailureKind =
  | 'already-configured'
  | 'conflict-mine'
  | 'conflict-other'
  | 'create'
  | 'install'
  | 'removed'
  | 'write'
  | 'start'

/** 一键接入失败：页面只认结论、原始详情和可选的重试 id，不重复判断错误码。 */
export class RemoteConnectError extends Error {
  readonly kind: RemoteConnectFailureKind
  readonly summary: string
  readonly detail: string
  readonly computerId: number | null
  readonly conflictName: string | null
  readonly conflictOwner: string | null

  constructor(input: {
    kind: RemoteConnectFailureKind
    summary: string
    detail: string
    computerId?: number | null
    conflictName?: string | null
    conflictOwner?: string | null
  }) {
    super(input.summary)
    this.name = 'RemoteConnectError'
    this.kind = input.kind
    this.summary = input.summary
    this.detail = input.detail
    this.computerId = input.computerId ?? null
    this.conflictName = input.conflictName ?? null
    this.conflictOwner = input.conflictOwner ?? null
  }
}

export type ConfiguredComputerState =
  | { kind: 'mine' }
  | { kind: 'other'; name: string; id: number; owner: string | null }
  | { kind: 'removed' }
  | { kind: 'other-server'; serverUrl: string | null }
  | { kind: 'unknown' }

export interface ConnectRemoteComputerInput {
  serverUrl: string
  user: HumanUser
  /** install / 写配置 / 启动失败后重试时复用，不重新建电脑。 */
  computerId?: number | null
}

function originOf(url: string | null | undefined): string | null {
  if (!url) return null
  try {
    return new URL(url).origin
  } catch {
    return null
  }
}

export function sameServerOrigin(
  left: string | null | undefined,
  right: string | null | undefined,
): boolean {
  const a = originOf(left)
  const b = originOf(right)
  return a !== null && b !== null && a === b
}

/** 主机名 -> 电脑名。空值/「本机」用「本机」，其余用「本机 · 主机名」。 */
export function computerNameFromHost(hostname: string | null | undefined): string {
  const name = hostname?.trim() ?? ''
  if (!name || name === '本机') return '本机'
  return `本机 · ${name}`
}

function isUnknownOutcome(error: unknown): boolean {
  if (!isSdkError(error)) return false
  return (
    error.code === 'OutcomeUnknown' || error.code === 'Timeout' || error.code === 'NetworkError'
  )
}

function daemonHealthy(status: ControlPlaneStatus | null): boolean {
  if (!status?.output) return false
  try {
    return (JSON.parse(status.output) as { health?: unknown }).health === true
  } catch {
    return false
  }
}

async function listComputers(): Promise<Computer[] | null> {
  const client = getClient()
  if (!client) return null
  try {
    return await client.computer.list()
  } catch {
    return null
  }
}

function createError(error: unknown, summary = '接入没有完成。'): RemoteConnectError {
  return new RemoteConnectError({
    kind: 'create',
    summary,
    detail: errorText(error),
  })
}

function mapCreateError(error: unknown): RemoteConnectError {
  if (isSdkError(error)) {
    if (error.code === 'ReadOnlyAccount')
      return createError(error, '当前账号只有查看权限，不能添加电脑。')
    if (
      error.code === 'AuthenticationRequired' ||
      error.code === 'HumanSessionInvalid' ||
      error.code === 'AccountDisabled'
    )
      return createError(error, '登录已失效，请重新登录。')
    if (error.code === 'PermissionDenied') return createError(error, '当前账号不能添加电脑。')
  }
  return createError(error)
}

async function findConflict(name: string): Promise<Computer | null> {
  const computers = await listComputers()
  if (!computers) return null
  const lower = name.toLowerCase()
  return computers.find((computer) => computer.name.toLowerCase() === lower) ?? null
}

async function findByNameAndOwner(name: string, userId: number): Promise<Computer | null> {
  const computers = await listComputers()
  if (!computers) return null
  const lower = name.toLowerCase()
  return (
    computers.find(
      (computer) => computer.name.toLowerCase() === lower && computer.ownerUserId === userId,
    ) ?? null
  )
}

async function applyDaemonConfig(config: string, computerId: number): Promise<void> {
  try {
    await controlPlane.saveConfig(config)
  } catch (error) {
    throw new RemoteConnectError({
      kind: 'write',
      summary: '接入没有完成。',
      detail: errorText(error),
      computerId,
    })
  }

  const next = await controlPlane.status().catch(() => null)
  if (daemonHealthy(next)) return

  try {
    await controlPlane.startDaemon()
  } catch (error) {
    throw new RemoteConnectError({
      kind: 'start',
      summary: '配置已写入，但接入器没有启动。',
      detail: errorText(error),
      computerId,
    })
  }
}

async function installConfig(computerId: number): Promise<string> {
  const client = getClient()
  if (!client) {
    throw new RemoteConnectError({
      kind: 'install',
      summary: '登录已失效，请重新登录。',
      detail: 'getClient() returned null',
      computerId,
    })
  }
  try {
    const config = await client.computer.installConfig({ id: computerId })
    // 默认项是给别的电脑用的那个地址（resolveInstallOrigin 的结果）。
    return config.installOptions[0]!.daemonInstallConfig
  } catch (error) {
    if (isSdkError(error) && error.code === 'ComputerNotFound') {
      throw new RemoteConnectError({
        kind: 'removed',
        summary: '这台电脑已被移除。',
        detail: errorText(error),
        computerId: null,
      })
    }
    throw new RemoteConnectError({
      kind: 'install',
      summary: '电脑已创建，但没有拿到配置。',
      detail: errorText(error),
      computerId,
    })
  }
}

/**
 * 远程服务器一键接入：未配置时建「本机 · 主机名」，取安装配置并写本机接入器。
 *
 * 只在远程服务器、已登录且可写时调用；不做本机服务自动接入。
 */
export async function connectRemoteComputer(
  input: ConnectRemoteComputerInput,
): Promise<{ computerId: number }> {
  const client = getClient()
  if (!client)
    throw new RemoteConnectError({
      kind: 'create',
      summary: '登录已失效，请重新登录。',
      detail: 'getClient() returned null',
    })
  const status = await controlPlane.status().catch(() => null)
  if (status?.configured) {
    if (sameServerOrigin(status.server_url, input.serverUrl)) {
      throw new RemoteConnectError({
        kind: 'already-configured',
        summary: '这台电脑已经接入服务器。',
        detail: 'daemon is already configured for this server',
      })
    }
    throw new RemoteConnectError({
      kind: 'create',
      summary: '这台电脑接入了另一台服务器，请先离开。',
      detail: `configured server: ${status.server_url ?? 'unknown'}`,
    })
  }

  let name = '本机'
  try {
    name = computerNameFromHost(await controlPlane.deviceName())
  } catch {
    name = '本机'
  }

  let computerId = input.computerId ?? null

  // 重试携带的 id 可能已被删除：重新走创建。
  if (computerId !== null) {
    const config = await installConfig(computerId)
    await applyDaemonConfig(config, computerId)
    return { computerId }
  }

  try {
    const created = await client.computer.create({ name })
    computerId = created.computerId
  } catch (error) {
    if (isSdkError(error) && error.code === 'ObjectAlreadyExists') {
      const conflict = await findConflict(name)
      if (!conflict) {
        throw new RemoteConnectError({
          kind: 'conflict-other',
          summary: `服务器上已有一台「${name}」的电脑。`,
          detail: errorText(error),
          conflictName: name,
          conflictOwner: null,
        })
      }
      const mine = conflict.ownerUserId === input.user.id || input.user.isSuperAdmin
      throw new RemoteConnectError({
        kind: mine ? 'conflict-mine' : 'conflict-other',
        summary: mine
          ? `服务器上已有一台「${name}」的电脑。`
          : `服务器上已有一台「${name}」的电脑，属于「${conflict.ownerDisplayName ?? '其他账号'}」。`,
        detail: errorText(error),
        conflictName: name,
        conflictOwner: conflict.ownerDisplayName,
      })
    }
    if (isUnknownOutcome(error)) {
      const found = await findByNameAndOwner(name, input.user.id)
      if (!found) {
        throw new RemoteConnectError({
          kind: 'create',
          summary: '没有确认电脑是否创建，请重试。',
          detail: errorText(error),
        })
      }
      computerId = found.id
    } else {
      throw mapCreateError(error)
    }
  }

  if (computerId === null) {
    throw new RemoteConnectError({
      kind: 'create',
      summary: '没有确认电脑是否创建，请重试。',
      detail: 'computer id is missing after create',
    })
  }

  const config = await installConfig(computerId)
  await applyDaemonConfig(config, computerId)
  return { computerId }
}

/**
 * 已配置时回读电脑：先比 server_url，再 get；404 / 别人 / 另一台服务器分别返回。
 *
 * 未登录时不回读（没有 human RPC），按正常已接入处理。
 */
export async function readConfiguredComputer(input: {
  status: ControlPlaneStatus
  serverUrl: string
  user: HumanUser | null
}): Promise<ConfiguredComputerState> {
  if (!input.status.configured) return { kind: 'mine' }
  if (!sameServerOrigin(input.status.server_url, input.serverUrl)) {
    return { kind: 'other-server', serverUrl: input.status.server_url }
  }
  if (input.status.computer_id === null) return { kind: 'removed' }
  if (!input.user) return { kind: 'mine' }

  const client = getClient()
  if (!client) return { kind: 'mine' }

  try {
    const computer = await client.computer.get({ id: input.status.computer_id })
    if (computer.ownerUserId === input.user.id || input.user.isSuperAdmin) return { kind: 'mine' }
    return {
      kind: 'other',
      name: computer.name,
      id: computer.id,
      owner: computer.ownerDisplayName,
    }
  } catch (error) {
    if (isSdkError(error) && error.code === 'ComputerNotFound') return { kind: 'removed' }
    return { kind: 'unknown' }
  }
}
