export function quoteShell(value) {
  return "'" + value.replaceAll("'", "'\"'\"'") + "'"
}

export function workspaceTerminalCommand(shellDirectory, argv) {
  const start = argv?.length ? argv.map(quoteShell).join(' ') : '"${SHELL:-/bin/sh}" -i'
  // SSH exec can inherit an ASCII locale even when the local terminal uses UTF-8.
  const script = `${shellDirectory} && {
    if [ "$(/usr/bin/locale charmap 2>/dev/null)" != UTF-8 ]; then
      unset LC_ALL
      export LC_CTYPE=en_US.UTF-8
    fi
    exec ${start}
  }`
  return `/bin/sh -c ${quoteShell(script)}`
}
