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
    # Check here because macOS evaluates access for the Herdr Core terminal.
    # A permission prompt on the remote desktop must not hold up the shell.
    if IFS= read -r -t 2 access_error < <(LC_ALL=C exec /bin/ls -f . </dev/null 2>&1 >/dev/null); then
      case "$access_error" in
        *"Operation not permitted"*)
          printf '%s\\n' '远端 Mac 拒绝了共享目录访问。请在远端的「系统设置 → 隐私与安全性 → 文件和文件夹」中，为 Herdr Core 开启「网络宗卷」，再运行 ls。' >&2
          ;;
      esac
    fi
    exec ${start}
  }`
  return `/bin/bash -c ${quoteShell(script)}`
}
