export const DESIRED_STATES = ['active', 'ended'] as const
export const DESIRED_REASONS = [
  'task_lifecycle',
  'agent_paused',
  'close',
  'abandon',
  'computer_deleted',
] as const
export const LAST_STATUSES = [
  'not_running',
  'preparing',
  'idle',
  'turn_running',
  'ended',
  'failed',
] as const
export const CANONICAL_SESSION_FIELDS = [
  'id',
  'taskId',
  'agentId',
  'computerId',
  'desiredState',
  'desiredReason',
  'lastStatus',
  'lastStatusAt',
  'createdAt',
  'updatedAt',
  'desiredEndedAt',
] as const
