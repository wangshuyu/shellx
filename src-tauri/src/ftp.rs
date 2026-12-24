use crate::mtime;
use crate::sftp::{resume_offset, sanitize_windows_filename, DirListing, FileEntry};
use crate::store::SessionConfig;
use crate::transfer::{paused, Progress, Transfer, PREFIX_ERROR};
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
    let connections = state.connections.clone();
    tokio::task::spawn_blocking(move || {
        let addr = format!("{}:{}", config.host.trim(), config.port);
        let mut stream =
            FtpStream::connect(&addr).map_err(|e| format!("FTP 连接失败 ({addr}): {e}"))?;
        let password = config.password.as_deref().unwrap_or("");
        stream
            .login(config.username.trim(), password)
            .map_err(|e| format!("FTP 登录失败: {e}"))?;
        stream
            .transfer_type(FileType::Binary)
            .map_err(|e| e.to_string())?;

        let mut map = connections
            .lock()
            .map_err(|_| "FTP 状态锁异常".to_string())?;
        if let Some(old) = map.insert(tab_id, Arc::new(Mutex::new(stream))) {
            if let Ok(mut s) = old.lock() {
                let _ = s.quit();
            }
        }
        Ok(())
    })
    .await
    .map_err(|e| format!("FTP 任务异常: {e}"))?
}

#[tauri::command]
pub async fn ftp_disconnect(state: State<'_, FtpState>, tab_id: String) -> Result<(), String> {
    let connections = state.connections.clone();
    tokio::task::spawn_blocking(move || {
        if let Ok(mut map) = connections.lock() {
            if let Some(conn) = map.remove(&tab_id) {
                if let Ok(mut s) = conn.lock() {
                    let _ = s.quit();
                }
            }
        }
    })
    .await
    .map_err(|e| format!("FTP 断开异常: {e}"))?;
    Ok(())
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

        entries.sort_by(|a, b| {
            b.is_dir
                .cmp(&a.is_dir)
                .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
        });

        Ok(DirListing { path: cwd, entries })
    })
    .await
    .map_err(|e| format!("FTP 列表任务异常: {e}"))?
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

fn checkpoint(tab: &Transfer) -> Result<(), String> {
    while paused(tab)? {
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    Ok(())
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
