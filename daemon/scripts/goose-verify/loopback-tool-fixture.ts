import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'

export type GooseLoopbackMode = 'success' | 'failure'
export type GooseLoopbackTool =
  | 'shell'
  | 'shell-timeout'
  | 'shell-interrupt'
  | 'shell-read'
  | 'write'
  | 'edit'

interface LoopbackToolFixtureOptions {
  mode: GooseLoopbackMode
  tool: GooseLoopbackTool
  commandPidFile: string
  grandchildPidFile: string
  releaseFile: string
  markerFile: string
  readFixtureFile: string
  uniqueOutput: string
  uniqueError: string
  writtenFileName: string
  writtenFile: string
  editorFileName: string
  editorFile: string
  initialEditorContent: string
  editedContent: string
}

export class LoopbackToolFixture {
  constructor(private readonly options: LoopbackToolFixtureOptions) {}

  get isShell(): boolean {
    return this.options.tool.startsWith('shell')
  }

  buildInvocation(): { name: string; input: Record<string, unknown> } {
    const options = this.options
    if (options.tool === 'write') {
      return {
        name: 'write',
        input: { path: options.writtenFileName, content: options.uniqueOutput },
      }
    }
    if (options.tool === 'edit') {
      return {
        name: 'edit',
        input: {
          path: options.editorFileName,
          before: options.initialEditorContent,
          after: options.editedContent,
        },
      }
    }

    const input: Record<string, unknown> = { command: this.buildShellCommand() }
    if (options.tool === 'shell-timeout') input.timeout_secs = 1
    return { name: 'shell', input }
  }

  expectedEvidence(): string {
    if (this.options.tool === 'write') return this.options.writtenFileName
    if (this.options.tool === 'edit') return this.options.editorFileName
    if (this.options.tool === 'shell-timeout') return 'timed out'
    return this.options.uniqueOutput
  }

  verifyDiskEffect(): boolean {
    const options = this.options
    if (options.tool === 'write') {
      assert.equal(readFileSync(options.writtenFile, 'utf8'), options.uniqueOutput)
    }
    if (options.tool === 'edit') {
      assert.equal(readFileSync(options.editorFile, 'utf8'), options.editedContent)
    }
    return true
  }

  private buildShellCommand(): string {
    const options = this.options
    return [
      `echo $$ > ${options.commandPidFile}`,
      `(sleep 300 >/dev/null 2>&1 & echo $! > ${options.grandchildPidFile})`,
      `echo "${options.uniqueOutput}"`,
      `echo "${options.uniqueError}" >&2`,
      `printf 'cwd=%s\n' "$PWD"`,
      `printf 'path=%s\n' "$PATH"`,
      `printf 'agent_session=%s\n' "\${AGENT_SESSION_ID:-MISSING}"`,
      ...(options.tool === 'shell-read'
        ? [
            `rg --fixed-strings '${options.uniqueOutput}' ${options.readFixtureFile}`,
            `cat ${options.readFixtureFile}`,
            `sed -n '2p' ${options.readFixtureFile}`,
          ]
        : []),
      `echo "${options.uniqueOutput}" > ${options.markerFile}`,
      `echo "${options.uniqueOutput}" > relative-marker.txt`,
      `while [ ! -f ${options.releaseFile} ]; do sleep 0.1; done`,
      ...(options.mode === 'failure' ? ['exit 7'] : []),
    ].join('\n')
  }
}
