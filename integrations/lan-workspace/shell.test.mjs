import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { quoteShell, workspaceTerminalCommand } from './shell.mjs'

test('a shared terminal can list Chinese file names in an ASCII SSH environment', { skip: process.platform !== 'darwin' }, () => {
  const root = mkdtempSync(join(tmpdir(), 'herdr-ssh-locale-'))
  const project = join(root, "共享项目's folder")
  const filename = '00_中文目录.md'
  try {
    mkdirSync(project)
    writeFileSync(join(project, filename), '')
    const command = workspaceTerminalCommand(`cd -- ${quoteShell(project)}`, ['/bin/ls', '-1q'])
    const output = execFileSync('/bin/sh', ['-c', command], {
      encoding: 'utf8',
      env: { LC_ALL: 'C', LANG: 'C' },
    })
    assert.equal(output.trim(), filename)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a shared terminal keeps the remote UTF-8 locale', { skip: process.platform !== 'darwin' }, () => {
  const command = workspaceTerminalCommand('cd -- /', ['/bin/sh', '-c', 'printf "%s" "$LC_ALL"'])
  const output = execFileSync('/bin/sh', ['-c', command], {
    encoding: 'utf8',
    env: { LC_ALL: 'zh_CN.UTF-8' },
  })
  assert.equal(output, 'zh_CN.UTF-8')
})
