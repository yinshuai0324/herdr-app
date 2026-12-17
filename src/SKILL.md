# herdr-app: drive the person's window

Herdr shows spaces, tabs and panes. herdr-core (`hc`) runs their terminals
and keeps them alive when the window closes. Use `herdr-app` only to change
what the person sees. For starting, reading, messaging, waiting on or cleaning
up agents and programs, read `hc --skill` and use hc.
Your terminal address is `$HC_TERMINAL_ID`; it is not a pane ID.

## Inspect before acting

```sh
herdr-app ls          # spaces > tabs > terminals, including pane IDs
herdr-app status      # current layout, focus, overlays, zoom and file/mod errors
herdr-app commands    # available commands, arguments and descriptions
```

`ls` and `status` talk to the running window, not a new app. `commands`
prints the built-in command list even without an open window. Do not launch bare
`herdr-app` to inspect it: that opens or raises the window. Do not stop,
signal or restart the person's app or core. A window closing does not kill
its terminals.

`app.check_updates` checks for newer releases on demand, even when automatic
checks are off. When Settings → Updates finds a version available, use
`app.download_update` to stage it and `app.update` to restart into it.
Package-managed cores are checked but updated through their package manager.
Dismiss a core update error with its × or `overlay.close {id:"core-update-error"}`;
it stays dismissed until the error changes or the update recovers.

## Show something when asked

New spaces and tabs are shown immediately unless the person moves elsewhere
while the launch starts (use the returned IDs rather than assuming focus): only
create them when asked.
To start one the person will look at later without moving them there, pass
`--focus false`:

```sh
herdr-app do space.new --name eng-123 --folder ~/code/app/eng-123 --argv '["claude"]' --task "Implement ENG-123" --focus false
```

Pick an explicit, useful name for every new space and tab; don't rely on
default names. Use IDs from `ls` rather than guessing or acting on the wrong
focused pane.
Tabs opened from the + agent menu are unnamed. `ls` lists their position
even when the tab bar shows the program or its session title.

```sh
herdr-app do space.new --name api --folder /path/to/api
herdr-app do tab.new --name "fix login" --argv '["claude"]' --task "Look at the login bug"
herdr-app do pane.split --direction right --pane p12
herdr-app do agent.focus --terminal t7
herdr-app do agent.select --index 3
```

`agent.select` uses the same navigation order as `agent.next` (1 = first).
In `keys.json`, `agent.select:3` selects the third agent in that order.

For a remote space:

```sh
herdr-app do space.new --name "remote api" --machine vps --folder /srv/api
```

The folder is on that machine; tabs and splits in the space stay there.
New-space keys and clicks follow the focused space's machine. Script commands
without `--machine` still use this computer; `--machine ''` explicitly chooses it.
The agent menu checks and starts agents in the remote Unix user's
login/interactive shell (sh, bash, zsh, dash, ksh or fish), including its
configured PATH. Other shells keep the sh launcher.
`terminal.open --folder /path --place down` starts the split in that folder,
including when `--argv` supplies a program. Without `--folder`, it follows the
focused terminal's folder. If an inherited local folder was deleted, new spaces,
tabs and splits retry in that machine's home. An explicit invalid folder
still fails.
`hc machine ls` lists machines. Use `hc run --on vps ...`, `hc exec --on vps ...`
and `hc file ... --on vps ...` for remote work, not your local file tools.

When a remote workspace is open, `pane.split --location local` adds a local
terminal to its tab. Use `--location remote` to explicitly split on the
workspace's remote host. Omit this option to inherit the source terminal's
location. Both locations use the existing `--direction` option.
In a local Ubuntu workspace the same choices mean Mac host and Ubuntu guest.
Interactive splits ask which to use. Shared project subdirectories map across
the two systems. A directory outside a share follows on the same system and
opens the destination's home when crossing systems. In a guest pane, Cmd+V or Ctrl+V
copies a Mac clipboard image into Ubuntu and pastes its guest path.

`do` accepts `--key value` arguments (JSON for arrays/objects) or one JSON
object. Unknown argument names fail and list valid names. Target IDs (`id`,
`pane`, `space`, `target`, `terminal`) must be strings; other non-null types fail before
the current-target default can apply. Null keeps its omitted-argument meaning.
Use `commands` to confirm the command's exact shape:

