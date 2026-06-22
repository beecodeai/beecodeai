/**
 * Anthropic Beta API 流式事件 zod schema
 *
 * 完整定义 BetaRawMessageStreamEvent 及其所有子类型。
 * 用于 SDKPartialAssistantMessageSchema 的 event 字段。
 */

import { z } from 'zod'

// ─── 基础枚举 ───────────────────────────────────────────────────────

const BetaStopReasonSchema = z.enum([
  'end_turn',
  'max_tokens',
  'stop_sequence',
  'tool_use',
  'pause_turn',
  'compaction',
  'refusal',
  'model_context_window_exceeded',
])

// ─── Usage 类型 ─────────────────────────────────────────────────────

const BetaCacheCreationSchema = z.object({
  ephemeral_1h_input_tokens: z.number(),
  ephemeral_5m_input_tokens: z.number(),
})

const BetaServerToolUsageSchema = z.object({
  web_fetch_requests: z.number(),
  web_search_requests: z.number(),
})

const BetaMessageIterationUsageSchema = z.object({
  cache_creation: BetaCacheCreationSchema.nullable(),
  cache_creation_input_tokens: z.number(),
  cache_read_input_tokens: z.number(),
  input_tokens: z.number(),
  output_tokens: z.number(),
  type: z.literal('message'),
})

const BetaCompactionIterationUsageSchema = z.object({
  cache_creation: BetaCacheCreationSchema.nullable(),
  cache_creation_input_tokens: z.number(),
  cache_read_input_tokens: z.number(),
  input_tokens: z.number(),
  output_tokens: z.number(),
  type: z.literal('compaction'),
})

const BetaIterationsUsageSchema = z.array(
  z.union([BetaMessageIterationUsageSchema, BetaCompactionIterationUsageSchema]),
)

const BetaUsageSchema = z.object({
  cache_creation: BetaCacheCreationSchema.nullable(),
  cache_creation_input_tokens: z.number().nullable(),
  cache_read_input_tokens: z.number().nullable(),
  inference_geo: z.string().nullable(),
  input_tokens: z.number(),
  iterations: BetaIterationsUsageSchema.nullable(),
  output_tokens: z.number(),
  server_tool_use: BetaServerToolUsageSchema.nullable(),
  service_tier: z.enum(['standard', 'priority', 'batch']).nullable(),
  speed: z.enum(['standard', 'fast']).nullable(),
})

const BetaMessageDeltaUsageSchema = z.object({
  cache_creation_input_tokens: z.number().nullable(),
  cache_read_input_tokens: z.number().nullable(),
  input_tokens: z.number().nullable(),
  iterations: BetaIterationsUsageSchema.nullable(),
  output_tokens: z.number(),
  server_tool_use: BetaServerToolUsageSchema.nullable(),
})

// ─── Context Management ─────────────────────────────────────────────

const BetaClearToolUsesEditSchema = z.object({
  cleared_input_tokens: z.number(),
  cleared_tool_uses: z.number(),
  type: z.literal('clear_tool_uses_20250919'),
})

const BetaClearThinkingEditSchema = z.object({
  cleared_input_tokens: z.number(),
  cleared_thinking_turns: z.number(),
  type: z.literal('clear_thinking_20251015'),
})

const BetaContextManagementResponseSchema = z.object({
  applied_edits: z.array(z.union([BetaClearToolUsesEditSchema, BetaClearThinkingEditSchema])),
})

// ─── Container ──────────────────────────────────────────────────────

const BetaSkillSchema = z.object({
  skill_id: z.string(),
  type: z.enum(['anthropic', 'custom']),
  version: z.string(),
})

const BetaContainerSchema = z.object({
  id: z.string(),
  expires_at: z.string(),
  skills: z.array(BetaSkillSchema).nullable(),
})

// ─── Caller 类型 ────────────────────────────────────────────────────

const BetaDirectCallerSchema = z.object({ type: z.literal('direct') })

const BetaServerToolCallerSchema = z.object({
  tool_id: z.string(),
  type: z.literal('code_execution_20250825'),
})

const BetaServerToolCaller20260120Schema = z.object({
  tool_id: z.string(),
  type: z.literal('code_execution_20260120'),
})

