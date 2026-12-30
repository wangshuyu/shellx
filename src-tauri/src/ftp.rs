use crate::mtime;
use crate::sftp::{resume_offset, sanitize_windows_filename, DirListing, FileEntry};
use crate::store::SessionConfig;
use crate::transfer::{blocking_checkpoint as checkpoint, Progress, Transfer, PREFIX_ERROR};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::UNIX_EPOCH;
use suppaftp::list::File as FtpFile;
use suppaftp::types::FileType;
use suppaftp::FtpStream;
use tauri::{AppHandle, State};

#[derive(Default)]
pub struct FtpState {
    pending: Arc<Mutex<HashMap<String, uuid::Uuid>>>,
    pub connections: Arc<Mutex<HashMap<String, Arc<Mutex<FtpStream>>>>>,
}

pub(crate) fn get_ftp(state: &FtpState, tab_id: &str) -> Result<Arc<Mutex<FtpStream>>, String> {
    state
        .connections
        .lock()
        .map_err(|_| "FTP 状态锁异常".to_string())?
        .get(tab_id)
        .cloned()
        .ok_or_else(|| "FTP 会话未连接".to_string())
}

fn join_remote(base: &str, name: &str) -> String {
    if base == "/" {
        format!("/{name}")
    } else {
        format!("{}/{}", base.trim_end_matches('/'), name)
    }
}

#[tauri::command]
pub async fn ftp_connect(
    state: State<'_, FtpState>,
    tab_id: String,
    config: SessionConfig,
) -> Result<(), String> {
    let generation = uuid::Uuid::new_v4();
    state
        .pending
        .lock()
        .map_err(|_| "FTP 状态锁异常")?
        .insert(tab_id.clone(), generation);
    let result = tokio::task::spawn_blocking(move || {
        let addr = format!("{}:{}", config.host.trim(), config.port);
        use std::net::ToSocketAddrs;
        let addresses = (config.host.trim(), config.port)
            .to_socket_addrs()
            .map_err(|e| format!("FTP 地址解析失败 ({addr}): {e}"))?;
        let limit = std::time::Duration::from_secs(15);
        let start = std::time::Instant::now();
        let mut result = Err(format!("FTP 地址不可用: {addr}"));
        for address in addresses {
            let remaining = limit.saturating_sub(start.elapsed());
            if remaining.is_zero() {
                break;
            }
            result = std::net::TcpStream::connect_timeout(&address, remaining)
                .map_err(|e| format!("FTP 连接失败 ({addr}): {e}"));
            if result.is_ok() {
                break;
            }
        }
        let socket = result?;
        // suppaftp reads the server greeting before returning the stream.
        let timeout = std::time::Duration::from_secs(60);
        socket
            .set_read_timeout(Some(limit))
            .map_err(|e| e.to_string())?;
        socket
            .set_write_timeout(Some(timeout))
            .map_err(|e| e.to_string())?;
        let mut stream = FtpStream::connect_with_stream(socket)
            .map_err(|e| format!("FTP 连接失败 ({addr}): {e}"))?;
        stream
            .get_ref()
            .set_read_timeout(Some(timeout))
            .map_err(|e| e.to_string())?;
        stream = stream.passive_stream_builder(move |addr| {
            use suppaftp::FtpError::ConnectionError;
            let socket =
                std::net::TcpStream::connect_timeout(&addr, std::time::Duration::from_secs(15))
                    .map_err(ConnectionError)?;
            socket
                .set_read_timeout(Some(timeout))
                .map_err(ConnectionError)?;
            socket
                .set_write_timeout(Some(timeout))
                .map_err(ConnectionError)?;
            Ok(socket)
        });
        let password = config.password.as_deref().unwrap_or("");
        stream
            .login(config.username.trim(), password)
            .map_err(|e| format!("FTP 登录失败: {e}"))?;
        stream
            .transfer_type(FileType::Binary)
            .map_err(|e| e.to_string())?;

        Ok::<_, String>(stream)
    })
    .await;
    let old = {
        let mut pending = state.pending.lock().map_err(|_| "FTP 状态锁异常")?;
        if pending.get(&tab_id) != Some(&generation) {
            return Err("FTP 连接已取消".into());
        }
        pending.remove(&tab_id);
        let stream = result.map_err(|e| format!("FTP 任务异常: {e}"))??;
        state
            .connections
            .lock()
            .map_err(|_| "FTP 状态锁异常")?
            .insert(tab_id, Arc::new(Mutex::new(stream)))
    };
    if let Some(old) = old {
        close_ftp(old);
    }
    Ok(())
}

