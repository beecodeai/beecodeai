/**
 * Wire outbound — Ack 标志 schemas
 *
 * Daemon 出参中表示成功的字面量布尔形状。
 * 每个 handler 的 ack 出口用 *Schema.parse() 自校验。
 */

import { z } from 'zod'

export const AckOkSchema = z.object({ ok: z.literal(true) })
export type AckOk = z.infer<typeof AckOkSchema>

export const AckDeletedSchema = z.object({ deleted: z.literal(true) })
export type AckDeleted = z.infer<typeof AckDeletedSchema>

export const AckRenamedSchema = z.object({ renamed: z.literal(true) })
export type AckRenamed = z.infer<typeof AckRenamedSchema>

export const AckTaggedSchema = z.object({ tagged: z.literal(true) })
export type AckTagged = z.infer<typeof AckTaggedSchema>

export const AckReceivedSchema = z.object({ received: z.literal(true) })
export type AckReceived = z.infer<typeof AckReceivedSchema>

export const AckClosedSchema = z.object({ closed: z.literal(true) })
export type AckClosed = z.infer<typeof AckClosedSchema>

export const AckPongSchema = z.object({ pong: z.literal(true) })
export type AckPong = z.infer<typeof AckPongSchema>
