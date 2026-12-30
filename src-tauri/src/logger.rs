use crate::settings::app_config_dir;
use chrono::Local;
use serde::Serialize;
use std::fs::{self, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::{Duration, SystemTime};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogInfo {
    pub log_dir: String,
    pub file_count: usize,
    pub total_bytes: u64,
    pub recent_lines: String,
}

pub fn log_dir_path() -> Result<PathBuf, String> {
    let dir = app_config_dir()?.join("logs");
    fs::create_dir_all(&dir).map_err(|e| format!("创建日志目录失败: {e}"))?;
    Ok(dir)
}

static OUTPUT: std::sync::Mutex<Option<(chrono::NaiveDate, fs::File)>> =
    std::sync::Mutex::new(None);
static ENABLED: AtomicBool = AtomicBool::new(false);
static WRITE_FAILURES: AtomicUsize = AtomicUsize::new(0);

pub fn set_enabled(enabled: bool) {
    if ENABLED.swap(enabled, Ordering::Relaxed) && !enabled {
        if let Ok(mut handle) = OUTPUT.lock() {
            *handle = None;
        }
    }
}

pub fn install_panic_hook() {
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        // Never persist panic payloads: they may include the input being parsed.
        if let Some(loc) = info.location() {
            let file = loc.file().rsplit(['/', '\\']).next().unwrap_or("unknown");
            log_error("PANIC", &format!("{file}:{}:{}", loc.line(), loc.column()));
        } else {
            log_error("PANIC", "unknown location");
        }
        previous(info);
    }));
}

#[tauri::command]
pub async fn diagnostic_event(scope: String, message: String, failed: bool) {
    if matches!(scope.as_str(), "IPC" | "UI" | "TRANSFER" | "COMPARE") {
        append_log(if failed { "ERROR" } else { "INFO" }, &scope, &message);
    }
}

fn append_log(level: &str, scope: &str, message: &str) {
    if !ENABLED.load(Ordering::Relaxed) {
        return;
    }
    if write_log(level, scope, message).is_err() {
        WRITE_FAILURES.fetch_add(1, Ordering::Relaxed);
    }
}

fn write_log(level: &str, scope: &str, message: &str) -> Result<(), String> {
    let now = Local::now();
    let line = format!(
        "[{}] [{}] [{}] pid={} {}\n",
        now.format("%Y-%m-%d %H:%M:%S%.3f"),
        level,
        scope,
        std::process::id(),
        message
            .chars()
            .take(1024)
            .map(|c| if c.is_control() { ' ' } else { c })
            .collect::<String>()
    );
    // The panic hook can run on a thread already writing a log line.
    let mut handle = if std::thread::panicking() {
        OUTPUT.try_lock().map_err(|_| "日志忙")?
    } else {
        OUTPUT.lock().map_err(|_| "日志锁异常")?
    };
    if !ENABLED.load(Ordering::Relaxed) {
        return Ok(());
    }
    let day = now.date_naive();
    if handle.as_ref().is_none_or(|(date, _)| *date != day) {
        let path = log_dir_path()?.join(format!("shellx-{day}.log"));
        let file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
            .map_err(|e| e.to_string())?;
        *handle = Some((day, file));
    }
    if let Some((_, file)) = handle.as_mut() {
        if let Err(e) = file.write_all(line.as_bytes()) {
            *handle = None;
            return Err(e.to_string());
        }
    }
    Ok(())
}

pub fn log_info(scope: &str, message: &str) {
    append_log("INFO", scope, message);
}

pub fn log_error(scope: &str, message: &str) {
    append_log("ERROR", scope, message);
}

pub fn cleanup_old_logs(retention_days: u32) {
    let Ok(dir) = log_dir_path() else {
        return;
    };
    let max_age = Duration::from_secs(u64::from(retention_days.max(1)) * 86_400);
    let now = SystemTime::now();
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("log") {
            continue;
        }
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if let Ok(modified) = meta.modified() {
            if let Ok(age) = now.duration_since(modified) {
                if age > max_age {
                    let _ = fs::remove_file(path);
                }
            }
        }
    }
}

#[tauri::command]
pub fn get_log_info(max_lines: Option<usize>) -> Result<LogInfo, String> {
    let dir = log_dir_path()?;
    let limit = max_lines.unwrap_or(200).clamp(20, 2000);
    let mut files: Vec<(String, PathBuf, u64)> = Vec::new();
    let mut total_bytes = 0u64;

    if let Ok(entries) = fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("log") {
                continue;
            }
            let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
            total_bytes += size;
            let name = entry.file_name().to_string_lossy().to_string();
            files.push((name, path, size));
        }
    }
    files.sort_by(|a, b| a.0.cmp(&b.0));

    let mut recent = String::new();
    if let Some((_, latest_path, size)) = files.last() {
        let mut file = fs::File::open(latest_path).map_err(|e| e.to_string())?;
        let mut buf = Vec::new();
        let start = size.saturating_sub(1024 * 1024);
        file.seek(SeekFrom::Start(start))
            .map_err(|e| e.to_string())?;
        file.take(size - start)
            .read_to_end(&mut buf)
            .map_err(|e| e.to_string())?;
        let text = String::from_utf8_lossy(&buf);
        let lines: Vec<_> = text.lines().skip(usize::from(start > 0)).collect();
        recent = lines[lines.len().saturating_sub(limit)..].join("\n");
    }

    let failures = WRITE_FAILURES.load(Ordering::Relaxed);
    if failures > 0 {
        recent.push_str(&format!(
            "\n[WARN] 本次运行有 {failures} 条日志写入失败，请检查磁盘空间和目录权限。"
        ));
    }
    Ok(LogInfo {
        log_dir: dir.to_string_lossy().to_string(),
        file_count: files.len(),
        total_bytes,
        recent_lines: recent,
    })
}

#[tauri::command]
pub fn clear_logs() -> Result<(), String> {
    let mut handle = OUTPUT.lock().map_err(|_| "日志锁异常")?;
    *handle = None;
    let dir = log_dir_path()?;
    if let Ok(entries) = fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) == Some("log") {
                let _ = fs::remove_file(path);
            }
        }
    }
    Ok(())
}

#[tauri::command]
pub fn open_log_dir() -> Result<(), String> {
    let dir = log_dir_path()?;
    std::process::Command::new("explorer.exe")
        .arg(dir)
        .spawn()
        .map_err(|e| format!("打开日志目录失败: {e}"))?;
    Ok(())
}
