import { describe, expect, it } from 'vitest'
import { guessLangFromPath, guessPreviewLang } from '@/lib/shiki'

describe('guessLangFromPath', () => {
  it.each([
    ['Dockerfile', 'docker'],
    ['dockerfile', 'docker'],
    ['Dockerfile.dev', 'docker'],
    ['Dockerfile.PROD', 'docker'],
    ['app.Dockerfile', 'docker'],
    ['Containerfile', 'docker'],
    ['Containerfile.prod', 'docker'],
    ['app.Containerfile', 'docker'],
    ['Makefile', 'make'],
    ['GNUmakefile', 'make'],
    ['Makefile.am', 'make'],
    ['MAKEFILE', 'make'],
    ['/etc/nginx/nginx.conf', 'nginx'],
    ['C:\\repo\\Dockerfile', 'docker'],
    ['my.cnf', 'ini'],
    ['httpd.conf', 'apache'],
    ['apache2.conf', 'apache'],
    ['sshd_config', 'ssh-config'],
    ['ssh_config', 'ssh-config'],
    ['sshd-config', 'ssh-config'],
    ['.bash-profile', 'bash'],
    ['app.conf', 'ini'],
    ['app.cfg', 'ini'],
    ['app.cnf', 'ini'],
    ['app.repo', 'ini'],
    ['app.network', 'ini'],
    ['app.netdev', 'ini'],
    ['app.link', 'ini'],
    ['app.inf', 'ini'],
    ['app.properties', 'ini'],
    ['app.service', 'systemd'],
    ['app.timer', 'systemd'],
    ['app.socket', 'systemd'],
    ['app.mount', 'systemd'],
    ['app.target', 'systemd'],
    ['app.path', 'systemd'],
    ['app.slice', 'systemd'],
    ['app.scope', 'systemd'],
    ['app.automount', 'systemd'],
    ['app.swap', 'systemd'],
    ['app.device', 'systemd'],
    ['app.desktop', 'desktop'],
    ['.env', 'ini'],
    ['.env.local', 'ini'],
    ['.env.md', 'markdown'],
    ['.bashrc', 'bash'],
    ['.profile', 'bash'],
    ['.gitconfig', 'ini'],
    ['.editorconfig', 'ini'],
    ['run.bat', 'bat'],
    ['main.dart', 'dart'],
    ['script.pl', 'perl'],
    ['module.pm', 'perl'],
    ['paper.tex', 'tex'],
    ['main.tcl', 'tcl'],
    ['script.scm', 'scheme'],
    ['main.dtd', 'text'],
    ['sub.srt', 'text'],
    ['main.h', 'c'],
    ['file.dockerfile', 'docker'],
    ['file.makefile', 'make'],
    ['Caddyfile', 'text'],
    ['bin/deploy', 'text'],
    ['unknown.xyz', 'text'],
  ])('maps %s to %s', (filePath, expected) => {
    expect(guessLangFromPath(filePath)).toBe(expected)
  })

  it('keeps document extensions ahead of Dockerfile/Makefile prefixes', () => {
    expect(guessLangFromPath('Dockerfile.md')).toBe('markdown')
    expect(guessLangFromPath('Dockerfile.txt')).toBe('text')
    expect(guessLangFromPath('Makefile.md')).toBe('markdown')
    expect(guessLangFromPath('Makefile.txt')).toBe('text')
  })
})

describe('guessPreviewLang', () => {
  it('prefers the display filename and falls back to the stored name', () => {
    expect(guessPreviewLang('Dockerfile', '12.bin')).toBe('docker')
    expect(guessPreviewLang('run.bat', '12.bin')).toBe('bat')
    expect(guessPreviewLang('报告', '3.py')).toBe('python')
    expect(guessPreviewLang('note', '12.bin')).toBe('text')
  })
})