#[tauri::command]
pub async fn ftp_disconnect(state: State<'_, FtpState>, tab_id: String) -> Result<(), String> {
    let mut pending = state.pending.lock().map_err(|_| "FTP 状态锁异常")?;
    pending.remove(&tab_id);
    let old = state
        .connections
        .lock()
        .map_err(|_| "FTP 状态锁异常")?
        .remove(&tab_id);
    drop(pending);
    if let Some(old) = old {
        close_ftp(old);
    }
    Ok(())
}

fn close_ftp(conn: Arc<Mutex<FtpStream>>) {
    // QUIT may block on the network. Never hold the map lock while waiting.
    tokio::task::spawn_blocking(move || {
        if let Ok(mut stream) = conn.lock() {
            let _ = stream.quit();
        }
    });
}

#[tauri::command]
pub async fn ftp_list(
    state: State<'_, FtpState>,
    tab_id: String,
    path: String,
    preserve_cwd: Option<bool>,
) -> Result<DirListing, String> {
    let conn = get_ftp(&state, &tab_id)?;
    tokio::task::spawn_blocking(move || {
        let mut stream = conn.lock().map_err(|_| "FTP 连接锁异常".to_string())?;
        let previous = if preserve_cwd.unwrap_or(false) {
            Some(
                stream
                    .pwd()
                    .map_err(|e| format!("读取 FTP 工作目录失败: {e}"))?,
            )
        } else {
            None
        };
        if !path.trim().is_empty() {
            stream
                .cwd(path.trim())
                .map_err(|e| format!("切换 FTP 目录失败 ({}): {e}", path.trim()))?;
        }
        let cwd = stream.pwd().unwrap_or_else(|_| "/".to_string());
        let listing = stream.list(None);
        // A background comparison must restore the session even if LIST failed.
        if let Some(previous) = previous {
            stream
                .cwd(&previous)
                .map_err(|e| format!("恢复 FTP 工作目录失败: {e}"))?;
        }
        let lines = listing.map_err(|e| format!("读取 FTP 目录失败 ({cwd}): {e}"))?;

        let mut entries = Vec::new();
        for line in lines {
            let Ok(file) = FtpFile::try_from(line.as_str()) else {
                continue;
            };
            let name = file.name().to_string();
            if name == "." || name == ".." {
                continue;
            }
            let is_dir = file.is_directory();
            let modified = file
                .modified()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0);
            entries.push(FileEntry {
                path: join_remote(&cwd, &name),
                name,
                is_dir,
                size: file.size() as u64,
                modified,
                permissions: if is_dir { "drwxr-xr-x" } else { "-rw-r--r--" }.to_string(),
            });
        }

        crate::sftp::sort_entries(&mut entries);

        Ok(DirListing { path: cwd, entries })
    })
    .await
    .map_err(|e| format!("FTP 列表任务异常: {e}"))?
}

// Use LIST for both initial and final timestamps. MDTM can have different
// precision and timezone. SIZE distinguishes a file from a directory listing.
fn listed_file(lines: &[String], path: &str, size: usize) -> Option<(u64, u64)> {
    let [line] = lines else {
        return None;
    };
    let file = FtpFile::try_from(line.as_str()).ok()?;
    let name = path.rsplit('/').next()?;
    if !file.is_file() || (file.name() != name && file.name() != path) || file.size() != size {
        return None;
    }
    Some((
        size as u64,
        file.modified().duration_since(UNIX_EPOCH).ok()?.as_secs(),
    ))
}

pub async fn transfer_stat(
    state: State<'_, FtpState>,
    tab_id: String,
    path: String,
) -> Result<(u64, u64), String> {
    if !path.starts_with('/') || path.contains(['\r', '\n', '\0']) {
        return Err("FTP 目标路径无效".into());
    }
    if !path.contains(['*', '?', '[', ']']) {
        let conn = get_ftp(&state, &tab_id)?;
        let target = path.clone();
        let result = tokio::task::spawn_blocking(move || {
            let mut stream = conn.lock().ok()?;
            let size = stream.size(&target).ok()?;
            listed_file(&stream.list(Some(&target)).ok()?, &target, size)
        })
        .await
        .map_err(|e| e.to_string())?;
        if let Some(metadata) = result {
            return Ok(metadata);
        }
    }
    // Some FTP servers only implement LIST for directories.
    let parent = &path[..=path.rfind('/').ok_or("FTP 目标路径无效")?];
    let listing = ftp_list(state, tab_id, parent.into(), Some(true)).await?;
    listing
        .entries
        .into_iter()
        .find(|e| !e.is_dir && e.path == path)
        .map(|e| (e.size, e.modified))
        .ok_or_else(|| "FTP 目标文件已变化".into())
}

