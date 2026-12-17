#!/bin/zsh
# Bundle Lima's signed VZ driver, guest agent, templates and upstream notices.
set -euo pipefail
src=${0:A:h}
out=${1:?missing runtime}/ubuntu
cache="$src/../.cache/lima-2.3.0"
arch=$(uname -m)
case "$arch" in
  arm64) sha=b7af444bd8f91d3c307477e562f2cf3bd7595d62b9429185e4fa841563578cfc ;;
  x86_64) sha=d58bc7d6b8158d638720d8c8fdb17eb58527dfead6a29a5b60f48a35ee4a65a6 ;;
  *) exit 1 ;;
esac
mkdir -p "$cache" "$out/lima"
archive="$cache/$arch.tgz"
valid() { [[ -f "$1" && "$(/usr/bin/shasum -a 256 "$1" | cut -d' ' -f1)" == "$sha" ]]; }
if ! valid "$archive"; then
  tmp=$(mktemp "$cache/.download.XXXXXXXX")
  trap 'rm -f -- "$tmp"' EXIT
  /usr/bin/curl -fLsS --proto '=https' --proto-redir '=https' --retry 2 --max-time 1800 \
    "https://github.com/lima-vm/lima/releases/download/v2.3.0/lima-2.3.0-Darwin-$arch.tar.gz" -o "$tmp"
  valid "$tmp" || { print -u2 'Lima 校验失败'; exit 1; }
  mv -- "$tmp" "$archive"
fi
guest=$arch
[[ "$arch" != arm64 ]] || guest=aarch64
/usr/bin/tar -xzf "$archive" -C "$out/lima" ./bin/limactl ./share/lima/templates \
  "./share/lima/lima-guestagent.Linux-$guest.gz" ./share/doc/lima/LICENSE
/usr/bin/install -m 600 "$src/vm.mjs" "$src/account-browser.mjs" "$src/vm-transfer.mjs" "$src/desktop-guest.py" "$src/ssh-access.mjs" "$src/ssh-agent.mjs" "$src/mobile-relay.mjs" "$src/callback-forwards.mjs" "$src/agent-usage.mjs" "$src/identity.mjs" "$src/disk.mjs" "$src/memory.mjs" "$src/image-cache.mjs" "$src/image-update.mjs" "$src/account-store.mjs" "$src/live-share.mjs" "$src/directory-mappings.mjs" "$src/project-sftp.sb" "$src/managed-network.mjs" "$src/kernels.json" "$out/"
/usr/bin/install -m 600 "${DUODIAN_UBUNTU_IMAGES:-$src/images.json}" "$out/images.json"


# The bootstrap runs before a guest exists, so it must also work on a Mac without Node.
node_version=24.23.0
case "$arch" in
  arm64) node_arch=arm64; node_sha=fceeebf57c1f4f18aa6aa92114e60e3a55fa8a31210fffac52a2886b24a957c6 ;;
  x86_64) node_arch=x64; node_sha=fea7684ed898b204119a840a8283e7062eb61c5a185c1965996d2ebfc36ef666 ;;
esac
node_name="node-v$node_version-darwin-$node_arch"
node_archive="$cache/$node_name.tar.gz"
if [[ ! -f "$node_archive" || "$(/usr/bin/shasum -a 256 "$node_archive" | cut -d' ' -f1)" != "$node_sha" ]]; then
  pending=$(mktemp "$cache/.node.XXXXXXXX")
  trap 'rm -f -- "$pending"' EXIT
  /usr/bin/curl -fLsS --proto '=https' --proto-redir '=https' --retry 2 --max-time 900 \
    "https://nodejs.org/dist/v$node_version/$node_name.tar.gz" -o "$pending"
  [[ "$(/usr/bin/shasum -a 256 "$pending" | cut -d' ' -f1)" == "$node_sha" ]]
  mv -- "$pending" "$node_archive"
fi
mkdir -p "$out/node-runtime"
/usr/bin/tar -xzf "$node_archive" -C "$out/node-runtime" --strip-components 1 \
  "$node_name/bin/node" "$node_name/LICENSE"

