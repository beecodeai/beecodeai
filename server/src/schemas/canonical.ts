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
  'task_id',
  'agent_id',
  'computer_id',
  'desired_state',
  'desired_reason',
  'last_status',
  'last_status_at',
  'created_at',
  'updated_at',
  'desired_ended_at',
] as const
