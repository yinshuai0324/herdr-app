# 多点终端 macOS 集成

To open an isolated workbench:

```sh
HERDR_LAN_HOME="$HOME/Library/Application Support/Herdr LAN Workspace" \
  HERDR_LAN_BINARY="$PWD/target/release/herdr-app" \
  ./integrations/lan-workspace/launch-macos.zsh
```

Build with `cargo build --release --locked` first. The launcher uses the
forked build as `多点终端.app` within the workbench profile.

本机构建使用 Herdr、hc、Node.js 22 或更高版本和 macOS Swift 命令行工具。

## 多点终端更新源

发布脚本在 Apple Silicon Mac 上从当前源码构建并签名。每次发布使用比上次更高的三段数字版本号。版本号由发布脚本传入应用，独立于上游的 Cargo 版本。

```sh
integrations/lan-workspace/publish-macos.zsh <版本号> <更新源目录> <签名私钥路径>
```

首次发布先用 `openssl ecparam -name prime256v1 -genkey -noout` 创建签名私钥，并以当前用户私有的权限保管。发布脚本把公钥放进应用。请用同一把私钥签后续版本。

不传第四个参数时，安装包绑定本机目录。当前工作台使用
`~/Library/Application Support/Herdr LAN Workspace/update-feed`。
如需内网共享，首次为该通道打包时传入静态站点的 HTTPS 根地址作为第四个参数。先上传
`app/<版本号>/` 内的安装包，再发布 `app/latest.json`。私钥留在发布机。

公开下载也可以用 GitHub Releases。打包时将 `https://github.com/所有者/仓库` 作为第四个参数，
正式 Release 同时提供 `Duodian-Terminal-<版本号>-arm64.dmg` 供用户拖入「应用程序」安装，以及供客户端自动更新的 `duodian-latest.json` 和 `duodian-macos-aarch64.tar.gz`。
切换来源时，首次安装绑到 GitHub 仓库的签名包，原工作台配置目录与签名私钥沿用。

推送到 `yinshuai0324/herdr-app` 的 `feat/lan-workspace-preview` 分支会触发
「多点终端发布」工作流。工作流沿用最新正式版的主版本号和次版本号，递增补丁版本号。
构建阶段不接触私钥。发布阶段使用 `duodian-release` 环境中的
`DUODIAN_UPDATE_SIGNING_KEY`，验证上一版清单，再签名并发布本次提交的两个更新附件。

首次安装使用可信渠道交付的多点终端安装包。此后在「设置 → 更新」点击「立即检查」，下载完成后点「重启并更新」。
安装包携带 Ubuntu 运行组件和钥匙串助手，主机列表、终端布局与 SSH 信任记录保存在工作台配置目录，密码由本机钥匙串管理。

## 虚拟环境

客户端使用邮箱登录，界面展示 `user.realName`。邮箱绑定独立的 Ubuntu 系统账号，主机名为 `duodian`。旧登录会话通过服务端验证后沿用原有系统账号。每个账号首次登录时从缓存的基础镜像创建独立虚拟机。退出会停止该虚拟机，再次登录同一账号可恢复自己的磁盘、项目挂载和工作区。用 `whoami` 和 `hostname` 可验证。

macOS 构建随包提供 Lima 的 VZ 驱动和引导程序使用的 Node。首次打开时，Apple Silicon Mac 从公司 OSS 下载预装 Git 的新加坡版 Ubuntu 24.04 LTS 镜像，Intel Mac 从 Canonical 下载 amd64 Minimal 云镜像。客户端核对镜像的 SHA-256，并检查代理内核。公司登录成功后，客户端启动虚拟机并应用服务端提供的代理配置，随后打开工作区。上游地址、架构和大小记录在 `ubuntu/images.json`。用公司镜像构建时，设置 `DUODIAN_UBUNTU_IMAGES` 指向相同结构的清单；镜像需支持 Lima、cloud-init、SSH、sudo、Python 3（含 PyYAML）、systemd/systemd-resolved、iproute2、TUN 和 VirtioFS。已创建的实例可在「设置 → 虚拟机」更新镜像并迁移主目录。