```sh
herdr-app do pane.split '{"direction":"right","pane":"p12"}'
```

`app.settings {section?}` opens or raises the movable Settings window. With a
section, it selects that page. Escape backs out of the current picker, edit,
or device page before it closes Settings.

`pane.swap {pane?, direction | target}` trades the places of `pane` (default:
the focused one) and its neighbor in a direction, or `target`, another pane of
the same tab. Give `direction` or `target`, not both. Focus stays with the same pane:

```sh
herdr-app do pane.swap '{"pane":"p12","target":"p14"}'
```

`terminal.send_key {keys, terminal?}` sends one key such as `ctrl-b` in keys.json
syntax. It defaults to the focused terminal, requires an attached view, and uses
the program's current keyboard mode and the same connection as typing.

`terminal.select_all {terminal?}` selects a terminal's whole screen and scrollback,
ready for `terminal.copy`. Without a target it follows keyboard focus. In vim and
other alternate-screen apps, it selects only that screen. Cmd+A runs it on macOS;
Linux and Windows have no default, so Ctrl+A stays with the shell.

`terminal.select {terminal?, at?: {row, col} | "cursor", to?: {row, col}, mode?: "cell" | "word" | "line"}`
replaces the selection, at the program cursor by default. Cells are zero-based and rows
count from the oldest retained history through the active screen. With `to`, the view
follows the exact moving end. Line mode with `to` covers whole screen rows, including blank
and soft-wrapped rows. Without `to`, word and line act like double and triple click.
`terminal.adjust_selection {terminal?, direction}` moves
the inclusive moving end and follows it in the view: left, right, up, down, page_up,
page_down, home, end, line_start, line_end. It fails without a selection.
`terminal.clear_selection {terminal?}` clears it; `terminal.copy` copies the focused terminal's selection.
These add no default keys or built-in copy mode. Mods read the inclusive selection
endpoints from `focused().selection` or `terminals()`; null means none (or no
attached view). Use `selection.end` as a copy-mode cursor. Selection facts update
when the selection changes, without refreshing readers on ordinary terminal output.
A copy-mode mod can read an attached view with `terminalRows(terminal, from, count)`.
It returns up to 128 rows at a time in the same coordinate space as the selection,
with cell text, wide-character flags, and soft-wrap boundaries.

`terminal.search` opens a find bar in the focused terminal. It searches that
terminal's screen and scrollback; Enter and Shift-Enter move between matches,
Escape closes the bar while its find field has focus, and each terminal keeps its own query (reopening selects it, so typing replaces it).
Clicking the terminal while the bar is open puts typing, including Escape, back in the program; the bar and its matches stay.

It prints the created IDs (for example `{ "pane": "...", "terminal": "..." }`)
or `{ "error": "..." }` and exits 1. Read the result, then inspect `ls` or
`status` to confirm. Commands invoked by an agent never open a missing-argument
dialog: supply all required arguments. A successful launch reply means the
terminal was created, not that its program started correctly. If it exits
with a nonzero code within two seconds, the window shows an error toast with
the exit code and last output lines.

On Windows, Settings → Machines can run "This computer" inside a WSL
distribution. Choose Restart or run `app.restart` to apply a selection; until
then the current environment stays active. If the selected distribution lacks
herdr-core, Setup offers to install it there. Herdr keeps WSL running after
closing the window. Switching environments lets the old distro stop.
`app.restart` saves layout
documents before relaunching and keeps terminals running; `app.update` requires
a downloaded update. Local folders, shells, and commands use that distribution,
while the app home stays on Windows.

A terminal started with hc opts into the window with `herdr.space=<id>`.
`herdr.tab=<id>` chooses its tab; without it, Herdr creates a tab in that space.
Workers without a label or a pane stay hidden. Do not add labels just to run a
background worker. Use app commands when the user wants to see a new tab or
split, hc for orchestration that need not change the screen.

Closing a pane, tab or space ends the terminals in it. Core ends their dependent
children and keeps children started with `--outlive-parent` running. On cores
older than 0.1.13, Herdr also ends hidden children when closing. `terminal.kill`
always follows the sub-agent tree. Both walks stop at children with a pane or a
`herdr.space` label. Core still applies parent-lifetime rules to every exit.

## Customize layouts, keys, or mods

