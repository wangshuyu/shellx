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
  - 后端采用纯 Rust 实现的 [`russh`](https://github.com/Eugeny/russh)，前端集成 [`xterm.js`](https://xtermjs.org/)（支持 `xterm-256color`、10000 行滚动缓存、窗口尺寸自适应）。
  - 支持密码、私钥和多轮交互认证。首次连接请核对指纹，可仅本次信任或保存到用户配置目录的 `known_hosts.json`。指纹变化时会阻止连接。
  - 右键点击 SSH 标签，选择「左右分屏」或「上下分屏」即可新建独立连接并分屏。右键点击分屏中的任一标签可切换方向或选择「取消分屏」，两条连接都会保留。拖动分隔条调整宽度或高度，双击复位。
  - 右键点击终端可管理快捷命令或切换日志高亮。开启右键直接粘贴后，用 Shift + 右键打开菜单。快捷命令可按组或会话保存，预览后选择「填入」或「执行」。多行粘贴也会显示预览。命令保存在本机，手动勾选后会以明文写入云备份，请勿包含密码。
  - 断线后最多自动重试 5 次，可以中途取消。重连会建立新终端，无法恢复原进程。
  - 内置心跳保活（Keepalive）、连接状态提示、一键重连，并兼容仅开放 SFTP 的服务器。
- **双栏文件管理器（SFTP & FTP）**
  - 本地与远程双栏文件浏览，支持 `Ctrl` / `Shift` 多选与拖拽上传/下载。
  - 支持目录递归并发上传、下载、远程复制，并可配置 **并发数** 与 **排除规则（Exclude Patterns）**。
  - 底部传输队列可全部暂停、全部恢复或全部停止，仅影响当前标签。展开批量任务后，点击文件行的 × 可单独移出该项，源文件保留，目标端可能保留未传完的内容。失败文件可重新检查并重试。遇到同名文件可跳过、覆盖、仅覆盖较旧文件或重命名；目标比源文件短时，支持核对已有内容后续传。FTP 使用分块读写。
  - 右键选中的文件或文件夹，选择「仅上传差异」或「仅下载差异」，无需提前开启对比。预览中可以逐项勾选，覆盖时不比较修改时间，目标端独有的文件会保留。
  - 支持递归搜索与统计、远程权限修改（FTP 需要服务器支持 SITE CHMOD）。可右键远程目录将 cd 命令发送到终端。
  - 在「编辑器」中选择 Windows 编辑器程序。远程文件通过临时副本编辑，回传监听持续到编辑器进程退出。
  - 常用文件操作：新建目录、重命名、删除、在系统资源管理器中定位本地文件、调用外部编辑器打开/编辑本地与远程文件。
- **会话与工作区管理**
  - 在会话管理中多选 Xshell 的 .xsh 文件或选择目录批量导入 SSH/SFTP 会话。预览勾选后导入，不导入密码和私钥。
  - 右键选择「新建 → 文件夹」或「新建 → 新对话」，通过文件夹管理会话，可分别配置默认打开模式（`Shell` 或 `SFTP`）以及本地/远程默认起始目录。
  - 多标签页工作区，同一 SSH 会话可在 **Shell 终端** 与 **SFTP 文件管理** 视图间无缝切换。
- **安全与主控密码**
  - 可选开启 **主控密码（Master Password）** 保护：使用 **PBKDF2-HMAC-SHA256**（100,000 次迭代）派生密钥，并通过 **AES-256-GCM**（`ring`）加密本地存储的会话密码与私钥口令。
- **GitHub 云端同步**
  - 登录后，ShellX 会在启动时（启用主控密码时需先解锁）自动比较本地与云端的会话和自定义文件夹。若有差异，左下角会提示哪边较新。点击 GitHub 头像可查看两边的时间。检查不会自动上传或恢复，也不比较可选的快捷命令。
  - 在每台电脑上使用同一账号通过 **GitHub 快捷登录** 授权。启动、备份和恢复共用同一续期规则。距上次登录或续期尝试超过 6 小时才主动续期。遇到 401 时仍可刷新并重试一次。
  - 从不支持自动续期的版本升级后，每台电脑需重新登录一次。Windows 使用 DPAPI 加密保存访问令牌和刷新令牌，请勿跨设备复制 `github_auth.json`。
  - 两台电脑共用同一份云备份。首次在另一台电脑使用时先确认本地数据已留存，再从云端恢复。备份与恢复会覆盖目标数据，不会自动合并。
  - 一键将本地会话与自定义文件夹备份至个人 **私有 Gist**（`shellx-backup.json`），支持随时从云端恢复。开启主控密码后，云端仅存储加密后的密文凭据。
- **桌面端体验**
  - **系统托盘**驻留：关闭窗口时自动隐藏至托盘，托盘菜单支持快速显示主窗口、打开设置或彻底退出。
  - 内置 **运行日志** 管理，支持按保留天数自动清理旧日志与一键清空。
  - 默认每隔 7 天在启动时检查 GitHub 正式版。在「设置 → 更新」点击「立即更新」并确认后，ShellX 会下载对应的 Windows 安装包，验证签名和版本，安装并重启。请先保存工作并等待传输完成。自定义 JSON 更新源仅支持手动下载。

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

> **说明**：目前 GitHub 同步与更新检查底层调用了 Windows 系统的 `curl.exe`，文件定位与编辑功能也面向 Windows 资源管理器及外部编辑器实现。欢迎提交 PR 完善 macOS / Linux 跨平台支持。

### 本地开发

```bash
# 1. 克隆仓库
git clone https://github.com/wangshuyu/shellx.git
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

### 自动打包与发布

推送到 `main` 或手动运行 [Package ShellX](https://github.com/wangshuyu/shellx/actions/workflows/release.yml) 后，可在该次运行的 Artifacts 中下载 Windows x64 的 EXE 和 MSI 安装包。

自动更新签名公钥已内置在 `src-tauri/tauri.conf.json` 的 `plugins.updater.pubkey` 中，对应的私钥静默托管在仓库 Actions Secret `TAURI_SIGNING_PRIVATE_KEY`（可选口令 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`），本地无需保管私钥文件。后续版本沿用同一密钥。

正式发布前，同步 Tauri、Cargo 和 npm 版本号，在对应提交上推送版本标签。GitHub Actions 会对 EXE 和 MSI 签名并用内嵌公钥验签，发布两个安装包和包含签名的 `latest.json`。v0.1.1 及之前的用户需要先手动安装支持自动更新的版本。

```bash
git tag v0.1.0
git push origin v0.1.0
```

---

## 配置与数据目录

ShellX 会将本地配置保存在系统用户配置目录中（Windows 下通常为 `%APPDATA%\shellx`，Linux 为 `~/.config/shellx`，macOS 为 `~/Library/Application Support/shellx`）：

- `sessions.json` — 已保存的 SSH / FTP 会话配置（启用主控密码后，密码与私钥口令会以 `enc:` 前缀密文存储）
- `master_key.json` — PBKDF2 盐值与密钥校验摘要（不存储主控密码明文）
- `settings.json` — 应用设置（日志开关与保留天数、更新检查配置）
- `github_auth.json` — GitHub 登录与 Gist 备份关联信息

你也可以直接在应用的 **系统设置** 中一键打开配置目录与日志目录。

排查问题时，在「系统设置 → 日志管理」打开当天的 `shellx-YYYY-MM-DD.log`。默认保留 20 天。先按出错时间找到 `ERROR`，再按 `pid`（进程）、`tab`（标签页）或 `batch`（传输批次）查看前后的连接、比较和传输记录。反馈时请附上复现步骤及相关片段，分享前检查旧日志中的主机名、账号和路径。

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
