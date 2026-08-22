import type Database from 'better-sqlite3'
import { buildV5IdMaps } from './import-ids.js'
import { type NameRename, proposedAgentName, resolveUniqueNames } from './import-names.js'
import type { ImportContext, V5ImportReport } from './import-types.js'

function rangeOf(map: Map<string, number>): { min: number; max: number } | null {
  const values = [...map.values()]
  return values.length === 0 ? null : { min: Math.min(...values), max: Math.max(...values) }
}

export function createImportContext(options: {
  source: Database.Database
  computerId: number
  now: number
  computerName: string
}): { context: ImportContext; stubRepos: string[] } {
  const { source } = options
  const assignment = buildV5IdMaps(source)
  const providerNames = resolveUniqueNames(
    (
      source.prepare('SELECT id FROM model_providers ORDER BY created_at,id').all() as Array<{
        id: string
      }>
    ).map((row) => ({ key: row.id, proposed: row.id })),
  )
  const credentialNames = resolveUniqueNames(
    (
      source.prepare('SELECT id,name FROM credentials ORDER BY created_at,id').all() as Array<{
        id: string
        name: string
      }>
    ).map((row) => ({ key: row.id, proposed: row.name })),
  )
  const repoNames = resolveUniqueNames(
    [
      ...assignment.stubRepos,
      ...(
        source.prepare('SELECT id FROM repos ORDER BY created_at,id').all() as Array<{
          id: string
        }>
      ).map((row) => row.id),
    ].map((id) => ({ key: id, proposed: id })),
  )
  const agentNames = resolveUniqueNames(
    (
      source
        .prepare(
          "SELECT id,display_name FROM agents WHERE runtime_type != 'external' ORDER BY created_at,id",
        )
        .all() as Array<{ id: string; display_name: string }>
    ).map((row) => ({
      key: row.id,
      proposed: proposedAgentName(row.display_name, row.id),
    })),
  )
  const renamedNames: V5ImportReport['renamedNames'] = []
  const collect = (table: string, renames: NameRename[]) => {
    for (const rename of renames) renamedNames.push({ table, ...rename })
  }
  collect('modelProviders', providerNames.renames)
  collect('credentials', credentialNames.renames)
  collect('repos', repoNames.renames)
  collect('agents', agentNames.renames)
  const maps = assignment.maps
  const report: V5ImportReport = {
    computerId: options.computerId,
    computerName: options.computerName,
    importedAt: options.now,
    tables: [],
    taskEvents: { source: 0, imported: 0, dropped: 0 },
    agents: { source: 0, imported: 0, dropped: 0 },
    sessions: { source: 0, imported: 0, dropped: 0 },
    stubRepos: [],
    deadAuthors: [],
    renamedNames,
    droppedCredentialRefs: [],
    droppedAgentChanges: 0,
    mentions: { rewritten: 0, keptUnmapped: 0 },
    idRanges: {
      modelProviders: rangeOf(maps.providers),
      credentials: rangeOf(maps.credentials),
      repos: rangeOf(maps.repos),
      deadAuthors: rangeOf(maps.deadAuthors),
      agents: rangeOf(maps.agents),
      tasks: rangeOf(maps.tasks),
      sessions: rangeOf(maps.sessions),
    },
    attachments: {
      filesFound: 0,
      imported: 0,
      orphans: 0,
      missing: 0,
      missingRefs: [],
      oversized: 0,
      oversizedRefs: [],
      oversizedSizeBytes: {},
      sha256: {},
    },
  }
  return {
    context: {
      source,
      maps,
      names: {
        providers: providerNames.names,
        credentials: credentialNames.names,
        repos: repoNames.names,
        agents: agentNames.names,
      },
      computerId: options.computerId,
      now: options.now,
      report,
    },
    stubRepos: assignment.stubRepos,
  }
}
