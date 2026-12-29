# ToChat 开发环境

| 组件 | 来源或配置 |
|---|---|
| Node.js 22.13+ 和 npm | 加入 PATH，或向 setup.ps1 传入 -NodeRoot |
| JDK 17 | JAVA_HOME，或 Android 构建参数 -JavaHome |
| Android SDK | ANDROID_HOME，或 Android 构建参数 -AndroidSdk |
| Android CMake / NDK | SDK 内的 CMake 3.22.1 和 NDK 27.1.12297006 |
| adb | SDK 内的 platform-tools |
| Windows CMake / Ninja | 加入 PATH |
| Windows Clang | 由 setup.ps1 安装到项目的 toolchain/ |
| Gradle | 项目自带 8.10.2 wrapper |
| AGP / Kotlin | 8.7.2 / 2.0.21 |

也可向 build-android.ps1 传入 -BaseToolchain，指定含有 jdk-17* 和 sdk 子目录的工具链目录。Windows 启动会优先使用通过 -NodePath 或 TOCHAT_NODE_PATH 指定的 Node，随后使用便携包内的 Node 或 PATH 上的 Node。Windows 打包使用 -NodePath、TOCHAT_NODE_PATH 或 PATH 上的 Node，运行时需附带 LICENSE。

需要同时启动本地模型时，向 tools/start-local-stack.ps1 传入 -QwenScript，或设置 TOCHAT_QWEN_SCRIPT。也可以在 Git 忽略的 data/local-stack.json 里填写 qwenScript。如果未配置模型启动脚本，组合启动只运行 DSH 和 ToChat。

Android compile/target SDK 35，最低 SDK 26。Debug 包签名使用标准 Android debug keystore；正式发布要另配生产签名。

库固定：c-toxcore v0.2.25 = `add0d93817cf76479aa84bfa323c9a96f1c22704`；libsodium-cmake `9b2848dfc1b917a9410f0de9d81059b26cbfaa8d`；libsodium `93a7d0d41fe2e32409b5d00386946f491750b7de`（1.0.20）；nlohmann JSON 3.11.3，SHA256 `9BEA4C8066EF4A1C206B2BE5A36302F8926F7FDC6087AF5D20B417D0CF103EA6`。

不要把工具链或 `data/` 加入 Git。Windows 便携包自带 Node/native DLL；Android 包自带 native SO 和 UI。
