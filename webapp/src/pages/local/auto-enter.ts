import { type ServerHealth, serverHealthState } from '@/lib/sdk/modules/server'

/**
 * 本机页要不要自动进业务。
 *
 * 只在「服务在跑、且没有它自己不可用的证据」时进：health 说没就绪（数据库不可用等），
 * 或者连续两次连不上，就停在本机页让人看见原因。否则会被推进业务、立刻又被推回本机页，
 * 两个页面来回跳，用户只看到一直转圈。
 */
export function shouldAutoEnterProduct(input: {
  standalone: boolean
  runtimeStatus: string
  serverState: string
  health: ServerHealth | null
  healthFailing: boolean
  loopbackUrl: string | null
}): boolean {
  if (!input.standalone) return false
  if (input.serverState !== 'running') return false
  if (input.runtimeStatus !== 'setup' && input.runtimeStatus !== 'error') return false
  if (input.healthFailing) return false
  if (input.health && serverHealthState(input.health) !== 'ready') return false
  return input.loopbackUrl !== null
}
