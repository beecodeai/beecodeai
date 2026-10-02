import type { Command } from 'commander'
import {
  getPublicCommandDefinition,
  PUBLIC_COMMAND_DEFINITIONS,
  type PublicCommandName,
} from './public-command-metadata'
import type { CliCommandServices } from './runtime-services'

export type { PublicCommandName } from './public-command-metadata'

export const PUBLIC_COMMAND_NAMES = PUBLIC_COMMAND_DEFINITIONS.map((entry) => entry.name)

type PublicCommandRegistrar = (program: Command, services: CliCommandServices) => void

export interface PublicCommandCatalogEntry {
  name: PublicCommandName
  description: string
  load: () => Promise<PublicCommandRegistrar>
}

export const publicCommandCatalog: readonly PublicCommandCatalogEntry[] = [
  {
    name: 'daemon',
    description: getPublicCommandDefinition('daemon').description,
    load: () => import('./commands/daemon').then((module) => module.registerDaemonCommands),
  },
  {
    name: 'repo',
    description: getPublicCommandDefinition('repo').description,
    load: () => import('./commands/repo').then((module) => module.registerRepoCommands),
  },
  {
    name: 'task',
    description: getPublicCommandDefinition('task').description,
    load: () => import('./commands/task').then((module) => module.registerTaskCommands),
  },
  {
    name: 'comment',
    description: getPublicCommandDefinition('comment').description,
    load: () => import('./commands/comment').then((module) => module.registerCommentCommands),
  },
  {
    name: 'pr',
    description: getPublicCommandDefinition('pr').description,
    load: () => import('./commands/pr').then((module) => module.registerPullRequestCommands),
  },
  {
    name: 'agent',
    description: getPublicCommandDefinition('agent').description,
    load: () => import('./commands/agent').then((module) => module.registerAgentCommands),
  },
  {
    name: 'session',
    description: getPublicCommandDefinition('session').description,
    load: () => import('./commands/session').then((module) => module.registerSessionCommands),
  },
  {
    name: 'attachment',
    description: getPublicCommandDefinition('attachment').description,
    load: () => import('./commands/attachment').then((module) => module.registerAttachmentCommands),
  },
  {
    name: 'workfile',
    description: getPublicCommandDefinition('workfile').description,
    load: () => import('./commands/workfile').then((module) => module.registerWorkfileCommands),
  },
  {
    name: 'credential',
    description: getPublicCommandDefinition('credential').description,
    load: () => import('./commands/credential').then((module) => module.registerCredentialCommands),
  },
  {
    name: 'heavy',
    description: getPublicCommandDefinition('heavy').description,
    load: () => import('./commands/heavy').then((module) => module.registerHeavyCommands),
  },
  {
    name: 'model-provider',
    description: getPublicCommandDefinition('model-provider').description,
    load: () =>
      import('./commands/model-provider').then((module) => module.registerModelProviderCommands),
  },
  {
    name: 'memory',
    description: getPublicCommandDefinition('memory').description,
    load: () => import('./commands/memory').then((module) => module.registerMemoryCommands),
  },
  {
    name: 'collection',
    description: getPublicCommandDefinition('collection').description,
    load: () => import('./commands/collection').then((module) => module.registerCollectionCommands),
  },
  {
    name: 'runtime',
    description: getPublicCommandDefinition('runtime').description,
    load: () => import('./commands/runtime').then((module) => module.registerRuntimeCommands),
  },
  {
    name: 'usage',
    description: getPublicCommandDefinition('usage').description,
    load: () => import('./commands/usage').then((module) => module.registerUsageCommand),
  },
  {
    name: 'audit',
    description: getPublicCommandDefinition('audit').description,
    load: () => import('./commands/audit').then((module) => module.registerAuditCommands),
  },
]

const catalogByName = new Map(publicCommandCatalog.map((entry) => [entry.name, entry]))

export function isPublicCommandName(value: string): value is PublicCommandName {
  return catalogByName.has(value as PublicCommandName)
}

export function getPublicCommandEntry(name: PublicCommandName): PublicCommandCatalogEntry {
  const entry = catalogByName.get(name)
  if (!entry) throw new Error(`Unknown public command: ${name}`)
  return entry
}
