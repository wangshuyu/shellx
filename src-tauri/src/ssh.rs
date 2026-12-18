use crate::store::SessionConfig;
use base64::Engine;
use russh::client::{self, Handle};
use russh::keys::{load_secret_key, PrivateKeyWithHashAlg};
use russh::ChannelMsg;
use russh_sftp::client::SftpSession;
use serde::Serialize;
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Emitter, State};
use tokio::sync::{mpsc, Mutex};

pub enum ShellCmd {
    Data(Vec<u8>),
    Resize { cols: u32, rows: u32 },
    Close,
}

pub const SFTP_POOL_SIZE: usize = 3;

pub struct SftpPool {
    pub sessions: Vec<Arc<SftpSession>>,
    pub max_size: usize,
}

impl SftpPool {
    pub fn new() -> Self {
        Self {
            sessions: Vec::new(),
            max_size: SFTP_POOL_SIZE,
        }
    }

    pub fn clear(&mut self) {
        self.sessions.clear();
        self.max_size = SFTP_POOL_SIZE;
    }
}

pub struct ActiveConnection {
    pub config: SessionConfig,
    pub handle: Arc<Mutex<Arc<Handle<SshHandler>>>>,
    pub shell_tx: mpsc::UnboundedSender<ShellCmd>,
    pub sftp_pool: Arc<Mutex<SftpPool>>,
}

#[derive(Default)]
pub struct AppState {
    pub connections: Arc<Mutex<HashMap<String, Arc<ActiveConnection>>>>,
}

pub struct SshHandler;

