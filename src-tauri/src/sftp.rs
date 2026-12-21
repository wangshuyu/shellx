use crate::ftp::FtpState;
use crate::mtime;
use base64::Engine;
use ring::digest::{Context, SHA256};
use crate::ssh::{establish_ssh_handle, ActiveConnection, AppState, SftpPool};
use russh_sftp::client::SftpSession;
use russh_sftp::protocol::OpenFlags;
use serde::Serialize;
use std::io::SeekFrom;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, State};
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tokio::sync::Semaphore;
use tokio::task::JoinSet;
use uuid::Uuid;

fn glob_match_ci(pattern: &str, text: &str) -> bool {
    let p: Vec<char> = pattern.to_lowercase().chars().collect();
    let t: Vec<char> = text.to_lowercase().chars().collect();
    let (mut pi, mut ti) = (0usize, 0usize);
    let (mut star_idx, mut match_idx) = (None, 0usize);
    while ti < t.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == t[ti]) {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star_idx = Some(pi);
            match_idx = ti;
            pi += 1;
        } else if let Some(si) = star_idx {
            pi = si + 1;
            match_idx += 1;
            ti = match_idx;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

pub fn matches_exclude_pattern(name: &str, patterns: &[String]) -> bool {
    patterns
        .iter()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .any(|pat| glob_match_ci(pat, name))
}

pub fn sanitize_windows_filename(name: &str) -> String {
    let mut out = String::with_capacity(name.len());
    for ch in name.chars() {
        let invalid = matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')
            || (ch as u32) < 0x20;
        out.push(if invalid { '_' } else { ch });
    }
    let trimmed = out.trim_end_matches(|c| c == '.' || c == ' ');
    if trimmed.is_empty() {
        "_".to_string()
    } else {
        trimmed.to_string()
    }
}

fn sanitize_local_target(path: &Path) -> PathBuf {
    match (path.parent(), path.file_name().and_then(|n| n.to_str())) {
        (Some(parent), Some(name)) => parent.join(sanitize_windows_filename(name)),
        _ => path.to_path_buf(),
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub size: u64,
    pub modified: u64,
    pub permissions: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirListing {
    pub path: String,
    pub entries: Vec<FileEntry>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferProgress {
    pub transfer_id: String,
    pub tab_id: String,
    pub direction: String,
    pub file_name: String,
    pub transferred: u64,
    pub total: u64,
    pub done: bool,
    pub error: Option<String>,
}

async fn get_connection(state: &State<'_, AppState>, tab_id: &str) -> Result<Arc<ActiveConnection>, String> {
    state
        .connections
        .lock()
        .await
        .get(tab_id)
        .cloned()
        .ok_or_else(|| "SSH 会话未连接".to_string())
}

async fn open_sftp_on_handle(
    handle: &russh::client::Handle<crate::ssh::SshHandler>,
) -> Result<SftpSession, String> {
    tokio::time::timeout(Duration::from_secs(6), async {
        let channel = handle
            .channel_open_session()
            .await
            .map_err(|e| format!("打开 SFTP 通道失败: {e}"))?;

        channel
            .request_subsystem(true, "sftp")
            .await
            .map_err(|e| format!("启动 SFTP 子系统失败: {e}"))?;

        SftpSession::new(channel.into_stream())
            .await
            .map_err(|e| format!("初始化 SFTP 会话失败: {e}"))
    })
    .await
    .map_err(|_| "打开 SFTP 会话超时".to_string())?
}

fn spawn_sftp_keepalive(sftp: &Arc<SftpSession>, pool: Arc<tokio::sync::Mutex<SftpPool>>) {
    let weak = Arc::downgrade(sftp);
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(25));
        interval.tick().await; // skip immediate first tick
        loop {
            interval.tick().await;
            let Some(session) = weak.upgrade() else {
                break;
            };
            let alive = tokio::time::timeout(Duration::from_secs(10), session.metadata(".")).await;
            if !matches!(alive, Ok(Ok(_))) {
                let mut guard = pool.lock().await;
                guard.sessions.retain(|cur| !Arc::ptr_eq(cur, &session));
                break;
            }
        }
    });
}

async fn get_or_open_sftp(conn: &ActiveConnection) -> Result<Arc<SftpSession>, String> {
    let mut guard = conn.sftp_pool.lock().await;

    if let Some(best) = guard.sessions.iter().min_by_key(|s| Arc::strong_count(s)) {
        if Arc::strong_count(best) <= 1 || guard.sessions.len() >= guard.max_size {
            return Ok(best.clone());
        }
    }

    let handle = conn.handle.lock().await.clone();
    let session = match open_sftp_on_handle(&handle).await {
        Ok(s) => s,
        Err(_) if !guard.sessions.is_empty() => {
            // Server likely caps concurrent SFTP channels; stop expanding and reuse least-loaded channel
            guard.max_size = guard.sessions.len();
            return Ok(guard
                .sessions
                .iter()
                .min_by_key(|s| Arc::strong_count(s))
                .unwrap()
                .clone());
        }
        Err(_) => {
            // Underlying SSH transport may have been dropped (e.g., JumpServer idle timeout); reconnect transparently
            let new_handle = Arc::new(establish_ssh_handle(&conn.config).await?);
            *conn.handle.lock().await = new_handle.clone();
            guard.clear();
            open_sftp_on_handle(&new_handle).await?
        }
    };

    let arc = Arc::new(session);
    guard.sessions.push(arc.clone());
    spawn_sftp_keepalive(&arc, conn.sftp_pool.clone());
    Ok(arc)
}

async fn reset_and_reopen_sftp(conn: &ActiveConnection) -> Result<Arc<SftpSession>, String> {
    conn.sftp_pool.lock().await.clear();
    get_or_open_sftp(conn).await
}

pub async fn warmup_sftp(conn: Arc<ActiveConnection>) {
    let _ = get_or_open_sftp(&conn).await;
}

fn is_session_closed_err(err: &str) -> bool {
    let lower = err.to_lowercase();
    lower.contains("closed")
        || lower.contains("eof")
        || lower.contains("disconnect")
        || lower.contains("broken")
        || lower.contains("timeout")
}

fn format_unix_mode(perm: u32, is_dir: bool) -> String {
    let mut s = String::with_capacity(10);
    s.push(if is_dir { 'd' } else { '-' });
    for shift in [6, 3, 0] {
        let bits = (perm >> shift) & 0o7;
        s.push(if bits & 4 != 0 { 'r' } else { '-' });
        s.push(if bits & 2 != 0 { 'w' } else { '-' });
        s.push(if bits & 1 != 0 { 'x' } else { '-' });
    }
    s
}

fn join_remote_path(base: &str, name: &str) -> String {
    if base == "/" {
        format!("/{name}")
    } else {
        format!("{}/{}", base.trim_end_matches('/'), name)
    }
}

fn sort_entries(entries: &mut [FileEntry]) {
    entries.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
}

fn is_clean_abs_path(p: &str) -> bool {
    p.starts_with('/')
        && !p.contains("//")
        && !p.split('/').any(|seg| seg == "." || seg == "..")
}

async fn list_with_sftp(sftp: &SftpSession, path: &str) -> Result<DirListing, String> {
    let trimmed = path.trim();
    let target_path = if trimmed.is_empty() {
        tokio::time::timeout(Duration::from_secs(8), sftp.canonicalize("."))
            .await
            .map_err(|_| "定位远程主目录超时 (timeout)".to_string())?
            .unwrap_or_else(|_| "/".to_string())
    } else if is_clean_abs_path(trimmed) {
        if trimmed.len() > 1 {
            trimmed.trim_end_matches('/').to_string()
        } else {
            "/".to_string()
        }
    } else {
        tokio::time::timeout(Duration::from_secs(8), sftp.canonicalize(trimmed))
            .await
            .map_err(|_| format!("解析远程路径超时 ({trimmed}): timeout"))?
            .unwrap_or_else(|_| trimmed.to_string())
    };

    let dir = tokio::time::timeout(Duration::from_secs(12), sftp.read_dir(&target_path))
        .await
        .map_err(|_| format!("读取远程目录超时 ({target_path}): timeout"))?
        .map_err(|e| format!("读取远程目录失败 ({target_path}): {e}"))?;

    let mut entries = Vec::new();
    for entry in dir {
        let name = entry.file_name();
        if name == "." || name == ".." {
            continue;
        }
        let meta = entry.metadata();
        let is_dir = entry.file_type().is_dir();
        let perm = meta.permissions.unwrap_or(0);
        entries.push(FileEntry {
            path: join_remote_path(&target_path, &name),
            name,
            is_dir,
            size: meta.size.unwrap_or(0),
            modified: meta.mtime.unwrap_or(0) as u64,
            permissions: format_unix_mode(perm, is_dir),
        });
    }

    sort_entries(&mut entries);
    Ok(DirListing {
        path: target_path,
        entries,
    })
}

const MAX_DIFF_TEXT: usize = 2 * 1024 * 1024;

enum ComparisonData {
    Digest(Context),
    Text(Vec<u8>),
}

impl ComparisonData {
    fn push(&mut self, bytes: &[u8]) {
        match self {
            Self::Digest(hash) => hash.update(bytes),
            // Drain a changed FTP file without buffering more than the preview limit.
            Self::Text(data) if data.len() + bytes.len() <= MAX_DIFF_TEXT => data.extend_from_slice(bytes),
            Self::Text(_) => {}
        }
    }

    fn finish(self) -> Result<String, String> {
        match self {
            Self::Digest(hash) => Ok(base64::engine::general_purpose::STANDARD.encode(hash.finish().as_ref())),
            Self::Text(data) if data.contains(&0) => Err("二进制文件不支持文本对比".into()),
            Self::Text(data) => String::from_utf8(data).map_err(|_| "仅支持 UTF-8 文本文件".into()),
        }
    }
}

async fn read_comparison_stream(
    mut file: impl tokio::io::AsyncRead + Unpin,
    mut data: ComparisonData,
) -> Result<(ComparisonData, u64), String> {
    let mut buf = vec![0; 64 * 1024];
    let mut size = 0;
    loop {
        let n = tokio::time::timeout(Duration::from_secs(30), file.read(&mut buf))
            .await
            .map_err(|_| "读取文件超时".to_string())?
            .map_err(|e| e.to_string())?;
        if n == 0 {
            return Ok((data, size));
        }
        data.push(&buf[..n]);
        size += n as u64;
    }
}

#[tauri::command]
pub async fn read_comparison_file(
    ssh_state: State<'_, AppState>,
    ftp_state: State<'_, FtpState>,
    tab_id: String,
    protocol: String,
    path: String,
    expected_size: u64,
    text: bool,
) -> Result<String, String> {
    let mut data = if text {
        if expected_size > MAX_DIFF_TEXT as u64 {
            return Err("文本对比仅支持单个文件不超过 2 MiB".into());
        }
        ComparisonData::Text(Vec::with_capacity(expected_size as usize))
    } else {
        ComparisonData::Digest(Context::new(&SHA256))
    };
    let (data, size) = match protocol.as_str() {
        "local" => {
            let file = tokio::fs::File::open(&path).await.map_err(|e| e.to_string())?;
            read_comparison_stream(file, data).await?
        }
        "sftp" => {
            let conn = get_connection(&ssh_state, &tab_id).await?;
            let sftp = get_or_open_sftp(&conn).await?;
            let file = tokio::time::timeout(Duration::from_secs(15), sftp.open(&path))
                .await
                .map_err(|_| "打开远程文件超时".to_string())?
                .map_err(|e| e.to_string())?;
            read_comparison_stream(file, data).await?
        }
        "ftp" => {
            let conn = crate::ftp::get_ftp(&ftp_state, &tab_id)?;
            tokio::task::spawn_blocking(move || {
                let mut stream = conn.lock().map_err(|_| "FTP 连接锁异常".to_string())?;
                let size = stream.retr(&path, |reader| {
                    let mut size = 0;
                    let mut buf = vec![0; 64 * 1024];
                    loop {
                        let n = std::io::Read::read(reader, &mut buf)
                            .map_err(suppaftp::FtpError::ConnectionError)?;
                        if n == 0 {
                            return Ok(size);
                        }
                        data.push(&buf[..n]);
                        size += n as u64;
                    }
                }).map_err(|e| e.to_string())?;
                Ok::<_, String>((data, size))
            }).await.map_err(|e| e.to_string())??
        }
        _ => return Err("未知文件来源".to_string()),
    };
    if size != expected_size {
        return Err("文件大小已变化，请刷新后重试".to_string());
    }
    data.finish()
}

#[tauri::command]
pub async fn sftp_list(
    state: State<'_, AppState>,
    tab_id: String,
    path: String,
) -> Result<DirListing, String> {
    let conn = get_connection(&state, &tab_id).await?;
    let sftp = get_or_open_sftp(&conn).await?;
    match list_with_sftp(&sftp, &path).await {
        Ok(res) => Ok(res),
        Err(err) if is_session_closed_err(&err) => {
            let fresh = reset_and_reopen_sftp(&conn).await?;
            list_with_sftp(&fresh, &path).await
        }
        Err(err) => Err(err),
    }
}

#[tauri::command]
pub async fn sftp_mkdir(
    state: State<'_, AppState>,
    tab_id: String,
    path: String,
) -> Result<(), String> {
    let conn = get_connection(&state, &tab_id).await?;
    let sftp = get_or_open_sftp(&conn).await?;
    match sftp.create_dir(path.trim()).await {
        Ok(_) => Ok(()),
        Err(e) if is_session_closed_err(&e.to_string()) => {
            let fresh = reset_and_reopen_sftp(&conn).await?;
            fresh
                .create_dir(path.trim())
                .await
                .map_err(|e2| format!("创建远程目录失败: {e2}"))
        }
        Err(e) => Err(format!("创建远程目录失败: {e}")),
    }
}

#[tauri::command]
pub async fn sftp_rename(
    state: State<'_, AppState>,
    tab_id: String,
    old_path: String,
    new_path: String,
) -> Result<(), String> {
    let conn = get_connection(&state, &tab_id).await?;
    let sftp = get_or_open_sftp(&conn).await?;
    match sftp.rename(old_path.trim(), new_path.trim()).await {
        Ok(_) => Ok(()),
        Err(e) if is_session_closed_err(&e.to_string()) => {
            let fresh = reset_and_reopen_sftp(&conn).await?;
            fresh
                .rename(old_path.trim(), new_path.trim())
                .await
                .map_err(|e2| format!("重命名失败: {e2}"))
        }
        Err(e) => Err(format!("重命名失败: {e}")),
    }
}

#[tauri::command]
pub async fn sftp_delete(
    state: State<'_, AppState>,
    tab_id: String,
    path: String,
    is_dir: bool,
) -> Result<(), String> {
    let conn = get_connection(&state, &tab_id).await?;
    let sftp = get_or_open_sftp(&conn).await?;
    let res = if is_dir {
        sftp.remove_dir(path.trim()).await
    } else {
        sftp.remove_file(path.trim()).await
    };
    match res {
        Ok(_) => Ok(()),
        Err(e) if is_session_closed_err(&e.to_string()) => {
            let fresh = reset_and_reopen_sftp(&conn).await?;
            let retry = if is_dir {
                fresh.remove_dir(path.trim()).await
            } else {
                fresh.remove_file(path.trim()).await
            };
            retry.map_err(|e2| format!("删除远程项目失败: {e2}"))
        }
        Err(e) => Err(if is_dir {
            format!("删除远程目录失败（目录需为空）: {e}")
        } else {
            format!("删除远程文件失败: {e}")
        }),
    }
}

// An explicit replacement must never preserve bytes from the old file.
pub(crate) fn resume_offset(existing: u64, total: u64, overwrite: bool) -> u64 {
    if !overwrite && existing < total { existing } else { 0 }
}

#[test]
fn explicit_overwrite_disables_resume() {
    assert_eq!(resume_offset(3, 10, true), 0);
    assert_eq!(resume_offset(3, 10, false), 3);
    assert_eq!(resume_offset(10, 10, false), 0);
    assert_eq!(resume_offset(10, 3, false), 0);
}

async fn upload_single_sftp(
    app: &AppHandle,
    sftp: &SftpSession,
    tab_id: &str,
    local_path: &Path,
    remote_path: &str,
    overwrite: bool,
) -> Result<(), String> {
    let mut local_file = tokio::fs::File::open(local_path)
        .await
        .map_err(|e| format!("打开本地文件失败: {e}"))?;
    let source = local_file.metadata().await.ok();
    let total = source.as_ref().map(|m| m.len()).unwrap_or(0);
    let modified = source.and_then(|m| m.modified().ok());

    // Default breakpoint resume: resume when 0 < remote_size < total
    let remote_size = sftp
        .metadata(remote_path)
        .await
        .ok()
        .and_then(|m| m.size)
        .unwrap_or(0);
    let resume_offset = resume_offset(remote_size, total, overwrite);

    let mut remote_file = if resume_offset > 0 {
        local_file
            .seek(SeekFrom::Start(resume_offset))
            .await
            .map_err(|e| format!("定位本地文件断点失败: {e}"))?;
        let mut rf = sftp
            .open_with_flags(remote_path, OpenFlags::WRITE | OpenFlags::CREATE)
            .await
            .map_err(|e| format!("打开远程断点文件失败: {e}"))?;
        rf.seek(SeekFrom::Start(resume_offset))
            .await
            .map_err(|e| format!("定位远程文件断点失败: {e}"))?;
        rf
    } else {
        sftp.create(remote_path)
            .await
            .map_err(|e| format!("创建远程文件失败: {e}"))?
    };

    let transfer_id = Uuid::new_v4().to_string();
    let base_name = local_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("file");
    let file_name = if resume_offset > 0 {
        format!("{base_name} (续传)")
    } else {
        base_name.to_string()
    };

    let mut buf = vec![0u8; 64 * 1024];
    let mut transferred = resume_offset;

    loop {
        let n = local_file
            .read(&mut buf)
            .await
            .map_err(|e| format!("读取本地文件失败: {e}"))?;
        if n == 0 {
            break;
        }
        remote_file
            .write_all(&buf[..n])
            .await
            .map_err(|e| format!("写入远程文件失败: {e}"))?;
        transferred += n as u64;
        let _ = app.emit(
            "sftp:progress",
            TransferProgress {
                transfer_id: transfer_id.clone(),
                tab_id: tab_id.to_string(),
                direction: "upload".to_string(),
                file_name: file_name.clone(),
                transferred,
                total,
                done: false,
                error: None,
            },
        );
    }

    mtime::finish_sftp(sftp, remote_file, remote_path, modified).await?;
    let _ = app.emit(
        "sftp:progress",
        TransferProgress {
            transfer_id,
            tab_id: tab_id.to_string(),
            direction: "upload".to_string(),
            file_name,
            transferred,
            total,
            done: true,
            error: None,
        },
    );
    Ok(())
}

async fn download_single_sftp(
    app: &AppHandle,
    sftp: &SftpSession,
    tab_id: &str,
    remote_path: &str,
    local_path: &Path,
    overwrite: bool,
) -> Result<(), String> {
    let local_path = sanitize_local_target(local_path);
    let local_path = local_path.as_path();
    let source = sftp.metadata(remote_path).await.ok();
    let total = source.as_ref().and_then(|m| m.size).unwrap_or(0);
    let modified = source.and_then(|m| m.modified().ok());

    let local_size = tokio::fs::metadata(local_path)
        .await
        .ok()
        .map(|m| m.len())
        .unwrap_or(0);
    let resume_offset = resume_offset(local_size, total, overwrite);

    let mut remote_file = sftp
        .open(remote_path)
        .await
        .map_err(|e| format!("打开远程文件失败: {e}"))?;

    let mut local_file = if resume_offset > 0 {
        remote_file
            .seek(SeekFrom::Start(resume_offset))
            .await
            .map_err(|e| format!("定位远程文件断点失败: {e}"))?;
        let mut lf = tokio::fs::OpenOptions::new()
            .write(true)
            .open(local_path)
            .await
            .map_err(|e| format!("打开本地断点文件失败: {e}"))?;
        lf.seek(SeekFrom::Start(resume_offset))
            .await
            .map_err(|e| format!("定位本地文件断点失败: {e}"))?;
        lf
    } else {
        tokio::fs::File::create(local_path)
            .await
            .map_err(|e| format!("创建本地文件失败: {e}"))?
    };

    let transfer_id = Uuid::new_v4().to_string();
    let base_name = remote_path.rsplit('/').next().unwrap_or(remote_path);
    let file_name = if resume_offset > 0 {
        format!("{base_name} (续传)")
    } else {
        base_name.to_string()
    };

    let mut buf = vec![0u8; 64 * 1024];
    let mut transferred = resume_offset;

    loop {
        let n = remote_file
            .read(&mut buf)
            .await
            .map_err(|e| format!("读取远程文件失败: {e}"))?;
        if n == 0 {
            break;
        }
        local_file
            .write_all(&buf[..n])
            .await
            .map_err(|e| format!("写入本地文件失败: {e}"))?;
        transferred += n as u64;
        let _ = app.emit(
            "sftp:progress",
            TransferProgress {
                transfer_id: transfer_id.clone(),
                tab_id: tab_id.to_string(),
                direction: "download".to_string(),
                file_name: file_name.clone(),
                transferred,
                total,
                done: false,
                error: None,
            },
        );
    }

    mtime::finish_local(local_file, modified).await?;
    let _ = app.emit(
        "sftp:progress",
        TransferProgress {
            transfer_id,
            tab_id: tab_id.to_string(),
            direction: "download".to_string(),
            file_name,
            transferred,
            total,
            done: true,
            error: None,
        },
    );
    Ok(())
}

#[tauri::command]
pub async fn sftp_upload(
    app: AppHandle,
    state: State<'_, AppState>,
    tab_id: String,
    local_path: String,
    remote_path: String,
    overwrite: Option<bool>,
) -> Result<(), String> {
    let conn = get_connection(&state, &tab_id).await?;
    let sftp = get_or_open_sftp(&conn).await?;
    match upload_single_sftp(&app, &sftp, &tab_id, Path::new(&local_path), &remote_path, overwrite.unwrap_or(false)).await {
        Ok(()) => Ok(()),
        Err(err) if is_session_closed_err(&err) => {
            let fresh = reset_and_reopen_sftp(&conn).await?;
            upload_single_sftp(&app, &fresh, &tab_id, Path::new(&local_path), &remote_path, overwrite.unwrap_or(false)).await
        }
        Err(err) => Err(err),
    }
}

#[tauri::command]
pub async fn sftp_download(
    app: AppHandle,
    state: State<'_, AppState>,
    tab_id: String,
    remote_path: String,
    local_path: String,
    overwrite: Option<bool>,
) -> Result<(), String> {
    let conn = get_connection(&state, &tab_id).await?;
    let sftp = get_or_open_sftp(&conn).await?;
    match download_single_sftp(&app, &sftp, &tab_id, &remote_path, Path::new(&local_path), overwrite.unwrap_or(false)).await {
        Ok(()) => Ok(()),
        Err(err) if is_session_closed_err(&err) => {
            let fresh = reset_and_reopen_sftp(&conn).await?;
            download_single_sftp(&app, &fresh, &tab_id, &remote_path, Path::new(&local_path), overwrite.unwrap_or(false)).await
        }
        Err(err) => Err(err),
    }
}

#[tauri::command]
pub async fn sftp_upload_dir(
    app: AppHandle,
    state: State<'_, AppState>,
    tab_id: String,
    local_dir: String,
    remote_dir: String,
    concurrency: Option<usize>,
    exclude_patterns: Option<Vec<String>>,
) -> Result<(), String> {
    let conn = get_connection(&state, &tab_id).await?;
    let mut sftp = get_or_open_sftp(&conn).await?;
    let patterns = exclude_patterns.unwrap_or_default();
    let limit = concurrency.unwrap_or(3).clamp(1, 6);

    let mut files: Vec<(PathBuf, String, String)> = Vec::new();
    let mut stack = vec![(PathBuf::from(&local_dir), remote_dir)];
    while let Some((cur_local, cur_remote)) = stack.pop() {
        if let Err(e) = sftp.create_dir(&cur_remote).await {
            if is_session_closed_err(&e.to_string()) {
                sftp = reset_and_reopen_sftp(&conn).await?;
                let _ = sftp.create_dir(&cur_remote).await;
            }
        }
        let read_dir = std::fs::read_dir(&cur_local)
            .map_err(|e| format!("读取本地目录失败 ({}): {e}", cur_local.display()))?;
        for item in read_dir.flatten() {
            let name = item.file_name().to_string_lossy().to_string();
            if matches_exclude_pattern(&name, &patterns) {
                continue;
            }
            let child_local = item.path();
            let child_remote = join_remote_path(&cur_remote, &name);
            let Ok(meta) = item.metadata() else {
                continue;
            };
            if meta.is_dir() {
                stack.push((child_local, child_remote));
            } else {
                files.push((child_local, child_remote, cur_remote.clone()));
            }
        }
    }

    let sem = Arc::new(Semaphore::new(limit));
    let mut join_set = JoinSet::new();
    for (child_local, child_remote, parent_remote) in files {
        let permit = sem.clone().acquire_owned().await.map_err(|e| e.to_string())?;
        let app_c = app.clone();
        let conn_c = conn.clone();
        let tab_c = tab_id.clone();
        join_set.spawn(async move {
            let _permit = permit;
            let sftp = get_or_open_sftp(&conn_c).await?;
            match upload_single_sftp(&app_c, &sftp, &tab_c, &child_local, &child_remote, false).await {
                Ok(()) => Ok(()),
                Err(err) if is_session_closed_err(&err) => {
                    let fresh = reset_and_reopen_sftp(&conn_c).await?;
                    let _ = fresh.create_dir(&parent_remote).await;
                    upload_single_sftp(&app_c, &fresh, &tab_c, &child_local, &child_remote, false).await
                }
                Err(err) => Err(err),
            }
        });
    }

    while let Some(res) = join_set.join_next().await {
        res.map_err(|e| format!("并发上传任务异常: {e}"))??;
    }
    Ok(())
}

#[tauri::command]
pub async fn sftp_download_dir(
    app: AppHandle,
    state: State<'_, AppState>,
    tab_id: String,
    remote_dir: String,
    local_dir: String,
    concurrency: Option<usize>,
    exclude_patterns: Option<Vec<String>>,
) -> Result<(), String> {
    let conn = get_connection(&state, &tab_id).await?;
    let mut sftp = get_or_open_sftp(&conn).await?;
    let patterns = exclude_patterns.unwrap_or_default();
    let limit = concurrency.unwrap_or(3).clamp(1, 6);

    let mut files: Vec<(String, PathBuf)> = Vec::new();
    let mut stack = vec![(remote_dir, PathBuf::from(&local_dir))];
    while let Some((cur_remote, cur_local)) = stack.pop() {
        std::fs::create_dir_all(&cur_local)
            .map_err(|e| format!("创建本地目录失败 ({}): {e}", cur_local.display()))?;
        let dir = match sftp.read_dir(&cur_remote).await {
            Ok(d) => d,
            Err(e) if is_session_closed_err(&e.to_string()) => {
                sftp = reset_and_reopen_sftp(&conn).await?;
                sftp.read_dir(&cur_remote)
                    .await
                    .map_err(|e2| format!("读取远程目录失败 ({cur_remote}): {e2}"))?
            }
            Err(e) => return Err(format!("读取远程目录失败 ({cur_remote}): {e}")),
        };
        for entry in dir {
            let name = entry.file_name();
            if name == "." || name == ".." || matches_exclude_pattern(&name, &patterns) {
                continue;
            }
            let child_remote = join_remote_path(&cur_remote, &name);
            let child_local = cur_local.join(sanitize_windows_filename(&name));
            if entry.file_type().is_dir() {
                stack.push((child_remote, child_local));
            } else {
                files.push((child_remote, child_local));
            }
        }
    }

    let sem = Arc::new(Semaphore::new(limit));
    let mut join_set = JoinSet::new();
    for (child_remote, child_local) in files {
        let permit = sem.clone().acquire_owned().await.map_err(|e| e.to_string())?;
        let app_c = app.clone();
        let conn_c = conn.clone();
        let tab_c = tab_id.clone();
        join_set.spawn(async move {
            let _permit = permit;
            let sftp = get_or_open_sftp(&conn_c).await?;
            match download_single_sftp(&app_c, &sftp, &tab_c, &child_remote, &child_local, false).await {
                Ok(()) => Ok(()),
                Err(err) if is_session_closed_err(&err) => {
                    let fresh = reset_and_reopen_sftp(&conn_c).await?;
                    download_single_sftp(&app_c, &fresh, &tab_c, &child_remote, &child_local, false).await
                }
                Err(err) => Err(err),
            }
        });
    }

    while let Some(res) = join_set.join_next().await {
        res.map_err(|e| format!("并发下载任务异常: {e}"))??;
    }
    Ok(())
}

#[tauri::command]
pub async fn open_in_notepad(
    app: AppHandle,
    ssh_state: State<'_, AppState>,
    ftp_state: State<'_, FtpState>,
    tab_id: String,
    side: String,
    protocol: String,
    file_path: String,
) -> Result<(), String> {
    if side == "local" {
        std::process::Command::new("notepad.exe")
            .arg(&file_path)
            .spawn()
            .map_err(|e| format!("启动记事本失败: {e}"))?;
        return Ok(());
    }

    // Remote file: download to temp dir, open in Notepad, auto-sync back on save
    let file_name = file_path
        .rsplit('/')
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or("remote_file.txt")
        .to_string();

    let safe_tab: String = tab_id
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
        .collect();
    let temp_dir = std::env::temp_dir().join("shellx_edit").join(safe_tab);
    std::fs::create_dir_all(&temp_dir).map_err(|e| format!("创建临时目录失败: {e}"))?;
    let temp_path = temp_dir.join(&file_name);

    if protocol == "ftp" {
        let conn = ftp_state
            .connections
            .lock()
            .map_err(|_| "FTP 状态锁异常".to_string())?
            .get(&tab_id)
            .cloned()
            .ok_or_else(|| "FTP 会话未连接".to_string())?;
        let rp = file_path.clone();
        let tp = temp_path.clone();
        tokio::task::spawn_blocking(move || {
            let mut stream = conn.lock().map_err(|_| "FTP 连接锁异常".to_string())?;
            let mut data = Vec::new();
            stream
                .retr(&rp, |reader| {
                    std::io::Read::read_to_end(reader, &mut data)
                        .map_err(suppaftp::FtpError::ConnectionError)?;
                    Ok(())
                })
                .map_err(|e| format!("拉取远程 FTP 文件失败: {e}"))?;
            std::fs::write(&tp, &data).map_err(|e| format!("写入临时文件失败: {e}"))
        })
        .await
        .map_err(|e| format!("拉取任务异常: {e}"))??;
    } else {
        let conn = get_connection(&ssh_state, &tab_id).await?;
        let sftp = get_or_open_sftp(&conn).await?;
        let mut rf = sftp
            .open(&file_path)
            .await
            .map_err(|e| format!("打开远程文件失败: {e}"))?;
        let mut data = Vec::new();
        rf.read_to_end(&mut data)
            .await
            .map_err(|e| format!("读取远程文件失败: {e}"))?;
        tokio::fs::write(&temp_path, &data)
            .await
            .map_err(|e| format!("写入临时文件失败: {e}"))?;
    }

    let mut last_mtime = std::fs::metadata(&temp_path).ok().and_then(|m| m.modified().ok());
    let mut child = std::process::Command::new("notepad.exe")
        .arg(&temp_path)
        .spawn()
        .map_err(|e| format!("启动记事本失败: {e}"))?;

    let ssh_conns = ssh_state.connections.clone();
    let ftp_conns = ftp_state.connections.clone();

    tokio::spawn(async move {
        loop {
            tokio::time::sleep(std::time::Duration::from_millis(800)).await;
            let exited = matches!(child.try_wait(), Ok(Some(_)) | Err(_));
            let cur_mtime = std::fs::metadata(&temp_path).ok().and_then(|m| m.modified().ok());

            if cur_mtime.is_some() && cur_mtime != last_mtime {
                last_mtime = cur_mtime;
                let sync_res: Result<u64, String> = if protocol == "ftp" {
                    let conn_opt = ftp_conns.lock().ok().and_then(|m| m.get(&tab_id).cloned());
                    if let Some(conn) = conn_opt {
                        let rp = file_path.clone();
                        let tp = temp_path.clone();
                        tokio::task::spawn_blocking(move || {
                            let mut f = std::fs::File::open(&tp).map_err(|e| e.to_string())?;
                            let len = f.metadata().map(|m| m.len()).unwrap_or(0);
                            let mut stream = conn.lock().map_err(|_| "锁异常".to_string())?;
                            stream.put_file(&rp, &mut f).map_err(|e| e.to_string())?;
                            mtime::set_ftp(&mut stream, &rp, cur_mtime);
                            Ok(len)
                        })
                        .await
                        .unwrap_or_else(|e| Err(e.to_string()))
                    } else {
                        Err("FTP 连接已断开".to_string())
                    }
                } else {
                    let conn_opt = ssh_conns.lock().await.get(&tab_id).cloned();
                    if let Some(conn) = conn_opt {
                        match get_or_open_sftp(&conn).await {
                            Ok(sftp) => match tokio::fs::read(&temp_path).await {
                                Ok(bytes) => {
                                    let len = bytes.len() as u64;
                                    match sftp.create(&file_path).await {
                                        Ok(mut rf) => match rf.write_all(&bytes).await {
                                            Ok(_) => {
                                                mtime::finish_sftp(&sftp, rf, &file_path, cur_mtime)
                                                    .await.map(|()| len)
                                            }
                                            Err(e) => Err(e.to_string()),
                                        },
                                        Err(e) => Err(e.to_string()),
                                    }
                                }
                                Err(e) => Err(e.to_string()),
                            },
                            Err(e) => Err(e),
                        }
                    } else {
                        Err("SSH 连接已断开".to_string())
                    }
                };

                if let Ok(len) = sync_res {
                    let _ = app.emit(
                        "sftp:progress",
                        TransferProgress {
                            transfer_id: Uuid::new_v4().to_string(),
                            tab_id: tab_id.clone(),
                            direction: "upload".to_string(),
                            file_name: format!("{file_name} (已自动同步)"),
                            transferred: len,
                            total: len,
                            done: true,
                            error: None,
                        },
                    );
                }
            }

            if exited {
                break;
            }
        }
    });

    Ok(())
}

#[tauri::command]
pub fn local_list(path: String) -> Result<DirListing, String> {
    let target = if path.trim().is_empty() {
        dirs::home_dir().unwrap_or_else(|| PathBuf::from("C:\\"))
    } else {
        PathBuf::from(path.trim())
    };

    let read_dir = std::fs::read_dir(&target)
        .map_err(|e| format!("读取本地目录失败 ({}): {e}", target.display()))?;

    let mut entries = Vec::new();
    for item in read_dir.flatten() {
        let name = item.file_name().to_string_lossy().to_string();
        let full_path = item.path();
        let meta = match item.metadata() {
            Ok(m) => m,
            Err(_) => continue,
        };
        let is_dir = meta.is_dir();
        let modified = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_secs())
            .unwrap_or(0);
        entries.push(FileEntry {
            name,
            path: full_path.to_string_lossy().to_string(),
            is_dir,
            size: if is_dir { 0 } else { meta.len() },
            modified,
            permissions: if meta.permissions().readonly() {
                "r--".to_string()
            } else {
                "rw-".to_string()
            },
        });
    }

    sort_entries(&mut entries);
    Ok(DirListing {
        path: target.to_string_lossy().to_string(),
        entries,
    })
}

