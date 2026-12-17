#!/bin/zsh
# Build, sign and publish a 多点终端 release to a local or statically hosted feed.
set -euo pipefail
umask 077

version="${1:?usage: publish-macos.zsh version feed-directory private-key [https-feed]}"
feed_dir="${2:?missing feed directory}"
private_key="${3:?missing signing key}"
[[ "$version" =~ '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$' ]] || { print -u2 '请使用三段数字版本号，例如 0.1.19。'; exit 1; }
[[ "$(uname -sm)" == 'Darwin arm64' && -f "$private_key" ]]
integration="${0:A:h}"
repo="${integration:h:h}"
private_key="${private_key:A}"
mkdir -p "$feed_dir/app"
feed_dir="${feed_dir:A}"
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
node_binary="$(command -v node)"
feed_url="${4:-$("$node_binary" -e 'process.stdout.write(require("node:url").pathToFileURL(process.argv[1]).href)' "$feed_dir")}"
[[ "$feed_url" != *'?'* && "$feed_url" != *'#'* ]]
[[ "$feed_url" == https://* || "$feed_url" == file:///* ]]
bundle_id=dev.herdr.lan.zh
display_name=多点终端
preview=${DUODIAN_PREVIEW:-0}
case "$preview" in
  1)
    normalized_feed="${feed_url:l}"
    normalized_feed="${normalized_feed%/}"
    [[ "${normalized_feed%.git}" != https://github.com/yinshuai0324/herdr-app ]] || { print -u2 '预览版不能使用多点终端的正式更新源。'; exit 1; }
    bundle_id=dev.herdr.lan.zh.preview
    display_name=多点终端预览版
    ;;
  0) ;;
  *) print -u2 'DUODIAN_PREVIEW 仅支持 0 或 1。'; exit 1 ;;
esac
archive_name=duodian-macos-aarch64.tar.gz
release_dir="$feed_dir/app/$version"
[[ ! -e "$release_dir" ]] || { print -u2 "版本 $version 已发布。请使用更高的版本号。"; exit 1; }

lock="$feed_dir/.publish-lock"
mkdir -- "$lock" 2>/dev/null || { print -u2 '此更新源已有发布任务。'; exit 1; }
work=
pending=
cleanup() {
  if [[ -n "$work" ]]; then rm -rf -- "$work"; fi
  if [[ -n "$pending" ]]; then rm -rf -- "$pending"; fi
  rmdir -- "$lock"
}
trap cleanup EXIT
work="$(mktemp -d /private/tmp/duodian-package.XXXXXXXX)"
pending="$(mktemp -d "$feed_dir/.publishing.XXXXXXXX")"
cd "$repo"
/usr/bin/openssl pkey -in "$private_key" -pubout -out "$work/public.pem"
if [[ -f "$feed_dir/app/latest.json" ]]; then
  "$node_binary" - "$feed_dir/app/latest.json" "$work" <<'NODE'
const fs = require('node:fs')
const path = require('node:path')
const [, , file, work] = process.argv
const { payload, signature } = JSON.parse(fs.readFileSync(file))
fs.writeFileSync(path.join(work, 'previous.json'), Buffer.from(payload, 'base64'))
fs.writeFileSync(path.join(work, 'previous.sig'), Buffer.from(signature, 'base64'))
NODE
  /usr/bin/openssl dgst -sha256 -verify "$work/public.pem" -signature "$work/previous.sig" "$work/previous.json" >/dev/null
  "$node_binary" - "$work/previous.json" "$version" <<'NODE'
const last = JSON.parse(require('node:fs').readFileSync(process.argv[2]))
const before = last.version.split('.').map(BigInt)
const after = process.argv[3].split('.').map(BigInt)
const first = after.findIndex((part, i) => part !== before[i])
if (last.product !== 'duodian-terminal' || first === -1 || after[first] <= before[first]) {
  throw new Error('版本号必须高于当前已发布版本。')
}
NODE
fi
inputs="${DUODIAN_RELEASE_INPUTS:-}"
if [[ -z "$inputs" ]]; then
  inputs="$work/inputs"
  "$integration/prepare-release-macos.zsh" "$version" "$inputs"
fi
[[ "$(cat "$inputs/version")" == "$version" && -x "$inputs/herdr-app" ]]
[[ -x "$inputs/runtime/keychain" && -s "$inputs/runtime/keychain-source.sha256" ]]
[[ -x "$inputs/runtime/ubuntu/lima/bin/limactl" && -x "$inputs/runtime/ubuntu/node-runtime/bin/node" \
   && -f "$inputs/runtime/ubuntu/agent-usage.mjs" && -f "$inputs/runtime/ubuntu/claude-usage.py"
   && -f "$inputs/runtime/ubuntu/mobile-relay.mjs" && -f "$inputs/runtime/ubuntu/desktop-guest.py" && -f "$inputs/runtime/ubuntu/ssh-agent.mjs" && -f "$inputs/runtime/ubuntu/ssh-access.mjs" && -f "$inputs/runtime/ubuntu/vm.mjs" && -f "$inputs/runtime/ubuntu/identity.mjs" && -f "$inputs/runtime/ubuntu/disk.mjs" && -f "$inputs/runtime/ubuntu/memory.mjs" && -f "$inputs/runtime/ubuntu/image-cache.mjs" && -f "$inputs/runtime/ubuntu/image-update.mjs" && -f "$inputs/runtime/ubuntu/images.json"
   && -f "$inputs/runtime/ubuntu/callback-forwards.mjs" && -f "$inputs/runtime/ubuntu/live-share.mjs" && -f "$inputs/runtime/ubuntu/directory-mappings.mjs" && -f "$inputs/runtime/ubuntu/project-sftp.sb" && -f "$inputs/runtime/ubuntu/sshfs.deb"
   && -f "$inputs/runtime/ubuntu/account-browser.mjs" && -f "$inputs/runtime/ubuntu/vm-transfer.mjs"
   && -f "$inputs/runtime/ubuntu/account-store.mjs" && -f "$inputs/runtime/ubuntu/managed-network.mjs" && -f "$inputs/runtime/ubuntu/kernels.json"
   && -f "$inputs/runtime/ubuntu/firewall.tar.gz" && -f "$inputs/runtime/ubuntu/mihomo-linux.gz" && -f "$inputs/runtime/ubuntu/mihomo-guest.py" && -f "$inputs/runtime/ubuntu/claude-environment.py" ]]
app="$work/多点终端.app"
resources="$app/Contents/Resources"
mkdir -p "$app/Contents/MacOS" "$resources" "$pending/version"
/usr/bin/install -m 755 "$inputs/herdr-app" "$app/Contents/MacOS/Herdr"
/usr/bin/install -m 700 "$integration/duodian-launch.zsh" "$resources/duodian-launch.zsh"
cp -- "$work/public.pem" "$resources/duodian-update.pem"
cp -- "$integration/CHANGELOG.md" "$resources/duodian-changelog.md"
cp -- LICENSE THIRD-PARTY-NOTICES assets/icons/Duodian.icns "$resources/"
mkdir -p "$resources/lan-runtime"
/usr/bin/ditto "$inputs/runtime/ubuntu" "$resources/lan-runtime/ubuntu"
cp -p "$inputs/runtime/"{keychain,keychain-source.sha256} "$resources/lan-runtime/"
# Previous updaters require these paths to be regular files before they can install an update.
# Ship inert markers only in the bundle. The launcher stages only the active runtime above.
for marker in workspace.mjs ssh.mjs shell.mjs lan-smb-mount.mjs remote-hc.mjs build-smb-server.mjs \
    herdr-lan-smb node_modules/ssh2/package.json mutagen-sync.mjs mutagen/mutagen \
    mutagen/transport/ssh mutagen/darwin_arm64 mutagen/darwin_amd64; do
  file="$resources/lan-runtime/$marker"
  mkdir -p "${file:h}"
  : > "$file"
  chmod 644 "$file"
done
/usr/bin/ditto "$integration/mod" "$resources/lan-mod"
"$node_binary" -e 'require("node:fs").writeFileSync(process.argv[1], JSON.stringify({feed:process.argv[2], ...(process.argv[3] === "1" ? {preview:true} : {})}))' "$resources/duodian-update.json" "$feed_url" "$preview"
cat > "$app/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleExecutable</key><string>Herdr</string>
  <key>CFBundleIdentifier</key><string>$bundle_id</string>
  <key>CFBundleName</key><string>$display_name</string>
  <key>CFBundleDisplayName</key><string>$display_name</string>
  <key>CFBundleDevelopmentRegion</key><string>zh_CN</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleIconFile</key><string>Duodian</string>
  <key>CFBundleShortVersionString</key><string>$version</string>
  <key>CFBundleVersion</key><string>$version</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSPrincipalClass</key><string>NSApplication</string>
  <key>NSMicrophoneUsageDescription</key><string>多点终端的终端程序可使用麦克风进行语音输入。</string>
  <key>NSCameraUsageDescription</key><string>多点终端的终端程序可使用摄像头。</string>
  <key>NSAppleEventsUsageDescription</key><string>多点终端的终端程序可通过 AppleScript 控制其他应用。</string>
</dict></plist>
PLIST
scripts/mac-sign "$app"
/usr/bin/codesign --verify --deep --strict "$app"
if [[ "$preview" == 0 ]]; then
  "$integration/create-dmg.zsh" "$app" "$version" "$pending/version/Duodian-Terminal-${version}-arm64.dmg"
fi
COPYFILE_DISABLE=1 /usr/bin/tar -czf "$pending/version/$archive_name" -C "$work" '多点终端.app'
sha="$(/usr/bin/shasum -a 256 "$pending/version/$archive_name" | cut -d' ' -f1)"
"$node_binary" -e 'process.stdout.write(JSON.stringify({product:"duodian-terminal",version:process.argv[1],target:"macos-aarch64",sha256:process.argv[2]}))' "$version" "$sha" > "$work/release.json"
/usr/bin/openssl dgst -sha256 -sign "$private_key" -out "$work/release.sig" "$work/release.json"
"$node_binary" - "$work/release.json" "$work/release.sig" <<'NODE' > "$pending/latest.json"
const fs = require('node:fs')
const [payload, signature] = process.argv.slice(2).map(file => fs.readFileSync(file).toString('base64'))
process.stdout.write(JSON.stringify({ payload, signature }) + '\n')
NODE
cp -- "$pending/latest.json" "$pending/version/duodian-latest.json"
chmod 644 "$pending/latest.json" "$pending/version/duodian-latest.json" "$pending/version/$archive_name"
chmod 755 "$pending/version"
mv -- "$pending/version" "$release_dir"
mv -f -- "$pending/latest.json" "$feed_dir/app/latest.json"
print -- "$release_dir/$archive_name"
