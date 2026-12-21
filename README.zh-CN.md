# ShellX

[English](./README.md) | [简体中文](./README.zh-CN.md)

[![Tauri](https://img.shields.io/badge/Tauri-v2-24C8DB?logo=tauri&logoColor=white)](https://tauri.app/)
[![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)](https://react.dev/)
[![Rust](https://img.shields.io/badge/Rust-2021-DEA584?logo=rust&logoColor=white)](https://www.rust-lang.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)

**ShellX** 是一款基于 **Tauri v2**、**Rust** 与 **React** 构建的轻量级开源桌面 **SSH / SFTP / FTP** 客户端。它集成了流畅的终端模拟器、双栏文件管理器、本地加密会话存储以及 GitHub Gist 云端备份能力，致力于提供简洁高效的远程运维体验。

---

## 核心特性

- **SSH 终端**
  - 后端采用纯 Rust 实现的 [`russh`](https://github.com/Eugeny/russh)，前端集成 [`xterm.js`](https://xtermjs.org/)（支持 `xterm-256color`、5000 行滚动缓存、窗口尺寸自适应）。
  - 支持 **密码认证** 与 **私钥认证（支持私钥口令 Passphrase）**。
  - 内置心跳保活（Keepalive）、连接状态提示、一键重连，并兼容仅开放 SFTP 的服务器。
- **双栏文件管理器（SFTP & FTP）**
  - 本地与远程双栏文件浏览，支持 `Ctrl` / `Shift` 多选与拖拽上传/下载。
  - 支持目录递归并发上传、下载、远程复制，并可配置 **并发数** 与 **排除规则（Exclude Patterns）**。
  - 实时传输进度展示。
  - 常用文件操作：新建目录、重命名、删除、在系统资源管理器中定位本地文件、调用外部编辑器打开/编辑本地与远程文件。
- **会话与工作区管理**
  - 右键选择「新建 → 文件夹」或「新建 → 新对话」，通过文件夹管理会话，可分别配置默认打开模式（`Shell` 或 `SFTP`）以及本地/远程默认起始目录。
  - 多标签页工作区，同一 SSH 会话可在 **Shell 终端** 与 **SFTP 文件管理** 视图间无缝切换。
- **安全与主控密码**
  - 可选开启 **主控密码（Master Password）** 保护：使用 **PBKDF2-HMAC-SHA256**（100,000 次迭代）派生密钥，并通过 **AES-256-GCM**（`ring`）加密本地存储的会话密码与私钥口令。
- **GitHub 云端同步**
  - 基于 **GitHub OAuth Device Flow** 快捷登录，无需手动创建和粘贴 Token。
  - **多设备登录**：在每台电脑的 GitHub 菜单选择「多设备登录」或「切换到多设备登录」。用同一账号分别创建不同名称的细粒度个人访问令牌，仅授予账号权限 **Gists → Read and write**。将令牌粘贴到对应电脑，点击「验证并登录本机」。令牌到期或被撤销时只需更换该机令牌。Windows 使用 DPAPI 加密保存新凭据，请勿跨设备复制 `github_auth.json`。
  - 两台电脑共用同一份云备份。首次在另一台电脑使用时先确认本地数据已留存，再从云端恢复。备份与恢复会覆盖目标数据，不会自动合并。
  - 一键将本地会话与自定义文件夹备份至个人 **私有 Gist**（`shellx-backup.json`），支持随时从云端恢复。开启主控密码后，云端仅存储加密后的密文凭据。
- **桌面端体验**
  - **系统托盘**驻留：关闭窗口时自动隐藏至托盘，托盘菜单支持快速显示主窗口、打开设置或彻底退出。
  - 内置 **运行日志** 管理，支持按保留天数自动清理旧日志与一键清空。
  - 支持 **自动检查更新**（兼容 GitHub Releases API 或自定义 JSON 接口）。

---

## 技术栈

| 层级 | 技术选型 |
| :--- | :--- |
| **桌面端框架** | Tauri v2（`tauri`、`tauri-plugin-dialog`、系统托盘） |
| **后端（Rust）** | `tokio`、`russh`、`russh-sftp`、`suppaftp`、`ring`、`serde`、`chrono` |
| **前端** | React 19、TypeScript 5.8、Vite 6、`@xterm/xterm`、`@xterm/addon-fit`、`lucide-react` |

---

## 目录结构

```text
shellx/
├── src/                        # React + TypeScript 前端
│   ├── App.tsx                 # 主界面布局、多标签页与状态管理
│   ├── api.ts                  # Tauri IPC 命令类型封装
│   ├── types.ts                # 前端共享数据结构定义
│   └── components/
│       ├── TerminalPane.tsx    # xterm.js SSH 终端组件
│       ├── SftpPane.tsx        # 双栏 SFTP / FTP 文件管理组件
│       ├── SessionSidebar.tsx  # 会话文件夹侧边栏
│       ├── SessionModal.tsx    # 新建 / 编辑会话弹窗
│       ├── SessionManagerModal.tsx # 会话管理弹窗
│       ├── SettingsModal.tsx   # 系统设置、主控密码、日志与更新检查
│       └── GitHubAccountWidget.tsx # GitHub 设备码登录与 Gist 云同步
└── src-tauri/                  # Rust + Tauri v2 后端
    ├── Cargo.toml
    ├── tauri.conf.json
    └── src/
        ├── lib.rs              # 应用初始化、托盘菜单与命令注册
        ├── ssh.rs              # SSH 连接、PTY 终端与心跳保活
        ├── sftp.rs             # SFTP 与本地文件系统操作
        ├── ftp.rs              # FTP 客户端操作
        ├── store.rs            # 会话持久化与 AES-256-GCM 加密
        ├── github.rs           # GitHub Device Flow 授权与私有 Gist 同步
        ├── settings.rs         # 应用设置与版本更新检查
        └── logger.rs           # 日志写入与过期自动清理
```

---

## 快速开始

### 环境准备

- **Node.js** 18+ 与 **npm**
- **Rust** 工具链（通过 [rustup](https://rustup.rs/) 安装 `rustc` 和 `cargo`）
- **Tauri v2 平台构建依赖**：
  - **Windows**：Microsoft Visual Studio C++ Build Tools 与 WebView2 Runtime
  - **macOS / Linux**：参考 [Tauri 环境准备指南](https://v2.tauri.app/start/prerequisites/)

> **说明**：目前 GitHub 同步与更新检查底层调用了 Windows 系统的 `curl.exe`，文件定位与编辑功能也面向 Windows 资源管理器和记事本实现。欢迎提交 PR 完善 macOS / Linux 跨平台支持。

### 本地开发

```bash
# 1. 克隆仓库
git clone https://gitee.com/wangshuyu/shellx.git
cd shellx

# 2. 安装前端依赖
npm install

# 3. 启动开发环境（自动启动 Vite 开发服务器与 Tauri 窗口）
npm run tauri dev
```

### 打包构建

```bash
# 编译前端并打包原生安装包 / 可执行文件
npm run tauri build
```

构建产物默认输出在 `src-tauri/target/release/bundle/` 目录下。

---

## 配置与数据目录

ShellX 会将本地配置保存在系统用户配置目录中（Windows 下通常为 `%APPDATA%\shellx`，Linux 为 `~/.config/shellx`，macOS 为 `~/Library/Application Support/shellx`）：

- `sessions.json` — 已保存的 SSH / FTP 会话配置（启用主控密码后，密码与私钥口令会以 `enc:` 前缀密文存储）
- `master_key.json` — PBKDF2 盐值与密钥校验摘要（不存储主控密码明文）
- `settings.json` — 应用设置（日志开关与保留天数、更新检查配置）
- `github_auth.json` — GitHub 登录与 Gist 备份关联信息

你也可以直接在应用的 **系统设置** 中一键打开配置目录与日志目录。

---

## 安全说明

- **建议开启主控密码**：若你保存了服务器密码或私钥口令（尤其是开启 GitHub Gist 云端备份时），强烈建议启用主控密码，确保敏感凭据在落盘与上传前均经过 AES-256-GCM 加密。
- **SSH 主机密钥校验**：当前 SSH 客户端默认自动接受服务端主机密钥（`check_server_key` 返回 `true`），请在受信任网络环境下使用，也欢迎贡献 `known_hosts` 校验功能。

---

## 参与贡献

欢迎提交 Issue、建议新功能或直接发起 Pull Request！

1. Fork 本仓库
2. 创建特性分支（`git checkout -b feat/your-feature`）
3. 提交更改（`git commit -m "feat: 新增某项功能"`）
4. 推送分支（`git push origin feat/your-feature`）
5. 提交 Pull Request

---

## 开源协议

本项目为开源软件，具体许可条款请参阅仓库中的 `LICENSE` 文件。
