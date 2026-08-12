/**
 * Heartbeat handler — ping/pong 心跳
 *
 * 协议 §6.1 daemon/ping → { pong: true }
 */

import type { RpcHandler } from '../rpc'
import { type AckPong, AckPongSchema } from '../schemas/wire-outbound/flags'

export const handlePing: RpcHandler<Record<string, unknown>, AckPong> = async () =>
  AckPongSchema.parse({ pong: true })
