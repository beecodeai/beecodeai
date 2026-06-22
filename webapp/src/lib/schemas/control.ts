/**
 * Control 协议返回类型 zod schema
 *
 * SDKControl* 响应类型 + RewindFilesResult。
 */

import { z } from 'zod'
import { AccountInfoSchema } from './account'
import { AgentInfoSchema, ModelInfoSchema } from './agents'
import { McpServerStatusSchema } from './mcp'
import { SlashCommandSchema } from './tools'

// RewindFilesResult
export const RewindFilesResultSchema = z.object({
  canRewind: z.boolean(),
  error: z.string().optional(),
  filesChanged: z.array(z.string()).optional(),
  insertions: z.number().optional(),
  deletions: z.number().optional(),
})

export type RewindFilesResult = z.infer<typeof RewindFilesResultSchema>

// SDKControlReadFileResponse
export const SDKControlReadFileResponseSchema = z.object({
  contents: z.string(),
  absPath: z.string(),
  truncated: z.boolean().optional(),
  encoding: z.literal('base64').optional(),
})

export type SDKControlReadFileResponse = z.infer<typeof SDKControlReadFileResponseSchema>

// FastModeState
const FastModeStateSchema = z.enum(['off', 'cooldown', 'on'])

// SDKControlInitializeResponse
export const SDKControlInitializeResponseSchema = z.object({
  commands: z.array(SlashCommandSchema),
  agents: z.array(AgentInfoSchema),
  output_style: z.string(),
  available_output_styles: z.array(z.string()),
  models: z.array(ModelInfoSchema),
  account: AccountInfoSchema,
  fast_mode_state: FastModeStateSchema.optional(),
})

export type SDKControlInitializeResponse = z.infer<typeof SDKControlInitializeResponseSchema>

// SDKControlGetContextUsageResponse
export const SDKControlGetContextUsageResponseSchema = z.object({
  categories: z.array(
    z.object({
      name: z.string(),
      tokens: z.number(),
      color: z.string(),
      isDeferred: z.boolean().optional(),
    }),
  ),
  totalTokens: z.number(),
  maxTokens: z.number(),
  rawMaxTokens: z.number(),
  percentage: z.number(),
  gridRows: z.array(
    z.array(
      z.object({
        color: z.string(),
        isFilled: z.boolean(),
        categoryName: z.string(),
        tokens: z.number(),
        percentage: z.number(),
        squareFullness: z.number(),
      }),
    ),
  ),
  model: z.string(),
  memoryFiles: z.array(
    z.object({
      path: z.string(),
      type: z.string(),
      tokens: z.number(),
    }),
  ),
  mcpTools: z.array(
    z.object({
      name: z.string(),
      serverName: z.string(),
      tokens: z.number(),
      isLoaded: z.boolean().optional(),
    }),
  ),
  deferredBuiltinTools: z
    .array(
      z.object({
        name: z.string(),
        tokens: z.number(),
        isLoaded: z.boolean(),
      }),
    )
    .optional(),
  systemTools: z
    .array(
      z.object({
        name: z.string(),
        tokens: z.number(),
      }),
    )
    .optional(),
  systemPromptSections: z
    .array(
      z.object({
        name: z.string(),
        tokens: z.number(),
      }),
    )
    .optional(),
  agents: z.array(
    z.object({
      agentType: z.string(),
      source: z.string(),
      tokens: z.number(),
    }),
  ),
  slashCommands: z
    .object({
      totalCommands: z.number(),
      includedCommands: z.number(),
      tokens: z.number(),
    })
    .optional(),
  skills: z
    .object({
      totalSkills: z.number(),
      includedSkills: z.number(),
      tokens: z.number(),
      skillFrontmatter: z.array(
        z.object({
          name: z.string(),
          source: z.string(),
          tokens: z.number(),
        }),
      ),
    })
    .optional(),
  autoCompactThreshold: z.number().optional(),
  isAutoCompactEnabled: z.boolean(),
  messageBreakdown: z
    .object({
      toolCallTokens: z.number(),
      toolResultTokens: z.number(),
      attachmentTokens: z.number(),
      assistantMessageTokens: z.number(),
      userMessageTokens: z.number(),
      redirectedContextTokens: z.number(),
      unattributedTokens: z.number(),
      toolCallsByType: z.array(
        z.object({
          name: z.string(),
          callTokens: z.number(),
          resultTokens: z.number(),
        }),
      ),
      attachmentsByType: z.array(
        z.object({
          name: z.string(),
          tokens: z.number(),
        }),
      ),
    })
    .optional(),
  apiUsage: z
    .object({
      input_tokens: z.number(),
      output_tokens: z.number(),
      cache_creation_input_tokens: z.number(),
      cache_read_input_tokens: z.number(),
    })
    .nullable(),
})

export type SDKControlGetContextUsageResponse = z.infer<
  typeof SDKControlGetContextUsageResponseSchema
>

// SDKControlReloadPluginsResponse
export const SDKControlReloadPluginsResponseSchema = z.object({
  commands: z.array(SlashCommandSchema),
  agents: z.array(AgentInfoSchema),
  plugins: z.array(
    z.object({
      name: z.string(),
      path: z.string(),
      source: z.string().optional(),
    }),
  ),
  mcpServers: z.array(McpServerStatusSchema),
  error_count: z.number(),
})

export type SDKControlReloadPluginsResponse = z.infer<typeof SDKControlReloadPluginsResponseSchema>