First read `~/.config/herdr-app/AGENTS.md` (or `$HERDR_APP_HOME/AGENTS.md` if
set). It is the installed guide to settings, layouts, commands and mods.
Read the generated `.d.ts` files beside it for full API details; do not edit
those files or the generated guide. The app rewrites them on start.

- Settings > Alerts chooses In-app or System delivery for app and agent
  notifications (`notifications` in settings.json). Use
  `herdr-app do app.test_notification` to send a test system notification.
- `terminal_line_height` (default 1, 0.8..2) adjusts terminal rows;
  `terminal_cell_width` (default 1, 0.8..2) adjusts terminal columns;
  `terminal_scroll_speed` (default 1, 0.1..5) adjusts wheel and trackpad
  scrolling, including mouse reports. Set them in settings.json or the
  layout's look; the layout wins.
- Layout containers can round their corners with `corners` and square pane
  frames follow the curve. See the installed guide for the four radii,
  outside color and when the corners stay square.
- Give a tab block a solid background and set its `pane.corners` against
  that same color to round each pane. The focus line and program fill follow
  the curve. A lone pane still rounds when its frame is hidden.
  An enclosing container cover takes precedence.
- Herdr (`main`) offers Pane gaps, Sidebar button, Space marks and Helpers
  in Settings > Look.
  Pane gaps can be off or 4, 8 or 12 pixels. The sidebar button can fold
  the sidebar to a narrow rail or hide it. Space marks use colors or letters.
  Helpers start shown or folded in the agents list, and Herdr remembers your
  own folds.
- A layout can declare switches and short choices with root `options`.
  Settings > Look shows them for the active layout. Choices live in
  `settings.json` under `layouts.<layout name>`. Mods read the resolved
  values with `layoutOptions()` and re-render when they change. A value's
  `set` can change look, visibility and size fields of existing nodes before
  they render. Set fields win over saved clicks while selected. Values
  that would reveal missing mods are unavailable in Settings. `layout()`
  returns the layout as written with saved clicks. Option sets affect
  the window only.
- Home defaults to `~/.config/herdr-app`; `HERDR_APP_HOME` selects another.
- `worktrees.directory` in settings.json sets the shipped New worktree destination,
  e.g. `{"worktrees":{"directory":"~/Developer/worktrees"}}`. Default:
  `~/.herdr/worktrees`; checkouts use `<directory>/<repo>/<branch>` (slashes in
  branches become dashes). Use an absolute path or `~` / `~/...`, resolved on the
  space's machine. Read on dialog open; existing checkouts stay put. No clones
  needed, and the app does not read the TUI's config.toml.
- Mods live in `mods/<name>/` with `main.js` for a view or `link.js` for
  Ctrl/Cmd-clicked terminal links. They are trusted JavaScript with command
  and network access. `mod.json` declares link rules. A personal layout's
  root `link_handlers` array selects the mods and their order. An optional
  `palette` list in `mod.json` adds named actions to the command palette.
  `"focusable": true` in `mod.json` lets `pane.go` move onto a copy; it receives
  `"focus"` from `nextCommand()` and focuses its own keyboard handle.
- A mod's `watchFolder(dir)` promise has `cancel()`; cancel it when the folder
  is no longer shown. It resolves with `[]` and releases only that call.
- Shipped mods belong to Herdr: duplicate with `mod.clone` before editing.
  Shipped layouts likewise use `layout.clone` for a personal copy.
  Discover required arguments with `herdr-app commands`.
- `InputState`, `TextareaState` and `EditorState` use `focus()` to take the
  keyboard and `blur()` to hand it back to Herdr. `release()` frees the state.
- Save to reload. A broken save keeps the old version running and reports
  an error in `status`; a still-working screen is not proof the edit worked.
- Make only the requested change. Don't touch unrelated mods or settings.
- To pause streaming or polling while the window is hidden, check
  `window()?.visible` in the timer and stop when false (`window()` is null
  during `herdr-app check`). Read it in `render` and restart when true. See
  `herdr.d.ts` for platform differences.
- Use theme colors. Do not retain a mod's `cx` across callbacks; each
  callback receives its own. Native animations, not redraw timers, keep
  the window cheap to run. Root `on_size_change((size, cx) => …)` reports
  logical pixels after layout, including resizes without pointer movement.
  For a drag that leaves its element, use `on_window_mouse_move` and
  `on_window_mouse_up` on a plain layout element. The installed guide covers
  cancellation when the pointer returns without the held button.
  Optional `View.close(cx)` gets one bounded final call; start cleanup there,
  not in an earlier task. The installed guide explains its 250 ms quit budget
  and which cleanup commands go out before shutdown.

