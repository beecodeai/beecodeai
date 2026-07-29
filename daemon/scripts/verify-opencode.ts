/**
 * OpenCode managed Worker verification.
 *
 * Uses the same real Worker/cgroup/SQLite/projector verifier as Pi and Kimi,
 * not a daemon-local OpenCode runtime. Requires `RUNTIME_WORKER_VERIFY_CGROUP_ROOT`
 * and a provider environment accepted by `verify-pi-worker-runtime.ts`.
 */
process.env.RUNTIME_WORKER_VERIFY_RUNTIME = 'opencode'
await import('./verify-pi-worker-runtime')