#[test]
fn targeted_list_requires_one_matching_regular_file() {
    let line = "-rw-r--r-- 1 user group 1234 Nov 5 2018 example.txt".to_string();
    let lines = std::slice::from_ref(&line);
    assert!(listed_file(lines, "/dir/example.txt", 1234).is_some());
    assert!(listed_file(lines, "/dir/example.txt", 5).is_none());
    assert!(listed_file(lines, "/dir/other.txt", 1234).is_none());
    assert!(listed_file(&[line.clone(), line], "/dir/example.txt", 1234).is_none());
    assert!(listed_file(
        &["drwxr-xr-x 1 user group 1234 Nov 5 2018 example.txt".into()],
        "/dir/example.txt",
        1234
    )
    .is_none());
}

#[tauri::command]
pub async fn ftp_mkdir(
    state: State<'_, FtpState>,
    tab_id: String,
    path: String,
) -> Result<(), String> {
    let conn = get_ftp(&state, &tab_id)?;
    tokio::task::spawn_blocking(move || {
        let mut stream = conn.lock().map_err(|_| "FTP 连接锁异常".to_string())?;
        stream
            .mkdir(path.trim())
            .map_err(|e| format!("创建 FTP 目录失败: {e}"))
    })
    .await
    .map_err(|e| format!("FTP 任务异常: {e}"))?
}

#[tauri::command]
pub async fn ftp_rename(
    state: State<'_, FtpState>,
    tab_id: String,
    old_path: String,
    new_path: String,
) -> Result<(), String> {
    let conn = get_ftp(&state, &tab_id)?;
    tokio::task::spawn_blocking(move || {
        let mut stream = conn.lock().map_err(|_| "FTP 连接锁异常".to_string())?;
        stream
            .rename(old_path.trim(), new_path.trim())
            .map_err(|e| format!("FTP 重命名失败: {e}"))
    })
    .await
    .map_err(|e| format!("FTP 任务异常: {e}"))?
}

#[tauri::command]
pub async fn ftp_delete(
    state: State<'_, FtpState>,
    tab_id: String,
    path: String,
    is_dir: bool,
) -> Result<(), String> {
    let conn = get_ftp(&state, &tab_id)?;
    tokio::task::spawn_blocking(move || {
        let mut stream = conn.lock().map_err(|_| "FTP 连接锁异常".to_string())?;
        if is_dir {
            stream
                .rmdir(path.trim())
                .map_err(|e| format!("删除 FTP 目录失败（目录需为空）: {e}"))
        } else {
            stream
                .rm(path.trim())
                .map_err(|e| format!("删除 FTP 文件失败: {e}"))
        }
    })
    .await
    .map_err(|e| format!("FTP 任务异常: {e}"))?
}

fn check_prefix(
    tab: &Transfer,
    local: &mut impl Read,
    remote: &mut impl Read,
    mut remaining: u64,
) -> Result<(), String> {
    let mut a = vec![0; 65536];
    let mut b = vec![0; 65536];
    while remaining > 0 {
        checkpoint(tab)?;
        let n = remaining.min(a.len() as u64) as usize;
        local.read_exact(&mut a[..n]).map_err(|e| e.to_string())?;
        remote.read_exact(&mut b[..n]).map_err(|e| e.to_string())?;
        if a[..n] != b[..n] {
            return Err(PREFIX_ERROR.into());
        }
        remaining -= n as u64;
    }
    Ok(())
}

fn pump(
    tab: &Transfer,
    src: &mut impl Read,
    dst: &mut impl Write,
    mut count: u64,
    total: Option<u64>,
    progress: &mut Progress,
) -> Result<(), String> {
    let mut buf = vec![0; 65536];
    loop {
        checkpoint(tab)?;
        let n = src.read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        dst.write_all(&buf[..n]).map_err(|e| e.to_string())?;
        count += n as u64;
        progress.update(count);
    }
    if total.is_some_and(|n| n != count) {
        return Err("传输长度与源文件不一致".into());
    }
    Ok(())
}

