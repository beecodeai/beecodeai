import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { generateRunnerRegistration, REGISTRATION_MARKER } from '../../src/gitea-runner-token.js'

const dirs: string[] = []

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitea-runner-token-'))
  dirs.push(dir)
  return dir
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe('generateRunnerRegistration', () => {
  it('writes the org token with the installer marker and 0600', async () => {
    const dir = tempDir()
    const endpointFile = path.join(dir, 'gitea.env')
    const outputFile = path.join(dir, 'endpoints', 'gitea-runner-registration.env')
    fs.writeFileSync(
      endpointFile,
      'GITEA_URL=http://gitea.local:3000\nGITEA_SERVICE_TOKEN=svc-token\n',
    )
    const calls: string[] = []
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      calls.push(`${init?.method ?? 'GET'} ${url}`)
      if (url === 'http://gitea.local:3000/api/v1/user') {
        return json({ login: 'admin', is_admin: true })
      }
      if (url === 'http://gitea.local:3000/api/v1/orgs/beecodeai') {
        return json({ name: 'beecodeai' })
      }
      if (url.endsWith('/api/v1/orgs/beecodeai/actions/runners/registration-token')) {
        expect(init?.method).toBe('POST')
        return json({ token: 'tok-123' })
      }
      return json({}, 500)
    }) as typeof fetch

    const result = await generateRunnerRegistration({
      endpointFile,
      outputFile,
      deployment: 'default',
      orgName: 'beecodeai',
      fetchImpl,
    })

    expect(result).toEqual({ orgName: 'beecodeai', created: false })
    const content = fs.readFileSync(outputFile, 'utf8')
    expect(content.split('\n')[0]).toBe(REGISTRATION_MARKER)
    expect(content).toContain('GITEA_RUNNER_ORG=beecodeai')
    expect(content).toContain('GITEA_RUNNER_DEPLOYMENT=default')
    expect(content).toContain('GITEA_INSTANCE_URL=http://gitea.local:3000')
    expect(content).toContain('GITEA_RUNNER_REGISTRATION_TOKEN=tok-123')
    expect(fs.statSync(outputFile).mode & 0o777).toBe(0o600)
    expect(calls).toContain(
      'POST http://gitea.local:3000/api/v1/orgs/beecodeai/actions/runners/registration-token',
    )
  })

  it('creates the org when it is missing', async () => {
    const dir = tempDir()
    const endpointFile = path.join(dir, 'gitea.env')
    const outputFile = path.join(dir, 'gitea-runner-registration.env')
    fs.writeFileSync(
      endpointFile,
      'GITEA_URL=http://gitea.local:3000\nGITEA_SERVICE_TOKEN=svc-token\n',
    )
    let orgPosts = 0
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (url === 'http://gitea.local:3000/api/v1/user') {
        return json({ login: 'admin', is_admin: true })
      }
      if (url === 'http://gitea.local:3000/api/v1/orgs/beecodeai') {
        return json({}, 404)
      }
      if (url === 'http://gitea.local:3000/api/v1/orgs' && init?.method === 'POST') {
        orgPosts += 1
        return json({ name: 'beecodeai' }, 201)
      }
      if (url.endsWith('/actions/runners/registration-token')) {
        return json({ token: 'tok-new' })
      }
      return json({}, 500)
    }) as typeof fetch

    const result = await generateRunnerRegistration({
      endpointFile,
      outputFile,
      deployment: 'prod',
      orgName: 'beecodeai',
      fetchImpl,
    })

    expect(result.created).toBe(true)
    expect(orgPosts).toBe(1)
    expect(fs.readFileSync(outputFile, 'utf8')).toContain('GITEA_RUNNER_REGISTRATION_TOKEN=tok-new')
  })

  it('refuses to overwrite a registration file for another org', async () => {
    const dir = tempDir()
    const endpointFile = path.join(dir, 'gitea.env')
    const outputFile = path.join(dir, 'gitea-runner-registration.env')
    fs.writeFileSync(
      endpointFile,
      'GITEA_URL=http://gitea.local:3000\nGITEA_SERVICE_TOKEN=svc-token\n',
    )
    fs.writeFileSync(outputFile, `${REGISTRATION_MARKER}\nGITEA_RUNNER_ORG=other\n`)

    await expect(
      generateRunnerRegistration({
        endpointFile,
        outputFile,
        deployment: 'default',
        orgName: 'beecodeai',
        fetchImpl: (async () => json({})) as typeof fetch,
      }),
    ).rejects.toThrow(/belongs to org other/)
  })

  it('fails when the endpoint has no service token', async () => {
    const dir = tempDir()
    const endpointFile = path.join(dir, 'gitea.env')
    fs.writeFileSync(endpointFile, 'GITEA_URL=http://gitea.local:3000\n')
    await expect(
      generateRunnerRegistration({
        endpointFile,
        outputFile: path.join(dir, 'out.env'),
        deployment: 'default',
        orgName: 'beecodeai',
        fetchImpl: (async () => json({})) as typeof fetch,
      }),
    ).rejects.toThrow(/missing GITEA_URL or GITEA_SERVICE_TOKEN/)
  })

  it('fails when the existing registration file cannot be read', async () => {
    const dir = tempDir()
    const endpointFile = path.join(dir, 'gitea.env')
    const outputFile = path.join(dir, 'out.env')
    fs.writeFileSync(
      endpointFile,
      'GITEA_URL=http://gitea.local:3000\nGITEA_SERVICE_TOKEN=svc-token\n',
    )
    fs.mkdirSync(outputFile)
    await expect(
      generateRunnerRegistration({
        endpointFile,
        outputFile,
        deployment: 'default',
        orgName: 'beecodeai',
        fetchImpl: (async () => json({})) as typeof fetch,
      }),
    ).rejects.toThrow(/cannot read Gitea endpoint/)
  })
})
