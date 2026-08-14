import { readFile, readdir } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, join } from 'node:path'

export const LEDGER_STATUSES = new Set([
  'production 真实通过',
  '仅单元或 fake 通过',
  '未验证',
  '已知不通',
])

const SERVER_SESSION_COMMANDS = new Set(['list', 'get', 'close', 'abandon'])
const DAEMON_SESSION_COMMANDS = new Set([
  'messages',
  'interrupt',
  'git-status',
  'context-usage',
  'cleanup',
])
const DAEMON_MODULES = new Set(['daemon-resource.ts', 'heavy.ts', 'runtime.ts', 'usage.ts'])
const LOCAL_MODULES = new Set(['config.ts', 'daemon.ts'])

function slugCommand(value) {
  return value
    .trim()
    .split(/\s+/)[0]
    .replace(/^_/, '')
    .replace(/[^A-Za-z0-9-]+/g, '-')
}

function commandKind(moduleName, leafName) {
  if (moduleName === 'internal.ts') return 'hybrid'
  if (LOCAL_MODULES.has(moduleName)) return 'local'
  if (DAEMON_MODULES.has(moduleName)) return 'daemon'
  if (moduleName === 'session.ts') {
    if (SERVER_SESSION_COMMANDS.has(leafName)) return 'server'
    if (DAEMON_SESSION_COMMANDS.has(leafName)) return 'daemon'
    throw new Error(`unclassified session command: ${leafName}`)
  }
  return 'server'
}