#[tauri::command]
pub fn local_mkdir(path: String) -> Result<(), String> {
    std::fs::create_dir_all(path.trim()).map_err(|e| format!("创建本地目录失败: {e}"))
}

#[tauri::command]
pub fn local_rename(old_path: String, new_path: String) -> Result<(), String> {
    std::fs::rename(old_path.trim(), new_path.trim()).map_err(|e| format!("重命名本地文件失败: {e}"))
}

#[tauri::command]
pub fn local_delete(path: String, is_dir: bool) -> Result<(), String> {
    if is_dir {
        std::fs::remove_dir_all(path.trim()).map_err(|e| format!("删除本地目录失败: {e}"))
    } else {
        std::fs::remove_file(path.trim()).map_err(|e| format!("删除本地文件失败: {e}"))
    }
}

async fn copy_single_sftp(
    app: &AppHandle,
    sftp: &SftpSession,
    tab_id: &str,
    src_path: &str,
    dst_path: &str,
) -> Result<(), String> {
    let source = sftp.metadata(src_path).await.ok();
    let total = source.as_ref().and_then(|m| m.size).unwrap_or(0);
    let modified = source.and_then(|m| m.modified().ok());

    let mut src_file = sftp
        .open(src_path)
        .await
        .map_err(|e| format!("打开远程源文件失败: {e}"))?;
    let mut dst_file = sftp
        .create(dst_path)
        .await
        .map_err(|e| format!("创建远程目标文件失败: {e}"))?;

    let transfer_id = Uuid::new_v4().to_string();
    let file_name = src_path
        .rsplit('/')
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or("file")
        .to_string();

    let mut buf = vec![0u8; 64 * 1024];
    let mut transferred = 0u64;

    loop {
        let n = src_file
            .read(&mut buf)
            .await
            .map_err(|e| format!("读取远程源文件失败: {e}"))?;
        if n == 0 {
            break;
        }
        dst_file
            .write_all(&buf[..n])
            .await
            .map_err(|e| format!("写入远程目标文件失败: {e}"))?;
        transferred += n as u64;
        let _ = app.emit(
            "sftp:progress",
            TransferProgress {
                transfer_id: transfer_id.clone(),
                tab_id: tab_id.to_string(),
                direction: "upload".to_string(),
                file_name: file_name.clone(),
                transferred,
                total,
                done: false,
                error: None,
            },
        );
    }

    mtime::finish_sftp(sftp, dst_file, dst_path, modified).await?;
    let _ = app.emit(
        "sftp:progress",
        TransferProgress {
            transfer_id,
            tab_id: tab_id.to_string(),
            direction: "upload".to_string(),
            file_name,
            transferred,
            total,
            done: true,
            error: None,
        },
    );
    Ok(())
}