const CallerSchema = z
  .union([BetaDirectCallerSchema, BetaServerToolCallerSchema, BetaServerToolCaller20260120Schema])
  .optional()

// ─── Citation 类型 ──────────────────────────────────────────────────

const BetaCitationCharLocationSchema = z.object({
  cited_text: z.string(),
  document_index: z.number(),
  document_title: z.string().nullable(),
  end_char_index: z.number(),
  file_id: z.string().nullable(),
  start_char_index: z.number(),
  type: z.literal('char_location'),
})

const BetaCitationPageLocationSchema = z.object({
  cited_text: z.string(),
  document_index: z.number(),
  document_title: z.string().nullable(),
  end_page_number: z.number(),
  file_id: z.string().nullable(),
  start_page_number: z.number(),
  type: z.literal('page_location'),
})

const BetaCitationContentBlockLocationSchema = z.object({
  cited_text: z.string(),
  document_index: z.number(),
  document_title: z.string().nullable(),
  end_block_index: z.number(),
  file_id: z.string().nullable(),
  start_block_index: z.number(),
  type: z.literal('content_block_location'),
})

const BetaCitationsWebSearchResultLocationSchema = z.object({
  cited_text: z.string(),
  encrypted_index: z.string(),
  title: z.string().nullable(),
  type: z.literal('web_search_result_location'),
  url: z.string(),
})

const BetaCitationSearchResultLocationSchema = z.object({
  cited_text: z.string(),
  end_block_index: z.number(),
  search_result_index: z.number(),
  source: z.string(),
  start_block_index: z.number(),
  title: z.string().nullable(),
  type: z.literal('search_result_location'),
})

const BetaTextCitationSchema = z.union([
  BetaCitationCharLocationSchema,
  BetaCitationPageLocationSchema,
  BetaCitationContentBlockLocationSchema,
  BetaCitationsWebSearchResultLocationSchema,
  BetaCitationSearchResultLocationSchema,
])

// ─── Content Block 类型（15 种） ────────────────────────────────────

// 1. BetaTextBlock
const BetaTextBlockSchema = z.object({
  citations: z.array(BetaTextCitationSchema).nullable(),
  text: z.string(),
  type: z.literal('text'),
})

// 2. BetaThinkingBlock
const BetaThinkingBlockSchema = z.object({
  signature: z.string(),
  thinking: z.string(),
  type: z.literal('thinking'),
})

// 3. BetaRedactedThinkingBlock
const BetaRedactedThinkingBlockSchema = z.object({
  data: z.string(),
  type: z.literal('redacted_thinking'),
})

// 4. BetaToolUseBlock
const BetaToolUseBlockSchema = z.object({
  id: z.string(),
  input: z.unknown(),
  name: z.string(),
  type: z.literal('tool_use'),
  caller: CallerSchema,
})

// 5. BetaServerToolUseBlock
const BetaServerToolUseBlockSchema = z.object({
  id: z.string(),
  input: z.record(z.string(), z.unknown()),
  name: z.enum([
    'web_search',
    'web_fetch',
    'code_execution',
    'bash_code_execution',
    'text_editor_code_execution',
    'tool_search_tool_regex',
    'tool_search_tool_bm25',
  ]),
  type: z.literal('server_tool_use'),
  caller: CallerSchema,
})

// 6. BetaWebSearchToolResultBlock
const BetaWebSearchResultBlockSchema = z.object({
  encrypted_content: z.string(),
  page_age: z.string().nullable(),
  title: z.string(),
  type: z.literal('web_search_result'),
  url: z.string(),
})

const BetaWebSearchToolResultErrorSchema = z.object({
  error_code: z.enum([
    'invalid_tool_input',
    'unavailable',
    'max_uses_exceeded',
    'too_many_requests',
    'query_too_long',
    'request_too_large',
  ]),
  type: z.literal('web_search_tool_result_error'),
})

const BetaWebSearchToolResultBlockSchema = z.object({
  content: z.union([BetaWebSearchToolResultErrorSchema, z.array(BetaWebSearchResultBlockSchema)]),
  tool_use_id: z.string(),
  type: z.literal('web_search_tool_result'),
  caller: CallerSchema,
})

