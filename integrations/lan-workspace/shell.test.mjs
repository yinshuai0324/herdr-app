import { strict as assert } from 'node:assert'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { quoteShell, smbGitConfigPath, workspaceTerminalCommand } from './shell.mjs'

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

test('a denied volume lists the remote permission to grant and still starts the terminal', { skip: process.platform !== 'darwin' }, () => {
  const project = mkdtempSync('/private/tmp/duodian-volume-test-')
  try {
    const policy = `(version 1) (allow default) (deny file-read-data (literal ${JSON.stringify(project)}))`
    const command = workspaceTerminalCommand(`cd -- ${quoteShell(project)}`, ['/usr/bin/printf', 'shell started'])
    const result = spawnSync('/usr/bin/sandbox-exec', ['-p', policy, '/bin/sh', '-c', command], { encoding: 'utf8' })

    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout, 'shell started')
    assert.match(result.stderr, /远端 Mac 拒绝了共享目录访问。.*Herdr Core.*网络宗卷/)
  } finally {
    rmSync(project, { recursive: true, force: true })
  }
})

test('SMB Git ignores synthesized modes only on the shared mount', { skip: process.platform !== 'darwin' }, () => {
  const root = mkdtempSync('/private/tmp/duodian-git-mode-')
  const mount = join(root, 'session', '.gitconfig')
  const local = join(root, 'local')
  const git = (repo, ...args) => execFileSync('/usr/bin/git', ['-C', repo, ...args])
  try {
    for (const repo of [mount, local]) {
      mkdirSync(repo, { recursive: true })
      git(repo, 'init', '-q')
      git(repo, 'config', 'core.filemode', 'true')
    }
    writeFileSync(smbGitConfigPath(mount), '[core]\nfileMode = false\n')
    const config = (repo, key) => {
      const command = workspaceTerminalCommand('true', ['/usr/bin/git', '-C', repo, 'config', '--get', key], mount)
      return execFileSync('/bin/sh', ['-c', command], { encoding: 'utf8', env: {
        GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'test.preserved', GIT_CONFIG_VALUE_0: 'yes',
      } }).trim()
    }
    assert.equal(config(mount, 'core.filemode'), 'false')
    assert.equal(config(local, 'core.filemode'), 'true')
    assert.equal(config(mount, 'test.preserved'), 'yes')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
