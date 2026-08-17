/**
 * TerminalManager 真进程行为测试。
 *
 * 此文件不 mock child_process，锁定 Node spawn 对结构化 argv 的错误契约。
 */

import { randomUUID } from 'node:crypto'
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { TerminalManager } from '../../../src/runtime/goose/terminal-manager'

describe('TerminalManager executable resolution', () => {
  it('passes the requested environment directly to the terminal command', async () => {
    const manager = new TerminalManager()
    const { terminalId } = await manager.createTerminal({
      sessionId: 335153,
      command: process.execPath,
      args: ['-e', 'console.log(process.env.BEECODEAI_TEST_VALUE)'],
      env: [{ name: 'BEECODEAI_TEST_VALUE', value: 'visible-to-command' }],
    })

    await manager.waitForTerminalExit({ terminalId, sessionId: 335153 })
    await expect(manager.terminalOutput({ terminalId, sessionId: 335153 })).resolves.toMatchObject({
      output: 'visible-to-command\n',
    })
    await manager.releaseTerminal({ terminalId, sessionId: 335153 })
  })

  it('结构化 argv 的不存在命令在创建 terminal 时 reject', async () => {
    const manager = new TerminalManager()
    const command = `definitely-not-an-executable-${randomUUID()}`

    await expect(
      manager.createTerminal({ sessionId: 335153, command, args: ['--flag'] }),
    ).rejects.toMatchObject({
      code: 'ENOENT',
    })
  })

  it('结构化 argv 的非可执行路径在创建 terminal 时 reject EACCES', async () => {
    const directory = join(process.cwd(), 'tmp', `terminal-manager-${randomUUID()}`)
    const command = join(directory, 'not-executable')
    await mkdir(directory, { recursive: true })
    await writeFile(command, '#!/bin/sh\nexit 0\n', { mode: 0o644 })
    await chmod(command, 0o644)

    try {
      const manager = new TerminalManager()
      await expect(
        manager.createTerminal({ sessionId: 335153, command, args: ['--flag'] }),
      ).rejects.toMatchObject({
        code: 'EACCES',
      })
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('PATH 中的非可执行裸命令在创建 terminal 时 reject EACCES', async () => {
    const directory = join(process.cwd(), 'tmp', `terminal-manager-${randomUUID()}`)
    const command = 'not-executable'
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, command), '#!/bin/sh\nexit 0\n', { mode: 0o644 })
    await chmod(join(directory, command), 0o644)

    try {
      const manager = new TerminalManager()
      await expect(
        manager.createTerminal({
          sessionId: 335153,
          command,
          args: ['--flag'],
          env: [{ name: 'PATH', value: directory }],
        }),
      ).rejects.toMatchObject({ code: 'EACCES' })
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('结构化 argv 的目录路径在创建 terminal 时 reject EACCES', async () => {
    const manager = new TerminalManager()

    await expect(
      manager.createTerminal({ sessionId: 335153, command: '/', args: ['--flag'] }),
    ).rejects.toMatchObject({
      code: 'EACCES',
    })
  })

  it('结构化 argv 的无效 shebang 在创建 terminal 时 reject ENOENT', async () => {
    const directory = join(process.cwd(), 'tmp', `terminal-manager-${randomUUID()}`)
    const command = join(directory, 'invalid-shebang')
    await mkdir(directory, { recursive: true })
    await writeFile(command, '#!/not/a/real/interpreter\n')
    await chmod(command, 0o755)

    try {
      const manager = new TerminalManager()
      await expect(
        manager.createTerminal({ sessionId: 335153, command, args: ['--flag'] }),
      ).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
})
