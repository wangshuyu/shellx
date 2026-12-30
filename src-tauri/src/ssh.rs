pub mod latency;
use crate::store::SessionConfig;
use russh::client::{self, Handle};
use russh::keys::{load_secret_key, PrivateKeyWithHashAlg};
use russh::ChannelMsg;
use russh_sftp::client::SftpSession;
use tauri::ipc::{Channel, InvokeResponseBody};

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::sync::{mpsc, Mutex};

pub enum ShellCmd {
    Data(Vec<u8>),
    Resize { cols: u32, rows: u32 },
    Consumed(usize),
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
    pub idle_disconnected: std::sync::atomic::AtomicBool,
    pub auth: SshHandler,
    pub config: SessionConfig,
    pub handle: Arc<Mutex<Arc<Handle<SshHandler>>>>,
    pub output_id: u32,
    pub shell_tx: mpsc::UnboundedSender<ShellCmd>,
    pub sftp_pool: Arc<Mutex<SftpPool>>,
}

fn idle_disconnect(elapsed: Duration, output: &[u8]) -> bool {
    if elapsed >= Duration::from_secs(3600) {
        return true;
    }
    let tail = String::from_utf8_lossy(output);
    tail.contains("空闲时间超过") && tail.contains("分钟") && tail.contains("断开连接")
}

#[test]
fn idle_disconnect_requires_manual_reconnect() {
    assert!(!idle_disconnect(Duration::from_secs(3599), b""));
    assert!(idle_disconnect(Duration::from_secs(3600), b""));
    assert!(idle_disconnect(
        Duration::from_secs(3599),
        "空闲时间超过60分钟，断开连接".as_bytes()
    ));
}

#[derive(Default)]
pub struct AppState {
    challenges: Mutex<HashMap<String, tokio::sync::oneshot::Sender<Option<Vec<String>>>>>,
    pending: Mutex<HashMap<String, String>>,
    pub connections: Arc<Mutex<HashMap<String, Arc<ActiveConnection>>>>,
}

#[derive(Clone)]
pub struct SshHandler {
    app: AppHandle,
    address: String,
    pinned: Arc<std::sync::OnceLock<String>>,
}

#[tauri::command]
pub async fn ssh_answer(
    state: State<'_, AppState>,
    id: String,
    answers: Option<Vec<String>>,
) -> Result<(), String> {
    let sender = state
        .challenges
        .lock()
        .await
        .remove(&id)
        .ok_or("认证请求已过期")?;
    sender.send(answers).map_err(|_| "认证请求已结束".into())
}

fn known_host<'a>(
    stored: Option<&'a String>,
    pinned: Option<&'a String>,
    fingerprint: &str,
) -> Result<bool, &'a str> {
    for old in [stored, pinned].into_iter().flatten() {
        if old != fingerprint {
            return Err(old);
        }
    }
    Ok(stored.is_some() || pinned.is_some())
}

#[test]
fn stored_and_temporary_host_keys_must_both_match() {
    let key = "one".to_string();
    assert_eq!(known_host(None, None, "one"), Ok(false));
    assert_eq!(known_host(Some(&key), None, "one"), Ok(true));
    assert_eq!(known_host(None, Some(&key), "one"), Ok(true));
    assert_eq!(known_host(Some(&key), None, "two"), Err("one"));
    assert_eq!(
        known_host(Some(&key), Some(&"two".to_string()), "two"),
        Err("one")
    );
}

impl SshHandler {
    async fn ask(
        &self,
        message: String,
        prompts: Vec<(String, bool)>,
    ) -> Result<Vec<String>, String> {
        let id = uuid::Uuid::new_v4().to_string();
        let state = self.app.state::<AppState>();
        let (tx, rx) = tokio::sync::oneshot::channel();
        state.challenges.lock().await.insert(id.clone(), tx);
        let request =
            serde_json::json!({"id":id,"address":self.address,"message":message,"prompts":prompts});
        let result = tokio::time::timeout(Duration::from_secs(120), async {
            self.app.emit("ssh:challenge", request).ok()?;
            rx.await.ok()?
        })
        .await;
        state.challenges.lock().await.remove(&id);
        result
            .ok()
            .flatten()
            .ok_or_else(|| "SSH 认证已取消或超时".into())
    }

