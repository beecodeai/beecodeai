import type { Register } from './business-shared.js'
import { taskCreate } from './task-create-routes.js'
import {
  taskAuthorizeCredential,
  taskGetCredentials,
  taskRevokeCredential,
} from './task-credential-routes.js'
import { taskEvents, taskGet, taskLatestRecurringInstance, taskList } from './task-read-routes.js'
import {
  taskMarkReadThrough,
  taskPinned,
  taskSetOwner,
  taskSetParent,
  taskWatching,
} from './task-state-routes.js'

export function registerTaskRoutes(register: Register) {
  register('task/create', taskCreate)
  register('task/get', taskGet)
  register('task/getLatestRecurringInstance', taskLatestRecurringInstance)
  register('task/getCredentials', taskGetCredentials)
  register('task/authorizeCredential', taskAuthorizeCredential)
  register('task/revokeCredential', taskRevokeCredential)
  register('task/markReadThrough', taskMarkReadThrough)
  register('task/list', taskList)
  register('task/getEvents', taskEvents)
  register('task/setParent', taskSetParent)
  register('task/setPinned', taskPinned)
  register('task/setWatching', taskWatching)
  register('task/setOwner', taskSetOwner)
}
