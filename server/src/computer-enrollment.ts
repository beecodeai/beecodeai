import { randomBytes } from 'node:crypto'
import { eq } from 'drizzle-orm'
import type { ServerOrm } from './db/database.js'
import { computers } from './db/schema.js'
import type { SecretBox } from './secret-box.js'
import { SECRET_AAD } from './secret-fields.js'

/** 注册码有效期。未过期就复用：安装配置多开几次不该反复换码。 */
export const ENROLLMENT_TTL_MS = 24 * 60 * 60 * 1000

type ComputerTransaction = Parameters<Parameters<ServerOrm['transaction']>[0]>[0]

/**
 * 给一台电脑签发注册码（事务内执行，调用方负责锁行与提交）。
 * 两条入口共用：登录后的 computer/installConfig，以及未认领时的 bootstrap/daemonInstallConfig。
 */
export async function issueComputerEnrollmentCode(
  tx: ComputerTransaction,
  computer: {
    id: number
    enrollmentCode: string | null
    enrollmentExpiresAt: number | null
  },
  now: number,
  box: SecretBox,
): Promise<{ enrollmentCode: string; expiresAt: number }> {
  let enrollmentCode: string
  if (
    computer.enrollmentCode !== null &&
    computer.enrollmentExpiresAt !== null &&
    computer.enrollmentExpiresAt > now
  ) {
    enrollmentCode = box.open(SECRET_AAD.computersEnrollmentCode, computer.enrollmentCode)
  } else {
    enrollmentCode = randomBytes(9).toString('base64url')
  }
  const expiresAt = now + ENROLLMENT_TTL_MS
  await tx
    .update(computers)
    .set({
      enrollmentCode: box.seal(SECRET_AAD.computersEnrollmentCode, enrollmentCode),
      enrollmentExpiresAt: expiresAt,
      updatedAt: now,
    })
    .where(eq(computers.id, computer.id))
  return { enrollmentCode, expiresAt }
}
