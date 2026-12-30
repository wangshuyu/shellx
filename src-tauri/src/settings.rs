use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

fn default_true() -> bool {
    true
}

fn default_retention_days() -> u32 {
    20
}

fn default_update_interval_days() -> u32 {
    7
}

fn default_transfer_concurrency() -> u32 {
    3
}

fn default_sftp_split_ratio() -> f64 {
    50.0
}

fn default_transfer_panel_height() -> u32 {
    190
}

fn default_sidebar_width() -> u32 {
    256
}

fn default_terminal_theme() -> String {
    "xshell-dark".to_string()
}

fn default_scrollback() -> u32 {
    10000
}

fn default_terminal_font_size() -> u32 {
    14
}

fn default_terminal_line_height() -> f64 {
    1.12
}

fn default_terminal_cursor_style() -> String {
    "block".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
    #[serde(default = "default_true")]
    pub log_enabled: bool,
    #[serde(default = "default_retention_days")]
    pub log_retention_days: u32,
    #[serde(default = "default_true")]
    pub auto_check_update: bool,
    #[serde(default = "default_update_interval_days")]
    pub update_check_interval_days: u32,
    #[serde(default)]
    pub update_url: String,
    #[serde(default)]
    pub last_update_check: u64,
    #[serde(default = "default_transfer_concurrency")]
    pub transfer_concurrency: u32,
    #[serde(default)]
    pub transfer_exclude_rules: String,
    #[serde(default)]
    pub global_exclude_rules: String,
    #[serde(default)]
    pub local_hidden_paths: BTreeMap<String, String>,
    #[serde(default)]
    pub remote_hidden_paths: BTreeMap<String, Vec<String>>,
    #[serde(default = "default_true")]
    pub show_hidden: bool,
    #[serde(default = "default_sftp_split_ratio")]
    pub sftp_split_ratio: f64,
    #[serde(default = "default_transfer_panel_height")]
    pub transfer_panel_height: u32,
    #[serde(default = "default_sidebar_width")]
    pub sidebar_width: u32,
    #[serde(default)]
    pub collapsed_groups: Vec<String>,
    #[serde(default)]
    pub favorites: Vec<String>,
    #[serde(default)]
    pub favorite_asset_names: BTreeMap<String, String>,
    #[serde(default)]
    pub show_manager_on_startup: bool,
    #[serde(default)]
    pub custom_groups: Vec<String>,
    #[serde(default)]
    pub backup_dirty: bool,
    #[serde(default)]
    pub groups_updated_at: u64,
    #[serde(default = "default_terminal_theme")]
    pub terminal_theme: String,
    #[serde(default = "default_terminal_font_size")]
    pub terminal_font_size: u32,
    #[serde(default = "default_scrollback")]
    pub terminal_scrollback: u32,
    #[serde(default = "default_terminal_line_height")]
    pub terminal_line_height: f64,
    #[serde(default = "default_terminal_cursor_style")]
    pub terminal_cursor_style: String,
    #[serde(default = "default_true")]
    pub terminal_copy_on_select: bool,
    #[serde(default)]
    pub terminal_right_click_paste: bool,
    #[serde(default)]
    pub lock_on_windows: bool,
    #[serde(default)]
    pub lock_on_hide: bool,
    #[serde(default)]
    pub idle_lock_minutes: u32,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            log_enabled: true,
            log_retention_days: 20,
            auto_check_update: true,
            update_check_interval_days: 7,
            update_url: String::new(),
            last_update_check: 0,
            transfer_concurrency: 3,
            transfer_exclude_rules: String::new(),
            global_exclude_rules: String::new(),
            local_hidden_paths: BTreeMap::new(),
            remote_hidden_paths: BTreeMap::new(),
            show_hidden: true,
            sftp_split_ratio: 50.0,
            transfer_panel_height: 190,
            sidebar_width: 256,
            collapsed_groups: Vec::new(),
            favorites: Vec::new(),
            favorite_asset_names: BTreeMap::new(),
            show_manager_on_startup: false,
            custom_groups: Vec::new(),
            backup_dirty: false,
            groups_updated_at: 0,
            terminal_theme: default_terminal_theme(),
            terminal_font_size: default_terminal_font_size(),
            terminal_scrollback: default_scrollback(),
            terminal_line_height: default_terminal_line_height(),
            terminal_cursor_style: default_terminal_cursor_style(),
            terminal_copy_on_select: true,
            terminal_right_click_paste: false,
            lock_on_windows: false,
            lock_on_hide: false,
            idle_lock_minutes: 0,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckResult {
    pub current_version: String,
    pub latest_version: String,
    pub has_update: bool,
    pub can_install: bool,
    pub download_url: Option<String>,
    pub release_notes: Option<String>,
    pub checked_at: u64,
}

#[cfg(test)]
tokio::task_local! {
    pub(crate) static TEST_CONFIG: PathBuf;
}

pub fn app_config_dir() -> Result<PathBuf, String> {
    #[cfg(test)]
    if let Ok(dir) = TEST_CONFIG.try_with(Clone::clone) {
        return Ok(dir);
    }
    let base = dirs::config_dir()
        .or_else(dirs::home_dir)
        .ok_or_else(|| "无法定位用户配置目录".to_string())?;
    let dir = base.join("shellx");
    if !dir.exists() {
        let legacy_dir = base.join("xdeck");
        if legacy_dir.exists() {
            let _ = fs::rename(&legacy_dir, &dir);
        }
    }
    fs::create_dir_all(&dir).map_err(|e| format!("创建配置目录失败: {e}"))?;
    Ok(dir)
}

fn settings_file_path() -> Result<PathBuf, String> {
    Ok(app_config_dir()?.join("settings.json"))
}

pub fn load_settings() -> AppSettings {
    let Ok(path) = settings_file_path() else {
        return AppSettings::default();
    };
    let Ok(text) = fs::read_to_string(path) else {
        return AppSettings::default();
    };
    serde_json::from_str(&text).unwrap_or_default()
}

pub fn save_settings_to_disk(settings: &AppSettings) -> Result<(), String> {
    let path = settings_file_path()?;
    let text =
        serde_json::to_string_pretty(settings).map_err(|e| format!("序列化设置失败: {e}"))?;
    crate::restore::write_json::<AppSettings>(&path, text.as_bytes())?;
    crate::logger::set_enabled(settings.log_enabled);
    Ok(())
}

fn normalize_settings(settings: &mut AppSettings) {
    settings.log_retention_days = settings.log_retention_days.clamp(1, 365);
    settings.update_check_interval_days = settings.update_check_interval_days.clamp(1, 90);
    settings.transfer_concurrency = settings.transfer_concurrency.clamp(1, 6);
    settings.sftp_split_ratio = if settings.sftp_split_ratio.is_finite() {
        settings.sftp_split_ratio.clamp(20.0, 80.0)
    } else {
        50.0
    };
    settings.transfer_panel_height = settings.transfer_panel_height.clamp(80, 480);
    settings.sidebar_width = settings.sidebar_width.clamp(180, 520);
    settings.terminal_scrollback = settings.terminal_scrollback.clamp(1000, 50000);
    settings.terminal_font_size = settings.terminal_font_size.clamp(10, 28);
    settings.terminal_line_height = if settings.terminal_line_height.is_finite() {
        (settings.terminal_line_height.clamp(1.0, 1.6) * 100.0).round() / 100.0
    } else {
        default_terminal_line_height()
    };
    if !matches!(
        settings.terminal_cursor_style.as_str(),
        "block" | "underline" | "bar"
    ) {
        settings.terminal_cursor_style = default_terminal_cursor_style();
    }
}

#[tauri::command]
pub fn get_app_settings() -> AppSettings {
    load_settings()
}

#[tauri::command]
pub fn save_app_settings(mut settings: AppSettings) -> Result<AppSettings, String> {
    let _guard = crate::restore::lock()?;
    normalize_settings(&mut settings);
    save_settings_to_disk(&settings)?;
    crate::logger::cleanup_old_logs(settings.log_retention_days);
    Ok(settings)
}

#[tauri::command]
pub fn patch_app_settings(patch: serde_json::Value) -> Result<AppSettings, String> {
    let _guard = crate::restore::lock()?;
    let prior = load_settings();
    let retention = prior.log_retention_days;
    let mut base = serde_json::to_value(prior).map_err(|e| format!("序列化当前设置失败: {e}"))?;
    if let (Some(base_obj), Some(patch_obj)) = (base.as_object_mut(), patch.as_object()) {
        for (k, v) in patch_obj {
            base_obj.insert(k.clone(), v.clone());
        }
    }
    let mut merged: AppSettings =
        serde_json::from_value(base).map_err(|e| format!("合并设置失败: {e}"))?;
    normalize_settings(&mut merged);
    save_settings_to_disk(&merged)?;
    if merged.log_retention_days != retention {
        crate::logger::cleanup_old_logs(merged.log_retention_days);
    }
    Ok(merged)
}

const RELEASE_API: &str = "https://api.github.com/repos/wangshuyu/shellx/releases/latest";
const RELEASES: &str = "https://github.com/wangshuyu/shellx/releases";

async fn fetch_update(url: &str, redirect_only: bool) -> Result<Vec<u8>, String> {
    let mut cmd = tokio::process::Command::new("curl.exe");
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    cmd.args([
        "-q",
        "-fsS",
        "--max-time",
        "10",
        "--user-agent",
        "ShellX-Updater",
        "--globoff",
    ]);
    if redirect_only {
        cmd.args(["-o", "NUL", "-w", "%{redirect_url}"]);
    } else {
        cmd.args([
            "-L",
            "--proto",
            "=http,https",
            "-H",
            "Accept: application/json",
        ]);
    }
    let output = cmd
        .arg(url)
        .output()
        .await
        .map_err(|e| format!("发起更新请求失败: {e}"))?;
    if !output.status.success() {
        return Err(format!(
            "获取更新信息失败: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    Ok(output.stdout)
}

fn release_redirect(location: &str) -> Result<serde_json::Value, String> {
    let tag = location
        .strip_prefix(&format!("{RELEASES}/tag/"))
        .ok_or("无法定位 ShellX 最新正式版，请稍后重试")?;
    Ok(serde_json::json!({"tag_name": tag, "html_url": location}))
}

async fn latest_release(url: &str) -> Result<serde_json::Value, String> {
    let url = if url.is_empty() { RELEASE_API } else { url };
    if !url.starts_with("http://") && !url.starts_with("https://") {
        return Err("更新地址必须以 http:// 或 https:// 开头".to_string());
    }
    match fetch_update(url, false).await {
        Ok(bytes) => {
            serde_json::from_slice(&bytes).map_err(|e| format!("解析更新响应 JSON 失败: {e}"))
        }
        // GitHub's public API can be rate limited even when the release page is available.
        Err(_) if url == RELEASE_API => {
            let location = fetch_update(&format!("{RELEASES}/latest"), true).await?;
            release_redirect(String::from_utf8_lossy(&location).trim())
        }
        Err(err) => Err(err),
    }
}

fn parse_release(
    json: &serde_json::Value,
    current: &semver::Version,
) -> Result<UpdateCheckResult, String> {
    let raw = json
        .get("version")
        .or_else(|| json.get("tag_name"))
        .and_then(|v| v.as_str())
        .ok_or("更新响应中缺少版本号")?
        .trim();
    let latest = semver::Version::parse(raw.strip_prefix(['v', 'V']).unwrap_or(raw))
        .map_err(|_| "更新响应中的版本号无效")?;
    if !latest.pre.is_empty() || json["prerelease"] == true || json["draft"] == true {
        return Err("更新源未返回正式版".into());
    }
    let latest_version = latest.to_string();
    let current_version = current.to_string();
    let has_update = latest.cmp_precedence(current).is_gt();
    let download_url = ["downloadUrl", "html_url", "url"]
        .iter()
        .filter_map(|key| json[*key].as_str())
        .find(|url| url.starts_with("https://") || url.starts_with("http://"))
        .map(str::to_owned);

    let release_notes = json
        .get("notes")
        .or_else(|| json.get("body"))
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());

    let checked_at = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);

    Ok(UpdateCheckResult {
        current_version,
        latest_version,
        has_update,
        can_install: false,
        download_url,
        release_notes,
        checked_at,
    })
}

#[tauri::command]
pub async fn check_for_updates(
    app: tauri::AppHandle,
    url_override: Option<String>,
) -> Result<UpdateCheckResult, String> {
    let url = url_override.unwrap_or_else(|| load_settings().update_url);
    let json = latest_release(url.trim()).await?;
    let mut result = parse_release(&json, &app.package_info().version)?;
    result.can_install = result.has_update
        && cfg!(all(windows, target_arch = "x86_64"))
        && matches!(url.trim(), "" | RELEASE_API);
    let _guard = crate::restore::lock()?;
    let mut settings = load_settings();
    settings.last_update_check = result.checked_at;
    save_settings_to_disk(&settings)?;
    crate::logger::log_info(
        "UPDATE",
        &format!(
            "检查更新完成: 当前 {}, 最新 {}",
            result.current_version, result.latest_version
        ),
    );
    Ok(result)
}

#[test]
fn windows_lock_is_opt_in() {
    assert!(!AppSettings::default().lock_on_windows);
    let missing: AppSettings = serde_json::from_str("{}").unwrap();
    assert!(!missing.lock_on_windows);
    let enabled: AppSettings = serde_json::from_str(r#"{"lockOnWindows":true}"#).unwrap();
    assert!(enabled.lock_on_windows);
}

#[cfg(test)]
mod update_tests {
    use super::*;
    use semver::Version;
    use serde_json::json;

    #[test]
    fn github_release_uses_browser_link_and_numeric_versions() {
        let release = json!({
            "tag_name": "v0.10.0", "body": "Changes",
            "url": "https://api.github.com/example",
            "html_url": "https://github.com/example"
        });
        let result = parse_release(&release, &Version::new(0, 9, 9)).unwrap();
        assert!(result.has_update);
        assert_eq!(result.latest_version, "0.10.0");
        assert_eq!(
            result.download_url.as_deref(),
            Some("https://github.com/example")
        );
        assert_eq!(result.release_notes.as_deref(), Some("Changes"));
    }

    #[test]
    fn fallback_checks_repository_and_ignores_installed_version() {
        assert!(release_redirect("https://example.org/releases/tag/v1.0.0").is_err());
        let release = release_redirect(&format!("{RELEASES}/tag/v0.1.0")).unwrap();
        assert!(
            !parse_release(&release, &Version::new(0, 1, 0))
                .unwrap()
                .has_update
        );
    }

    #[test]
    fn custom_feed_and_invalid_releases() {
        let current = Version::new(1, 0, 0);
        let old = json!({"version":"0.9.0","url":"https://example.org/download"});
        let result = parse_release(&old, &current).unwrap();
        assert!(!result.has_update);
        assert_eq!(
            result.download_url.as_deref(),
            Some("https://example.org/download")
        );
        for invalid in [
            json!({"tag_name":"invalid"}),
            json!({"tag_name":"v2.0.0-beta"}),
            json!({"tag_name":"v2.0.0","prerelease":true}),
            json!({"tag_name":"v2.0.0","draft":true}),
        ] {
            assert!(parse_release(&invalid, &current).is_err());
        }
    }

    #[tokio::test]
    #[ignore = "requires GitHub connectivity"]
    async fn live_default_feed() {
        let release = latest_release("").await.unwrap();
        let result = parse_release(&release, &Version::new(0, 0, 0)).unwrap();
        assert!(result.has_update);
        assert!(result.download_url.unwrap().starts_with(RELEASES));
        println!("Latest ShellX version: {}", result.latest_version);
    }
}

#[tauri::command]
pub fn open_external_url(url: String) -> Result<(), String> {
    let trimmed = url.trim();
    if !trimmed.starts_with("http://") && !trimmed.starts_with("https://") {
        return Err("仅支持打开 http/https 链接".to_string());
    }
    std::process::Command::new("cmd")
        .args(["/C", "start", "", trimmed])
        .spawn()
        .map_err(|e| format!("打开浏览器失败: {e}"))?;
    Ok(())
}

#[tauri::command]
pub fn open_app_dir() -> Result<(), String> {
    let dir = app_config_dir()?;
    std::process::Command::new("explorer.exe")
        .arg(dir)
        .spawn()
        .map_err(|e| format!("打开软件目录失败: {e}"))?;
    Ok(())
}
