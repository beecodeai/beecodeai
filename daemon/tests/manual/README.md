# Manual runtime verification

These scripts exercise external runtime SDKs and CLIs against real providers. They are intentionally
separate from the automated Vitest suite because they require local credentials or installed runtime
executables.

Run a script from `daemon/`, for example:

```bash
node tests/manual/test-opencode-sdk.mjs
```

## OpenCode

Requires the `opencode` CLI in `PATH`.

- `test-opencode-sdk.mjs`: basic session, prompt, event, and message APIs.
- `test-opencode-tools.mjs`: tool-part lifecycle.
- `test-sse-timing.mjs`, `test-sse-reuse2.mjs`, `test-per-turn-sse.mjs`: SSE timing and reuse.
- `test-text-accumulation.mjs`, `test-text-accumulation2.mjs`: text event accumulation.
- `test-abort2.mjs`: abort and subsequent prompting.

## Other runtimes and protocol diagnostics

- `test-codebuddy-daemon-api.mjs`, `test-codebuddy-sdk.mjs`: CodeBuddy API and SDK behavior.
- `test-kimicode-events.mjs`: Kimi Code events.
- `test-mimo-runtime-direct.mjs`: direct Mimo runtime behavior.
- `verify-message-conversion.ts`: message conversion inspection.

These are diagnostics, not release gates. Add stable regressions to the automated test suite instead of
expanding this directory.
