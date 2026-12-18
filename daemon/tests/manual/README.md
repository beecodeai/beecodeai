# Manual runtime verification

These scripts exercise external runtime SDKs and CLIs against real providers. They are intentionally
separate from the automated Vitest suite because they require local credentials or installed runtime
executables.

Run a script from `daemon/`, for example:

```bash
node tests/manual/test-mimo-runtime-direct.mjs
```

## Other runtimes and protocol diagnostics

- `test-codebuddy-daemon-api.mjs`, `test-codebuddy-sdk.mjs`: CodeBuddy API and SDK behavior.
- `test-mimo-runtime-direct.mjs`: direct Mimo runtime behavior.
- `verify-message-conversion.ts`: Codex message conversion inspection (OpenCode v2 does not use this script).

These are diagnostics, not release gates. Add stable regressions to the automated test suite instead of
expanding this directory.
