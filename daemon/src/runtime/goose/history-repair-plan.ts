import { Database } from 'bun:sqlite'
import { toSDKMessage } from '../types'
import { convertSessionUpdate } from './converter'
import {
  assertColumns,
  isRecord,
  type NativeToolPair,
  only,
  parseJson,
  sha256,
} from './history-repair-support'

export interface RepairRow {
  kind: 'tool_use' | 'tool_result'
  seq: number
  refSeq: number
  toolCallId: string
  beforeSha256: string
  afterSha256: string
}

export interface PlannedUpdate extends RepairRow {
  beforeContent: string
  afterContent: string
}

interface MessageRow {
  seq: number
  kind: string
  contentType: string
  refSeq: number | null
  content: string
}

export function planMessageStoreUpdates(
  messageStorePath: string,
  nativeTools: Map<string, NativeToolPair>,
): PlannedUpdate[] {
  const db = new Database(messageStorePath, { readonly: true, strict: true })
  try {
    assertColumns(db, 'messages', [
      'seq',
      'runtimeType',
      'kind',
      'contentType',
      'refSeq',
      'content',
    ])
    const rows = db
      .prepare(
        "SELECT seq, kind, contentType, refSeq, content FROM messages WHERE runtimeType = 'goose' ORDER BY seq",
      )
      .all() as MessageRow[]
    const rawCalls = new Map<string, MessageRow[]>()
    const finalUpdates = new Map<string, MessageRow[]>()
    const children = new Map<number, MessageRow[]>()
    indexBeeRows(rows, rawCalls, finalUpdates, children)

    const planned: PlannedUpdate[] = []
    for (const [toolCallId, updateRows] of finalUpdates) {
      const resultRow = onlyChild(updateRows, children, toolCallId, 'tool_result')
      if (!isEmptyToolResult(resultRow.content, toolCallId)) continue
      const callRow = only(rawCalls.get(toolCallId), `Bee tool call ${toolCallId}`)
      const useRow = onlyChild([callRow], children, toolCallId, 'tool_use')
      const native = nativeTools.get(toolCallId)
      if (!native) throw new Error(`Goose toolCallId ${toolCallId} is missing`)
      const rawCall = parseJson(callRow.content, `Bee tool call ${toolCallId}`)
      if (!isRecord(rawCall)) throw new Error(`Bee tool call ${toolCallId} is invalid`)
      assertNativeRequestMatches(rawCall, native.request, toolCallId)
      const desiredUse = only(convertSessionUpdate(rawCall), `converted tool use ${toolCallId}`)
      const desiredResult = convertNativeResult(native.response, toolCallId)
      addPlannedUpdate(
        planned,
        useRow,
        toolCallId,
        'tool_use',
        JSON.stringify(toSDKMessage(desiredUse)),
      )
      addPlannedUpdate(
        planned,
        resultRow,
        toolCallId,
        'tool_result',
        JSON.stringify(toSDKMessage(desiredResult)),
      )
    }
    return planned.sort((a, b) => a.seq - b.seq)
  } finally {
    db.close()
  }
}

export function readRepairCandidateIds(messageStorePath: string): Set<string> {
  const db = new Database(messageStorePath, { readonly: true, strict: true })
  try {
    assertColumns(db, 'messages', [
      'seq',
      'runtimeType',
      'kind',
      'contentType',
      'refSeq',
      'content',
    ])
    const rows = db
      .prepare(
        "SELECT seq, kind, contentType, refSeq, content FROM messages WHERE runtimeType = 'goose' ORDER BY seq",
      )
      .all() as MessageRow[]
    const rawCalls = new Map<string, MessageRow[]>()
    const finalUpdates = new Map<string, MessageRow[]>()
    const children = new Map<number, MessageRow[]>()
    indexBeeRows(rows, rawCalls, finalUpdates, children)

    const candidates = new Set<string>()
    for (const [toolCallId, updateRows] of finalUpdates) {
      const resultRow = onlyChild(updateRows, children, toolCallId, 'tool_result')
      if (isEmptyToolResult(resultRow.content, toolCallId)) candidates.add(toolCallId)
    }
    return candidates
  } finally {
    db.close()
  }
}

function indexBeeRows(
  rows: MessageRow[],
  rawCalls: Map<string, MessageRow[]>,
  finalUpdates: Map<string, MessageRow[]>,
  children: Map<number, MessageRow[]>,
): void {
  for (const row of rows) {
    if (row.kind === 'normalized' && row.refSeq !== null) {
      addMappedRow(children, row.refSeq, row)
      continue
    }
    if (row.kind !== 'raw') continue
    const content = parseJson(row.content, `Bee raw row ${row.seq}`)
    if (!isRecord(content) || typeof content.toolCallId !== 'string') continue
    if (content.sessionUpdate === 'tool_call') addMappedRow(rawCalls, content.toolCallId, row)
    if (
      content.sessionUpdate === 'tool_call_update' &&
      (content.status === 'completed' || content.status === 'failed')
    ) {
      addMappedRow(finalUpdates, content.toolCallId, row)
    }
  }
}

