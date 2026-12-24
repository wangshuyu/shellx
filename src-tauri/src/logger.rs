use crate::settings::{app_config_dir, load_settings};
use chrono::Local;
use serde::Serialize;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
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

fn append_log(level: &str, scope: &str, message: &str) {
    let settings = load_settings();
    if !settings.log_enabled {
        return;
    }
    let Ok(dir) = log_dir_path() else {
        return;
    };
    let now = Local::now();
    let file_path = dir.join(format!("shellx-{}.log", now.format("%Y-%m-%d")));
    let Ok(mut file) = OpenOptions::new().create(true).append(true).open(file_path) else {
        return;
    };
    let line = format!(
        "[{}] [{}] [{}] {}\n",
        now.format("%Y-%m-%d %H:%M:%S"),
        level,
        scope,
        message
    );
    let _ = file.write_all(line.as_bytes());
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
    if let Some((_, latest_path, _)) = files.last() {
        if let Ok(text) = fs::read_to_string(latest_path) {
            let lines: Vec<&str> = text.lines().collect();
            let start = lines.len().saturating_sub(limit);
            recent = lines[start..].join("\n");
        }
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
