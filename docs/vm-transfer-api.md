# 多点终端 · 虚拟机交付接口 v1

给 ys-account-hub 后端开发。客户端已按本文实现，生产后端尚未联调。

交付包有两种格式：`duodian-vm-v1` 是「基础镜像 + 桌面安装包」，`duodian-vm-v2` 是整块客户机磁盘，浏览器会话、终端记录与用户目录随磁盘一起交付。接口形状不变，只是 `format` 的取值、体积上限和领取协商方式不同，旧版客户端仍能领取已存在的 v1 包。

## 改动清单

沿用 `https://public.duodian.cn/ys-account-hub-dkpv37/api/public/client`。表内路径相对此基址。新增 5 个接口，现有配置响应增加 1 个布尔字段。登录、刷新、代理下发及手机中转接口保持兼容。

| 操作 | 接口 | 调用者 |
| --- | --- | --- |
| 查询是否有待接收环境 | `GET /config` 新增 `data.vmTransferPending` | 当前登录账号 |
| 查询交付状态 | `GET /vm-transfers/outgoing/{deploymentId}` | 原操作员 |
| 新建上传 | `POST /vm-transfers/init` | 授权操作员 |
| 确认上传 | `POST /vm-transfers/{transferId}/complete` | 原操作员 |
| 领取下载权限 | `POST /vm-transfers/claim` | 指定接收人 |
| 确认桌面可用 | `POST /vm-transfers/{transferId}/ack` | 指定接收人和原领取设备 |

## 权限和数据范围

- 参考 `publicapi/controller/ClientAuthController.java` 的响应封装和 `publicapi/relay/RelayController.java` 的鉴权。每次调用使用 `Authorization: Bearer <accessToken>`，调用 `ClientAuthService.authenticate(bearer)` 得到当前用户 ID。所有响应带 `Cache-Control: no-store`。POST 使用 JSON。请拒绝未知字段。
- 仅给尹帅对应的固定后台用户 ID 配置交付权限。操作员用自己账号的 accessToken 上传。接收人通过自己的多点账号领取。授权判断必须在服务端完成，姓名、客户端按钮、邮箱哈希和 clientId 都不能单独授予权限。
- `recipientEmailSha256` 是开户时已验证邮箱去除两端空白并转小写后，对 UTF-8 字节取 SHA-256 得到的 64 位小写十六进制串。后台可在用户表维护规范化邮箱摘要索引，创建交付时只允许命中一个有效用户，持久绑定接收人内部 ID。禁止按邮箱把旧交付重新分配给新用户。邮箱变更、账号禁用或注销时撤销未完成交付。
- v1 每个账号同时最多接收一台独立环境。接收端已导入时只打开本地环境，不能远程覆盖现有磁盘。已交付用户再次分配前需另行设计替换流程。日常开发机及项目挂载不参与。
- 两种格式都固定使用 Apple Silicon、2 核、2 GiB、20 GiB 磁盘、新加坡时区、1360 × 850 桌面，网络代理由接收人自己的账号重新下发，包内不含 Mac 项目挂载、订阅密钥或操作员账号的代理配置。
- `duodian-vm-v1` 携带完整的经校验基础 QCOW2 和开户机首次打开浏览器前缓存的桌面安装包。接收端核对 Ubuntu 软件仓库索引，缺失或已更新的组件由 APT 补齐。包内没有开户后的可写磁盘、浏览器会话和用户目录。
- `duodian-vm-v2` 携带开户机的整块虚拟磁盘（DVM2）：稀疏块跳过、逐块 deflate 后再加密，因此 20 GiB 磁盘的对象大小只与已写入的块有关。浏览器登录状态、终端记录、下载文件都会交付给接收人，交付前由操作员自行清理。磁盘内的 Linux 账号名取接收人登录响应里的用户名，接收端账号名不一致时由首次开机的改名脚本处理；`imageSha256` 在 v2 中只作来源记录，接收端不再下载基础镜像。

## 请求与响应

沿用 `{"code":0,"message":"ok","data":...}`，下文响应示例只写 `data`。ID 均为小写带连字符的 UUID 字符串。大小单位为字节，使用 JSON 整数。示例尖括号内容需要替换。