#[tauri::command]
pub async fn sftp_copy(
    app: AppHandle,
    state: State<'_, AppState>,
    tab_id: String,
    src_path: String,
    dst_path: String,
    is_dir: bool,
    concurrency: Option<usize>,
    exclude_patterns: Option<Vec<String>>,
) -> Result<(), String> {
    let src_trim = src_path.trim().trim_end_matches('/');
    let dst_trim = dst_path.trim().trim_end_matches('/');
    if src_trim == dst_trim || (is_dir && dst_trim.starts_with(&format!("{src_trim}/"))) {
        return Err("目标路径不能与源路径相同或是其子目录".to_string());
    }

    let conn = get_connection(&state, &tab_id).await?;
    let mut sftp = get_or_open_sftp(&conn).await?;

    if !is_dir {
        return match copy_single_sftp(&app, &sftp, &tab_id, &src_path, &dst_path).await {
            Ok(()) => Ok(()),
            Err(err) if is_session_closed_err(&err) => {
                let fresh = reset_and_reopen_sftp(&conn).await?;
                copy_single_sftp(&app, &fresh, &tab_id, &src_path, &dst_path).await
            }
            Err(err) => Err(err),
        };
    }

    let patterns = exclude_patterns.unwrap_or_default();
    let limit = concurrency.unwrap_or(3).clamp(1, 6);
    let mut files: Vec<(String, String, String)> = Vec::new();
    let mut stack = vec![(src_path, dst_path)];
    while let Some((cur_src, cur_dst)) = stack.pop() {
        if let Err(e) = sftp.create_dir(&cur_dst).await {
            if is_session_closed_err(&e.to_string()) {
                sftp = reset_and_reopen_sftp(&conn).await?;
                let _ = sftp.create_dir(&cur_dst).await;
            }
        }
        let dir = match sftp.read_dir(&cur_src).await {
            Ok(d) => d,
            Err(e) if is_session_closed_err(&e.to_string()) => {
                sftp = reset_and_reopen_sftp(&conn).await?;
                sftp.read_dir(&cur_src)
                    .await
                    .map_err(|e2| format!("读取远程目录失败 ({cur_src}): {e2}"))?
            }
            Err(e) => return Err(format!("读取远程目录失败 ({cur_src}): {e}")),
        };
        for entry in dir {
            let name = entry.file_name();
            if name == "." || name == ".." || matches_exclude_pattern(&name, &patterns) {
                continue;
            }
            let child_src = join_remote_path(&cur_src, &name);
            let child_dst = join_remote_path(&cur_dst, &name);
            if entry.file_type().is_dir() {
                stack.push((child_src, child_dst));
            } else {
                files.push((child_src, child_dst, cur_dst.clone()));
            }
        }
    }

    let sem = Arc::new(Semaphore::new(limit));
    let mut join_set = JoinSet::new();
    for (child_src, child_dst, parent_dst) in files {
        let permit = sem.clone().acquire_owned().await.map_err(|e| e.to_string())?;
        let app_c = app.clone();
        let conn_c = conn.clone();
        let tab_c = tab_id.clone();
        join_set.spawn(async move {
            let _permit = permit;
            let sftp = get_or_open_sftp(&conn_c).await?;
            match copy_single_sftp(&app_c, &sftp, &tab_c, &child_src, &child_dst).await {
                Ok(()) => Ok(()),
                Err(err) if is_session_closed_err(&err) => {
                    let fresh = reset_and_reopen_sftp(&conn_c).await?;
                    let _ = fresh.create_dir(&parent_dst).await;
                    copy_single_sftp(&app_c, &fresh, &tab_c, &child_src, &child_dst).await
                }
                Err(err) => Err(err),
            }
        });
    }

    while let Some(res) = join_set.join_next().await {
        res.map_err(|e| format!("并发复制任务异常: {e}"))??;
    }
    Ok(())
}

