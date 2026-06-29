# OpenCode SDK Manual Verification Scripts

These scripts verify OpenCode SDK behavior end-to-end with a real opencode server.
Run from the `daemon/` directory with `node tests/manual/<script>.mjs`.

Requires `opencode` CLI in PATH: `export PATH="$HOME/.opencode/bin:$PATH"`

## Scripts

| Script | Verifies |
|--------|----------|
| `test-opencode-sdk.mjs` | Basic SDK APIs: session.create, prompt, promptAsync, event.subscribe, session.messages |
| `test-opencode-tools.mjs` | ToolPart state machine: pending → running → completed |
| `test-sse-timing.mjs` | SSE subscription timing: must subscribe before promptAsync |
| `test-sse-reuse2.mjs` | SSE connection reuse across turns (without break) |
| `test-per-turn-sse.mjs` | Per-turn SSE approach (with break) — the production strategy |
| `test-text-accumulation.mjs` | TextPart accumulation: only 2 updates (empty → full) |
| `test-text-accumulation2.mjs` | Long text: delta events (349) vs part.updated (2) |
| `test-abort2.mjs` | session.abort behavior: abort + session continues |

## Key Findings

1. **SSE break closes generator**: `for await (x of gen) { break }` calls `gen.return()`, cannot reuse
2. **Must subscribe before promptAsync**: subscribing after loses early events
3. **TextPart only updates twice**: empty → full text (not N cumulative updates)
4. **session.abort() allows continued prompting**: abort doesn't destroy the session
5. **session.error followed by session.idle**: error doesn't hang, idle always comes