fn upload_single_ftp(
    app: &AppHandle,
    stream: &mut FtpStream,
    tab: &Transfer,
    path: &Path,
    remote: &str,
    overwrite: bool,
) -> Result<(), String> {
    checkpoint(tab)?;
    let mut file = std::fs::File::open(path).map_err(|e| e.to_string())?;
    let meta = file.metadata().map_err(|e| e.to_string())?;
    let total = meta.len();
    let existing = stream.size(remote).ok();
    if overwrite && existing.is_some() {
        return Err("FTP 目标已存在，请重新检查冲突".into());
    }
    let offset = resume_offset(existing.unwrap_or(0) as u64, total, overwrite)?;
    let mut progress = Progress::new(app, tab, "upload", &path.to_string_lossy(), total);
    let result = (|| {
        if offset > 0 {
            let mut previous = stream.retr_as_stream(remote).map_err(|e| e.to_string())?;
            if let Err(e) = check_prefix(tab, &mut file, &mut previous, offset) {
                let _ = stream.abort(previous);
                return Err(e);
            }
            previous.finish().map_err(|e| e.to_string())?;
        }
        let mut writer = if offset > 0 {
            stream.append_with_stream(remote)
        } else {
            stream.put_with_stream(remote)
        }
        .map_err(|e| e.to_string())?;
        if let Err(e) = pump(
            tab,
            &mut file,
            &mut writer,
            offset,
            Some(total),
            &mut progress,
        ) {
            let _ = stream.abort(writer);
            return Err(e);
        }
        writer.finish().map_err(|e| e.to_string())?;
        mtime::set_ftp(stream, remote, meta.modified().ok());
        Ok(())
    })();
    progress.finish(result)
}

fn download_single_ftp(
    app: &AppHandle,
    stream: &mut FtpStream,
    tab: &Transfer,
    remote: &str,
    path: &Path,
    overwrite: bool,
) -> Result<(), String> {
    checkpoint(tab)?;
    let path = path.with_file_name(sanitize_windows_filename(
        path.file_name()
            .and_then(|v| v.to_str())
            .ok_or("目标文件名无效")?,
    ));
    let modified = mtime::read_ftp(stream, remote);
    let total = stream.size(remote).ok().map(|n| n as u64);
    let existing = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
    let offset = resume_offset(existing, total.unwrap_or_default(), overwrite)?;
    let mut progress = Progress::new(app, tab, "download", remote, total.unwrap_or_default());
    let result = (|| {
        let mut reader = stream.retr_as_stream(remote).map_err(|e| e.to_string())?;
        let mut file = std::fs::OpenOptions::new()
            .read(offset > 0)
            .write(true)
            .create_new(offset == 0)
            .open(&path)
            .map_err(|e| e.to_string())?;
        // Verify the existing prefix on this same stream. Never assume REST was honored.
        let copied = check_prefix(tab, &mut file, &mut reader, offset)
            .and_then(|_| pump(tab, &mut reader, &mut file, offset, total, &mut progress));
        if let Err(e) = copied {
            let _ = stream.abort(reader);
            return Err(e);
        }
        reader.finish().map_err(|e| e.to_string())?;
        mtime::set_local(&file, modified);
        Ok(())
    })();
    progress.finish(result)
}

#[test]
fn reject_wrong_ftp_prefix() {
    assert!(check_prefix(
        &Transfer::new("test".into(), None),
        &mut &b"abc"[..],
        &mut &b"abx"[..],
        3
    )
    .is_err());
}

#[tauri::command]
pub async fn ftp_upload(
    app: AppHandle,
    state: State<'_, FtpState>,
    tab_id: String,
    transfer_id: Option<String>,
    local_path: String,
    remote_path: String,
    overwrite: Option<bool>,
) -> Result<(), String> {
    let conn = get_ftp(&state, &tab_id)?;
    let transfer = Transfer::new(tab_id, transfer_id);
    tokio::task::spawn_blocking(move || {
        let mut stream = conn.lock().map_err(|_| "FTP 连接锁异常".to_string())?;
        upload_single_ftp(
            &app,
            &mut stream,
            &transfer,
            Path::new(&local_path),
            &remote_path,
            overwrite.unwrap_or(false),
        )
    })
    .await
    .map_err(|e| format!("FTP 上传任务异常: {e}"))?
}

#[tauri::command]
pub async fn ftp_download(
    app: AppHandle,
    state: State<'_, FtpState>,
    tab_id: String,
    transfer_id: Option<String>,
    remote_path: String,
    local_path: String,
    overwrite: Option<bool>,
) -> Result<(), String> {
    let conn = get_ftp(&state, &tab_id)?;
    let transfer = Transfer::new(tab_id, transfer_id);
    tokio::task::spawn_blocking(move || {
        let mut stream = conn.lock().map_err(|_| "FTP 连接锁异常".to_string())?;
        download_single_ftp(
            &app,
            &mut stream,
            &transfer,
            &remote_path,
            Path::new(&local_path),
            overwrite.unwrap_or(false),
        )
    })
    .await
    .map_err(|e| format!("FTP 下载任务异常: {e}"))?
}