    async fn verify(&self, fingerprint: String) -> Result<(), String> {
        static HOSTS: Mutex<()> = Mutex::const_new(());
        let _guard = HOSTS.lock().await;
        let path = crate::settings::app_config_dir()?.join("known_hosts.json");
        let mut hosts: HashMap<String, String> = match std::fs::read(&path) {
            Ok(bytes) => {
                serde_json::from_slice(&bytes).map_err(|_| "主机指纹文件损坏，已阻止连接")?
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => HashMap::new(),
            Err(e) => return Err(e.to_string()),
        };
        match known_host(hosts.get(&self.address), self.pinned.get(), &fingerprint) {
            Err(old) => {
                let _ = self.app.emit("ssh:warning",format!("{} 的主机指纹已变更，已阻止连接。\n原指纹 {old}\n新指纹 {fingerprint}\n请联系管理员核实。",self.address));
                return Err("主机指纹已变更".into());
            }
            Ok(true) => {}
            Ok(false) => {
                let choice = self
                    .ask(
                        format!("首次连接，请通过可信渠道核对主机指纹。\n{fingerprint}"),
                        vec![],
                    )
                    .await?;
                match choice.first().map(String::as_str) {
                    Some("save") => {
                        hosts.insert(self.address.clone(), fingerprint.clone());
                        let tmp = path.with_extension("tmp");
                        std::fs::write(&tmp, serde_json::to_vec_pretty(&hosts).unwrap())
                            .and_then(|_| std::fs::rename(tmp, path))
                            .map_err(|e| e.to_string())?;
                    }
                    Some("once") => (),
                    _ => return Err("未信任主机".into()),
                }
            }
        }
        let _ = self.pinned.set(fingerprint);
        Ok(())
    }
}

impl client::Handler for SshHandler {
    type Error = russh::Error;
    async fn check_server_key(
        &mut self,
        key: &russh::keys::PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        let key = key.public_key();
        let fingerprint = format!(
            "{} {}",
            key.algorithm(),
            key.fingerprint(russh::keys::HashAlg::Sha256)
        );
        if self.verify(fingerprint).await.is_err() {
            crate::logger::log_error("SSH", "主机指纹验证失败");
            return Ok(false);
        }
        Ok(true)
    }
}

pub async fn establish_ssh_handle(
    config: &SessionConfig,
    auth: &SshHandler,
) -> Result<Handle<SshHandler>, String> {
    let ssh_config = client::Config {
        inactivity_timeout: None,
        keepalive_interval: Some(Duration::from_secs(10)),
        keepalive_max: 6,
        ..Default::default()
    };

    let socket = tokio::time::timeout(
        Duration::from_secs(15),
        tokio::net::TcpStream::connect((config.host.trim(), config.port)),
    )
    .await
    .map_err(|_| "连接超时（15 秒）")?
    .map_err(|e| format!("SSH 网络连接失败: {e}"))?;
    let mut handle = tokio::time::timeout(
        Duration::from_secs(150),
        client::connect_stream(Arc::new(ssh_config), socket, auth.clone()),
    )
    .await
    .map_err(|_| "连接或指纹确认超时，请检查主机地址与端口".to_string())?
    .map_err(|e| format!("SSH 握手失败: {e}"))?;

    authenticate(&mut handle, config, auth).await?;
    crate::logger::log_info("SSH", "已连接");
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
        .request_pty(
            false,
            "xterm-256color",
            cols.max(20),
            rows.max(5),
            0,
            0,
            &[],
        )
        .await
        .map_err(|e| format!("服务器未允许 PTY: {e}"))?;

    channel
        .request_shell(false)
        .await
        .map_err(|e| format!("服务器未允许 Shell: {e}"))?;

    Ok(channel)
}

fn emit_terminal_notice(output: &Channel, text: &str) {
    let _ = output.send(InvokeResponseBody::Raw(text.as_bytes().to_vec()));
}

fn shell_closed(output: &Channel, reason: String) {
    let _ = output.send(InvokeResponseBody::Json(
        serde_json::json!({"reason":reason}).to_string(),
    ));
}

#[tauri::command]
pub async fn ssh_consumed(
    state: State<'_, AppState>,
    tab_id: String,
    output_id: u32,
    bytes: usize,
) -> Result<(), String> {
    if let Some(conn) = state.connections.lock().await.get(&tab_id) {
        if conn.output_id == output_id {
            let _ = conn.shell_tx.send(ShellCmd::Consumed(bytes));
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn ssh_connect(
    output: Channel,
    app: AppHandle,
    state: State<'_, AppState>,
    tab_id: String,
    config: SessionConfig,
    cols: u32,
    rows: u32,
) -> Result<(), String> {
    let auth = SshHandler {
        app: app.clone(),
        address: format!(
            "[{}]:{}",
            config.host.trim().to_ascii_lowercase(),
            config.port
        ),
        pinned: Default::default(),
    };
    let generation = uuid::Uuid::new_v4().to_string();
    state
        .pending
        .lock()
        .await
        .insert(tab_id.clone(), generation.clone());
    let result = establish_ssh_handle(&config, &auth).await;
    let mut pending = state.pending.lock().await;
    if pending.get(&tab_id) != Some(&generation) {
        return Err("连接已取消".into());
    }
    pending.remove(&tab_id);
    let handle = result?;

    let (shell_tx, mut shell_rx) = mpsc::unbounded_channel::<ShellCmd>();
    let handle_arc = Arc::new(handle);
    let conn = Arc::new(ActiveConnection {
        idle_disconnected: false.into(),
        auth,
        config,
        handle: Arc::new(Mutex::new(handle_arc.clone())),
        output_id: output.id(),
        shell_tx,
        sftp_pool: Arc::new(Mutex::new(SftpPool::new())),
    });

    {
        let mut map = state.connections.lock().await;
        if let Some(old) = map.insert(tab_id.clone(), conn.clone()) {
            let _ = old.shell_tx.send(ShellCmd::Close);
        }
    }

    drop(pending);

    // Open PTY + Shell; if the server is SFTP-only and rejects shell, keep the SSH handle alive for SFTP
    let mut channel = match open_shell_channel(&handle_arc, cols, rows).await {
        Ok(ch) => ch,
        Err(e) => {
            shell_closed(&output, format!("未开启 Shell 通道（SFTP 仍可用）: {e}"));
            return Ok(());
        }
    };

    let mut cur_cols = cols.max(20);
    let mut cur_rows = rows.max(5);

    tokio::spawn(async move {
        let mut in_flight: usize = 0;
        loop {
            let mut user_closed = false;
            let mut last_input = Instant::now();
            let mut output_tail = Vec::new();
            let mut exited = false;
            let mut buffered = Vec::new();
            let mut deadline = tokio::time::Instant::now();
            loop {
                if !buffered.is_empty()
                    && (buffered.len() >= 65536 || tokio::time::Instant::now() >= deadline)
                {
                    in_flight += buffered.len();
                    if output
                        .send(InvokeResponseBody::Raw(std::mem::take(&mut buffered)))
                        .is_err()
                    {
                        return;
                    }
                }
                tokio::select! {
                    _ = tokio::time::sleep_until(deadline), if !buffered.is_empty()=>continue,
                    cmd = shell_rx.recv() => {
                        match cmd {
                            Some(ShellCmd::Consumed(n)) => in_flight=in_flight.saturating_sub(n),
                            Some(ShellCmd::Data(bytes)) => {
                                if channel.data(&bytes[..]).await.is_err() {
                                    break;
                                }
                                last_input = Instant::now();
                                output_tail.clear();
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
                    msg = channel.wait(), if in_flight < 2 * 1024 * 1024 => {
                        match msg {
                            Some(ChannelMsg::Data { data }) |
                            Some(ChannelMsg::ExtendedData { data, .. }) => {
                                // The server's idle notice can span multiple SSH packets.
                                output_tail.extend_from_slice(&data[data.len().saturating_sub(256)..]);
                                output_tail.drain(..output_tail.len().saturating_sub(256));
                                if buffered.is_empty(){ deadline=tokio::time::Instant::now()+Duration::from_millis(5); }
                                buffered.extend_from_slice(data.as_ref());
                            }
                            Some(ChannelMsg::ExitStatus { .. }) => {
                                exited = true;
                                break;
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

            if !buffered.is_empty() {
                in_flight += buffered.len();
                if output.send(InvokeResponseBody::Raw(buffered)).is_err() {
                    return;
                }
            }
            let idle = idle_disconnect(last_input.elapsed(), &output_tail);
            if idle || exited {
                crate::logger::log_info(
                    "SSH",
                    if idle {
                        "空闲连接断开"
                    } else {
                        "远端 Shell 退出"
                    },
                );
                if idle {
                    conn.idle_disconnected
                        .store(true, std::sync::atomic::Ordering::Release);
                    conn.sftp_pool.lock().await.clear();
                }
                shell_closed(
                    &output,
                    if idle {
                        "空闲连接已断开，请点击右侧「重连」".into()
                    } else {
                        "远端 Shell 已退出".into()
                    },
                );
                return;
            }

            emit_terminal_notice(
                &output,
                "\r\n\x1b[33m[Shell 连接已断开，正在自动重连...]\x1b[0m\r\n",
            );

            let _ = output.send(InvokeResponseBody::Json(r#"{"reconnecting":true}"#.into()));
            let mut delay_secs = 2u64;
            let mut attempts = 0;
            loop {
                attempts += 1;
                emit_terminal_notice(
                    &output,
                    &format!("{delay_secs} 秒后重连（{attempts}/5）\r\n"),
                );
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
                                Some(ShellCmd::Consumed(n)) => in_flight=in_flight.saturating_sub(n),
                                Some(ShellCmd::Data(_)) => {}
                            }
                        }
                    }
                }

                if app
                    .state::<crate::store::MasterKeyState>()
                    .locked
                    .load(std::sync::atomic::Ordering::Acquire)
                {
                    shell_closed(&output, "工作区已锁定，解锁后可手动重连".into());
                    return;
                }
                let existing_handle = conn.handle.lock().await.clone();
                let reopened = match tokio::time::timeout(
                    Duration::from_secs(8),
                    open_shell_channel(&existing_handle, cur_cols, cur_rows),
                )
                .await
                {
                    Ok(Ok(ch)) => Ok(ch),
                    _ => match establish_ssh_handle(&conn.config, &conn.auth).await {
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
                        let _ = output
                            .send(InvokeResponseBody::Json(r#"{"reconnecting":false}"#.into()));
                        crate::logger::log_info(
                            "SSH",
                            &format!("Shell 自动重连成功 attempt={attempts}"),
                        );
                        emit_terminal_notice(&output, "\x1b[32m[已自动重连]\x1b[0m\r\n");
                        break;
                    }
                    Err(e) => {
                        let stop = attempts >= 5 || e.contains("认证") || e.contains("握手失败");
                        crate::logger::log_error(
                            "SSH",
                            &format!("自动重连失败 attempt={attempts} stop={stop}"),
                        );
                        if stop {
                            shell_closed(&output, format!("自动重连停止：{e}"));
                            return;
                        }
                        delay_secs = (delay_secs * 2).min(15);
                    }
                }
            }
        }
    });

    Ok(())
}

fn join_relative_path(base: &Path, rest: &str) -> PathBuf {
    let mut path = base.to_path_buf();
    for part in rest.split(['/', '\\']).filter(|p| !p.is_empty()) {
        path.push(part);
    }
    path
}

fn extract_ssh_subpath(raw: &str) -> Option<&str> {
    let bytes = raw.as_bytes();
    if bytes.len() > 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        let rest = &raw[2..];
        let mut iter = rest.split(['/', '\\']).filter(|p| !p.is_empty());
        let first = iter.next()?;
        let _user = iter.next()?;
        let ssh_dir = iter.next()?;
        if first.eq_ignore_ascii_case("users") && ssh_dir.eq_ignore_ascii_case(".ssh") {
            let marker = format!("{ssh_dir}");
            if let Some(pos) = rest
                .to_ascii_lowercase()
                .find(&format!("/{}/", marker.to_ascii_lowercase()))
                .or_else(|| {
                    rest.to_ascii_lowercase()
                        .find(&format!("\\{}\\", marker.to_ascii_lowercase()))
                })
                .or_else(|| {
                    rest.to_ascii_lowercase()
                        .find(&format!("/{}\\", marker.to_ascii_lowercase()))
                })
                .or_else(|| {
                    rest.to_ascii_lowercase()
                        .find(&format!("\\{}/", marker.to_ascii_lowercase()))
                })
            {
                let sub = &rest[pos + marker.len() + 2..];
                if !sub.is_empty() {
                    return Some(sub);
                }
            }
        }
    }
    if let Some(rest) = raw
        .strip_prefix("/Users/")
        .or_else(|| raw.strip_prefix("/home/"))
    {
        let (_, after_user) = rest.split_once('/')?;
        let sub = after_user.strip_prefix(".ssh/")?;
        if !sub.is_empty() {
            return Some(sub);
        }
    }
    None
}

fn resolve_private_key_path_with_home(raw: &str, home: Option<&Path>) -> PathBuf {
    let trimmed = raw.trim();
    let expanded = if let Some(home) = home {
        if trimmed == "~" {
            Some(home.to_path_buf())
        } else if let Some(rest) = trimmed
            .strip_prefix("~/")
            .or_else(|| trimmed.strip_prefix("~\\"))
        {
            Some(join_relative_path(home, rest))
        } else if trimmed.len() >= 13
            && trimmed[..13].eq_ignore_ascii_case("%USERPROFILE%")
            && (trimmed.len() == 13 || trimmed[13..].starts_with(['/', '\\']))
        {
            Some(join_relative_path(home, &trimmed[13..]))
        } else if let Some(rest) = trimmed
            .strip_prefix("$HOME")
            .filter(|r| r.is_empty() || r.starts_with(['/', '\\']))
        {
            Some(join_relative_path(home, rest))
        } else {
            None
        }
    } else {
        None
    };

    let candidate = expanded.unwrap_or_else(|| PathBuf::from(trimmed));
    if !candidate.exists() {
        if let (Some(home), Some(sub)) = (home, extract_ssh_subpath(trimmed)) {
            let fallback = join_relative_path(&home.join(".ssh"), sub);
            if fallback.exists() {
                return fallback;
            }
        }
    }
    candidate
}

fn resolve_private_key_path(raw: &str) -> PathBuf {
    resolve_private_key_path_with_home(raw, dirs::home_dir().as_deref())
}

#[test]
fn resolves_portable_private_key_paths() {
    let home = Path::new("C:\\Users\\alice");
    assert_eq!(
        resolve_private_key_path_with_home("~/.ssh/id_ed25519", Some(home)),
        home.join(".ssh").join("id_ed25519")
    );
    assert_eq!(
        resolve_private_key_path_with_home("~\\.ssh\\id_rsa", Some(home)),
        home.join(".ssh").join("id_rsa")
    );
    assert_eq!(
        resolve_private_key_path_with_home("%USERPROFILE%\\.ssh\\id_ed25519", Some(home)),
        home.join(".ssh").join("id_ed25519")
    );
    assert_eq!(
        resolve_private_key_path_with_home("$HOME/.ssh/id_ed25519", Some(home)),
        home.join(".ssh").join("id_ed25519")
    );
}

#[test]
fn falls_back_to_current_user_ssh_dir_for_other_windows_user() {
    let temp = std::env::temp_dir().join(format!("shellx-ssh-test-{}", std::process::id()));
    let ssh_dir = temp.join(".ssh");
    std::fs::create_dir_all(&ssh_dir).unwrap();
    let key_file = ssh_dir.join("id_ed25519");
    std::fs::write(&key_file, "dummy").unwrap();

    let resolved = resolve_private_key_path_with_home(
        "C:\\Users\\nonexistent_other_user\\.ssh\\id_ed25519",
        Some(&temp),
    );
    let _ = std::fs::remove_dir_all(&temp);

    assert_eq!(resolved, key_file);
}

async fn authenticate(
    handle: &mut Handle<SshHandler>,
    config: &SessionConfig,
    ui: &SshHandler,
) -> Result<(), String> {
    if config.auth_type == "key" {
        let key_path = config
            .private_key_path
            .as_deref()
            .filter(|p| !p.trim().is_empty())
            .ok_or_else(|| "请选择私钥文件".to_string())?;
        let resolved_key_path = resolve_private_key_path(key_path);

        let passphrase = config.passphrase.as_deref().filter(|p| !p.is_empty());

        let key = load_secret_key(&resolved_key_path, passphrase)
            .map_err(|e| format!("加载私钥失败 ({}): {e}", resolved_key_path.display()))?;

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

        if auth.success() {
            return Ok(());
        }
    } else {
        let password = config.password.as_deref().unwrap_or("");
        let auth = handle
            .authenticate_password(config.username.trim(), password)
            .await
            .map_err(|e| format!("密码认证请求失败: {e}"))?;
        if auth.success() {
            return Ok(());
        }
    }

    use client::KeyboardInteractiveAuthResponse::*;
    let mut response = handle
        .authenticate_keyboard_interactive_start(config.username.trim(), None)
        .await;
    for _ in 0..12 {
        match response.map_err(|e| format!("交互认证失败: {e}"))? {
            Success => return Ok(()),
            Failure { .. } => break,
            InfoRequest {
                name,
                instructions,
                prompts,
            } => {
                let answers = if prompts.is_empty() {
                    vec![]
                } else {
                    ui.ask(
                        format!("{name}\n{instructions}"),
                        prompts.into_iter().map(|p| (p.prompt, p.echo)).collect(),
                    )
                    .await?
                };
                response = handle
                    .authenticate_keyboard_interactive_respond(answers)
                    .await;
            }
        }
    }
    Err("SSH 认证失败，请检查登录信息".into())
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
    state.pending.lock().await.remove(&tab_id);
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