### 1. GET /config

在 `ClientDtos.ConfigResponse` 末尾增加 `boolean vmTransferPending`，由 `ClientAuthService.config` 按用户 ID 查询。存在有效的 `ready` 或 `claimed` 记录时返回 true，其他情况返回 false。不要传 null。未上线时客户端按字段缺失处理。无需下发对象链接或密钥，无需因交付状态变化重启用户代理。

```json
{"vmTransferPending":true}
```

客户端登录时和已有配置轮询时读取。收到后在「设置 → 虚拟机」展示「接收虚拟机」。用户点击「导入并打开」才申请下载。

### 2. GET /vm-transfers/outgoing/{deploymentId}

仅返回本人创建的部署状态。无记录请返回 HTTP 200 且 `data: null`。禁止返回他人的记录。客户端在管理页打开、手动刷新及上传前调用。

```json
{
  "deploymentId":"0f172c58-1da1-469a-98e7-22308741c182",
  "recipientEmailSha256":"<64位邮箱摘要>",
  "state":"ready"
}
```

合法状态为 `uploading`、`ready`、`claimed`、`imported`、`expired`、`revoked`。保留最终状态以供原操作员查询。

### 3. POST /vm-transfers/init

```json
{
  "deploymentId":"0f172c58-1da1-469a-98e7-22308741c182",
  "recipientEmailSha256":"<64位邮箱摘要>",
  "format":"duodian-vm-v2",
  "imageSha256":"0a73ec1cab59c4d08782e8fba9e8a49def64ca920859b17f3eac09476cca73d8",
  "bytes":612345678
}
```

`deploymentId` 是创建开户机时生成的随机业务编号。重试保持不变。只允许同时匹配操作员、部署和接收人的请求。校验 format、受支持镜像 SHA-256 和大小：`duodian-vm-v1` 当前基础镜像为 410110464 字节，上传总长必须大于基础镜像长度加 32 且不超过 2147483648；`duodian-vm-v2` 的总长在 64 到 4831838208 字节（4.5 GiB）之间，`imageSha256` 只校验是否在受支持列表内，不参与长度计算。对需要重试的 uploading 或 expired 创建全新 transferId、对象路径和 32 字节随机 AES 密钥，让上一轮 complete 失效。ready、claimed、imported 或 revoked 禁止再次上传。检查和写入在一个事务内完成。

```json
{
  "transferId":"49b0e868-5380-431d-a9a3-9e7175bc9ae1",
  "key":"<32字节数据密钥的标准Base64，44字符含末尾等号>",
  "uploadUrl":"https://<私有桶>.oss-cn-shenzhen.aliyuncs.com/<唯一临时对象路径>?<PUT预签名>"
}
```

客户端用 AES-256-GCM 加密，在 Mac 上以 PUT 直接写入 OSS。对象为 4 字节格式标记（v1 为 `DVM1`，v2 为 `DVM2`）、12 字节随机 IV、密文和 16 字节认证标签。附加认证数据绑定格式、交付编号、部署编号、接收邮箱摘要、镜像摘要和总字节数，因此换格式或改长度都会让解密失败。后台只需按原值返回字段，不需要解包。

### 4. POST /vm-transfers/{transferId}/complete

```json
{"bytes":612345678,"sha256":"<整个加密对象的64位小写SHA-256>"}
```

检查当前操作员、最新上传尝试、有效期、对象存在及长度。校验密文 SHA-256，不能把 ETag 当作 SHA-256。可先固定对象版本或拷贝到专属只读路径再流式校验，避免旧 PUT 链接在确认后改变已交付内容。只对完成校验的不可变版本签发下载链接。相同参数重复提交返回原成功响应，冲突参数返回 409。客户端单次 API 请求超时 25 秒，可在上传事件中预先校验；如果采用异步校验，需另行对齐协议，不能提前返回 ready。

```json
{"state":"ready"}
```

### 5. POST /vm-transfers/claim

```json
{"clientId":"43d91feb-87ca-40bb-83c4-618dd30144b9","formats":["duodian-vm-v2","duodian-vm-v1"]}
```