async fn copy_single_local(
    app: &AppHandle,
    tab_id: &str,
    src_path: &Path,
    dst_path: &Path,
) -> Result<(), String> {
    let source = tokio::fs::metadata(src_path)
        .await
        .map_err(|e| format!("读取本地源文件信息失败: {e}"))?;
    let total = source.len();
    let modified = source.modified().ok();

    let mut src_file = tokio::fs::File::open(src_path)
        .await
        .map_err(|e| format!("打开本地源文件失败: {e}"))?;
    let mut dst_file = tokio::fs::File::create(dst_path)
        .await
        .map_err(|e| format!("创建本地目标文件失败: {e}"))?;

    let transfer_id = Uuid::new_v4().to_string();
    let file_name = src_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("file")
        .to_string();

    let mut buf = vec![0u8; 64 * 1024];
    let mut transferred = 0u64;

    loop {
        let n = src_file
            .read(&mut buf)
            .await
            .map_err(|e| format!("读取本地源文件失败: {e}"))?;
        if n == 0 {
            break;
        }
        dst_file
            .write_all(&buf[..n])
            .await
            .map_err(|e| format!("写入本地目标文件失败: {e}"))?;
        transferred += n as u64;
        let _ = app.emit(
            "sftp:progress",
            TransferProgress {
                transfer_id: transfer_id.clone(),
                tab_id: tab_id.to_string(),
                direction: "upload".to_string(),
                file_name: file_name.clone(),
                transferred,
                total,
                done: false,
                error: None,
            },
        );
    }

    mtime::finish_local(dst_file, modified).await?;
    let _ = app.emit(
        "sftp:progress",
        TransferProgress {
            transfer_id,
            tab_id: tab_id.to_string(),
            direction: "upload".to_string(),
            file_name,
            transferred,
            total,
            done: true,
            error: None,
        },
    );
    Ok(())
}

