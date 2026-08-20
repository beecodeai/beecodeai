import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'

const script = await readFile(new URL('./build-windows.mjs', import.meta.url), 'utf8')

describe('Windows desktop build', () => {
	it('routes every cargo invocation through the pinned container wrapper', async () => {
		const cargoWrapper = await readFile(new URL('./cargo', import.meta.url), 'utf8')

		expect(cargoWrapper).toContain('cargo-xwin-docker')
		expect(script).toContain("PATH: `${join(root, 'scripts')}:${process.env.PATH ?? ''}`")
		expect(script).not.toContain("'--runner'")
	})

	it('writes stable release filenames instead of builder absolute paths', async () => {
		expect(script).toContain("file: 'beecodeai.exe'")
		expect(script).toContain("file: 'beecodeai-desktop.exe'")
		expect(script).toContain("file: 'BeeCodeAI-Setup.exe'")
		expect(script).not.toContain('file: daemon')
		expect(script).not.toContain('file: desktopExe')
		expect(script).not.toContain('file: setup')
		expect(script).toContain('Buffer.from(buildId)')
		expect(await readFile(new URL('./cargo-xwin-docker', import.meta.url), 'utf8')).toContain(
			'-e BEECODEAI_BUILD_ID=',
		)
	})
})
