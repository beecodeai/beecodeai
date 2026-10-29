#!/usr/bin/env node
import { writeFile } from 'node:fs/promises'
import { generateFormalTargetManifest } from '../environment/target-manifest.mjs'

const values = Object.create(null)
for (const arg of process.argv.slice(2)) {
  const match = /^--([a-z-]+)=(.*)$/.exec(arg)
  if (!match || Object.hasOwn(values, match[1]) || !match[2]) throw new Error(`Invalid option: ${arg}`)
  values[match[1]] = match[2]
}
for (const name of ['dist', 'server-artifacts', 'target-id', 'server-url', 'report-root', 'fixture-repo-root', 'computer-id', 'platform', 'architecture', 'output']) {
  if (!values[name]) throw new Error(`--${name} is required`)
}
const manifest = await generateFormalTargetManifest({
  distRoot: values.dist,
  serverArtifactsDir: values['server-artifacts'],
  targetId: values['target-id'],
  serverUrl: values['server-url'],
  reportRoot: values['report-root'],
  fixtureRepoRoot: values['fixture-repo-root'],
  computerId: Number(values['computer-id']),
  platform: values.platform,
  architecture: values.architecture,
})
await writeFile(values.output, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600, flag: 'wx' })
process.stdout.write(`Manifest: ${values.output}\n`)
