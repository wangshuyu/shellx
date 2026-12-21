# ShellX

[English](./README.md) | [简体中文](./README.zh-CN.md)

[![Tauri](https://img.shields.io/badge/Tauri-v2-24C8DB?logo=tauri&logoColor=white)](https://tauri.app/)
[![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)](https://react.dev/)
[![Rust](https://img.shields.io/badge/Rust-2021-DEA584?logo=rust&logoColor=white)](https://www.rust-lang.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)

**ShellX** is a lightweight, open-source desktop **SSH, SFTP & FTP** client built with **Tauri v2**, **Rust**, and **React**. It combines a responsive terminal emulator, a dual-pane file manager, encrypted session storage, and optional GitHub Gist cloud sync in a clean native desktop app.

---

## Features

- **SSH Terminal**
  - Powered by pure-Rust [`russh`](https://github.com/Eugeny/russh) backend and [`xterm.js`](https://xtermjs.org/) frontend (`xterm-256color`, 5,000-line scrollback, automatic resize).
  - Supports **password** and **private key (with optional passphrase)** authentication.
  - Built-in keepalive, connection status indicator, one-click reconnect, and graceful fallback for SFTP-only servers.
- **Dual-Pane File Manager (SFTP & FTP)**
  - Side-by-side **Local** and **Remote** file browsers with multi-select (`Ctrl` / `Shift`) and drag-and-drop transfers.
  - Recursive directory upload, download, and remote copy with configurable **concurrency** and **exclude patterns**.
  - Real-time transfer progress tracking.
  - Quick actions: create folder, rename, delete, open local path in system Explorer, and edit local/remote files with an external editor.
- **Session & Workspace Management**
  - Organize connections into custom groups with configurable default mode (`Shell` or `SFTP`) and local/remote start directories.
  - Multi-tab workspace with seamless switching between **Shell** and **SFTP** views for the same SSH session.
- **Security & Master Password**
  - Optional **Master Password** protection using **PBKDF2-HMAC-SHA256** (100,000 iterations) and **AES-256-GCM** (`ring`) to encrypt stored session passwords and private key passphrases on disk.
- **GitHub Cloud Backup**
  - Sign in via **GitHub OAuth Device Flow** (no personal access token copy-paste required).
  - For multiple computers, choose multi-device sign-in in the GitHub menu. Create a separate fine-grained personal access token for each computer under the same account, granting only **Account permissions → Gists → Read and write**. Replace an expired or revoked token on that computer only. Windows protects newly saved credentials with DPAPI. Do not copy `github_auth.json` between machines.
  - Computers share a single Gist. Back up local changes before restoring on another device. Backup and restore overwrite the destination without merging.
  - Back up and restore sessions and custom groups to a **private GitHub Gist** (`shellx-backup.json`). When Master Password is enabled, credentials remain encrypted in the backup.
- **Desktop Ergonomics**
  - **System tray** integration (closing the window minimizes to tray; quick access to show window, settings, or quit).
  - Built-in **logging** with configurable retention days and one-click log cleanup.
  - Configurable **update checker** supporting GitHub Releases API or custom JSON endpoints.

---

## Tech Stack

| Layer | Technologies |
| :--- | :--- |
| **Desktop Framework** | Tauri v2 (`tauri`, `tauri-plugin-dialog`, tray icon) |
| **Backend (Rust)** | `tokio`, `russh`, `russh-sftp`, `suppaftp`, `ring`, `serde`, `chrono` |
| **Frontend** | React 19, TypeScript 5.8, Vite 6, `@xterm/xterm`, `@xterm/addon-fit`, `lucide-react` |

---

## Project Structure

```text
shellx/
├── src/                        # React + TypeScript frontend
│   ├── App.tsx                 # Main layout, tabs, and state orchestration
│   ├── api.ts                  # Typed Tauri IPC command wrappers
│   ├── types.ts                # Shared frontend data models
│   └── components/
│       ├── TerminalPane.tsx    # xterm.js SSH terminal view
│       ├── SftpPane.tsx        # Dual-pane SFTP/FTP file manager
│       ├── SessionSidebar.tsx  # Grouped session tree sidebar
│       ├── SessionModal.tsx    # Create / edit session dialog
│       ├── SessionManagerModal.tsx
│       ├── SettingsModal.tsx   # App settings, master password, logs & updates
│       └── GitHubAccountWidget.tsx # GitHub Device Flow login & Gist sync
└── src-tauri/                  # Rust + Tauri v2 backend
    ├── Cargo.toml
    ├── tauri.conf.json
    └── src/
        ├── lib.rs              # App bootstrap, tray menu, command registration
        ├── ssh.rs              # SSH connection, PTY shell, keepalive
        ├── sftp.rs             # SFTP & local filesystem operations
        ├── ftp.rs              # FTP client operations
        ├── store.rs            # Session persistence & AES-256-GCM encryption
        ├── github.rs           # GitHub Device Flow & private Gist backup/restore
        ├── settings.rs         # App settings & update checker
        └── logger.rs           # File logger & retention cleanup
```

---

## Getting Started

### Prerequisites

- **Node.js** 18+ and **npm**
- **Rust** toolchain (`rustc` & `cargo`, installed via [rustup](https://rustup.rs/))
- **Tauri v2 system prerequisites**:
  - **Windows**: Microsoft Visual Studio C++ Build Tools & WebView2 Runtime
  - **macOS / Linux**: See the [Tauri Prerequisites Guide](https://v2.tauri.app/start/prerequisites/)

> **Note**: Currently, external HTTP calls for GitHub sync and update checking invoke `curl.exe` on Windows, and file-opening helpers target Windows Explorer / Notepad. Full cross-platform support is welcome via contributions.

### Development

```bash
# 1. Clone the repository
git clone https://gitee.com/wangshuyu/shellx.git
cd shellx

# 2. Install frontend dependencies
npm install

# 3. Run in development mode (starts Vite dev server + Tauri window)
npm run tauri dev
```

### Production Build

```bash
# Build frontend and bundle native installer/executable
npm run tauri build
```

Bundled artifacts will be generated under `src-tauri/target/release/bundle/`.

---

## Configuration & Data Storage

ShellX stores its local configuration in your OS config directory (e.g., `%APPDATA%\shellx` on Windows, `~/.config/shellx` on Linux, `~/Library/Application Support/shellx` on macOS):

- `sessions.json` — Saved SSH/FTP sessions (passwords & passphrases are encrypted with `enc:` prefix when Master Password is enabled)
- `master_key.json` — PBKDF2 salt and key verifier (the master password itself is never stored)
- `settings.json` — Application preferences (logging, update checker)
- `github_auth.json` — GitHub OAuth session metadata for Gist backup

You can open this folder directly from **Settings → Open App Directory**.

---

## Security Notes

- **Enable Master Password**: If you store session passwords or key passphrases—especially when using GitHub Gist backup—enabling Master Password is strongly recommended so sensitive fields are encrypted with AES-256-GCM before being written to disk or uploaded.
- **SSH Host Key Verification**: The current SSH client handler accepts server host keys automatically (`check_server_key` returns `true`). Use ShellX on trusted networks or contribute `known_hosts` verification support.

---

## Contributing

Contributions, bug reports, and feature suggestions are welcome!

1. Fork this repository
2. Create your feature branch (`git checkout -b feat/your-feature`)
3. Commit your changes (`git commit -m "feat: add your feature"`)
4. Push to the branch (`git push origin feat/your-feature`)
5. Open a Pull Request

---

## License

This project is open source. Please refer to the repository's `LICENSE` file for licensing details.
