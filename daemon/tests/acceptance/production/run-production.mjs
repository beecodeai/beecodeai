#!/usr/bin/env node
import { parseProductionAcceptanceArgs } from './options.mjs'
import { createExecutionPlan } from './state.mjs'

const argv = process.argv.slice(2)
const diagnosticIndex = argv.indexOf('--diagnostic')
const diagnostic = diagnosticIndex >= 0
if (diagnostic) argv.splice(diagnosticIndex, 1)
const options = parseProductionAcceptanceArgs(argv, { diagnostic })
const plan = createExecutionPlan(options)

process.stderr.write(`${JSON.stringify({ status: 'preflight-pending', ...plan })}\n`)
process.exitCode = 2
