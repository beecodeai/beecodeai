import { z } from 'zod'
import { MANAGED_RUNTIME_TYPES } from './schemas/runtime-types.js'

export const ACCEPTANCE_PROFILES = ['quick', 'full'] as const
export const ACCEPTANCE_RUN_STATUSES = [
  'queued',
  'running',
  'cancelling',
  'cleanup_pending',
  'completed',
  'failed',
] as const
export const ACCEPTANCE_ACTIVE_STATUSES = [
  'queued',
  'running',
  'cancelling',
  'cleanup_pending',
] as const
export const ACCEPTANCE_TERMINAL_STATUSES = ['completed', 'failed'] as const
export const ACCEPTANCE_RUN_TRANSITIONS: Record<AcceptanceRunStatus, AcceptanceRunStatus[]> = {
  queued: ['running', 'cancelling'],
  running: ['cancelling', 'cleanup_pending'],
  cancelling: ['cleanup_pending'],
  cleanup_pending: ['completed', 'failed'],
  completed: [],
  failed: [],
}
export const ACCEPTANCE_CASE_STATUSES = ['queued', 'running', 'passed', 'failed'] as const
export const ACCEPTANCE_CASE_SCOPES = ['target', 'computer'] as const
export const ACCEPTANCE_SCENARIOS = [
  'kickoff',
  'follow-up-and-tool',
  'interrupt-and-continue',
  'close-and-cleanup',
  'worker-crash-recovery',
  'daemon-crash-and-resume',
] as const

const id = z.number().int().positive()
const timestamp = z.number().int().nonnegative()
const strict = <T extends z.ZodRawShape>(shape: T) => z.object(shape).strict()

export const AcceptanceTargetSchema = strict({
  computerId: id,
  runtimeType: z.enum(MANAGED_RUNTIME_TYPES),
  model: z.discriminatedUnion('kind', [
    strict({ kind: z.literal('provider'), providerId: id }),
    strict({ kind: z.literal('builtin'), modelId: z.string().min(1) }),
  ]),
})

export const AcceptanceEnvironmentSchema = strict({
  serverBuildId: z.string().min(1).nullable(),
  computers: z.array(
    strict({
      computerId: id,
      instanceId: z.string().min(1),
      buildId: z.string().min(1).nullable(),
      platform: z.string().min(1),
      arch: z.string().min(1),
      runtimes: z.array(
        strict({
          runtimeType: z.enum(MANAGED_RUNTIME_TYPES),
          version: z.string().min(1).nullable(),
        }),
      ),
    }),
  ),
})

export const AcceptanceOwnedResourcesSchema = strict({
  agentIds: z.array(id),
  tasks: z.array(
    strict({
      taskId: id,
      computerId: id,
      daemonCleanup: z.enum(['pending', 'cleaned', 'already-cleaned']),
    }),
  ),
  sessionIds: z.array(id),
  workfileIds: z.array(id),
})

export const EMPTY_ACCEPTANCE_OWNED_RESOURCES: AcceptanceOwnedResources = {
  agentIds: [],
  tasks: [],
  sessionIds: [],
  workfileIds: [],
}

export const AcceptanceSummarySchema = strict({
  total: z.number().int().nonnegative(),
  passed: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  formalEligible: z.boolean(),
})

export const EMPTY_ACCEPTANCE_SUMMARY: AcceptanceSummary = {
  total: 0,
  passed: 0,
  failed: 0,
  formalEligible: false,
}

export const AcceptanceErrorSchema = strict({
  code: z.string().min(1),
  message: z.string().min(1).optional(),
  data: z.json().optional(),
})

export const AcceptanceCleanupSchema = strict({
  failureCount: z.number().int().nonnegative(),
  lastFailure: strict({ at: timestamp, error: AcceptanceErrorSchema }).nullable(),
  confirmedAt: timestamp.nullable(),
})

export const EMPTY_ACCEPTANCE_CLEANUP: AcceptanceCleanup = {
  failureCount: 0,
  lastFailure: null,
  confirmedAt: null,
}

export const AcceptanceRunRecordSchema = strict({
  id,
  profile: z.enum(ACCEPTANCE_PROFILES),
  rounds: z.union([z.literal(1), z.literal(2)]),
  targets: z.array(AcceptanceTargetSchema).min(1),
  status: z.enum(ACCEPTANCE_RUN_STATUSES),
  environment: AcceptanceEnvironmentSchema,
  ownedResources: AcceptanceOwnedResourcesSchema,
  summary: AcceptanceSummarySchema,
  cleanup: AcceptanceCleanupSchema,
  error: AcceptanceErrorSchema.nullable(),
  createdAt: timestamp,
  updatedAt: timestamp,
  startedAt: timestamp.nullable(),
  cancelRequestedAt: timestamp.nullable(),
  cleanupStartedAt: timestamp.nullable(),
  completedAt: timestamp.nullable(),
  detailPrunedAt: timestamp.nullable(),
})