impl client::Handler for SshHandler {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        _server_public_key: &russh::keys::PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        Ok(true)
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SshOutputEvent {
    tab_id: String,
    data: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SshClosedEvent {
    tab_id: String,
    reason: String,
}

pub async fn establish_ssh_handle(config: &SessionConfig) -> Result<Handle<SshHandler>, String> {
    let mut ssh_config = client::Config::default();
    ssh_config.inactivity_timeout = None;
    ssh_config.keepalive_interval = Some(Duration::from_secs(10));
    ssh_config.keepalive_max = 6;

    let addr = format!("{}:{}", config.host.trim(), config.port);
    let mut handle = tokio::time::timeout(
        Duration::from_secs(15),
        client::connect(Arc::new(ssh_config), addr.clone(), SshHandler),
    )
    .await
    .map_err(|_| "连接超时（15s），请检查主机地址与端口".to_string())?
    .map_err(|e| format!("SSH 握手失败: {e}"))?;

    authenticate(&mut handle, config).await?;
    crate::logger::log_info("SSH", &format!("已连接 {}@{addr}", config.username.trim()));
    Ok(handle)
}

async fn open_shell_channel(
    handle: &Handle<SshHandler>,
    cols: u32,
    rows: u32,
) -> Result<russh::Channel<client::Msg>, String> {
    let channel = handle
        .channel_open_session()
        .await
        .map_err(|e| format!("打开 Shell 通道失败: {e}"))?;

    channel
        .request_pty(false, "xterm-256color", cols.max(20), rows.max(5), 0, 0, &[])
        .await
        .map_err(|e| format!("服务器未允许 PTY: {e}"))?;

    channel
        .request_shell(false)
        .await
        .map_err(|e| format!("服务器未允许 Shell: {e}"))?;

    Ok(channel)
}

fn emit_terminal_notice(app: &AppHandle, tab_id: &str, text: &str) {
    let encoded = base64::engine::general_purpose::STANDARD.encode(text.as_bytes());
    let _ = app.emit(
        "ssh:output",
        SshOutputEvent {
            tab_id: tab_id.to_string(),
            data: encoded,
        },
    );
}

#[tauri::command]
pub async fn ssh_connect(
    app: AppHandle,
    state: State<'_, AppState>,
    tab_id: String,
    config: SessionConfig,
    cols: u32,
    rows: u32,
) -> Result<(), String> {
    let handle = establish_ssh_handle(&config).await?;

    let (shell_tx, mut shell_rx) = mpsc::unbounded_channel::<ShellCmd>();
    let handle_arc = Arc::new(handle);
    let conn = Arc::new(ActiveConnection {
        config,
        handle: Arc::new(Mutex::new(handle_arc.clone())),
        shell_tx,
        sftp_pool: Arc::new(Mutex::new(SftpPool::new())),
    });

    {
        let mut map = state.connections.lock().await;
        if let Some(old) = map.insert(tab_id.clone(), conn.clone()) {
            let _ = old.shell_tx.send(ShellCmd::Close);
        }
    }

    // Pre-open SFTP subsystem in background so switching to SFTP pane is instant
    tokio::spawn(crate::sftp::warmup_sftp(conn.clone()));

    // Open PTY + Shell; if the server is SFTP-only and rejects shell, keep the SSH handle alive for SFTP
    let mut channel = match open_shell_channel(&handle_arc, cols, rows).await {
        Ok(ch) => ch,
        Err(e) => {
            let _ = app.emit(
                "ssh:shell_closed",
                SshClosedEvent {
                    tab_id,
                    reason: format!("未开启 Shell 通道（SFTP 仍可用）: {e}"),
                },
            );
            return Ok(());
        }
    };

    let emit_tab_id = tab_id.clone();
    let mut cur_cols = cols.max(20);
    let mut cur_rows = rows.max(5);

    tokio::spawn(async move {
        loop {
            let mut user_closed = false;
            loop {
                tokio::select! {
                    cmd = shell_rx.recv() => {
                        match cmd {
                            Some(ShellCmd::Data(bytes)) => {
                                if channel.data(&bytes[..]).await.is_err() {
                                    break;
                                }
                            }
                            Some(ShellCmd::Resize { cols, rows }) => {
                                cur_cols = cols.max(20);
                                cur_rows = rows.max(5);
                                let _ = channel.window_change(cur_cols, cur_rows, 0, 0).await;
                            }
                            Some(ShellCmd::Close) | None => {
                                let _ = channel.eof().await;
                                let _ = channel.close().await;
                                user_closed = true;
                                break;
                            }
                        }
                    }
                    msg = channel.wait() => {
                        match msg {
                            Some(ChannelMsg::Data { data }) => {
                                let encoded = base64::engine::general_purpose::STANDARD.encode(data.as_ref());
                                let _ = app.emit("ssh:output", SshOutputEvent {
                                    tab_id: emit_tab_id.clone(),
                                    data: encoded,
                                });
                            }
                            Some(ChannelMsg::ExtendedData { data, .. }) => {
                                let encoded = base64::engine::general_purpose::STANDARD.encode(data.as_ref());
                                let _ = app.emit("ssh:output", SshOutputEvent {
                                    tab_id: emit_tab_id.clone(),
                                    data: encoded,
                                });
                            }
                            Some(ChannelMsg::Eof) | Some(ChannelMsg::Close) | None => {
                                break;
                            }
                            _ => {}
                        }
                    }
                }
            }

            if user_closed {
                return;
            }

            emit_terminal_notice(&app, &emit_tab_id, "\r\n\x1b[33m[Shell 连接已断开，正在自动重连...]\x1b[0m\r\n");

            // Auto-reconnect loop with backoff until reconnected or closed by user
            let mut delay_secs = 2u64;
            loop {
                let sleep = tokio::time::sleep(Duration::from_secs(delay_secs));
                tokio::pin!(sleep);
                loop {
                    tokio::select! {
                        _ = &mut sleep => break,
                        cmd = shell_rx.recv() => {
                            match cmd {
                                Some(ShellCmd::Resize { cols, rows }) => {
                                    cur_cols = cols.max(20);
                                    cur_rows = rows.max(5);
                                }
                                Some(ShellCmd::Close) | None => return,
                                Some(ShellCmd::Data(_)) => {}
                            }
                        }
                    }
                }

                let existing_handle = conn.handle.lock().await.clone();
                let reopened = match tokio::time::timeout(
                    Duration::from_secs(8),
                    open_shell_channel(&existing_handle, cur_cols, cur_rows),
                )
                .await
                {
                    Ok(Ok(ch)) => Ok(ch),
                    _ => match establish_ssh_handle(&conn.config).await {
                        Ok(new_handle) => {
                            let new_arc = Arc::new(new_handle);
                            *conn.handle.lock().await = new_arc.clone();
                            conn.sftp_pool.lock().await.clear();
                            open_shell_channel(&new_arc, cur_cols, cur_rows).await
                        }
                        Err(e) => Err(e),
                    },
                };

                match reopened {
                    Ok(new_ch) => {
                        channel = new_ch;
                        crate::logger::log_info("SSH", &format!("Shell 自动重连成功 ({})", conn.config.host));
                        emit_terminal_notice(&app, &emit_tab_id, "\x1b[32m[已自动重连]\x1b[0m\r\n");
                        break;
                    }
                    Err(_) => {
                        delay_secs = (delay_secs * 2).min(15);
                    }
                }
            }
        }
    });

    Ok(())
}

async fn authenticate(handle: &mut Handle<SshHandler>, config: &SessionConfig) -> Result<(), String> {
    if config.auth_type == "key" {
        let key_path = config
            .private_key_path
            .as_deref()
            .filter(|p| !p.trim().is_empty())
            .ok_or_else(|| "请选择私钥文件".to_string())?;

        let passphrase = config
            .passphrase
            .as_deref()
            .filter(|p| !p.is_empty());

        let key = load_secret_key(key_path, passphrase)
            .map_err(|e| format!("加载私钥失败: {e}"))?;

        let hash_alg = handle
            .best_supported_rsa_hash()
            .await
            .map_err(|e| format!("协商密钥算法失败: {e}"))?
            .flatten();

        let auth = handle
            .authenticate_publickey(
                config.username.trim(),
                PrivateKeyWithHashAlg::new(Arc::new(key), hash_alg),
            )
            .await
            .map_err(|e| format!("私钥认证请求失败: {e}"))?;

        if !auth.success() {
            return Err("私钥认证被拒绝，请检查用户名与私钥".to_string());
        }
        return Ok(());
    }

    let password = config.password.as_deref().unwrap_or("");
    let auth = handle
        .authenticate_password(config.username.trim(), password)
        .await
        .map_err(|e| format!("密码认证请求失败: {e}"))?;

    if auth.success() {
        return Ok(());
    }

    // Fallback to keyboard-interactive (commonly used by JumpServer / PAM)
    if let Ok(resp) = handle
        .authenticate_keyboard_interactive_start(config.username.trim(), None)
        .await
    {
        match resp {
            client::KeyboardInteractiveAuthResponse::Success => return Ok(()),
            client::KeyboardInteractiveAuthResponse::InfoRequest { prompts, .. } => {
                let answers = vec![password.to_string(); prompts.len()];
                if let Ok(client::KeyboardInteractiveAuthResponse::Success) = handle
                    .authenticate_keyboard_interactive_respond(answers)
                    .await
                {
                    return Ok(());
                }
            }
            _ => {}
        }
    }

    Err("用户名或密码错误".to_string())
}

#[tauri::command]
pub async fn ssh_write(
    state: State<'_, AppState>,
    tab_id: String,
    data: String,
) -> Result<(), String> {
    let map = state.connections.lock().await;
    let conn = map.get(&tab_id).ok_or_else(|| "会话未连接".to_string())?;
    conn.shell_tx
        .send(ShellCmd::Data(data.into_bytes()))
        .map_err(|_| "终端通道已关闭".to_string())
}

#[tauri::command]
pub async fn ssh_resize(
    state: State<'_, AppState>,
    tab_id: String,
    cols: u32,
    rows: u32,
) -> Result<(), String> {
    let map = state.connections.lock().await;
    let Some(conn) = map.get(&tab_id) else {
        return Ok(());
    };
    let _ = conn.shell_tx.send(ShellCmd::Resize { cols, rows });
    Ok(())
}

#[tauri::command]
pub async fn ssh_disconnect(state: State<'_, AppState>, tab_id: String) -> Result<(), String> {
    let conn = state.connections.lock().await.remove(&tab_id);
    if let Some(conn) = conn {
        let _ = conn.shell_tx.send(ShellCmd::Close);
        let handle = conn.handle.lock().await.clone();
        let _ = handle
            .disconnect(russh::Disconnect::ByApplication, "", "en")
            .await;
    }
    Ok(())
}