// 7. BetaWebFetchToolResultBlock
const BetaBase64PDFSourceSchema = z.object({
  data: z.string(),
  media_type: z.literal('application/pdf'),
  type: z.literal('base64'),
})

const BetaPlainTextSourceSchema = z.object({
  data: z.string(),
  media_type: z.literal('text/plain'),
  type: z.literal('text'),
})

const BetaCitationConfigSchema = z.object({ enabled: z.boolean() })

const BetaDocumentBlockSchema = z.object({
  citations: BetaCitationConfigSchema.nullable(),
  source: z.union([BetaBase64PDFSourceSchema, BetaPlainTextSourceSchema]),
  title: z.string().nullable(),
  type: z.literal('document'),
})

const BetaWebFetchBlockSchema = z.object({
  content: BetaDocumentBlockSchema,
  retrieved_at: z.string().nullable(),
  type: z.literal('web_fetch_result'),
  url: z.string(),
})

const BetaWebFetchToolResultErrorSchema = z.object({
  error_code: z.enum([
    'invalid_tool_input',
    'url_too_long',
    'url_not_allowed',
    'url_not_accessible',
    'unsupported_content_type',
    'too_many_requests',
    'max_uses_exceeded',
    'unavailable',
  ]),
  type: z.literal('web_fetch_tool_result_error'),
})

const BetaWebFetchToolResultBlockSchema = z.object({
  content: z.union([BetaWebFetchToolResultErrorSchema, BetaWebFetchBlockSchema]),
  tool_use_id: z.string(),
  type: z.literal('web_fetch_tool_result'),
  caller: CallerSchema,
})

// 8. BetaCodeExecutionToolResultBlock
const BetaCodeExecutionOutputBlockSchema = z.object({
  file_id: z.string(),
  type: z.literal('code_execution_output'),
})

const BetaCodeExecutionResultBlockSchema = z.object({
  content: z.array(BetaCodeExecutionOutputBlockSchema),
  return_code: z.number(),
  stderr: z.string(),
  stdout: z.string(),
  type: z.literal('code_execution_result'),
})

const BetaEncryptedCodeExecutionResultBlockSchema = z.object({
  content: z.array(BetaCodeExecutionOutputBlockSchema),
  encrypted_stdout: z.string(),
  return_code: z.number(),
  stderr: z.string(),
  type: z.literal('encrypted_code_execution_result'),
})

const BetaCodeExecutionToolResultErrorSchema = z.object({
  error_code: z.enum([
    'invalid_tool_input',
    'unavailable',
    'too_many_requests',
    'execution_time_exceeded',
  ]),
  type: z.literal('code_execution_tool_result_error'),
})

const BetaCodeExecutionToolResultBlockSchema = z.object({
  content: z.union([
    BetaCodeExecutionToolResultErrorSchema,
    BetaCodeExecutionResultBlockSchema,
    BetaEncryptedCodeExecutionResultBlockSchema,
  ]),
  tool_use_id: z.string(),
  type: z.literal('code_execution_tool_result'),
})

// 9. BetaBashCodeExecutionToolResultBlock
const BetaBashCodeExecutionOutputBlockSchema = z.object({
  file_id: z.string(),
  type: z.literal('bash_code_execution_output'),
})

const BetaBashCodeExecutionResultBlockSchema = z.object({
  content: z.array(BetaBashCodeExecutionOutputBlockSchema),
  return_code: z.number(),
  stderr: z.string(),
  stdout: z.string(),
  type: z.literal('bash_code_execution_result'),
})

const BetaBashCodeExecutionToolResultErrorSchema = z.object({
  error_code: z.enum([
    'invalid_tool_input',
    'unavailable',
    'too_many_requests',
    'execution_time_exceeded',
    'output_file_too_large',
  ]),
  type: z.literal('bash_code_execution_tool_result_error'),
})

const BetaBashCodeExecutionToolResultBlockSchema = z.object({
  content: z.union([
    BetaBashCodeExecutionToolResultErrorSchema,
    BetaBashCodeExecutionResultBlockSchema,
  ]),
  tool_use_id: z.string(),
  type: z.literal('bash_code_execution_tool_result'),
})

// 10. BetaTextEditorCodeExecutionToolResultBlock
const BetaTextEditorCodeExecutionCreateResultSchema = z.object({
  is_file_update: z.boolean(),
  type: z.literal('text_editor_code_execution_create_result'),
})