`formats` 按偏好降序列出当前客户端支持的格式。响应必须回同一集合内的 `format`，即该账号最新可用交付包的实际格式。没有 `formats` 字段的是旧版客户端，只认识 v1：领取 v2 包时请返回 400，让客户端提示升级，不要下发 v2 对象。

从当前认证用户查找本人待领取记录。没有分配时返回 HTTP 200 且 `data: null`。同一事务将 ready 变成 claimed 并绑定 clientId，其他设备领取返回 409。clientId 为接收端随机生成、按账号本地保存的安装编号，不是硬件 ID。同一账号、同一设备重试应签发新 URL 并返回同一个密文版本和密钥。丢失绑定时由后台管理员撤销并重发。

```json
{
  "transferId":"49b0e868-5380-431d-a9a3-9e7175bc9ae1",
  "deploymentId":"0f172c58-1da1-469a-98e7-22308741c182",
  "recipientEmailSha256":"<64位邮箱摘要>",
  "format":"duodian-vm-v2",
  "imageSha256":"0a73ec1cab59c4d08782e8fba9e8a49def64ca920859b17f3eac09476cca73d8",
  "bytes":612345678,
  "sha256":"<整个加密对象的64位小写SHA-256>",
  "key":"<init返回的同一密钥，标准Base64>",
  "downloadUrl":"https://<私有桶>.oss-cn-shenzhen.aliyuncs.com/<已确认对象路径>?<GET预签名>"
}
```

### 6. POST /vm-transfers/{transferId}/ack

```json
{"clientId":"43d91feb-87ca-40bb-83c4-618dd30144b9","deploymentId":"0f172c58-1da1-469a-98e7-22308741c182"}
```

仅允许匹配接收用户、交付、部署和领取设备的 claimed 记录转为 imported。同一设备重复 ACK 即使已清理对象也应返回成功。收到 ACK 后停止签发下载地址，清理已交付对象及包密钥，保留最小回执。操作员在管理页刷新后可手动删除本地副本。客户端只有在完成校验、创建独立虚拟机、核对出口 IP、收到首帧桌面后才发 ACK。回执失败时保留本地实例，下次打开再次确认。

```json
{"state":"imported"}
```

## OSS、异常和验收

- 使用深圳区私有桶。当前客户端只接受 `https://<bucket>.oss-cn-shenzhen.aliyuncs.com/<object>?...`。预签名链接 v1 建议 20 分钟、v2 至少 90 分钟（整盘对象更大），客户端传输超时 v1 为 15 分钟、v2 为 90 分钟。OSS 单次 PUT 上限 5 GiB，v2 的 4.5 GiB 上限正为此留出余量；要再放大必须先支持分片上传。PUT 带 `Content-Type: application/octet-stream` 与精确的 Content-Length，不要求额外请求头。GET 返回 HTTP 200 原始字节，不要压缩、重定向或加 Content-Encoding。无需 CORS。客户端不持有 OSS AccessKey。
- 数据密钥使用服务端 KMS 包封保存。禁止在网关、APM、业务日志中记录请求令牌、响应密钥、签名 URL 和代理内容。数据库和审计只保留必要的绑定、状态、对象版本、校验值、时间及操作记录。对象与未领取授权应设过期清理任务，建议 24 小时起。旧签名临时对象也要回收。
- 失败沿用非零 code。参数非法 400，令牌失效 401/4012，禁用 403/4011，无权访问 403，重复领取或状态冲突 409，已过期或撤销 410，限流 429。404 仅用于接口未部署。不得在错误中返回其他账号详情。
- 联调至少覆盖普通用户尝试上传、不同用户串领、两台设备并发领取、过期重试、PUT 后替换对象、校验失败、代理 IP 不符、桌面未打开、回执丢失重试、确认后不能下载，以及服务器未升级时原有登录仍可用。
- 格式协商还需覆盖：旧客户端（无 `formats`）领取 v2 包返回 400；新客户端先收到 v1 包时按 v1 导入，之后同一部署重新交付为 v2 时按整盘导入；`format`、`bytes` 与密文不一致时客户端拒绝解密且不落盘。
