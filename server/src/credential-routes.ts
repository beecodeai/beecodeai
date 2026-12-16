import type { Register } from './business-shared.js'
import {
  credentialCreate,
  credentialCreateTemporary,
  credentialCreateTemporaryFromModelProvider,
} from './credential-create-routes.js'
import { credentialDelete } from './credential-delete-routes.js'
import {
  credentialGet,
  credentialList,
  credentialReveal,
  credentialUsage,
} from './credential-read-routes.js'
import { credentialUpdate } from './credential-update-routes.js'

export function registerCredentialRoutes(register: Register) {
  for (const [method, handler] of Object.entries({
    'credential/create': credentialCreate,
    'credential/createTemporary': credentialCreateTemporary,
    'credential/createTemporaryFromModelProvider': credentialCreateTemporaryFromModelProvider,
    'credential/list': credentialList,
    'credential/get': credentialGet,
    'credential/reveal': credentialReveal,
    'credential/update': credentialUpdate,
    'credential/delete': credentialDelete,
    'credential/usage': credentialUsage,
  }))
    register(method, handler)
}