const BetaTextEditorCodeExecutionStrReplaceResultSchema = z.object({
  lines: z.array(z.string()).nullable(),
  new_lines: z.number().nullable(),
  new_start: z.number().nullable(),
  old_lines: z.number().nullable(),
  old_start: z.number().nullable(),
  type: z.literal('text_editor_code_execution_str_replace_result'),
})

const BetaTextEditorCodeExecutionViewResultSchema = z.object({
  content: z.string(),
  file_type: z.enum(['text', 'image', 'pdf']),
  num_lines: z.number().nullable(),
  start_line: z.number().nullable(),
  total_lines: z.number().nullable(),
  type: z.literal('text_editor_code_execution_view_result'),
})

const BetaTextEditorCodeExecutionToolResultErrorSchema = z.object({
  error_code: z.enum([
    'invalid_tool_input',
    'unavailable',
    'too_many_requests',
    'execution_time_exceeded',
    'file_not_found',
  ]),
  error_message: z.string().nullable(),
  type: z.literal('text_editor_code_execution_tool_result_error'),
})

const BetaTextEditorCodeExecutionToolResultBlockSchema = z.object({
  content: z.union([
    BetaTextEditorCodeExecutionToolResultErrorSchema,
    BetaTextEditorCodeExecutionViewResultSchema,
    BetaTextEditorCodeExecutionCreateResultSchema,
    BetaTextEditorCodeExecutionStrReplaceResultSchema,
  ]),
  tool_use_id: z.string(),
  type: z.literal('text_editor_code_execution_tool_result'),
})

// 11. BetaToolSearchToolResultBlock
const BetaToolReferenceBlockSchema = z.object({
  tool_name: z.string(),
  type: z.literal('tool_reference'),
})

const BetaToolSearchToolResultErrorSchema = z.object({
  error_code: z.enum([
    'invalid_tool_input',
    'unavailable',
    'too_many_requests',
    'execution_time_exceeded',
  ]),
  error_message: z.string().nullable(),
  type: z.literal('tool_search_tool_result_error'),
})

const BetaToolSearchToolSearchResultSchema = z.object({
  tool_references: z.array(BetaToolReferenceBlockSchema),
  type: z.literal('tool_search_tool_search_result'),
})

const BetaToolSearchToolResultBlockSchema = z.object({
  content: z.union([BetaToolSearchToolResultErrorSchema, BetaToolSearchToolSearchResultSchema]),
  tool_use_id: z.string(),
  type: z.literal('tool_search_tool_result'),
})

// 12. BetaMCPToolUseBlock
const BetaMCPToolUseBlockSchema = z.object({
  id: z.string(),
  input: z.unknown(),
  name: z.string(),
  server_name: z.string(),
  type: z.literal('mcp_tool_use'),
})

// 13. BetaMCPToolResultBlock
const BetaMCPToolResultBlockSchema = z.object({
  content: z.union([z.string(), z.array(BetaTextBlockSchema)]),
  is_error: z.boolean(),
  tool_use_id: z.string(),
  type: z.literal('mcp_tool_result'),
})

// 14. BetaContainerUploadBlock
const BetaContainerUploadBlockSchema = z.object({
  file_id: z.string(),
  type: z.literal('container_upload'),
})

// 15. BetaCompactionBlock
const BetaCompactionBlockSchema = z.object({
  content: z.string().nullable(),
  type: z.literal('compaction'),
})

// ─── ContentBlock 联合类型 ──────────────────────────────────────────

const BetaContentBlockSchema = z.union([
  BetaTextBlockSchema,
  BetaThinkingBlockSchema,
  BetaRedactedThinkingBlockSchema,
  BetaToolUseBlockSchema,
  BetaServerToolUseBlockSchema,
  BetaWebSearchToolResultBlockSchema,
  BetaWebFetchToolResultBlockSchema,
  BetaCodeExecutionToolResultBlockSchema,
  BetaBashCodeExecutionToolResultBlockSchema,
  BetaTextEditorCodeExecutionToolResultBlockSchema,
  BetaToolSearchToolResultBlockSchema,
  BetaMCPToolUseBlockSchema,
  BetaMCPToolResultBlockSchema,
  BetaContainerUploadBlockSchema,
  BetaCompactionBlockSchema,
])

