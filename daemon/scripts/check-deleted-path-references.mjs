import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import process from 'node:process'

function usage() {
  return [
    'Usage:',
    '  bun daemon/scripts/check-deleted-path-references.mjs --base <commit> [--head <commit>]',
    '  bun daemon/scripts/check-deleted-path-references.mjs --staged',
  ].join('\n')
}

function parseArgs(argv) {
  const options = { base: undefined, head: undefined, staged: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--base' && argv[index + 1]) {
      options.base = argv[++index]
    } else if (arg === '--head' && argv[index + 1]) {
      options.head = argv[++index]
    } else if (arg === '--staged') {
      options.staged = true
    } else if (arg === '--help' || arg === '-h') {
      return { help: true }
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`)
    }
  }
  if (options.staged && (options.base || options.head)) {
    throw new Error('--staged cannot be combined with --base or --head')
  }
  if (options.head && !options.base) throw new Error('--head requires --base')
  if (!options.staged && !options.base)
    throw new Error('--base is required unless --staged is used')
  return options
}

function runGit(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
}

function changedPaths(options, cwd) {
  const args = ['diff', '--name-status', '-z', '--find-renames=50%']
  if (options.staged) args.push('--cached')
  else args.push(options.base, options.head ?? 'HEAD')
  const output = runGit(args, cwd)
  const fields = output.split('\0')
  const paths = []
  for (let index = 0; index < fields.length; ) {
    const status = fields[index++]
    if (!status) continue
    const kind = status[0]
    if (kind === 'R' || kind === 'C') {
      const oldPath = fields[index++]
      index += 1
      if (kind === 'R') paths.push(oldPath)
    } else {
      const path = fields[index++]
      if (kind === 'D') paths.push(path)
    }
  }
  return [...new Set(paths)]
}

function trackedFiles(cwd) {
  return runGit(['ls-files', '-z'], cwd).split('\0').filter(Boolean)
}

function findReferences(path, files, cwd) {
  const references = []
  const needle = Buffer.from(path)
  for (const file of files) {
    const absolute = resolve(cwd, file)
    if (!existsSync(absolute)) continue
    const contents = readFileSync(absolute)
    let offset = 0
    while (offset < contents.length) {
      const match = contents.indexOf(needle, offset)
      if (match < 0) break
      const line = contents.subarray(0, match).toString('utf8').split('\n').length
      const lineText = contents.toString('utf8').split('\n')[line - 1] ?? ''
      references.push(`${file}:${line}: ${lineText}`)
      offset = match + needle.length
    }
  }
  return references
}

function referenceNames(path) {
  const names = [path]
  const moduleRoots = new Set(['daemon', 'server', 'webapp', 'cli', 'deploy'])
  const separator = path.indexOf('/')
  if (separator > 0 && moduleRoots.has(path.slice(0, separator))) {
    names.push(path.slice(separator + 1))
  }
  return names
}

export function checkDeletedPathReferences({ cwd = process.cwd(), ...options } = {}) {
  const paths = changedPaths(options, cwd)
  const files = trackedFiles(cwd)
  const findings = []
  for (const path of paths) {
    for (const name of referenceNames(path)) {
      for (const reference of findReferences(name, files, cwd)) findings.push({ path, reference })
    }
  }
  return { paths, findings }
}

function main() {
  try {
    const options = parseArgs(process.argv.slice(2))
    if (options.help) {
      console.log(usage())
      return
    }
    const result = checkDeletedPathReferences(options)
    if (result.paths.length === 0) {
      console.log('Deleted/renamed paths checked: 0')
      return
    }
    if (result.findings.length > 0) {
      for (const path of result.paths) {
        const findings = result.findings.filter((finding) => finding.path === path)
        if (findings.length === 0) continue
        console.error(`残留路径: ${path}`)
        for (const finding of findings) console.error(`  ${finding.reference}`)
      }
      process.exitCode = 1
      return
    }
    console.log(`Deleted/renamed paths checked: ${result.paths.length}`)
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    console.error(usage())
    process.exitCode = 2
  }
}

if (basename(process.argv[1] ?? '') === basename(new URL(import.meta.url).pathname)) main()
