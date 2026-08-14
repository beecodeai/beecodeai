import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const scriptPath = join(import.meta.dirname, '..', 'install.sh')

describe('daemon/install.sh contract', () => {
  it('runs dependency-free preflight before clean install and production build', async () => {
    const script = await readFile(scriptPath, 'utf8')
    const preflight = script.indexOf('"$HELPER" preflight')
    const npmCi = script.indexOf('"$NPM_BIN" ci')
    const build = script.indexOf('"$NPM_BIN" run build')
    expect(preflight).toBeGreaterThan(0)
    expect(npmCi).toBeGreaterThan(preflight)
    expect(build).toBeGreaterThan(npmCi)
  })

  it('only accepts server-url and computer-id and does not clone or download', async () => {
    const script = await readFile(scriptPath, 'utf8')
    expect(script).toContain('--server-url')
    expect(script).toContain('--computer-id')
    expect(script).not.toMatch(/--listen-port|--data-dir|--advertise-endpoint|BEECODEAI_DIR/)
    expect(script).not.toMatch(/\bgit\s+clone\b|\bcurl\b|\bwget\b|download release/i)
  })

  it('installs the fixed v6 service and executes exact readiness', async () => {
    const script = await readFile(scriptPath, 'utf8')
    expect(script).toContain('/etc/systemd/system/beecodeai-daemon-v6.service')
    expect(script).toContain('http://127.0.0.1:9690')
    expect(script).toContain('"$HELPER" ready')
    expect(script).toContain('systemctl restart "$SERVICE_NAME"')
  })
})
