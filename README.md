# ToChat 1.3.0

**P2P chat for people, devices and personal AI.**

按 [分享方案](https://chatgpt.com/share/6abc623a-4dec-83ea-8fbc-010fa85de513) 实现的独立 Tox 原生 Windows / Android 应用。

## 直接运行

### Windows

双击根目录 `Start-ToChat.cmd`。使用已有 Node 22；便携包则自带 Node。会打开本机聊天界面。终端持续运行即节点在线，关闭终端则离线。

Windows 安装包 `dist/ToChat-1.3.0-Setup.exe` 安装到当前用户的 `%LOCALAPPDATA%\Programs\ToChat\app-1.3.0`，在开始菜单创建快捷方式。安装目录使用独立身份，已有本地服务的电脑请继续使用原服务。安装器不会覆盖开发目录的数据，也不会接管已运行的服务。

Windows 便携包 `dist/ToChat-1.3.0-windows.zip`，解压后双击其中的 `Start-ToChat.cmd`。无需安装 JDK、Android SDK 或 C/C++ 编译器。

### Android

安装 `dist/android/ToChat-1.3.0-debug.apk`（签名 Debug 包，可直接安装，Android 8.0+，ARM64/x86_64）。`release-unsigned.apk` 是未签名发布产物，不能直接安装。

### 会话和群管理

在线群成员发送的群文件会自动保存到应用，接收完成后在群聊中显示附件卡片，可保存副本。手机长按群消息，或在 Windows 右键点击群聊或私聊消息，可从本机删除。

好友私聊和群聊按最近消息或附件的时间排列在「会话」列表中。打开群聊即可查看记录、发送文本和发送最多 5 MB 的文件。列表上方的「群管理」可以新建群或处理邀请，群聊右上角的「群管理」会打开当前群。群主可改名或移出在线成员。

1. 两端点击“我的身份”，分享二维码或 Tox ID。
2. 另一端点击“添加联系人”，粘贴 ID，或选择二维码图片读取。
3. 收到好友请求后主动接受。
4. 联系人在线后显示 UDP 连接或 TCP 中继；可以聊天和发送文件。

### 文件传输

- 好友传输按时间和字节数更新进度，使用相同文件 ID 和接收端的 `.part` 续传。发送方在 15 秒无进展后发探测包，30 秒仍停滞且对方确认仍在接收时重建任务。重试间隔为 2、5、10、20、30 秒。主动取消不自动重发。
- 群文件按发送时在线的成员分别传输。全员支持 V2 时，每帧最多 480 字节文件内容，按回执调整在途分片数，校验 SHA-256 后保存。未完成文件的 `.part.map` 记录已收到的分片。成员断线或两端重启后继续补传，连续 10 分钟没有进展会结束本次尝试，可在附件卡片重试。旧版成员未响应版本探测时回退到原广播协议，旧协议没有分片续传。
- 附件卡片显示近期速度、估计剩余时间及连接方式。群发送进度为各成员已确认字节数的平均值。连接诊断包括传输事件，不记录文件内容。
- `node tests/file-transfer-e2e.js` 测好友连接与重启续传，`node tests/group-transfer-e2e.js` 测群文件速度和缺片恢复。使用随机文件、独立身份和临时目录。

### 连接诊断与自定义节点

在「我的身份 → 连接诊断」查看本机和联系人最近 100 条网络事件、断线时长及 Tox 版本，也可以手动重新引导或复制记录。两端会在联系人离线的前两分钟内重试引导，首次重试至少间隔 20 秒。Android 在默认网络切换时会触发重新引导。

两端共用 `shared/bootstrap.json` 作为内置节点列表。接入自有 `tox-bootstrapd` 时，可以在 Windows 数据目录添加 `bootstrap-extra.json` 并重启服务，在 Android 的「连接诊断」粘贴同一份 JSON 并保存。节点会先使用自定义列表，再提交内置节点。更新已使用的中继地址或移除节点后，重启 ToChat 可重新加载中继连接。

每个节点填写 `host`、`key`、`port`、`tcpPorts`。其中 `key` 是中继的 64 位十六进制 DHT 公钥，`port` 为 UDP 引导端口，`tcpPorts` 按优先顺序填写 TCP 端口。例如使用 UDP `33445` 和 TCP `443` 时，分别填 `33445` 和 `[443]`。建议两端使用同一个可达的中继。
5. 对方离线时消息显示“待发送”，双方重新在线后自动送达；文件需对方在线。
6. Windows 自动接收联系人发来的文件，Android 收到文件时点击“接收”。完成后可点“保存副本”，用系统文件选择器导出。

Android 设置提供实时/省电模式。实时模式会显示常驻通知。二维码目前支持从图片识别和 tox: 链接，尚未做 App 内实时摄像头扫描。

## 聊天模式与 Windows 后端

| 聊天模式 | 处理方式 |
|---|---|
| 普通聊天 | 消息直接发给联系人 |
| Agent 对话 | Windows 把问题转给 DeepSeek Harness，支持 `/file` 分析原始附件 |
| 模型对话 | Windows 调用 OpenAI 兼容接口，支持文字和图片输入 |

在 Windows「我的身份与设置 → 模型配置」分别保存两个后端。它们可同时启用。模型对话默认使用 `http://127.0.0.1:8082/v1`、`qwen4-35b-a3b-ud-iq4_xs`，支持图片输入，上下文长度为 131072 tokens。实际可用上下文由模型服务决定，ToChat 为输出和图片保留预算，并按文本字节数保守选择历史。模型服务密钥由 Windows DPAPI 加密保存。

在联系人设置启用「允许此联系人使用我的本地 AI」。Agent 对话另需开启 DeepSeek Harness 权限。使用模型对话看图时，开启模型配置里的图片输入和联系人的图片权限。手机发送 PNG、JPEG 或 WebP 后，按接收回执在模型对话发送 `/file 附件编号 问题`，一次可引用最多三张图片，原文件总大小上限 8 MiB。后续追问在同一会话内可继续引用最近一轮保留的图片。

在 Agent 对话或模型对话输入整条 `/new` 可以重置当前模式的上下文。历史消息仍可查看。新版客户端需要与新版 Windows 服务配套使用，旧版客户端仍可发送普通消息和文件。

## DeepSeek Harness（Windows）

本机已安装 DSH 时，在 ToChat 根目录执行以下命令。首次使用加 `-Install` 安装固定版本的 `dsh-web-service@0.10.4`。之后运行同一脚本即可启动专用 DSH 实例。

```powershell
.\tools\start-dsh.ps1 -Install
```

在 Windows 端打开「我的身份与设置 → 模型配置」，选择 **DeepSeek Harness**。默认 API 地址是 `http://127.0.0.1:31811/api/v1`。勾选「使用本机 ToChat 生成的 DSH 密钥」，点击「测试连接并获取模型」，选择模型后启用并保存。在联系人设置中分别打开本地 AI、DeepSeek Harness 和附件分析授权。

- 升级到新版 APK 后，在「Agent 对话」发送普通问题即可续接 DSH 上下文，发送整条 `/new` 则开启新会话。聊天模式中的同名消息是普通文本。
- 手机用「＋」发文件，Windows 自动接收。允许该联系人使用 DSH 分析附件时，传输完成后手机会收到附件编号。在 Agent 对话发送 `/file A0123456789AB 请总结文件`，也可用逗号引用最多三份附件。只有一份近期附件时，可以用 `/file 最近 问题`。
- Windows 将文件原始字节上传到 DSH 的独立会话目录，每份最多 8 MiB。DSH 侧附件适配器负责读 UTF-8 文本、送入原图或渲染文档。识图和文档渲染需要支持图像输入的模型，文档还需要 DSH 的 Office Kit 可用。文档渲染上限为每份 8 页或图块。
- DSH 和它的 API 均监听本机回环地址，API 使用专用密钥。工作目录、DSH 会话和上传副本保存在 `data/`。引用附件时，内容可能由配置的模型服务接收。DSH 会话使用限制工具的专用预设。
- 专用 DSH 实例启动时读取本机 DSH Web profile 的自定义供应商列表和凭据引用。修改日常 DSH 中的模型后，重启专用实例，再在 ToChat 中获取模型列表。若专用 profile 已单独配置模型，以该配置为准。需要使用独立凭据时，在 ToChat 的 `data/dsh/` 中配置 `.credentials.yaml`。ToChat 的 DSH API Key 由 Windows DPAPI 保护。

## 会话与附件

- 两个 AI 模式各自保留上下文。Agent 对话由 DSH 管理历史。模型对话由 Windows 按联系人保留完整问答，并将较早轮次压缩为有损摘要。
- “停止生成”通过 Tox 发送停止请求，已生成内容保留。尚未发送的离线问题可直接取消排队。
- 附件随消息排列，点击卡片展开接收、保存、重发等操作。8 MB 以内的 PNG/JPEG/GIF/WebP 完成传输后可预览；不加载外部图片。取消/中断记录可移除并撤销，原文件不删除。从 1.2.1 开始，两端升级后会在重连时自动续传，原文件需仍在发送设备上。旧版本仍可正常收发文件。
- AI 回答支持安全 Markdown、复制、回到最新消息。翻看历史时新消息不会强制滚回底部。手机输入框按内容增高，Enter 换行；桌面 Enter 发送、Shift+Enter 换行。

## 数据与配置

Windows 默认 `data/windows/`：identity.tox（加密身份）、identity.key（DPAPI）、history.sqlite、downloads、uploads。`TOCHAT_DATA` 可指定独立数据目录。Android 使用应用私有 files/database 和 Keystore。重启身份不变，卸载或删除数据会丢失身份与历史。当前无跨设备历史同步或身份备份 UI。

`TOCHAT_NAME` 设初始设备名；名称随后可在 UI 修改。`TOCHAT_PORT` 设本机 UI 端口，默认 8788。`TOCHAT_TCP_ONLY=1` 用于禁用 UDP 的中继验收。不要同时启动同一个数据目录的两个节点。

## 开发环境与构建

本机复用了 gmmff-chat 的 Node 22.22.2、JDK 17 和 SDK/NDK，原工程未修改。Windows 编译器放在本工程 `toolchain/`。

```powershell
.\tools\setup.ps1        # npm ci + 固定子模块 + 固定 Windows 编译器 + 原生库
npm run build:native
npm run build:android
npm test
npm run test:tox         # 真正的 Tox UDP 双节点、消息、AI、文件、身份恢复
$env:TOCHAT_E2E_TCP='1'
npm run test:tox         # 真正的公共 TCP relay，依赖公网 bootstrap 可用
```

Android 构建脚本默认工具链路径取用户提供的环境说明。换机可用 `tools/build-android.ps1 -BaseToolchain '完整工具链目录'`。Java/NDK 需要上述版本。脚本设置真实临时目录，修复该机 JDK 17 在 8.3 TEMP 路径下无法创建 loopback AF_UNIX 的问题。详细路径见 [开发环境](docs/development-environment.md)。

## 工程

```text
protocol/            协议、分片与校验
native/toxbridge/    跨端 C++ Tox 工作线程、C ABI、JNI
desktop/src/        Windows 节点、AI、loopback UI API
desktop/ui/         两端共用界面
mobile/android/     Kotlin Runtime、SQLite、前台服务、Keystore
shared/             Windows SQLite 与固定 bootstrap 节点
vendor/             固定上游子模块、JSON header
tests/              单元与真实 Tox 端到端验收
tools/              构建、启动、打包
```

完整 [架构说明](docs/architecture.md)、[验收记录与真机矩阵](docs/verification.md)。GPL-3.0-or-later，第三方许可见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
