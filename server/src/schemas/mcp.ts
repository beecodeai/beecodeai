/**
 * MCP (Model Context Protocol) 相关类型 zod schema
 */

import { z } from 'zod'

// McpServerToolPolicy
export const McpServerToolPolicySchema = z.object({
  name: z.string(),
  permission_policy: z.enum(['always_allow', 'always_ask', 'always_deny']),
})

export type McpServerToolPolicy = z.infer<typeof McpServerToolPolicySchema>

// McpStdioServerConfig
export const McpStdioServerConfigSchema = z.object({
  type: z.literal('stdio').optional(),
  command: z.string(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  alwaysLoad: z.boolean().optional(),
})

export type McpStdioServerConfig = z.infer<typeof McpStdioServerConfigSchema>

// McpSSEServerConfig
export const McpSSEServerConfigSchema = z.object({
  type: z.literal('sse'),
  url: z.string(),
  headers: z.record(z.string(), z.string()).optional(),
  tools: z.array(McpServerToolPolicySchema).optional(),
  alwaysLoad: z.boolean().optional(),
})

export type McpSSEServerConfig = z.infer<typeof McpSSEServerConfigSchema>

// McpHttpServerConfig
export const McpHttpServerConfigSchema = z.object({
  type: z.literal('http'),
  url: z.string(),
  headers: z.record(z.string(), z.string()).optional(),
  tools: z.array(McpServerToolPolicySchema).optional(),
  alwaysLoad: z.boolean().optional(),
})

export type McpHttpServerConfig = z.infer<typeof McpHttpServerConfigSchema>

// McpSdkServerConfig (不含 handler 函数，仅序列化字段)
export const McpSdkServerConfigSchema = z.object({
  type: z.literal('sdk'),
  name: z.string(),
  version: z.string().optional(),
  alwaysLoad: z.boolean().optional(),
})

export type McpSdkServerConfig = z.infer<typeof McpSdkServerConfigSchema>

// McpClaudeAIProxyServerConfig
export const McpClaudeAIProxyServerConfigSchema = z.object({
  type: z.literal('claudeai-proxy'),
  url: z.string(),
  id: z.string(),
})

export type McpClaudeAIProxyServerConfig = z.infer<typeof McpClaudeAIProxyServerConfigSchema>

// McpServerStatusConfig (简化版，不含 handler)
export const McpServerStatusConfigSchema = z.union([
  McpStdioServerConfigSchema,
  McpSSEServerConfigSchema,
  McpHttpServerConfigSchema,
  McpSdkServerConfigSchema,
  McpClaudeAIProxyServerConfigSchema,
])

export type McpServerStatusConfig = z.infer<typeof McpServerStatusConfigSchema>

// McpServerStatus
export const McpServerStatusSchema = z.object({
  name: z.string(),
  status: z.enum(['connected', 'failed', 'needs-auth', 'pending', 'disabled']),
  serverInfo: z
    .object({
      name: z.string(),
      version: z.string(),
    })
    .optional(),
  error: z.string().optional(),
  config: McpServerStatusConfigSchema.optional(),
  scope: z.string().optional(),
  tools: z
    .array(
      z.object({
        name: z.string(),
        description: z.string().optional(),
        annotations: z
          .object({
            readOnly: z.boolean().optional(),
            destructive: z.boolean().optional(),
            openWorld: z.boolean().optional(),
          })
          .optional(),
      }),
    )
    .optional(),
})

export type McpServerStatus = z.infer<typeof McpServerStatusSchema>

// McpServerConfig 联合类型 (精简版，仅序列化字段)
export const McpServerConfigSchema = z.union([
  McpStdioServerConfigSchema,
  McpSSEServerConfigSchema,
  McpHttpServerConfigSchema,
  McpSdkServerConfigSchema,
])

export type McpServerConfig = z.infer<typeof McpServerConfigSchema>