After every mod change:

```sh
herdr-app check ~/.config/herdr-app/mods/<name>
herdr-app status
herdr-app shot /tmp/mod.png   # then look at the picture
```

`check` loads and renders the mod's view if it has one. It validates link rules.
For mods with link rules and standalone link mods, it checks the `handleLink`
export in `link.js` without running the module.
It exits nonzero with the exact error. Its shared state starts empty and stays
in memory, leaving shared.json untouched. Its `init()` still runs: import
`checking` from `"herdr"` and guard
process side effects with `if (checking()) return;`. It is true throughout a
check and false in a live window; `exec`, `hc` and `writeTextFile` still run
and warn during checks. Never call a mod done without a passing check.
Then confirm it is shown correctly in the running window with `shot`; don't claim a visual
check you haven't made.

`herdr-app shot [file.png]` saves the window's current frame and prints its
absolute path (default: `herdr-shot.png` in your current folder). It is the
app's own rendering at full pixel size: terminals, images, overlays and
floats included, even when the window is covered or minimized. No screen
capture or permissions. It needs a running window that has drawn a frame;
`HERDR_APP_HOME` selects the window, as for `status`.

## Problems and safety

If Herdr misbehaves, `herdr-app feedback "<what happened>"` drafts a report.
The person reviews and sends it; it does not silently send feedback.

Never experiment with pointer/key automation on the person's real display.
When developing the app on Linux, its `scripts/sandbox` provides an isolated
home, core and display: `up`, `do`, `status`, `shot`, then `down` when done.
Never stop a server or session you didn't start.

## 虚拟环境（多点终端 macOS）

授权操作员可以从「设置 → 虚拟机」打开独立的开户虚拟机。由本人输入已获授权的临时账号并操作浏览器。关闭窗口会关机，磁盘保留到手动确认删除。不要代填、读取或记录登录凭据。

在「开户虚拟机 → 管理」中核对接收邮箱后，可交付首次使用前保存的基础镜像和桌面安装包。跨账号交付不包含用户文件、终端记录或浏览器登录状态。没有预存安装包的旧开户机仍可在本机打开。服务器校验超时时点「刷新状态」，无需重复上传。

接收人从「设置 → 虚拟机 → 接收虚拟机」选择「导入并打开」。显示桌面并确认网络后才发送回执。已导入的环境在「已接收的虚拟机 → 管理」中打开或删除。收到新交付时不会自动覆盖本机副本。确认删除会一并清理该副本的安装文件或磁盘，请先备份。已签收的交付不能再次下载。开发虚拟机和工作区独立保留。

多个窗口共用一次代理状态查询。登录、重连和恢复工作区仍会独立验证出口 IP。升级后，客户端在后台为旧版本中内容相同的运行组件共享 APFS 磁盘块，保留原路径。不要手动删除旧版运行目录，已保存的终端可能仍要用到它们。

「设置 → 虚拟机 → 虚拟磁盘」和扩容弹窗会显示磁盘总容量。虚拟机运行时还可查看 Ubuntu 根分区中普通用户的剩余可用空间。

「设置 → 虚拟机 → 桌面环境」可安装或查看 Xfce。点击「断开连接」或关闭查看窗口后，Ubuntu 桌面和应用继续运行。再次点击「查看桌面」可接回原会话。注销 Xfce 或关闭、重启虚拟机会结束桌面进程。首次启动桌面时自动创建缺失的登录密钥环，解锁密钥按账号保存在 Mac 钥匙串中。已有的个人密钥环沿用原密码。

安装 Xfce 后，可在「设置 → 虚拟机 → Cindy 桌面版」点击「安装国际版」或「安装大陆版」。代理在线时，当前 Ubuntu 虚拟机从指定的 OSS 地址下载 ARM64 安装包，并用 APT 安装。关闭设置不影响安装进度。首次安装后，在「查看桌面」中手动启动 Cindy。多点终端升级后首次启动时，当前账号的代理出口验证通过后，虚拟机会在后台启动已安装的 Cindy，不弹出桌面窗口。已运行的 Cindy 会继续运行。普通重启或手动退出 Cindy 后不会自动拉起。已安装版本的按钮显示为「卸载」。确认后可离线卸载 Cindy，保留桌面环境和个人配置。

