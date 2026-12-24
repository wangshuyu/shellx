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
  - Verify the host fingerprint before trusting a new server. Saved fingerprints live in `known_hosts.json` in the app configuration folder. Changed keys block connection. Keyboard-interactive authentication supports multiple rounds.
  - Right-click an SSH tab to open a second connection side by side or above and below. Right-click either tab to change the layout or exit split view while keeping both connections open. Drag the divider to resize. Automatic reconnect makes up to five attempts and opens a new shell.
  - Right-click the terminal to manage quick commands or toggle log highlighting. Use Shift + right-click when direct paste is enabled. Preview commands before inserting or running them. Multiline pastes also show a preview. Quick commands are local by default and included in cloud backups as plain text only when selected. Keep secrets out of commands.
  - Powered by pure-Rust [`russh`](https://github.com/Eugeny/russh) backend and [`xterm.js`](https://xtermjs.org/) frontend (`xterm-256color`, 10,000-line scrollback, automatic resize).
  - Supports **password** and **private key (with optional passphrase)** authentication.
  - Built-in keepalive, connection status indicator, one-click reconnect, and graceful fallback for SFTP-only servers.
- **Dual-Pane File Manager (SFTP & FTP)**
  - Side-by-side **Local** and **Remote** file browsers with multi-select (`Ctrl` / `Shift`) and drag-and-drop transfers.
  - Recursive directory upload, download, and remote copy with configurable **concurrency** and **exclude patterns**.
  - Real-time transfer progress tracking.
  - Quick actions: create folder, rename, delete, open local path in system Explorer, and edit local/remote files with an external editor.
  - Pause, resume or stop all transfers in the current tab from the queue. Expand a batch and click × to remove one file. The source stays intact and the destination may retain partial data. Failed transfers can be retried. Resolve conflicts by skipping, overwriting, comparing timestamps, renaming, or verifying the existing prefix before resuming. FTP transfers use bounded buffers.
  - Right-click selected files or folders to upload or download differences. Review changes before overwriting files regardless of modification time. Destination-only files are preserved.
  - Search remote directories, calculate directory sizes and edit permissions (FTP requires SITE CHMOD).
  - Configure an external editor. Changes are watched until the editor process exits. Send a confirmed cd command from a remote folder.
- **Session & Workspace Management**
  - Preview and import SSH/SFTP connection settings from multiple Xshell .xsh files or a directory. Credentials are excluded.
  - Organize connections into custom groups with configurable default mode (`Shell` or `SFTP`) and local/remote start directories.
  - Multi-tab workspace with seamless switching between **Shell** and **SFTP** views for the same SSH session.
- **Security & Master Password**
  - Optional **Master Password** protection using **PBKDF2-HMAC-SHA256** (100,000 iterations) and **AES-256-GCM** (`ring`) to encrypt stored session passwords and private key passphrases on disk.
- **GitHub Cloud Backup**
  - When signed in, ShellX compares local sessions and custom groups with the cloud backup at startup, after unlocking if needed. If they differ, a hint beside the GitHub avatar shows which copy is newer. Click the avatar to see both timestamps. The check excludes optional quick commands and never uploads or restores data.
  - Sign in with **GitHub OAuth Device Flow** on each computer using the same account. Startup, backup, and restore share a renewal interval. ShellX requests renewal more than six hours after sign-in or the last renewal attempt. A 401 response can still trigger one refresh and retry.
  - After upgrading from a version without automatic renewal, sign in again once per device. Windows protects both tokens with DPAPI. Do not copy `github_auth.json` between machines.
  - Computers share a single Gist. Back up local changes before restoring on another device. Backup and restore overwrite the destination without merging.
  - Back up and restore sessions and custom groups to a **private GitHub Gist** (`shellx-backup.json`). When Master Password is enabled, credentials remain encrypted in the backup.
- **Desktop Ergonomics**
  - **System tray** integration (closing the window minimizes to tray; quick access to show window, settings, or quit).
  - Built-in **logging** with configurable retention days and one-click log cleanup.
  - Checks for stable GitHub releases at startup every 7 days by default. In **Settings → Updates**, confirm **Update now** to download, verify, install and restart on Windows. Save your work and finish transfers first. Custom JSON feeds support manual downloads only.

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

> **Note**: Currently, external HTTP calls for GitHub sync and update checking invoke `curl.exe` on Windows, and file-opening helpers target Windows Explorer and Windows editors. Full cross-platform support is welcome via contributions.

### Development

```bash
# 1. Clone the repository
git clone https://github.com/wangshuyu/shellx.git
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

### Automated builds and releases

Push to `main` or run [Package ShellX](https://github.com/wangshuyu/shellx/actions/workflows/release.yml) manually to download Windows x64 EXE and MSI installers from the run's Artifacts section.

The updater signing public key is embedded in `src-tauri/tauri.conf.json` (`plugins.updater.pubkey`), and the matching private key is stored silently in the repository Actions secret `TAURI_SIGNING_PRIVATE_KEY` (with optional `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`). Reuse the same key pair for future releases.

Align the Tauri, Cargo and npm versions and push a matching stable tag. GitHub Actions signs and verifies both Windows installers against the embedded public key and publishes them with `latest.json`. Users on v0.1.1 and earlier must upgrade manually once.

```bash
git tag v0.1.0
git push origin v0.1.0
```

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