// ─── ContentBlockDelta 类型（6 种） ─────────────────────────────────

// 1. BetaTextDelta
const BetaTextDeltaSchema = z.object({
  text: z.string(),
  type: z.literal('text_delta'),
})

// 2. BetaInputJSONDelta
const BetaInputJSONDeltaSchema = z.object({
  partial_json: z.string(),
  type: z.literal('input_json_delta'),
})

// 3. BetaCitationsDelta
const BetaCitationsDeltaSchema = z.object({
  citation: z.union([
    BetaCitationCharLocationSchema,
    BetaCitationPageLocationSchema,
    BetaCitationContentBlockLocationSchema,
    BetaCitationsWebSearchResultLocationSchema,
    BetaCitationSearchResultLocationSchema,
  ]),
  type: z.literal('citations_delta'),
})

// 4. BetaThinkingDelta
const BetaThinkingDeltaSchema = z.object({
  thinking: z.string(),
  type: z.literal('thinking_delta'),
})

// 5. BetaSignatureDelta
const BetaSignatureDeltaSchema = z.object({
  signature: z.string(),
  type: z.literal('signature_delta'),
})

// 6. BetaCompactionContentBlockDelta
const BetaCompactionContentBlockDeltaSchema = z.object({
  content: z.string().nullable(),
  type: z.literal('compaction_delta'),
})

const BetaContentBlockDeltaSchema = z.union([
  BetaTextDeltaSchema,
  BetaInputJSONDeltaSchema,
  BetaCitationsDeltaSchema,
  BetaThinkingDeltaSchema,
  BetaSignatureDeltaSchema,
  BetaCompactionContentBlockDeltaSchema,
])

// ─── BetaMessage ────────────────────────────────────────────────────

const BetaMessageSchema = z.object({
  id: z.string(),
  container: BetaContainerSchema.nullable(),
  content: z.array(BetaContentBlockSchema),
  context_management: BetaContextManagementResponseSchema.nullable(),
  model: z.string(),
  role: z.literal('assistant'),
  stop_reason: BetaStopReasonSchema.nullable(),
  stop_sequence: z.string().nullable(),
  type: z.literal('message'),
  usage: BetaUsageSchema,
})

// ─── Stream Event 类型（6 种） ──────────────────────────────────────

// 1. message_start
const BetaRawMessageStartEventSchema = z.object({
  message: BetaMessageSchema,
  type: z.literal('message_start'),
})

// 2. message_delta
const BetaRawMessageDeltaEventSchema = z.object({
  context_management: BetaContextManagementResponseSchema.nullable(),
  delta: z.object({
    container: BetaContainerSchema.nullable(),
    stop_reason: BetaStopReasonSchema.nullable(),
    stop_sequence: z.string().nullable(),
  }),
  type: z.literal('message_delta'),
  usage: BetaMessageDeltaUsageSchema,
})

// 3. message_stop
const BetaRawMessageStopEventSchema = z.object({
  type: z.literal('message_stop'),
})

// 4. content_block_start
const BetaRawContentBlockStartEventSchema = z.object({
  content_block: BetaContentBlockSchema,
  index: z.number(),
  type: z.literal('content_block_start'),
})

// 5. content_block_delta
const BetaRawContentBlockDeltaEventSchema = z.object({
  delta: BetaContentBlockDeltaSchema,
  index: z.number(),
  type: z.literal('content_block_delta'),
})

// 6. content_block_stop
const BetaRawContentBlockStopEventSchema = z.object({
  index: z.number(),
  type: z.literal('content_block_stop'),
})

// ─── BetaRawMessageStreamEvent ──────────────────────────────────────

export const BetaRawMessageStreamEventSchema = z.discriminatedUnion('type', [
  BetaRawMessageStartEventSchema,
  BetaRawMessageDeltaEventSchema,
  BetaRawMessageStopEventSchema,
  BetaRawContentBlockStartEventSchema,
  BetaRawContentBlockDeltaEventSchema,
  BetaRawContentBlockStopEventSchema,
])

export type BetaRawMessageStreamEvent = z.infer<typeof BetaRawMessageStreamEventSchema>
