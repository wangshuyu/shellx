use crate::mtime;
use crate::sftp::{
    matches_exclude_pattern, resume_offset, sanitize_windows_filename, DirListing, FileEntry, TransferProgress,
};
use crate::store::SessionConfig;
use std::collections::HashMap;
use std::io::{Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::UNIX_EPOCH;
use suppaftp::list::File as FtpFile;
use suppaftp::types::FileType;
use suppaftp::FtpStream;
use tauri::{AppHandle, Emitter, State};
use uuid::Uuid;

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
        let _ = stream.transfer_type(FileType::Binary);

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
            Some(stream.pwd().map_err(|e| format!("读取 FTP 工作目录失败: {e}"))?)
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
            stream.cwd(&previous).map_err(|e| format!("恢复 FTP 工作目录失败: {e}"))?;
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

fn upload_single_ftp(
    app: &AppHandle,
    stream: &mut FtpStream,
    tab_id: &str,
    local_path: &Path,
    remote_path: &str,
    overwrite: bool,
) -> Result<(), String> {
    let mut file =
        std::fs::File::open(local_path).map_err(|e| format!("打开本地文件失败: {e}"))?;
    let source = file.metadata().ok();
    let total = source.as_ref().map(|m| m.len()).unwrap_or(0);
    let modified = source.and_then(|m| m.modified().ok());

    let remote_size = stream.size(remote_path).unwrap_or(0) as u64;
    let resume_offset = resume_offset(remote_size, total, overwrite);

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

    let _ = app.emit(
        "sftp:progress",
        TransferProgress {
            transfer_id: transfer_id.clone(),
            tab_id: tab_id.to_string(),
            direction: "upload".to_string(),
            file_name: file_name.clone(),
            transferred: resume_offset,
            total,
            done: false,
            error: None,
        },
    );

    if resume_offset > 0 {
        file.seek(SeekFrom::Start(resume_offset))
            .map_err(|e| format!("定位本地文件断点失败: {e}"))?;
        stream
            .append_file(remote_path, &mut file)
            .map_err(|e| format!("FTP 断点续传上传失败: {e}"))?;
    } else {
        stream
            .put_file(remote_path, &mut file)
            .map_err(|e| format!("FTP 上传失败: {e}"))?;
    }
    mtime::set_ftp(stream, remote_path, modified);

    let _ = app.emit(
        "sftp:progress",
        TransferProgress {
            transfer_id,
            tab_id: tab_id.to_string(),
            direction: "upload".to_string(),
            file_name,
            transferred: total,
            total,
            done: true,
            error: None,
        },
    );
    Ok(())
}

fn download_single_ftp(
    app: &AppHandle,
    stream: &mut FtpStream,
    tab_id: &str,
    remote_path: &str,
    local_path: &Path,
    overwrite: bool,
) -> Result<(), String> {
    let transfer_id = Uuid::new_v4().to_string();
    let base_name = remote_path.rsplit('/').next().unwrap_or(remote_path);

    let sanitized_local = match (
        local_path.parent(),
        local_path.file_name().and_then(|n| n.to_str()),
    ) {
        (Some(parent), Some(name)) => parent.join(sanitize_windows_filename(name)),
        _ => local_path.to_path_buf(),
    };
    let local_path = sanitized_local.as_path();
    let modified = mtime::read_ftp(stream, remote_path);
    let total = stream.size(remote_path).unwrap_or(0) as u64;
    let local_size = std::fs::metadata(local_path).ok().map(|m| m.len()).unwrap_or(0);
    let resume_offset = resume_offset(local_size, total, overwrite);

    let file_name = if resume_offset > 0 {
        format!("{base_name} (续传)")
    } else {
        base_name.to_string()
    };

    let _ = app.emit(
        "sftp:progress",
        TransferProgress {
            transfer_id: transfer_id.clone(),
            tab_id: tab_id.to_string(),
            direction: "download".to_string(),
            file_name: file_name.clone(),
            transferred: resume_offset,
            total,
            done: false,
            error: None,
        },
    );

    if resume_offset > 0 {
        let _ = stream.resume_transfer(resume_offset as usize);
    }

    let mut data = Vec::new();
    stream
        .retr(remote_path, |reader| {
            reader
                .read_to_end(&mut data)
                .map_err(suppaftp::FtpError::ConnectionError)?;
            Ok(())
        })
        .map_err(|e| format!("FTP 下载失败: {e}"))?;

    let mut lf = std::fs::OpenOptions::new()
        .write(true)
        .create(resume_offset == 0)
        .truncate(resume_offset == 0)
        .open(local_path)
        .map_err(|e| format!("打开本地文件失败: {e}"))?;
    if resume_offset > 0 {
        lf.seek(SeekFrom::Start(resume_offset))
            .map_err(|e| format!("定位本地文件断点失败: {e}"))?;
    }
    lf.write_all(&data).map_err(|e| format!("写入本地文件失败: {e}"))?;
    mtime::set_local(&lf, modified);
    drop(lf);

    let final_len = resume_offset + data.len() as u64;
    let _ = app.emit(
        "sftp:progress",
        TransferProgress {
            transfer_id,
            tab_id: tab_id.to_string(),
            direction: "download".to_string(),
            file_name,
            transferred: final_len,
            total: total.max(final_len),
            done: true,
            error: None,
        },
    );
    Ok(())
}

#[tauri::command]
pub async fn ftp_upload(
    app: AppHandle,
    state: State<'_, FtpState>,
    tab_id: String,
    local_path: String,
    remote_path: String,
    overwrite: Option<bool>,
) -> Result<(), String> {
    let conn = get_ftp(&state, &tab_id)?;
    tokio::task::spawn_blocking(move || {
        let mut stream = conn.lock().map_err(|_| "FTP 连接锁异常".to_string())?;
        upload_single_ftp(&app, &mut stream, &tab_id, Path::new(&local_path), &remote_path, overwrite.unwrap_or(false))
    })
    .await
    .map_err(|e| format!("FTP 上传任务异常: {e}"))?
}

#[tauri::command]
pub async fn ftp_download(
    app: AppHandle,
    state: State<'_, FtpState>,
    tab_id: String,
    remote_path: String,
    local_path: String,
    overwrite: Option<bool>,
) -> Result<(), String> {
    let conn = get_ftp(&state, &tab_id)?;
    tokio::task::spawn_blocking(move || {
        let mut stream = conn.lock().map_err(|_| "FTP 连接锁异常".to_string())?;
        download_single_ftp(&app, &mut stream, &tab_id, &remote_path, Path::new(&local_path), overwrite.unwrap_or(false))
    })
    .await
    .map_err(|e| format!("FTP 下载任务异常: {e}"))?
}

#[tauri::command]
pub async fn ftp_upload_dir(
    app: AppHandle,
    state: State<'_, FtpState>,
    tab_id: String,
    local_dir: String,
    remote_dir: String,
    exclude_patterns: Option<Vec<String>>,
) -> Result<(), String> {
    let conn = get_ftp(&state, &tab_id)?;
    let patterns = exclude_patterns.unwrap_or_default();
    tokio::task::spawn_blocking(move || {
        let mut stream = conn.lock().map_err(|_| "FTP 连接锁异常".to_string())?;
        let mut stack = vec![(PathBuf::from(&local_dir), remote_dir)];
        while let Some((cur_local, cur_remote)) = stack.pop() {
            let _ = stream.mkdir(&cur_remote);
            let read_dir = std::fs::read_dir(&cur_local)
                .map_err(|e| format!("读取本地目录失败 ({}): {e}", cur_local.display()))?;
            for item in read_dir.flatten() {
                let name = item.file_name().to_string_lossy().to_string();
                if matches_exclude_pattern(&name, &patterns) {
                    continue;
                }
                let child_local = item.path();
                let child_remote = join_remote(&cur_remote, &name);
                let Ok(meta) = item.metadata() else {
                    continue;
                };
                if meta.is_dir() {
                    stack.push((child_local, child_remote));
                } else {
                    upload_single_ftp(&app, &mut stream, &tab_id, &child_local, &child_remote, false)?;
                }
            }
        }
        Ok(())
    })
    .await
    .map_err(|e| format!("FTP 文件夹上传异常: {e}"))?
}

#[tauri::command]
pub async fn ftp_download_dir(
    app: AppHandle,
    state: State<'_, FtpState>,
    tab_id: String,
    remote_dir: String,
    local_dir: String,
    exclude_patterns: Option<Vec<String>>,
) -> Result<(), String> {
    let conn = get_ftp(&state, &tab_id)?;
    let patterns = exclude_patterns.unwrap_or_default();
    tokio::task::spawn_blocking(move || {
        let mut stream = conn.lock().map_err(|_| "FTP 连接锁异常".to_string())?;
        let orig_cwd = stream.pwd().unwrap_or_else(|_| "/".to_string());
        let mut stack = vec![(remote_dir, PathBuf::from(&local_dir))];
        while let Some((cur_remote, cur_local)) = stack.pop() {
            std::fs::create_dir_all(&cur_local)
                .map_err(|e| format!("创建本地目录失败 ({}): {e}", cur_local.display()))?;
            stream
                .cwd(&cur_remote)
                .map_err(|e| format!("切换 FTP 目录失败 ({cur_remote}): {e}"))?;
            let lines = stream
                .list(None)
                .map_err(|e| format!("读取 FTP 目录失败 ({cur_remote}): {e}"))?;
            for line in lines {
                let Ok(file) = FtpFile::try_from(line.as_str()) else {
                    continue;
                };
                let name = file.name().to_string();
                if name == "." || name == ".." || matches_exclude_pattern(&name, &patterns) {
                    continue;
                }
                let child_remote = join_remote(&cur_remote, &name);
                let child_local = cur_local.join(sanitize_windows_filename(&name));
                if file.is_directory() {
                    stack.push((child_remote, child_local));
                } else {
                    download_single_ftp(&app, &mut stream, &tab_id, &child_remote, &child_local, false)?;
                }
            }
        }
        let _ = stream.cwd(&orig_cwd);
        Ok(())
    })
    .await
    .map_err(|e| format!("FTP 文件夹下载异常: {e}"))?
}