function literalCommands(source) {
  return [...source.matchAll(/\.command\(\s*(['"])(.*?)\1/gs)].map((match) => match[2])
}

function assignedCommandGroups(source) {
  return new Set(
    [...source.matchAll(/(?:const|let)\s+\w+\s*=\s*[^\n;]*\.command\(\s*(['"])(.*?)\1/gs)].map(
      (match) => match[2],
    ),
  )
}

function dynamicSessionCommands(source) {
  const loop = source.match(
    /for\s*\(\s*const\s+operation\s+of\s*\[([\s\S]*?)\]\s+as\s+const\s*\)/,
  )
  if (!loop) return []
  return [...loop[1].matchAll(/\[\s*(['"])(.*?)\1\s*,/g)].map((match) => match[2])
}

function rootCommand(moduleName, source, groups) {
  const [group] = groups
  if (group) return slugCommand(group)
  if (moduleName === 'daemon-resource.ts') return 'daemon'
  if (moduleName === 'usage.ts') return ''
  if (moduleName === 'internal.ts') {
    const internal = source.match(/new\s+Command\(\s*(['"])(.*?)\1/)
    return internal ? slugCommand(internal[2]) : 'internal'
  }
  return ''
}

async function enumerateCli(root) {
  const directory = join(root, 'daemon/src/cli/commands')
  const files = (await readdir(directory)).filter((file) => file.endsWith('.ts')).sort()
  const entries = []
  for (const moduleName of files) {
    const source = await readFile(join(directory, moduleName), 'utf8')
    const groups = assignedCommandGroups(source)
    const rootName = rootCommand(moduleName, source, groups)
    const leafCommands = literalCommands(source).filter((command) => !groups.has(command))
    if (moduleName === 'session.ts') leafCommands.push(...dynamicSessionCommands(source))
    for (const rawCommand of leafCommands) {
      const leafName = slugCommand(rawCommand)
      const publicCommand = [rootName, leafName].filter(Boolean).join(' ')
      entries.push({
        id: `cli:${moduleName}:${publicCommand.replaceAll(' ', '-')}`,
        surface: 'cli',
        module: moduleName,
        symbol: publicCommand,
        kind: commandKind(moduleName, leafName),
      })
    }
  }
  return entries.sort((a, b) => a.id.localeCompare(b.id))
}

function requireTypeScript(root) {
  return createRequire(join(root, 'daemon/package.json'))('typescript')
}

function hasExportModifier(ts, node) {
  return Boolean(node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword))
}

async function enumerateWebapp(root, ts) {
  const directory = join(root, 'webapp/src/lib/sdk/modules')
  const files = (await readdir(directory)).filter((file) => file.endsWith('.ts')).sort()
  const entries = []
  for (const file of files) {
    const source = await readFile(join(directory, file), 'utf8')
    const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
    for (const statement of sourceFile.statements) {
      if (ts.isClassDeclaration(statement) && hasExportModifier(ts, statement)) {
        for (const member of statement.members) {
          if (!ts.isMethodDeclaration(member) || !member.name) continue
          if (ts.isPrivateIdentifier(member.name)) continue
          const symbol = member.name.getText(sourceFile).replace(/^['"]|['"]$/g, '')
          entries.push({
            id: `webapp:${file}:${symbol}`,
            surface: 'webapp',
            module: file,
            symbol,
          })
        }
      } else if (
        ts.isFunctionDeclaration(statement) &&
        statement.name &&
        hasExportModifier(ts, statement)
      ) {
        const symbol = statement.name.text
        entries.push({
          id: `webapp:${file}:${symbol}`,
          surface: 'webapp',
          module: file,
          symbol,
        })
      }
    }
  }
  return entries.sort((a, b) => a.id.localeCompare(b.id))
}

function stringArrayInitializer(ts, sourceFile, variableName) {
  for (const statement of sourceFile.statements) {
    if (!ts.isVariableStatement(statement)) continue
    for (const declaration of statement.declarationList.declarations) {
      if (declaration.name.getText(sourceFile) !== variableName || !declaration.initializer) continue
      let initializer = declaration.initializer
      if (ts.isAsExpression(initializer)) initializer = initializer.expression
      if (!ts.isArrayLiteralExpression(initializer)) continue
      return initializer.elements.map((element) => {
        if (!ts.isStringLiteral(element)) throw new Error(`${variableName} contains non-string item`)
        return element.text
      })
    }
  }
  throw new Error(`Unable to find ${variableName}`)
}

async function enumerateServer(root, ts) {
  const path = join(root, 'server/src/methods.ts')
  const source = await readFile(path, 'utf8')
  const sourceFile = ts.createSourceFile(basename(path), source, ts.ScriptTarget.Latest, true)
  return stringArrayInitializer(ts, sourceFile, 'SERVER_METHODS')
    .map((method) => ({
      id: `server:${method}`,
      surface: 'server',
      module: 'server/src/methods.ts',
      symbol: method,
    }))
    .sort((a, b) => a.id.localeCompare(b.id))
}

function collectMethodValues(ts, sourceFile) {
  const values = new Map()
  let methodsObject
  for (const statement of sourceFile.statements) {
    if (!ts.isVariableStatement(statement)) continue
    for (const declaration of statement.declarationList.declarations) {
      if (declaration.name.getText(sourceFile) !== 'Methods' || !declaration.initializer) continue
      methodsObject = ts.isAsExpression(declaration.initializer)
        ? declaration.initializer.expression
        : declaration.initializer
    }
  }
  if (!methodsObject || !ts.isObjectLiteralExpression(methodsObject)) {
    throw new Error('Unable to find daemon Methods object')
  }
  for (const moduleProperty of methodsObject.properties) {
    if (!ts.isPropertyAssignment(moduleProperty)) continue
    const moduleName = moduleProperty.name.getText(sourceFile)
    if (!ts.isObjectLiteralExpression(moduleProperty.initializer)) continue
    for (const methodProperty of moduleProperty.initializer.properties) {
      if (!ts.isPropertyAssignment(methodProperty) || !ts.isStringLiteral(methodProperty.initializer)) {
        continue
      }
      values.set(
        `Methods.${moduleName}.${methodProperty.name.getText(sourceFile)}`,
        methodProperty.initializer.text,
      )
    }
  }
  return values
}

async function enumerateDaemon(root, ts) {
  const methodsPath = join(root, 'daemon/src/wire/methods.ts')
  const methodsSource = await readFile(methodsPath, 'utf8')
  const methodsFile = ts.createSourceFile(
    basename(methodsPath),
    methodsSource,
    ts.ScriptTarget.Latest,
    true,
  )
  const values = collectMethodValues(ts, methodsFile)
  const routerPath = join(root, 'daemon/src/router-setup.ts')
  const routerSource = await readFile(routerPath, 'utf8')
  const routerFile = ts.createSourceFile(
    basename(routerPath),
    routerSource,
    ts.ScriptTarget.Latest,
    true,
  )
  const methods = []
  function visit(node) {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'register' &&
      node.arguments.length > 0
    ) {
      const key = node.arguments[0].getText(routerFile)
      const method = values.get(key)
      if (!method) throw new Error(`Unable to resolve daemon router method ${key}`)
      methods.push(method)
    }
    ts.forEachChild(node, visit)
  }
  visit(routerFile)
  return methods
    .map((method) => ({
      id: `daemon:${method.replace(/^daemon\//, '')}`,
      surface: 'daemon',
      module: 'daemon/src/router-setup.ts',
      symbol: method,
    }))
    .sort((a, b) => a.id.localeCompare(b.id))
}

export async function enumeratePublicApiInventory(root) {
  const ts = requireTypeScript(root)
  const [cli, webapp, server, daemon] = await Promise.all([
    enumerateCli(root),
    enumerateWebapp(root, ts),
    enumerateServer(root, ts),
    enumerateDaemon(root, ts),
  ])
  const all = [...cli, ...webapp, ...server, ...daemon]
  return { cli, webapp, server, daemon, all }
}

export function parseLedgerRows(markdown) {
  const rows = []
  for (const match of markdown.matchAll(/<!--\s*api-ledger-row\s+([\s\S]*?)\s*-->/g)) {
    let row
    try {
      row = JSON.parse(match[1])
    } catch (error) {
      throw new Error(`invalid api ledger row JSON: ${error.message}`)
    }
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      throw new Error('invalid api ledger row JSON: expected object')
    }
    rows.push(row)
  }
  return rows
}

export function assertLedgerCoverage(inventory, rows) {
  const expected = new Set(inventory.all.map((entry) => entry.id))
  const seen = new Set()
  for (const row of rows) {
    if (seen.has(row.id)) throw new Error(`duplicate ledger row: ${row.id}`)
    seen.add(row.id)
    if (!LEDGER_STATUSES.has(row.status)) throw new Error(`invalid ledger status: ${row.status}`)
    if (typeof row.evidence !== 'string' || row.evidence.length === 0) {
      throw new Error(`ledger evidence is required: ${row.id}`)
    }
  }
  for (const id of expected) if (!seen.has(id)) throw new Error(`missing ledger row: ${id}`)
  for (const id of seen) if (!expected.has(id)) throw new Error(`extra ledger row: ${id}`)
  return rows
}