新建虚拟环境终端的默认名称为「多点终端」。侧栏「虚拟环境」右侧的加号可以打开普通终端，或新建项目并选取 Mac 文件夹。已有的 VirtioFS 挂载继续可用。新文件夹通过 Lima 的 SSH 连接使用 SSHFS 实时读写，Mac 端的 SFTP 子进程仅获得所选目录的文件写权限。已有终端可继续运行，重新打开项目时会复用或恢复挂载。Ubuntu 镜像需提供 FUSE 3、GLib 和 dpkg-deb，SSHFS 客户端随应用分发。配置和镜像缓存在应用配置目录的 `ubuntu/`，虚拟机的持久磁盘保存在 `~/.duodian-vm/` 下按配置目录区分的实例中。

制作带预装工具的公司镜像时，在同架构的 Linux 构建机上复制官方 QCOW2 镜像，用 `virt-customize -a 公司镜像.img --run provision.sh` 执行自己的安装脚本，再用 `qemu-img convert -O qcow2 -c 公司镜像.img 发布镜像.img` 压缩。Apple Silicon 发布时先上传固定名 `duodian-ubuntu-24.04.qcow2`，再上传用 `shasum -a 256 duodian-ubuntu-24.04.qcow2 > duodian-ubuntu-24.04.qcow2.sha256` 生成的同名校验文件。两者放在公司 OSS 的 `c/other/` 下。客户端首次下载的就是这份成品。安装脚本只加入项目需要的包；项目目录和用户代理在客户端运行时设置。

## Ubuntu 网络

应用包携带 Mihomo v1.19.34 和 Ubuntu 的 nftables 工具，通过 Lima 管理连接在虚拟机内离线安装。虚拟机的出口默认关闭，SSH 管理和本地项目挂载可继续使用。客户端将选中的服务端 YAML 原样交给 Mihomo 校验和加载。虚拟机通过 `duodian0` TUN 和本机 1053 端口的 DNS 接入该配置。验证出口前，仅放行代理启动所需的节点地址和端口。验证通过后，Mihomo 按下发规则选择直连或代理。出口失配时同时撤销直连、代理及本地代理监听端口的访问。

登录使用公司邮箱和密码，两枚令牌按应用配置目录保存在 macOS 钥匙串。启动时通过公司接口获取当前配置。访问令牌失效时刷新一次；刷新失效后重新登录。多份代理配置按服务端顺序选择第一份非空 YAML。在 macOS「多点终端 → 退出登录」中可清除令牌。启动时检查已有代理服务，复用当前账号仍然有效的代理配置。验证分配的出口 IP 后自动恢复工作区；验证失败时可重试，或选择「离线进入」。虚拟机通过 systemd 加密凭据保存代理配置。systemd 启动服务时将凭据提供给 Mihomo。Lima 的 SSH 管理回包有单独的路由。独立的探测服务按所选代理记录的 `proxies[].host` 选择 IP 协议族，经 TUN 向 Cloudflare 的 HTTPS trace 服务查询公网出口。校验 TLS、HTTP 200 和回包中的 IP，只有 IP 精确匹配才开放对应协议族的流量。检测间隔 5 秒，单次超时 5 秒。成功续期 18 秒的内核许可，失败或不匹配立即撤销。未下发 IP、只下发域名或检测服务不可用时，Ubuntu 可离线使用。Mihomo 退出时，普通流量没有可直连的出口。上游源码和 GPLv3 许可证随内核标注。

本机用 `DUODIAN_PREVIEW=1` 打预览包，使用独立的 macOS 应用标识和 `~/Library/Application Support/Duodian Preview` 配置目录。将预览应用装到 `~/Applications/多点终端预览版.app`，本地更新源也放在 Application Support。这样启动、加载虚拟机和检查更新都无需读取文稿目录。