新装桌面已包含系统授权组件。已有 Xfce 桌面的虚拟机在代理连通后会自动补齐，期间可以继续使用桌面。使用无登录密码的虚拟机时，请在「设置 → 虚拟机 → Cindy 桌面版」点「更新」。多点终端会从 Cindy 官方获取同一地区版本的 ARM64 更新包，校验 SHA-256 后通过 APT 更新。更新完成后重新打开 Cindy 即可。

在「查看桌面」窗口中，按 `⌘V` 将 Mac 剪贴板内容粘贴到 Ubuntu，选中内容后按 `⌘C` 复制到 Mac。支持纯文本、截图和普通文件，每次最多 32 个文件，传输总量上限 32 MiB。目录请用「目录映射」。只在操作时传输，Ubuntu 内的 `Ctrl` 快捷键保持原样。Xfce 终端自动使用 `Ctrl+Shift+C/V`，其他终端也可以按 `⌘⇧C/V`。

使用邮箱登录。各邮箱的虚拟机磁盘独立。在「设置 → 虚拟机 → CPU 和内存」点击「调整」，可以单独或同时修改核数和内存。两项按当前账号保存，更新镜像后仍会保留。核数可选范围为 1 到 Mac 的逻辑核心数。磁盘扩容有单独的入口。同时调整 CPU 和内存时，运行中的虚拟机只需重启一次。未修改时不会重启。重启会中断虚拟机中的终端任务并关闭桌面应用。客户端保留工作区、标签页和分屏布局，并在各自的工作区目录重新打开 Ubuntu shell。Mac 分屏及其进程继续运行。已关机的虚拟机会在下次启动时应用新配置。「更新镜像」会下载并校验基础镜像。确认重建后，客户端迁回当前账号的 Ubuntu 主目录、恢复 Mac 项目挂载并重新应用账号配置。Ubuntu 用户名取邮箱前缀，主机名为 `duodian`。旧登录会话通过服务端验证后可继续使用原有系统账号和工作区。每个账号首次登录时从缓存的基础镜像创建独立虚拟机。退出会停止该虚拟机，再次登录同一账号可恢复自己的磁盘、项目挂载和工作区。用 `whoami` 和 `hostname` 可验证。虚拟环境终端通过 `CLAUDE_CODE_OAUTH_TOKEN` 使用分配给账号的 Claude 凭据。每次登录重新注入，工作区打开期间每分钟检查变更，新开的终端读取最新值。启动时先准备 Ubuntu 镜像和 Mihomo 内核，再登录多点终端。环境检查、公司登录和代理配置都在工作区主窗口内完成。配置代理时显示当前操作和已用时间。等待其他配置操作超过 20 秒，或本次代理准备超过 2 分钟，会提示重试。工作区准备页、右上角头像旁、头像菜单和 Windows98 布局统一显示公司账号的真实姓名（`user.realName`）。姓名为空时隐藏姓名文字，头像和操作仍可使用。点击头像可切换本账号在此 Mac 上的头像，或选择「退出登录」并在窗口内确认。macOS 应用菜单和 `app.logout` 也可退出登录。启动时复用相同的代理配置，并等待虚拟机验证分配的出口 IP 后自动恢复工作区。若防火墙已就绪但出口未通过验证，可重试或选择「离线进入」。Ubuntu 仅在 HTTPS 检测到的公网出口 IP 与所选代理记录的 host 完全匹配后联网，离线时仍可使用终端和项目文件。「设置 → 虚拟机 → 重连代理」或 `app.reconnect_proxy` 会先切断虚拟机外网，由 Mac 拉取最新配置并重新启动 Mihomo，出口 IP 验证通过后恢复联网。底部状态栏显示虚拟机代理状态。已连接时显示经验证的出口 IP，离线时显示账号分配的 IP。新建虚拟环境终端的默认名称为「多点终端」。侧栏「虚拟环境」的加号用于选择 Mac 项目文件夹。运行中选择文件夹即可挂载，其他终端可继续工作。再次打开项目会复用或恢复其挂载。已挂载项目可用 `space.new` 指定 `machine: "vm:ubuntu"` 和本机绝对路径 `folder`，省略目录打开 Ubuntu 主目录。