#[tauri::command]
pub async fn local_copy(
    app: AppHandle,
    tab_id: String,
    src_path: String,
    dst_path: String,
    is_dir: bool,
    concurrency: Option<usize>,
    exclude_patterns: Option<Vec<String>>,
) -> Result<(), String> {
    let src_norm = src_path.trim().replace('/', "\\").trim_end_matches('\\').to_lowercase();
    let dst_norm = dst_path.trim().replace('/', "\\").trim_end_matches('\\').to_lowercase();
    if src_norm == dst_norm || (is_dir && dst_norm.starts_with(&format!("{src_norm}\\"))) {
        return Err("目标路径不能与源路径相同或是其子目录".to_string());
    }

    if !is_dir {
        return copy_single_local(&app, &tab_id, Path::new(src_path.trim()), Path::new(dst_path.trim())).await;
    }

    let patterns = exclude_patterns.unwrap_or_default();
    let limit = concurrency.unwrap_or(3).clamp(1, 6);
    let mut files: Vec<(PathBuf, PathBuf)> = Vec::new();
    let mut stack = vec![(PathBuf::from(src_path.trim()), PathBuf::from(dst_path.trim()))];
    while let Some((cur_src, cur_dst)) = stack.pop() {
        std::fs::create_dir_all(&cur_dst)
            .map_err(|e| format!("创建本地目标目录失败 ({}): {e}", cur_dst.display()))?;
        let read_dir = std::fs::read_dir(&cur_src)
            .map_err(|e| format!("读取本地源目录失败 ({}): {e}", cur_src.display()))?;
        for item in read_dir.flatten() {
            let name = item.file_name();
            let name_str = name.to_string_lossy();
            if matches_exclude_pattern(&name_str, &patterns) {
                continue;
            }
            let child_src = item.path();
            let child_dst = cur_dst.join(&name);
            let Ok(meta) = item.metadata() else {
                continue;
            };
            if meta.is_dir() {
                stack.push((child_src, child_dst));
            } else {
                files.push((child_src, child_dst));
            }
        }
    }

    let sem = Arc::new(Semaphore::new(limit));
    let mut join_set = JoinSet::new();
    for (child_src, child_dst) in files {
        let permit = sem.clone().acquire_owned().await.map_err(|e| e.to_string())?;
        let app_c = app.clone();
        let tab_c = tab_id.clone();
        join_set.spawn(async move {
            let _permit = permit;
            copy_single_local(&app_c, &tab_c, &child_src, &child_dst).await
        });
    }

    while let Some(res) = join_set.join_next().await {
        res.map_err(|e| format!("并发本地复制任务异常: {e}"))??;
    }
    Ok(())
}

#[tauri::command]
pub fn open_in_explorer(path: String, select: bool) -> Result<(), String> {
    let target = path.trim();
    if target.is_empty() {
        return Err("路径为空".to_string());
    }
    let normalized = target.replace('/', "\\");
    let mut cmd = std::process::Command::new("explorer.exe");
    if select {
        cmd.arg("/select,").arg(&normalized);
    } else {
        cmd.arg(&normalized);
    }
    cmd.spawn()
        .map_err(|e| format!("打开资源管理器失败: {e}"))?;
    Ok(())
}
