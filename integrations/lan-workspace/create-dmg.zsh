#!/bin/zsh
# Package the exact stable app shipped to the updater.
set -euo pipefail
app=${1:A}
version=${2:?missing version}
output=${3:A}
[[ -d "$app" && "$output" == *.dmg && ! -e "$output" ]]
plist="$app/Contents/Info.plist"
if [[ "$(/usr/bin/plutil -extract CFBundleIdentifier raw "$plist")" != dev.herdr.lan.zh ||
      "$(/usr/bin/plutil -extract CFBundleDisplayName raw "$plist")" != 多点终端 ||
      "$(/usr/bin/plutil -extract CFBundleShortVersionString raw "$plist")" != "$version" ]]; then
  print -u2 '所选应用的正式版标识、名称或版本号不匹配。'
  exit 1
fi
node -e 'const config = JSON.parse(require("node:fs").readFileSync(process.argv[1])); if (config.preview || !config.feed) process.exit(1)' "$app/Contents/Resources/duodian-update.json"
/usr/bin/codesign --verify --deep --strict "$app"
work=$(mktemp -d "${output:h}/.duodian-dmg.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
mkdir "$work/volume"
/usr/bin/ditto "$app" "$work/volume/多点终端.app"
ln -s /Applications "$work/volume/Applications"
/usr/bin/hdiutil create -quiet -fs HFS+ -format UDZO -volname 多点终端 -srcfolder "$work/volume" "$work/installer.dmg"
/usr/bin/hdiutil verify -quiet "$work/installer.dmg"
chmod 644 "$work/installer.dmg"
mv "$work/installer.dmg" "$output"