function convertNativeResult(response: Record<string, unknown>, toolCallId: string) {
  const toolResult = response.toolResult
  if (!isRecord(toolResult) || toolResult.status !== 'success' || !isRecord(toolResult.value)) {
    throw new Error(`Goose tool response ${toolCallId} is incomplete`)
  }
  const value = toolResult.value
  if (!Array.isArray(value.content) || typeof value.isError !== 'boolean') {
    throw new Error(`Goose tool response ${toolCallId} has unsupported content`)
  }
  return only(
    convertSessionUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId,
      status: value.isError ? 'failed' : 'completed',
      content: value.content,
    }),
    `converted tool result ${toolCallId}`,
  )
}

function assertNativeRequestMatches(
  rawCall: Record<string, unknown>,
  request: Record<string, unknown>,
  toolCallId: string,
): void {
  const toolCall = request.toolCall
  const meta = request._meta
  if (!isRecord(toolCall) || toolCall.status !== 'success' || !isRecord(toolCall.value)) {
    throw new Error(`Goose tool request ${toolCallId} is incomplete`)
  }
  const value = toolCall.value
  const rawMeta = rawCall._meta
  const gooseMeta = isRecord(rawMeta) ? rawMeta.goose : undefined
  const rawIdentity = isRecord(gooseMeta) ? gooseMeta.toolCall : undefined
  const nativeExtension = isRecord(meta) ? meta.goose_extension : undefined
  if (
    !isRecord(rawIdentity) ||
    rawIdentity.toolName !== value.name ||
    rawIdentity.extensionName !== nativeExtension ||
    JSON.stringify(rawCall.rawInput ?? {}) !== JSON.stringify(value.arguments ?? {})
  ) {
    throw new Error(`Goose and Bee tool request ${toolCallId} conflict`)
  }
}

function onlyChild(
  parents: MessageRow[],
  children: Map<number, MessageRow[]>,
  toolCallId: string,
  kind: 'tool_use' | 'tool_result',
): MessageRow {
  const parent = only(parents, `Bee ${kind} raw ${toolCallId}`)
  const child = only(children.get(parent.seq), `Bee ${kind} normalized ${toolCallId}`)
  if (child.contentType !== 'sdk_message')
    throw new Error(`Bee ${kind} ${toolCallId} is not SDKMessage`)
  return child
}

function isEmptyToolResult(content: string, toolCallId: string): boolean {
  const parsed = parseJson(content, `Bee tool result ${toolCallId}`)
  const block = sdkContentBlock(parsed, 'tool_result', toolCallId)
  if (block.tool_use_id !== toolCallId) throw new Error(`Bee tool result ${toolCallId} conflicts`)
  return block.content === '' || (Array.isArray(block.content) && block.content.length === 0)
}

function sdkContentBlock(
  value: unknown,
  expectedType: 'tool_use' | 'tool_result',
  toolCallId: string,
): Record<string, unknown> {
  if (!isRecord(value) || !isRecord(value.message) || !Array.isArray(value.message.content)) {
    throw new Error(`Bee ${expectedType} ${toolCallId} has invalid SDKMessage shape`)
  }
  const blocks = value.message.content.filter(
    (block): block is Record<string, unknown> => isRecord(block) && block.type === expectedType,
  )
  return only(blocks, `Bee ${expectedType} block ${toolCallId}`)
}

function addPlannedUpdate(
  planned: PlannedUpdate[],
  row: MessageRow,
  toolCallId: string,
  kind: 'tool_use' | 'tool_result',
  afterContent: string,
): void {
  sdkContentBlock(
    row.content ? parseJson(row.content, `Bee ${kind} ${toolCallId}`) : null,
    kind,
    toolCallId,
  )
  if (row.content === afterContent) return
  planned.push({
    kind,
    seq: row.seq,
    refSeq: row.refSeq as number,
    toolCallId,
    beforeSha256: sha256(row.content),
    afterSha256: sha256(afterContent),
    beforeContent: row.content,
    afterContent,
  })
}

function addMappedRow<K>(map: Map<K, MessageRow[]>, key: K, row: MessageRow): void {
  const values = map.get(key) ?? []
  values.push(row)
  map.set(key, values)
}
