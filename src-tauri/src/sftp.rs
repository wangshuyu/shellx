mod editor;
use crate::ftp::FtpState;
use crate::mtime;
use crate::ssh::{establish_ssh_handle, ActiveConnection, AppState, SftpPool};
use crate::transfer::{checkpoint, verify_prefix, Progress, Transfer};
use base64::Engine;
use ring::digest::{Context, SHA256};
use russh_sftp::client::SftpSession;
use russh_sftp::protocol::OpenFlags;
use serde::Serialize;
use std::io::SeekFrom;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, State};
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use uuid::Uuid;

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

async fn get_connection(
    state: &State<'_, AppState>,
    tab_id: &str,
) -> Result<Arc<ActiveConnection>, String> {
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
    let pool = Arc::downgrade(&pool);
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
                let Some(pool) = pool.upgrade() else { break };
                let mut guard = pool.lock().await;
                guard.sessions.retain(|cur| !Arc::ptr_eq(cur, &session));
                break;
            }
        }
    });
}

async fn get_or_open_sftp(conn: &ActiveConnection) -> Result<Arc<SftpSession>, String> {
    let mut guard = conn.sftp_pool.lock().await;
    let check_idle = || {
        if conn
            .idle_disconnected
            .load(std::sync::atomic::Ordering::Acquire)
        {
            Err("空闲连接已断开，请点击右侧「重连」".to_string())
        } else {
            Ok(())
        }
    };
    check_idle()?;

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
            check_idle()?;
            let new_handle = Arc::new(establish_ssh_handle(&conn.config, &conn.auth).await?);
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

fn is_session_closed_err(err: &str) -> bool {
    let lower = err.to_lowercase();
    lower.contains("closed")
        || lower.contains("eof")
        || lower.contains("disconnect")
        || lower.contains("broken")
        || lower.contains("timeout")
}

fn should_retry_listing(err: &str) -> bool {
    // Ignore the path in the listing error when checking for connection failures.
    let cause = err.split_once("): ").map_or(err, |(_, cause)| cause);
    is_session_closed_err(cause) || cause.to_ascii_lowercase().contains("connection lost")
}

#[test]
fn listing_retries_connection_loss_but_not_path_errors() {
    assert!(should_retry_listing(
        "读取远程目录失败 (/联通/主机(claudeApi)/base_core): Connection lost: connection lost"
    ));
    assert!(should_retry_listing("读取远程目录超时 (/home): timeout"));
    assert!(!should_retry_listing(
        "读取远程目录失败 (/connection lost/closed): Permission denied"
    ));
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

pub(crate) fn sort_entries(entries: &mut [FileEntry]) {
    entries.sort_by_cached_key(|e| (!e.is_dir, e.name.to_lowercase()));
}

// Recheck just the destination immediately before swapping the staged file.
#[tauri::command]
pub async fn transfer_stat(
    state: State<'_, AppState>,
    ftp_state: State<'_, FtpState>,
    ftp: bool,
    tab_id: String,
    path: String,
    local: bool,
) -> Result<(u64, u64, Option<String>), String> {
    if local {
        let m = tokio::fs::symlink_metadata(path)
            .await
            .map_err(|e| e.to_string())?;
        if !m.is_file() {
            return Err("目标不再是普通文件".into());
        }
        return Ok((
            m.len(),
            m.modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map_or(0, |t| t.as_secs()),
            None,
        ));
    }
    if ftp {
        return crate::ftp::transfer_stat(ftp_state, tab_id, path)
            .await
            .map(|(size, modified)| (size, modified, None));
    }
    let conn = get_connection(&state, &tab_id).await?;
    let sftp = get_or_open_sftp(&conn).await?;
    let m = tokio::time::timeout(Duration::from_secs(15), sftp.symlink_metadata(path))
        .await
        .map_err(|_| "校验目标文件超时")?
        .map_err(|e| e.to_string())?;
    if m.is_dir() || m.is_symlink() {
        return Err("目标不再是普通文件".into());
    }
    Ok((
        m.size.ok_or("无法校验目标文件大小")?,
        m.mtime.unwrap_or_default() as u64,
        m.permissions.map(|mode| format_unix_mode(mode, false)),
    ))
}

fn is_clean_abs_path(p: &str) -> bool {
    p.starts_with('/') && !p.contains("//") && !p.split('/').any(|seg| seg == "." || seg == "..")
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

    let dir = tokio::time::timeout(Duration::from_secs(45), sftp.read_dir(&target_path))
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
            Self::Text(data) if data.len() + bytes.len() <= MAX_DIFF_TEXT => {
                data.extend_from_slice(bytes)
            }
            Self::Text(_) => {}
        }
    }

    fn finish(self) -> Result<String, String> {
        match self {
            Self::Digest(hash) => {
                Ok(base64::engine::general_purpose::STANDARD.encode(hash.finish().as_ref()))
            }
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
            let file = tokio::fs::File::open(&path)
                .await
                .map_err(|e| e.to_string())?;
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
                let size = stream
                    .retr(&path, |reader| {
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
                    })
                    .map_err(|e| e.to_string())?;
                Ok::<_, String>((data, size))
            })
            .await
            .map_err(|e| e.to_string())??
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
        Err(err) if should_retry_listing(&err) => {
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
pub(crate) fn resume_offset(existing: u64, total: u64, overwrite: bool) -> Result<u64, String> {
    if overwrite {
        return Ok(0);
    }
    if existing == 0 || existing >= total {
        return Err("断点位置已变化或无法核实大小，请重新选择传输方式".into());
    }
    Ok(existing)
}

#[test]
fn resume_requires_a_partial_target() {
    assert_eq!(resume_offset(3, 10, true), Ok(0));
    assert_eq!(resume_offset(3, 10, false), Ok(3));
    assert!(resume_offset(10, 10, false).is_err());
    assert!(resume_offset(10, 3, false).is_err());
    assert!(resume_offset(0, 10, false).is_err());
}

async fn copy_stream(
    src: &mut (impl tokio::io::AsyncRead + Unpin),
    dst: &mut (impl tokio::io::AsyncWrite + Unpin),
    tab: &Transfer,
    mut count: u64,
    total: u64,
    mut update: impl FnMut(u64),
) -> Result<(), String> {
    // Read ahead one chunk while the previous write is in flight. Keep memory bounded.
    let cap = if total == 0 {
        65536
    } else {
        total.clamp(1, 128 * 1024) as usize
    };
    let mut buf = vec![0; cap];
    let mut next = vec![0; cap];
    checkpoint(tab).await?;
    let mut n = crate::transfer::timed(tab, src.read(&mut buf)).await?;
    while n != 0 {
        checkpoint(tab).await?;
        let (_, read) = tokio::try_join!(
            crate::transfer::timed(tab, dst.write_all(&buf[..n])),
            crate::transfer::timed(tab, src.read(&mut next)),
        )?;
        count += n as u64;
        update(count);
        n = read;
        std::mem::swap(&mut buf, &mut next);
    }
    if total != 0 && count != total {
        return Err("源文件长度变化，传输未完成".into());
    }
    Ok(())
}

async fn upload_single_sftp(
    app: &AppHandle,
    sftp: &SftpSession,
    transfer: &Transfer,
    local_path: &Path,
    remote_path: &str,
    overwrite: bool,
) -> Result<(), String> {
    let mut local_file = tokio::fs::File::open(local_path)
        .await
        .map_err(|e| format!("打开本地文件失败: {e}"))?;
    checkpoint(transfer).await?;
    let source = local_file.metadata().await.ok();
    let total = source.as_ref().map(|m| m.len()).unwrap_or(0);
    let modified = source.and_then(|m| m.modified().ok());

    checkpoint(transfer).await?;
    let remote_size = if overwrite {
        0
    } else {
        sftp.metadata(remote_path)
            .await
            .ok()
            .and_then(|m| m.size)
            .unwrap_or(0)
    };
    let resume_offset = resume_offset(remote_size, total, overwrite)?;

    let mut remote_file = if resume_offset > 0 {
        let existing = sftp.open(remote_path).await.map_err(|e| e.to_string())?;
        verify_prefix(&mut local_file, existing, resume_offset, transfer).await?;
        local_file
            .seek(SeekFrom::Start(resume_offset))
            .await
            .map_err(|e| format!("定位本地文件断点失败: {e}"))?;
        let mut rf = sftp
            .open_with_flags(remote_path, OpenFlags::WRITE)
            .await
            .map_err(|e| format!("打开远程断点文件失败: {e}"))?;
        rf.seek(SeekFrom::Start(resume_offset))
            .await
            .map_err(|e| format!("定位远程文件断点失败: {e}"))?;
        rf
    } else {
        sftp.open_with_flags(
            remote_path,
            OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::EXCLUDE,
        )
        .await
        .map_err(|e| format!("创建远程文件失败: {e}"))?
    };

    let mut progress = Progress::new(
        app,
        transfer,
        "upload",
        &local_path.to_string_lossy(),
        total,
    );
    let result = async {
        copy_stream(
            &mut local_file,
            &mut remote_file,
            transfer,
            resume_offset,
            total,
            |n| progress.update(n),
        )
        .await?;
        mtime::finish_sftp(sftp, remote_file, remote_path, modified).await
    }
    .await;
    progress.finish(result)
}

async fn download_single_sftp(
    app: &AppHandle,
    sftp: &SftpSession,
    transfer: &Transfer,
    remote_path: &str,
    local_path: &Path,
    overwrite: bool,
) -> Result<(), String> {
    checkpoint(transfer).await?;
    let local_path = sanitize_local_target(local_path);
    let local_path = local_path.as_path();
    checkpoint(transfer).await?;
    let source = sftp.metadata(remote_path).await.ok();
    let total = source.as_ref().and_then(|m| m.size).unwrap_or(0);
    let modified = source.and_then(|m| m.modified().ok());

    let local_size = if overwrite {
        0
    } else {
        tokio::fs::metadata(local_path)
            .await
            .ok()
            .map(|m| m.len())
            .unwrap_or(0)
    };
    let resume_offset = resume_offset(local_size, total, overwrite)?;

    let mut remote_file = sftp
        .open(remote_path)
        .await
        .map_err(|e| format!("打开远程文件失败: {e}"))?;

    let mut local_file = if resume_offset > 0 {
        let existing = tokio::fs::File::open(local_path)
            .await
            .map_err(|e| e.to_string())?;
        verify_prefix(&mut remote_file, existing, resume_offset, transfer).await?;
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
        tokio::fs::File::create_new(local_path)
            .await
            .map_err(|e| format!("创建本地文件失败: {e}"))?
    };

    let mut progress = Progress::new(app, transfer, "download", remote_path, total);
    let result = async {
        copy_stream(
            &mut remote_file,
            &mut local_file,
            transfer,
            resume_offset,
            total,
            |n| progress.update(n),
        )
        .await?;
        mtime::finish_local(local_file, modified).await
    }
    .await;
    progress.finish(result)
}

#[tauri::command]
pub async fn sftp_upload(
    app: AppHandle,
    state: State<'_, AppState>,
    tab_id: String,
    transfer_id: Option<String>,
    local_path: String,
    remote_path: String,
    overwrite: Option<bool>,
) -> Result<(), String> {
    let conn = get_connection(&state, &tab_id).await?;
    let transfer = Transfer::new(tab_id, transfer_id);
    let sftp = get_or_open_sftp(&conn).await?;
    match upload_single_sftp(
        &app,
        &sftp,
        &transfer,
        Path::new(&local_path),
        &remote_path,
        overwrite.unwrap_or(false),
    )
    .await
    {
        Ok(()) => Ok(()),
        Err(err) if is_session_closed_err(&err) => {
            let fresh = reset_and_reopen_sftp(&conn).await?;
            upload_single_sftp(
                &app,
                &fresh,
                &transfer,
                Path::new(&local_path),
                &remote_path,
                overwrite.unwrap_or(false),
            )
            .await
        }
        Err(err) => Err(err),
    }
}

#[tauri::command]
pub async fn sftp_download(
    app: AppHandle,
    state: State<'_, AppState>,
    tab_id: String,
    transfer_id: Option<String>,
    remote_path: String,
    local_path: String,
    overwrite: Option<bool>,
) -> Result<(), String> {
    let conn = get_connection(&state, &tab_id).await?;
    let transfer = Transfer::new(tab_id, transfer_id);
    let sftp = get_or_open_sftp(&conn).await?;
    match download_single_sftp(
        &app,
        &sftp,
        &transfer,
        &remote_path,
        Path::new(&local_path),
        overwrite.unwrap_or(false),
    )
    .await
    {
        Ok(()) => Ok(()),
        Err(err) if is_session_closed_err(&err) => {
            let fresh = reset_and_reopen_sftp(&conn).await?;
            download_single_sftp(
                &app,
                &fresh,
                &transfer,
                &remote_path,
                Path::new(&local_path),
                overwrite.unwrap_or(false),
            )
            .await
        }
        Err(err) => Err(err),
    }
}

#[tauri::command]
pub async fn remote_chmod(
    state: State<'_, AppState>,
    ftp: State<'_, FtpState>,
    tab_id: String,
    path: String,
    mode: u32,
    is_ftp: bool,
) -> Result<(), String> {
    if mode > 0o777 || path.contains(['\r', '\n']) {
        return Err("权限或路径无效".into());
    }
    if is_ftp {
        let conn = crate::ftp::get_ftp(&ftp, &tab_id)?;
        return tokio::task::spawn_blocking(move || {
            conn.lock()
                .map_err(|_| "FTP 锁异常")?
                .site(format!("CHMOD {mode:03o} {path}"))
                .map(|_| ())
                .map_err(|e| format!("FTP 服务器拒绝 SITE CHMOD: {e}"))
        })
        .await
        .map_err(|e| e.to_string())?;
    }
    let conn = get_connection(&state, &tab_id).await?;
    let sftp = get_or_open_sftp(&conn).await?;
    let meta = sftp
        .symlink_metadata(&path)
        .await
        .map_err(|e| e.to_string())?;
    if meta.is_symlink() {
        return Err("不修改符号链接权限".into());
    }
    sftp.set_metadata(
        path,
        russh_sftp::protocol::FileAttributes {
            permissions: Some(mode),
            ..russh_sftp::protocol::FileAttributes::empty()
        },
    )
    .await
    .map_err(|e| e.to_string())
}

struct EditorCopy {
    path: std::path::PathBuf,
    directory: std::path::PathBuf,
    remove: bool,
}

impl Drop for EditorCopy {
    fn drop(&mut self) {
        if self.remove {
            let _ = std::fs::remove_file(&self.path);
            let _ = std::fs::remove_dir(&self.directory);
        }
    }
}

#[tauri::command]
pub async fn open_in_editor(
    app: AppHandle,
    ssh_state: State<'_, AppState>,
    ftp_state: State<'_, FtpState>,
    tab_id: String,
    side: String,
    protocol: String,
    file_path: String,
    editor: Option<String>,
) -> Result<(), String> {
    if let Some(path) = &editor {
        let exe = Path::new(path);
        if !exe.is_absolute() || !exe.is_file() || !path.to_ascii_lowercase().ends_with(".exe") {
            return Err("请选择有效的编辑器程序".into());
        }
    }
    let editor = editor.unwrap_or_else(|| "notepad.exe".into());
    let launch = |path: &Path| {
        let mut command = std::process::Command::new(&editor);
        if editor.to_ascii_lowercase().ends_with("code.exe") {
            command.arg("--wait");
        }
        if editor.to_ascii_lowercase().ends_with("notepad++.exe") {
            command.arg("-multiInst");
        }
        command
            .arg(path)
            .spawn()
            .map_err(|e| format!("启动编辑器失败: {e}"))
    };
    if side == "local" {
        launch(Path::new(&file_path))?;
        return Ok(());
    }

    // Isolate editor instances, including files with identical names in different directories.
    let file_name = file_path
        .rsplit('/')
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or("remote_file.txt")
        .to_string();

    let temp_dir = std::env::temp_dir()
        .join("shellx_edit")
        .join(Uuid::new_v4().to_string());
    std::fs::create_dir_all(&temp_dir).map_err(|e| format!("创建临时目录失败: {e}"))?;
    let temp_path = temp_dir.join(sanitize_windows_filename(&file_name));
    let mut cleanup = EditorCopy {
        path: temp_path.clone(),
        directory: temp_dir,
        remove: true,
    };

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
            let mut file = std::fs::File::create(tp).map_err(|e| e.to_string())?;
            stream
                .retr(&rp, |reader| {
                    std::io::copy(reader, &mut file)
                        .map(|_| ())
                        .map_err(suppaftp::FtpError::ConnectionError)
                })
                .map_err(|e| e.to_string())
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
        let mut file = tokio::fs::File::create_new(&temp_path)
            .await
            .map_err(|e| e.to_string())?;
        tokio::io::copy(&mut rf, &mut file)
            .await
            .map_err(|e| e.to_string())?;
        file.flush().await.map_err(|e| e.to_string())?;
    }

    let mut previous = editor::local(&temp_path).await?;
    let mut last_mtime = std::fs::metadata(&temp_path)
        .and_then(|m| m.modified())
        .map_err(|e| e.to_string())?;
    let mut child = launch(&temp_path)?;
    // Some editors delegate to an existing process. Only remove copies after a
    // confirmed successful exit of a process explicitly asked to wait.
    cleanup.remove = false;
    let waits_for_file = Path::new(&editor)
        .file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| {
            name.eq_ignore_ascii_case("code.exe") || name.eq_ignore_ascii_case("notepad++.exe")
        });
    let ssh_conns = ssh_state.connections.clone();
    let ftp_conns = ftp_state.connections.clone();

    tokio::spawn(async move {
        let mut retry = false;
        let mut dismissed = false;
        let mut cleanup = cleanup;
        let mut idle = 0u32;
        loop {
            tokio::time::sleep(Duration::from_millis(if idle >= 30 { 2000 } else { 800 })).await;
            let status = child.try_wait();
            let exited = !matches!(status, Ok(None));
            idle = idle.saturating_add(1);
            let time = match tokio::fs::metadata(&temp_path)
                .await
                .and_then(|m| m.modified())
            {
                Ok(time) => time,
                Err(_) if !exited => continue,
                Err(_) => {
                    let _ = app.emit(
                        "editor:error",
                        format!("找不到编辑副本 {}", temp_path.display()),
                    );
                    break;
                }
            };
            if retry || time != last_mtime || (exited && !dismissed) {
                idle = 0;
                let sync_res = async {
                    let current = editor::local(&temp_path).await?;
                    if current == previous {
                        return Ok(None);
                    }
                    let warning = if protocol == "ftp" {
                        let conn = ftp_conns
                            .lock()
                            .ok()
                            .and_then(|m| m.get(&tab_id).cloned())
                            .ok_or("FTP 连接已断开")?;
                        let (rp, tp) = (file_path.clone(), temp_path.clone());
                        let (before, after) = (previous.clone(), current.clone());
                        tokio::task::spawn_blocking(move || {
                            let mut stream = conn.lock().map_err(|_| "FTP 连接锁异常")?;
                            tokio::runtime::Handle::current().block_on(editor::save(
                                &mut *stream,
                                &rp,
                                &tp,
                                time,
                                &before,
                                &after,
                            ))
                        })
                        .await
                        .map_err(|e| e.to_string())??
                    } else {
                        let conn = ssh_conns
                            .lock()
                            .await
                            .get(&tab_id)
                            .cloned()
                            .ok_or("SSH 连接已断开")?;
                        let sftp = get_or_open_sftp(&conn).await?;
                        editor::save(
                            &mut editor::SftpEditor(sftp.as_ref(), &app),
                            &file_path,
                            &temp_path,
                            time,
                            &previous,
                            &current,
                        )
                        .await?
                    };
                    if let Some(message) = warning {
                        let _ = app.emit("editor:error", message);
                    }
                    let len = current.1;
                    previous = current;
                    Ok::<_, String>(Some(len))
                }
                .await;
                last_mtime = time;
                retry = false;
                dismissed = false;
                if let Err(err) = sync_res {
                    retry = editor::retry(&app, &temp_path, err).await;
                    dismissed = !retry;
                    if exited && dismissed {
                        break;
                    }
                    continue;
                }
                if let Ok(Some(len)) = sync_res {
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
                cleanup.remove = waits_for_file
                    && !dismissed
                    && matches!(status, Ok(Some(s)) if s.success())
                    && tokio::fs::metadata(&temp_path)
                        .await
                        .and_then(|m| m.modified())
                        .ok()
                        == Some(time);
                break;
            }
        }
    });

    Ok(())
}

#[tauri::command]
pub async fn local_list(path: String) -> Result<DirListing, String> {
    tokio::task::spawn_blocking(move || list_local_dir(path))
        .await
        .map_err(|e| e.to_string())?
}

fn list_local_dir(path: String) -> Result<DirListing, String> {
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
    std::fs::rename(old_path.trim(), new_path.trim())
        .map_err(|e| format!("重命名本地文件失败: {e}"))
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
    transfer: &Transfer,
    src_path: &str,
    dst_path: &str,
) -> Result<(), String> {
    checkpoint(transfer).await?;
    let source = sftp.metadata(src_path).await.ok();
    let total = source.as_ref().and_then(|m| m.size).unwrap_or(0);
    let modified = source.and_then(|m| m.modified().ok());

    let mut src_file = sftp
        .open(src_path)
        .await
        .map_err(|e| format!("打开远程源文件失败: {e}"))?;
    let mut dst_file = sftp
        .open_with_flags(
            dst_path,
            OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::EXCLUDE,
        )
        .await
        .map_err(|e| format!("创建远程目标文件失败: {e}"))?;

    let mut progress = Progress::new(app, transfer, "upload", src_path, total);
    let result = async {
        copy_stream(&mut src_file, &mut dst_file, transfer, 0, total, |n| {
            progress.update(n)
        })
        .await?;
        mtime::finish_sftp(sftp, dst_file, dst_path, modified).await
    }
    .await;
    progress.finish(result)
}

#[tauri::command]
pub async fn sftp_copy(
    app: AppHandle,
    state: State<'_, AppState>,
    tab_id: String,
    transfer_id: Option<String>,
    src_path: String,
    dst_path: String,
) -> Result<(), String> {
    if src_path == dst_path {
        return Err("目标与源路径相同".into());
    }
    let conn = get_connection(&state, &tab_id).await?;
    let transfer = Transfer::new(tab_id, transfer_id);
    let sftp = get_or_open_sftp(&conn).await?;
    copy_single_sftp(&app, &sftp, &transfer, &src_path, &dst_path).await
}

async fn copy_single_local(
    app: &AppHandle,
    transfer: &Transfer,
    src_path: &Path,
    dst_path: &Path,
) -> Result<(), String> {
    checkpoint(transfer).await?;
    let source = tokio::fs::metadata(src_path)
        .await
        .map_err(|e| format!("读取本地源文件信息失败: {e}"))?;
    let total = source.len();
    let modified = source.modified().ok();

    let mut src_file = tokio::fs::File::open(src_path)
        .await
        .map_err(|e| format!("打开本地源文件失败: {e}"))?;
    let mut dst_file = tokio::fs::File::create_new(dst_path)
        .await
        .map_err(|e| format!("创建本地目标文件失败: {e}"))?;

    let mut progress = Progress::new(
        app,
        transfer,
        "download",
        &src_path.to_string_lossy(),
        total,
    );
    let result = async {
        copy_stream(&mut src_file, &mut dst_file, transfer, 0, total, |n| {
            progress.update(n)
        })
        .await?;
        mtime::finish_local(dst_file, modified).await
    }
    .await;
    progress.finish(result)
}

#[tauri::command]
pub async fn local_copy(
    app: AppHandle,
    tab_id: String,
    transfer_id: Option<String>,
    src_path: String,
    dst_path: String,
) -> Result<(), String> {
    if src_path.eq_ignore_ascii_case(&dst_path) {
        return Err("目标与源路径相同".into());
    }
    let transfer = Transfer::new(tab_id, transfer_id);
    copy_single_local(&app, &transfer, Path::new(&src_path), Path::new(&dst_path)).await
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

#[tokio::test]
async fn pipelined_copy_preserves_chunks_and_resume_offset() {
    let tab = Transfer::new("copy-stream".into(), None);
    for len in [0, 1, 131072, 262145, 1048579] {
        let data: Vec<u8> = (0..len).map(|i| (i % 251) as u8).collect();
        let start = len / 4;
        let mut dst = data[..start].to_vec();
        let mut count = start as u64;
        copy_stream(
            &mut &data[start..],
            &mut dst,
            &tab,
            start as u64,
            len as u64,
            |n| {
                assert!(n > count);
                count = n;
            },
        )
        .await
        .unwrap();
        assert_eq!(count, len as u64);
        assert_eq!(dst, data);
    }
    assert!(
        copy_stream(&mut &b"ab"[..], &mut Vec::new(), &tab, 0, 3, |_| {})
            .await
            .is_err()
    );
}