export const AcceptanceCaseRecordSchema = strict({
  id,
  runId: id,
  scope: z.enum(ACCEPTANCE_CASE_SCOPES),
  scenario: z.enum(ACCEPTANCE_SCENARIOS),
  status: z.enum(ACCEPTANCE_CASE_STATUSES),
  targetIndex: z.number().int().nonnegative().nullable(),
  round: z.union([z.literal(1), z.literal(2)]).nullable(),
  computerId: id.nullable(),
  representativeTargetIndex: z.number().int().nonnegative().nullable(),
  prompt: z.string().min(1),
  evidence: z.json().nullable(),
  error: AcceptanceErrorSchema.nullable(),
  taskId: id.nullable(),
  sessionId: id.nullable(),
  createdAt: timestamp,
  updatedAt: timestamp,
  startedAt: timestamp.nullable(),
  completedAt: timestamp.nullable(),
}).superRefine((value, ctx) => {
  const targetShape =
    value.targetIndex !== null &&
    value.round !== null &&
    value.computerId === null &&
    value.representativeTargetIndex === null &&
    value.scenario !== 'daemon-crash-and-resume'
  const computerShape =
    value.targetIndex === null &&
    value.round === null &&
    value.computerId !== null &&
    value.representativeTargetIndex !== null &&
    value.scenario === 'daemon-crash-and-resume'
  if ((value.scope === 'target' && !targetShape) || (value.scope === 'computer' && !computerShape))
    ctx.addIssue({ code: 'custom', path: ['scope'], message: 'Invalid acceptance case scope key' })
})

export const AcceptanceRunCreateSchema = strict({
  profile: z.enum(ACCEPTANCE_PROFILES),
  rounds: z.union([z.literal(1), z.literal(2)]),
  targets: z.array(AcceptanceTargetSchema).min(1),
  environment: AcceptanceEnvironmentSchema,
  now: timestamp,
})

export const AcceptanceTargetCaseCreateSchema = strict({
  runId: id,
  targetIndex: z.number().int().nonnegative(),
  round: z.union([z.literal(1), z.literal(2)]),
  scenario: z.enum(ACCEPTANCE_SCENARIOS).exclude(['daemon-crash-and-resume']),
  prompt: z.string().min(1),
  now: timestamp,
})

export const AcceptanceComputerCaseCreateSchema = strict({
  runId: id,
  computerId: id,
  representativeTargetIndex: z.number().int().nonnegative(),
  scenario: z.literal('daemon-crash-and-resume'),
  prompt: z.string().min(1),
  now: timestamp,
})

export const AcceptanceCaseFinishSchema = strict({
  runId: id,
  caseId: id,
  status: z.enum(['passed', 'failed']),
  evidence: z.json().optional(),
  error: AcceptanceErrorSchema.optional(),
  taskId: id.optional(),
  sessionId: id.optional(),
  now: timestamp,
}).superRefine((value, ctx) => {
  if (value.status === 'failed' && !value.error)
    ctx.addIssue({ code: 'custom', path: ['error'], message: 'Failed case requires an error' })
  if (value.status === 'passed' && value.error)
    ctx.addIssue({ code: 'custom', path: ['error'], message: 'Passed case cannot have an error' })
})

export type AcceptanceProfile = (typeof ACCEPTANCE_PROFILES)[number]
export type AcceptanceRunStatus = (typeof ACCEPTANCE_RUN_STATUSES)[number]
export type AcceptanceCaseStatus = (typeof ACCEPTANCE_CASE_STATUSES)[number]
export type AcceptanceScenario = (typeof ACCEPTANCE_SCENARIOS)[number]
export type AcceptanceTarget = z.infer<typeof AcceptanceTargetSchema>
export type AcceptanceEnvironment = z.infer<typeof AcceptanceEnvironmentSchema>
export type AcceptanceOwnedResources = z.infer<typeof AcceptanceOwnedResourcesSchema>
export type AcceptanceSummary = z.infer<typeof AcceptanceSummarySchema>
export type AcceptanceError = z.infer<typeof AcceptanceErrorSchema>
export type AcceptanceCleanup = z.infer<typeof AcceptanceCleanupSchema>
export type AcceptanceRunRecord = z.infer<typeof AcceptanceRunRecordSchema>
export type AcceptanceCaseRecord = z.infer<typeof AcceptanceCaseRecordSchema>

export type AcceptanceRunCreate = z.infer<typeof AcceptanceRunCreateSchema>
export type AcceptanceTargetCaseCreate = z.infer<typeof AcceptanceTargetCaseCreateSchema>
export type AcceptanceComputerCaseCreate = z.infer<typeof AcceptanceComputerCaseCreateSchema>
export type AcceptanceCaseFinish = z.infer<typeof AcceptanceCaseFinishSchema>
