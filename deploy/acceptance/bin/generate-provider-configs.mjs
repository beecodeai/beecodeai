#!/usr/bin/env node
import { isAbsolute } from 'node:path'
import { generateRuntimeProviderConfigs } from '../verifier/provider-config.mjs'

const values = Object.create(null)
for (const arg of process.argv.slice(2)) {
  const match = /^--(env-file|output-dir)=(.*)$/.exec(arg)
  if (!match || Object.hasOwn(values, match[1]) || !match[2]) {
    throw new Error(`Invalid option: ${arg}`)
  }
  values[match[1]] = match[2]
}
for (const name of ['env-file', 'output-dir']) {
  if (!values[name]) throw new Error(`--${name} is required`)
  if (!isAbsolute(values[name])) throw new Error(`--${name} must be an absolute path`)
}

const paths = await generateRuntimeProviderConfigs({
  envFile: values['env-file'],
  outputDir: values['output-dir'],
})
for (const [runtimeType, path] of Object.entries(paths)) {
  process.stdout.write(`${runtimeType}: ${path}\n`)
}