# Upstream Linux guest binary, pinned independently of the selected Ubuntu image.
mihomo_version=v1.19.34
read_kernel() { "$out/node-runtime/bin/node" -p "require(process.argv[1])[process.arch][process.argv[2]]" "$src/kernels.json" "$1"; }
checksum="$(read_kernel sha256)"
kernel_url="$(read_kernel url)"
kernel_dir="$src/../.cache/mihomo-$mihomo_version"
mkdir -p "$kernel_dir"
kernel="$kernel_dir/$arch.gz"
if [[ ! -f "$kernel" || "$(/usr/bin/shasum -a 256 "$kernel" | cut -d' ' -f1)" != "$checksum" ]]; then
  part=$(mktemp "$kernel_dir/.download.XXXXXXXX")
  trap 'rm -f -- "$part"' EXIT
  /usr/bin/curl -fLsS --proto '=https' --proto-redir '=https' --retry 2 --max-time 900 \
    "$kernel_url" -o "$part"
  [[ "$(/usr/bin/shasum -a 256 "$part" | cut -d' ' -f1)" == "$checksum" ]] || { print -u2 'Mihomo 校验失败'; exit 1; }
  mv -- "$part" "$kernel"
fi
/usr/bin/install -m 600 "$kernel" "$out/mihomo-linux.gz"
/usr/bin/install -m 600 "$src/mihomo-guest.py" "$src/claude-environment.py" "$src/claude-usage.py" "$src/mihomo-LICENSE" "$out/"
print -r -- "Mihomo $mihomo_version · https://github.com/MetaCubeX/mihomo/tree/$mihomo_version" > "$out/mihomo-source.txt"

# Stock Noble ships libfuse3 and GLib. Stage the small SSHFS client and its
# corresponding source so existing guests can mount offline at runtime.
sshfs_cache="$src/../.cache/sshfs-noble"
mkdir -p "$sshfs_cache" "$out/sshfs-source"
case "$arch" in
  arm64) deb_arch=arm64; mirror=https://ports.ubuntu.com/ubuntu-ports
    deb_sha=82aeddbe9f59efbeeb942b9b290313158571aa15fc65b2d169fe631d69d7e7b7 ;;
  x86_64) deb_arch=amd64; mirror=https://archive.ubuntu.com/ubuntu
    deb_sha=9f61fe87df1cbb924b6a02b7f1a3b5bf8ad57076f25d691a1e29ae9e880f93bd ;;
esac
pool=pool/universe/s/sshfs-fuse
stage_sshfs_file() {
  local url="$1" digest="$2" dest="$3" file="$sshfs_cache/$2" part
  if [[ ! -f "$file" || "$(/usr/bin/shasum -a 256 "$file" | cut -d' ' -f1)" != "$digest" ]]; then
    part=$(mktemp "$sshfs_cache/.download.XXXXXXXX")
    if ! /usr/bin/curl -fLsS --proto '=https' --proto-redir '=https' --retry 2 --max-time 120 "$url" -o "$part" ||
       [[ "$(/usr/bin/shasum -a 256 "$part" | cut -d' ' -f1)" != "$digest" ]]; then
      rm -f -- "$part"
      return 1
    fi
    mv -f -- "$part" "$file"
  fi
  /usr/bin/install -m 600 "$file" "$dest"
}
stage_sshfs_file "$mirror/$pool/sshfs_3.7.3-1.1build3_${deb_arch}.deb" "$deb_sha" "$out/sshfs.deb"
for item in 'sshfs-fuse_3.7.3.orig.tar.xz cf6852a396397659b7d8b9835c92a1b250dc685dcc8a84ce41a4cc0a13af8bb6' \
            'sshfs-fuse_3.7.3-1.1build3.debian.tar.xz 44fe7ffd991de6a8f1b799c085a8e283ce6bdbc0c7dd2be82ebba8bbd3d5ce3d'; do
  name="${item%% *}"
  stage_sshfs_file "https://archive.ubuntu.com/ubuntu/$pool/$name" "${item##* }" "$out/sshfs-source/$name"
done

# Bundle the Noble nft userspace tools. The guest installs from the signed app over SSH.
mkdir -p "$out/firewall"
while read -r pkg_arch digest pool_path; do
  [[ "$pkg_arch" == "$deb_arch" ]] || continue
  stage_sshfs_file "$mirror/$pool_path" "$digest" "$out/firewall/${pool_path:t}"
done < "$src/nft-packages.txt"
COPYFILE_DISABLE=1 /usr/bin/tar -czf "$out/firewall.tar.gz" -C "$out/firewall" .
rm -r -- "$out/firewall"

mkdir -p "$out/firewall-source"
while read -r digest pool_path; do
  stage_sshfs_file "https://archive.ubuntu.com/ubuntu/$pool_path" "$digest" "$out/firewall-source/${pool_path:t}"
done < "$src/nft-sources.txt"
