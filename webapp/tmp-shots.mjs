import { chromium } from '@playwright/test'
import { mkdirSync } from 'node:fs'

const serverUrl = 'http://127.0.0.1:41285'
const webappUrl = 'http://127.0.0.1:36687'
const email = 'acceptance-admin@example.test'
const password = 'acceptance-password'
const outDir = process.argv[2] ?? '/tmp'
mkdirSync(outDir, { recursive: true })

const login = await fetch(serverUrl + '/api/auth/login', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ email, password }),
})
if (!login.ok) throw new Error('login failed: ' + (await login.text()))
const { token } = await login.json()

async function rpc(method, body = {}) {
  const res = await fetch(serverUrl + '/api/' + method, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
    body: JSON.stringify(body),
  })
  if (!res.ok) throw new Error(method + ' failed: ' + (await res.text()))
  return res.json()
}

const credentials = (await rpc('credential/list')).items
const repos = (await rpc('repo/list')).items.filter((r) => r.deletedAt === null)
const credential = credentials[0]
const repo = repos.find((r) => r.id === (credential?.ownerRepoId ?? repos[0]?.id)) ?? repos[0]
console.log('credentials', credentials.length, 'repos', repos.length, 'credential', credential?.id, 'repo', repo?.id)

const browser = await chromium.launch()
const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 })
await context.addInitScript(
  ([serverKey, sessionKey, origin, humanToken]) => {
    localStorage.setItem(serverKey, origin)
    localStorage.setItem(sessionKey, humanToken)
  },
  ['beecodeai_server_url', 'beecodeai.humanSession:' + new URL(serverUrl).origin, serverUrl, token],
)
const page = await context.newPage()
async function shot(path, name, waitFor) {
  await page.goto(webappUrl + path, { waitUntil: 'networkidle' })
  if (waitFor) {
    try {
      await page.getByText(waitFor, { exact: false }).first().waitFor({ timeout: 8000 })
    } catch {}
  }
  await page.waitForTimeout(800)
  await page.screenshot({ path: outDir + '/' + name })
  console.log('shot', name, page.url())
}

await shot('/credentials', 'credentials-list.png')
await shot('/credentials/create', 'credentials-create.png')
if (credential) await shot('/credentials/' + credential.id + '/detail', 'credentials-detail.png')
if (repo) await shot('/repos/' + repo.id + '/credentials', 'repo-credentials.png')
await browser.close()
console.log('done')
