import { accountToEmail } from './account-email.js'

export interface DeviceOwnerIdentity {
  displayName: string
  account: string
}

/**
 * 设备 owner 的 git 提交身份投影。
 *
 * 与 Gitea 配置流程同源：displayName + accountToEmail(account)。owner 行不存在
 * （或查询没取到）时返回空对象，执行上下文不会下发这两个字段。
 */
export function gitIdentityForComputerOwner(owner: DeviceOwnerIdentity | null | undefined): {
  gitUserName?: string
  gitUserEmail?: string
} {
  if (!owner) return {}
  return { gitUserName: owner.displayName, gitUserEmail: accountToEmail(owner.account) }
}
