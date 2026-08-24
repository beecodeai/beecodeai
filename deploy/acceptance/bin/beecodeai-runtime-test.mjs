#!/usr/bin/env node

import { executeCli } from '../cli/main.mjs'

process.exitCode = await executeCli(process.argv.slice(2))
