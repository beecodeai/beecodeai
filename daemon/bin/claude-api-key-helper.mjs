#!/usr/bin/env node
const value = process.env.BEECODEAI_CLAUDE_API_KEY_HELPER_VALUE
if (!value) process.exit(1)
process.stdout.write(value)
