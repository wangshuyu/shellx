mod backup;
use crate::settings::{app_config_dir, load_settings};
use crate::store::{
    active_key, decrypt_sessions, encrypt_sessions, load_master_meta, load_raw_sessions,
    sessions_file_path, MasterKeyState, SessionConfig,
};
use backup::{strip_jump, Backup};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;
use std::process::Stdio;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::State;
use tokio::io::AsyncWriteExt;

const BACKUP_FILE_NAME: &str = "shellx-backup.json";
const LEGACY_BACKUP_FILE_NAME: &str = "xdeck-backup.json";
const BACKUP_DESCRIPTION: &str = "ShellX Cloud Backup";

const CLIENT_ID: &str = "Ov23liZFOcFoIHnwgq6t";
const TOKEN_URL: &str = "https://github.com/login/oauth/access_token";
const AUTH_REQUIRED: &str = "GITHUB_AUTH_REQUIRED: GitHub 登录已失效，请重新登录";
// A refresh rotates both tokens. Serialize cloud operations through their last metadata write.
static AUTH_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct OAuthTokens {
    #[cfg_attr(windows, serde(with = "protected_token"))]
    access_token: String,
    #[cfg_attr(windows, serde(with = "protected_token"))]
    refresh_token: String,
    expires_at: u64,
    refresh_expires_at: u64,
    #[serde(default)]
    last_renewal_at: u64,
}

impl OAuthTokens {
    fn renewal_due(&self, now: u64) -> bool {
        now.saturating_sub(self.last_renewal_at) > 6 * 3600
    }

    fn parse(json: &serde_json::Value, now: u64) -> Result<Self, String> {
        let invalid = "GitHub 未返回完整的自动续期凭据，请重新登录";
        let token = |field: &str| {
            json[field]
                .as_str()
                .filter(|v| !v.is_empty())
                .map(str::to_owned)
                .ok_or(invalid)
        };
        let expiry = |field: &str| {
            json[field]
                .as_u64()
                .filter(|v| *v > 0)
                .and_then(|v| now.checked_add(v))
                .ok_or(invalid)
        };
        Ok(Self {
            access_token: token("access_token")?,
            refresh_token: token("refresh_token")?,
            expires_at: expiry("expires_in")?,
            refresh_expires_at: expiry("refresh_token_expires_in")?,
            last_renewal_at: now,
        })
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredGitHubAuth {
    // Legacy files have no token pair. Keep their backup metadata for reauthorization.
    tokens: Option<OAuthTokens>,
    login: String,
    name: Option<String>,
    avatar_url: String,
    gist_id: Option<String>,
    last_backup_at: Option<u64>,
    backup_fingerprint: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitHubStatus {
    pub logged_in: bool,
    pub login: Option<String>,
    pub name: Option<String>,
    pub avatar_url: Option<String>,
    pub gist_id: Option<String>,
    pub last_backup_at: Option<u64>,
}

impl GitHubStatus {
    fn logged_out() -> Self {
        Self {
            logged_in: false,
            login: None,
            name: None,
            avatar_url: None,
            gist_id: None,
            last_backup_at: None,
        }
    }

    fn from_stored(auth: &StoredGitHubAuth) -> Self {
        if auth.credentials().is_err() {
            return Self::logged_out();
        }
        Self {
            logged_in: true,
            login: Some(auth.login.clone()),
            name: auth.name.clone(),
            avatar_url: Some(auth.avatar_url.clone()),
            gist_id: auth.gist_id.clone(),
            last_backup_at: auth.last_backup_at,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceCodeInfo {
    pub device_code: String,
    pub user_code: String,
    pub verification_uri: String,
    pub interval: u64,
    pub expires_in: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DevicePollResult {
    pub status: String,
    pub slow_down: bool,
    pub account: Option<GitHubStatus>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BackupPayload {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    commands: Option<Vec<QuickCommand>>,
    version: u32,
    updated_at: u64,
    #[serde(default)]
    custom_groups: Vec<String>,
    // Missing in older backups. An explicit empty list clears all favorites.
    #[serde(default)]
    favorites: Option<Vec<String>>,
    #[serde(default)]
    favorite_asset_names: BTreeMap<String, String>,
    sessions: Vec<SessionConfig>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitHubBackupResult {
    pub account: GitHubStatus,
    pub session_count: usize,
    pub favorite_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QuickCommand {
    name: String,
    group: String,
    text: String,
    scope: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitHubRestoreResult {
    pub account: GitHubStatus,
    pub commands: Option<Vec<QuickCommand>>,
    pub sessions: Vec<SessionConfig>,
    pub custom_groups: Vec<String>,
    pub favorites: Vec<String>,
    pub favorite_asset_names: BTreeMap<String, String>,
    pub kept_local_favorites: bool,
    pub updated_at: u64,
}

#[cfg(windows)]
pub(crate) mod protected_token {
    use base64::{engine::general_purpose::STANDARD, Engine};
    use serde::{Deserialize, Deserializer, Serializer};
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::{Foundation::LocalFree, Security::Cryptography::*};

    pub(crate) fn dpapi(data: &[u8], protect: bool) -> std::io::Result<Vec<u8>> {
        let input = CRYPT_INTEGER_BLOB {
            cbData: data.len() as u32,
            pbData: data.as_ptr().cast_mut(),
        };
        let mut output = CRYPT_INTEGER_BLOB::default();
        // DPAPI allocates the output for the current Windows user. Copy it before LocalFree.
        unsafe {
            let ok = if protect {
                CryptProtectData(
                    &input,
                    null(),
                    null(),
                    null(),
                    null(),
                    CRYPTPROTECT_UI_FORBIDDEN,
                    &mut output,
                )
            } else {
                CryptUnprotectData(
                    &input,
                    null_mut(),
                    null(),
                    null(),
                    null(),
                    CRYPTPROTECT_UI_FORBIDDEN,
                    &mut output,
                )
            };
            if ok == 0 {
                return Err(std::io::Error::last_os_error());
            }
            let bytes = std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec();
            LocalFree(output.pbData.cast());
            Ok(bytes)
        }
    }

    pub fn serialize<S: Serializer>(token: &str, serializer: S) -> Result<S::Ok, S::Error> {
        let bytes = dpapi(token.as_bytes(), true).map_err(serde::ser::Error::custom)?;
        serializer.serialize_str(&format!("dpapi:{}", STANDARD.encode(bytes)))
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<String, D::Error> {
        use serde::de::Error;
        let value = String::deserialize(d)?;
        let Some(encoded) = value.strip_prefix("dpapi:") else {
            return Ok(value); // Legacy OAuth credentials migrate on the next save.
        };
        let bytes = STANDARD.decode(encoded).map_err(D::Error::custom)?;
        String::from_utf8(dpapi(&bytes, false).map_err(D::Error::custom)?).map_err(D::Error::custom)
    }
}

fn auth_file_path() -> Result<PathBuf, String> {
    #[cfg(test)]
    if let Ok(path) = tests::MOCK.try_with(|mock| mock.path.clone()) {
        return Ok(path);
    }
    Ok(app_config_dir()?.join("github_auth.json"))
}

fn load_auth() -> Option<StoredGitHubAuth> {
    let path = auth_file_path().ok()?;
    let text = fs::read_to_string(path).ok()?;
    serde_json::from_str(&text).ok()
}

fn save_auth(auth: &StoredGitHubAuth) -> Result<(), String> {
    let path = auth_file_path()?;
    let text =
        serde_json::to_string_pretty(auth).map_err(|e| format!("序列化 GitHub 凭据失败: {e}"))?;
    crate::restore::replace(&path, text.as_bytes())
        .map_err(|e| format!("保存 GitHub 凭据失败: {e}"))
}

fn now_unix_sec() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

// Keep credentials out of process arguments. Both header and JSON travel via stdin.
fn curl_config(token: Option<&str>, body: Option<&str>) -> Result<String, String> {
    let mut config = String::new();
    if let Some(token) = token {
        if token.is_empty()
            || !token
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_')
        {
            return Err("GitHub 令牌格式错误".into());
        }
        config.push_str(&format!("header = \"Authorization: Bearer {token}\"\n"));
    }
    if let Some(body) = body {
        let quoted = serde_json::to_string(body).map_err(|e| e.to_string())?;
        config.push_str(&format!("data-binary = {quoted}\n"));
    }
    Ok(config)
}

async fn curl_json(
    method: &str,
    url: &str,
    token: Option<&str>,
    body: Option<&str>,
) -> Result<(u16, serde_json::Value), String> {
    #[cfg(test)]
    if let Ok(response) = tests::MOCK.try_with(|mock| mock.request(method, url, token, body)) {
        return response;
    }
    let mut cmd = tokio::process::Command::new("curl.exe");
    #[cfg(target_os = "windows")]
    {
        cmd.creation_flags(0x08000000);
    }

    cmd.args([
        "-q",
        "--config",
        "-",
        "-sS",
        "--max-time",
        "15",
        "-X",
        method,
        "-H",
        "User-Agent: ShellX",
        "-H",
        "Accept: application/json",
        "-w",
        "\n%{http_code}",
    ]);

    let config = curl_config(token, body)?;
    if body.is_some() {
        cmd.args(["-H", "Content-Type: application/json"]);
    }
    cmd.stdin(Stdio::piped());

    cmd.arg(url).stdout(Stdio::piped()).stderr(Stdio::piped());

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("发起 GitHub 请求失败: {e}"))?;

    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(config.as_bytes())
            .await
            .map_err(|e| format!("写入请求数据失败: {e}"))?;
    }

    let output = child
        .wait_with_output()
        .await
        .map_err(|e| format!("等待 GitHub 响应失败: {e}"))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            "连接 GitHub 失败，请检查网络或代理设置".to_string()
        } else {
            format!("连接 GitHub 失败: {stderr}")
        });
    }

    let raw = String::from_utf8_lossy(&output.stdout);
    let (body_part, code_part) = raw.rsplit_once('\n').unwrap_or((raw.as_ref(), "0"));
    let status_code = code_part.trim().parse::<u16>().unwrap_or(0);
    let json = serde_json::from_str(body_part.trim())
        .unwrap_or_else(|_| serde_json::json!({ "message": body_part.trim() }));

    Ok((status_code, json))
}

impl StoredGitHubAuth {
    fn credentials(&self) -> Result<&OAuthTokens, String> {
        self.tokens
            .as_ref()
            .filter(|t| t.refresh_expires_at > now_unix_sec())
            .ok_or_else(|| AUTH_REQUIRED.into())
    }

    fn invalidate(&mut self) -> String {
        self.tokens = None;
        if save_auth(self).is_err() {
            crate::logger::log_error("GITHUB", "保存失效登录状态失败");
        }
        AUTH_REQUIRED.into()
    }

    async fn refresh(&mut self) -> Result<(), String> {
        let body = serde_json::json!({
            "client_id": CLIENT_ID,
            "grant_type": "refresh_token",
            "refresh_token": self.credentials()?.refresh_token,
        })
        .to_string();
        let (status, json) = curl_json("POST", TOKEN_URL, None, Some(&body)).await?;
        match json["error"].as_str() {
            Some("bad_refresh_token" | "invalid_grant" | "expired_token") => {
                return Err(self.invalidate())
            }
            Some(_) => return Err(format!("GitHub 自动续期失败 ({status})，请稍后重试")),
            None => {}
        }
        if !(200..300).contains(&status) {
            return Err(format!("GitHub 自动续期失败 ({status})，请稍后重试"));
        }
        let tokens = OAuthTokens::parse(&json, now_unix_sec())
            .map_err(|_| "GitHub 续期响应不完整，请稍后重试")?;
        self.tokens = Some(tokens);
        // Persist the rotated pair even if the following Gist operation fails.
        save_auth(self)
    }

    async fn renew_if_due(&mut self) -> Result<bool, String> {
        let now = now_unix_sec();
        let tokens = self.tokens.as_mut().ok_or(AUTH_REQUIRED)?;
        if tokens.refresh_expires_at <= now {
            return Err(AUTH_REQUIRED.into());
        }
        if !tokens.renewal_due(now) {
            return Ok(false);
        }
        // Share the attempt timestamp across restarts, backups and restores.
        tokens.last_renewal_at = now;
        save_auth(self)?;
        self.refresh().await?;
        Ok(true)
    }

    async fn gist(
        &mut self,
        method: &str,
        url: &str,
        body: Option<&str>,
    ) -> Result<(u16, serde_json::Value), String> {
        let mut refreshed = self.renew_if_due().await?;
        loop {
            let response =
                curl_json(method, url, Some(&self.credentials()?.access_token), body).await?;
            if response.0 != 401 {
                return Ok(response);
            }
            if refreshed {
                return Err(self.invalidate());
            }
            self.refresh().await?;
            refreshed = true;
        }
    }
}

async fn fetch_and_save_user(tokens: OAuthTokens) -> Result<GitHubStatus, String> {
    let _guard = AUTH_LOCK.lock().await;
    let token = &tokens.access_token;
    let (status, json) = curl_json("GET", "https://api.github.com/user", Some(token), None).await?;
    if status < 200 || status >= 300 {
        let msg = json
            .get("message")
            .and_then(|v| v.as_str())
            .unwrap_or("Token 无效或已过期");
        return Err(format!("GitHub 验证失败 ({status}): {msg}"));
    }

    let login = json
        .get("login")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "无法获取 GitHub 用户名".to_string())?
        .to_string();
    let name = json
        .get("name")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .filter(|s| !s.trim().is_empty());
    let avatar_url = json
        .get("avatar_url")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    let prev = load_auth().filter(|a| a.login.eq_ignore_ascii_case(&login));
    let mut auth = StoredGitHubAuth {
        tokens: Some(tokens),
        login: login.clone(),
        name,
        avatar_url,
        gist_id: prev.as_ref().and_then(|a| a.gist_id.clone()),
        backup_fingerprint: prev.as_ref().and_then(|a| a.backup_fingerprint.clone()),
        last_backup_at: prev.and_then(|a| a.last_backup_at),
    };
    if auth.gist_id.is_none() {
        auth.gist_id = find_backup_gist_id(&mut auth).await?;
    }
    save_auth(&auth)?;
    crate::logger::log_info("GITHUB", "已登录 GitHub");
    Ok(GitHubStatus::from_stored(&auth))
}

async fn find_backup_gist_id(auth: &mut StoredGitHubAuth) -> Result<Option<String>, String> {
    let mut page = 1;
    loop {
        let (status, json) = auth
            .gist(
                "GET",
                &format!("https://api.github.com/gists?per_page=100&page={page}"),
                None,
            )
            .await?;
        if status < 200 || status >= 300 {
            let msg = json
                .get("message")
                .and_then(|v| v.as_str())
                .unwrap_or("读取 Gist 列表失败");
            return Err(format!("读取 Gist 失败 ({status}): {msg}"));
        }

        let Some(list) = json.as_array() else {
            return Err("GitHub 返回的 Gist 列表无效".into());
        };
        for item in list {
            let has_file = item
                .get("files")
                .and_then(|f| f.as_object())
                .map(|files| {
                    files.contains_key(BACKUP_FILE_NAME)
                        || files.contains_key(LEGACY_BACKUP_FILE_NAME)
                })
                .unwrap_or(false);
            if has_file {
                if let Some(id) = item.get("id").and_then(|v| v.as_str()) {
                    return Ok(Some(id.to_string()));
                }
            }
        }
        if list.len() < 100 {
            return Ok(None);
        }
        page += 1;
    }
}

async fn renew_on_startup() -> Result<(), String> {
    let _guard = AUTH_LOCK.lock().await;
    let Some(mut auth) = load_auth() else {
        return Ok(());
    };
    if auth.tokens.is_some() {
        auth.renew_if_due().await?;
    }
    Ok(())
}

pub fn on_startup(app: &tauri::AppHandle) {
    use tauri::Emitter;
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Err(err) = renew_on_startup().await {
            if err == AUTH_REQUIRED {
                let _ = app.emit("github:auth-required", ());
            } else {
                crate::logger::log_error("GITHUB", "GitHub 启动续期失败，已保留本地会话");
            }
        }
    });
}

#[tauri::command]
pub fn github_status() -> GitHubStatus {
    match load_auth() {
        Some(auth) => GitHubStatus::from_stored(&auth),
        None => GitHubStatus::logged_out(),
    }
}

#[tauri::command]
pub async fn github_start_device_flow() -> Result<DeviceCodeInfo, String> {
    let body = serde_json::json!({
        "client_id": CLIENT_ID,
        "scope": "gist read:user offline_access"
    })
    .to_string();

    let (status, json) = curl_json(
        "POST",
        "https://github.com/login/device/code",
        None,
        Some(&body),
    )
    .await?;

    if status < 200 || status >= 300 || json.get("error").is_some() {
        let msg = json
            .get("error_description")
            .or_else(|| json.get("error"))
            .or_else(|| json.get("message"))
            .and_then(|v| v.as_str())
            .unwrap_or("获取 GitHub 授权码失败，请确认 Client ID 已启用 Device Flow");
        return Err(msg.to_string());
    }

    Ok(DeviceCodeInfo {
        device_code: json
            .get("device_code")
            .and_then(|v| v.as_str())
            .ok_or_else(|| "响应缺少 device_code".to_string())?
            .to_string(),
        user_code: json
            .get("user_code")
            .and_then(|v| v.as_str())
            .ok_or_else(|| "响应缺少 user_code".to_string())?
            .to_string(),
        verification_uri: json
            .get("verification_uri")
            .and_then(|v| v.as_str())
            .unwrap_or("https://github.com/login/device")
            .to_string(),
        interval: json.get("interval").and_then(|v| v.as_u64()).unwrap_or(5),
        expires_in: json
            .get("expires_in")
            .and_then(|v| v.as_u64())
            .unwrap_or(900),
    })
}

#[tauri::command]
pub async fn github_poll_device_flow(device_code: String) -> Result<DevicePollResult, String> {
    let body = serde_json::json!({
        "client_id": CLIENT_ID,
        "device_code": device_code.trim(),
        "grant_type": "urn:ietf:params:oauth:grant-type:device_code"
    })
    .to_string();

    let (_, json) = curl_json("POST", TOKEN_URL, None, Some(&body)).await?;

    if json.get("access_token").is_some() {
        let account = fetch_and_save_user(OAuthTokens::parse(&json, now_unix_sec())?).await?;
        return Ok(DevicePollResult {
            status: "authorized".to_string(),
            slow_down: false,
            account: Some(account),
        });
    }

    match json.get("error").and_then(|v| v.as_str()) {
        Some("authorization_pending") => Ok(DevicePollResult {
            status: "pending".to_string(),
            slow_down: false,
            account: None,
        }),
        Some("slow_down") => Ok(DevicePollResult {
            status: "pending".to_string(),
            slow_down: true,
            account: None,
        }),
        Some("expired_token") => Err("授权码已过期，请重新点击登录".to_string()),
        Some("access_denied") => Err("你取消了 GitHub 授权".to_string()),
        Some(other) => {
            let desc = json
                .get("error_description")
                .and_then(|v| v.as_str())
                .unwrap_or(other);
            Err(format!("GitHub 授权失败: {desc}"))
        }
        None => Err("GitHub 返回了未知响应".to_string()),
    }
}

#[tauri::command]
pub async fn github_logout() -> Result<(), String> {
    let _guard = AUTH_LOCK.lock().await;
    let path = auth_file_path()?;
    if path.exists() {
        fs::remove_file(path).map_err(|e| format!("清除 GitHub 登录状态失败: {e}"))?;
    }
    crate::logger::log_info("GITHUB", "已退出 GitHub 登录");
    Ok(())
}

#[tauri::command]
pub async fn github_backup_sessions(
    state: State<'_, MasterKeyState>,
    commands: Option<Vec<QuickCommand>>,
    custom_groups: Vec<String>,
) -> Result<GitHubBackupResult, String> {
    let _guard = AUTH_LOCK.lock().await;
    let mut auth = load_auth().ok_or_else(|| AUTH_REQUIRED.to_string())?;
    let now = now_unix_sec();
    let (content, session_count, favorite_count, fingerprint) = {
        let _write = crate::restore::lock()?;
        let key = active_key(&state)?;
        let required = "请先设置并解锁主控密码，禁止上传明文备份";
        let master = load_master_meta()?.ok_or(required)?;
        let secret = key.ok_or(required)?;
        let mut raw = load_raw_sessions()?;
        strip_jump(&mut raw);
        let sessions = decrypt_sessions(raw.clone(), key)?;
        let settings = crate::restore::settings(&app_config_dir()?)?;
        let backup = Backup::protected(
            BackupPayload {
                favorites: Some(settings.favorites.clone()),
                favorite_asset_names: settings.favorite_asset_names.clone(),
                commands,
                version: 1,
                updated_at: now,
                custom_groups: custom_groups.clone(),
                sessions,
            },
            secret,
            master,
        )?;
        let fingerprint = backup.fingerprint(&raw, &custom_groups, &settings)?;
        (
            backup.encode()?,
            raw.len(),
            settings.favorites.len(),
            fingerprint,
        )
    };

    let gist_body = serde_json::json!({
        "description": BACKUP_DESCRIPTION,
        "public": false,
        "files": {
            BACKUP_FILE_NAME: {
                "content": content
            }
        }
    })
    .to_string();

    let mut target_id = auth.gist_id.clone();
    if target_id.is_none() {
        target_id = find_backup_gist_id(&mut auth).await?;
    }

    let (status, json) = if let Some(ref id) = target_id {
        let url = format!("https://api.github.com/gists/{id}");
        let res = auth.gist("PATCH", &url, Some(&gist_body)).await?;
        if res.0 == 404 {
            auth.gist("POST", "https://api.github.com/gists", Some(&gist_body))
                .await?
        } else {
            res
        }
    } else {
        auth.gist("POST", "https://api.github.com/gists", Some(&gist_body))
            .await?
    };

    if status < 200 || status >= 300 {
        let msg = json
            .get("message")
            .and_then(|v| v.as_str())
            .unwrap_or("写入私有 Gist 失败，请确认账号具备 gist 权限");
        return Err(format!("云端备份失败 ({status}): {msg}"));
    }

    if let Some(new_id) = json.get("id").and_then(|v| v.as_str()) {
        auth.gist_id = Some(new_id.to_string());
    }
    auth.last_backup_at = Some(now);
    auth.backup_fingerprint = fingerprint;
    save_auth(&auth)?;
    crate::logger::log_info(
        "GITHUB",
        &format!("已备份 {session_count} 个会话到私有 Gist"),
    );

    Ok(GitHubBackupResult {
        account: GitHubStatus::from_stored(&auth),
        session_count,
        favorite_count,
    })
}

async fn read_backup(auth: &mut StoredGitHubAuth) -> Result<Option<(String, Backup)>, String> {
    // Another device may have replaced a deleted Gist. Rediscover it once on a cached 404.
    let mut target = auth.gist_id.clone();
    let (gist_id, status, json) = loop {
        let cached = target.is_some();
        if !cached {
            target = find_backup_gist_id(auth).await?;
        }
        let Some(id) = target.take() else {
            return Ok(None);
        };
        let url = format!("https://api.github.com/gists/{id}");
        let (status, json) = auth.gist("GET", &url, None).await?;
        if status != 404 || !cached {
            break (id, status, json);
        }
    };
    if status < 200 || status >= 300 {
        let msg = json
            .get("message")
            .and_then(|v| v.as_str())
            .unwrap_or("读取云端备份失败");
        return Err(format!("读取云端备份失败 ({status}): {msg}"));
    }

    let content = json
        .get("files")
        .and_then(|f| {
            f.get(BACKUP_FILE_NAME)
                .or_else(|| f.get(LEGACY_BACKUP_FILE_NAME))
        })
        .and_then(|f| f.get("content"))
        .and_then(|c| c.as_str())
        .ok_or_else(|| "云端 Gist 中缺少 shellx-backup.json".to_string())?;

    let payload = Backup::parse(content)?;
    Ok(Some((gist_id, payload)))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitHubBackupCheck {
    gist_id: Option<String>,
    cloud_at: Option<u64>,
    local_at: Option<u64>,
    local_empty: bool,
    identical: bool,
    legacy_plain: bool,
}

#[tauri::command]
pub async fn github_check_backup() -> Result<GitHubBackupCheck, String> {
    let _guard = AUTH_LOCK.lock().await;
    let mut auth = load_auth().ok_or(AUTH_REQUIRED)?;
    let remote = read_backup(&mut auth).await?;
    let _write = crate::restore::lock()?;
    let mut sessions = load_raw_sessions()?;
    strip_jump(&mut sessions);
    let settings = load_settings();
    let local_empty =
        sessions.is_empty() && settings.custom_groups.is_empty() && settings.favorites.is_empty();
    // A restore writes sessions.json today, but its version is the original backup time.
    let local_at = if !settings.backup_dirty && (auth.last_backup_at.is_some() || local_empty) {
        auth.last_backup_at
    } else {
        let modified = fs::metadata(sessions_file_path()?)
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_secs());
        modified
            .max(Some(settings.groups_updated_at))
            .filter(|t| *t > 0)
    };
    let identical = match &remote {
        Some((_, Backup::Legacy(backup))) => {
            backup.sessions == sessions
                && backup.custom_groups == settings.custom_groups
                && backup.favorites.as_deref().unwrap_or_default() == settings.favorites
                && backup.favorite_asset_names == settings.favorite_asset_names
        }
        Some((_, backup)) => {
            backup.fingerprint(&sessions, &settings.custom_groups, &settings)?
                == auth.backup_fingerprint
        }
        None => false,
    };
    Ok(GitHubBackupCheck {
        legacy_plain: remote.as_ref().is_some_and(|(_, b)| b.legacy_plain()),
        cloud_at: remote.as_ref().map(|(_, backup)| backup.time()),
        gist_id: remote.map(|(id, _)| id),
        local_at,
        local_empty,
        identical,
    })
}

#[tauri::command]
pub async fn github_restore_sessions(
    backup_password: Option<String>,
    revision: Option<String>,
    state: State<'_, MasterKeyState>,
) -> Result<GitHubRestoreResult, String> {
    let _guard = AUTH_LOCK.lock().await;
    let mut auth = load_auth().ok_or(AUTH_REQUIRED)?;
    let (gist_id, backup) = read_backup(&mut auth)
        .await?
        .ok_or("未在 GitHub 找到 ShellX 云备份记录")?;

    let _write = crate::restore::lock()?;
    let key = active_key(&state)?;
    let dir = app_config_dir()?;
    // A password prompt crosses two Gist reads. Never restore a different revision on retry.
    if backup_password.is_some() && revision != Some(backup.revision()?) {
        return Err("云备份已变化，请重新确认恢复".into());
    }
    let mut payload = match backup.open(key, backup_password.as_deref()) {
        Err(e) if e == "BACKUP_PASSWORD_REQUIRED" => {
            return Err(format!("{e}:{}", backup.revision()?))
        }
        result => result?,
    };
    let local = decrypt_sessions(load_raw_sessions()?, key)?;
    let enrollment = match backup_password.as_deref() {
        Some(password) if key.is_none() || backup.is_shared() => backup.enrollment(password)?,
        _ => None,
    };
    let key = enrollment.as_ref().map(|(_, k)| *k).or(key);
    let previous = enrollment
        .as_ref()
        .map(|(m, k)| Ok::<_, String>((m.encode()?, encrypt_sessions(local.clone(), Some(*k))?)))
        .transpose()?;
    for session in payload
        .sessions
        .iter_mut()
        .filter(|s| s.protocol == "jumpserver")
    {
        session.password = local
            .iter()
            .find(|s| {
                s.protocol == "jumpserver"
                    && s.id == session.id
                    && s.host == session.host
                    && s.username == session.username
                    && s.port == session.port
            })
            .and_then(|s| s.password.clone());
    }
    let decrypted = payload.sessions;
    let stored = encrypt_sessions(decrypted.clone(), key)?;
    if decrypt_sessions(stored.clone(), key)? != decrypted {
        return Err("本机会话校验失败，已停止恢复".into());
    }
    let mut settings = crate::restore::settings(&dir)?;
    let kept_local_favorites = payload.favorites.is_none() && !settings.favorites.is_empty();
    if let Some(favorites) = payload.favorites {
        settings.favorites = favorites;
        settings.favorite_asset_names = payload.favorite_asset_names;
    }
    settings.custom_groups = payload.custom_groups;
    settings.backup_dirty = kept_local_favorites;
    settings.groups_updated_at = if kept_local_favorites {
        now_unix_sec()
    } else {
        payload.updated_at
    };
    let mut comparable = stored.clone();
    strip_jump(&mut comparable);
    auth.backup_fingerprint =
        backup.fingerprint(&comparable, &settings.custom_groups, &settings)?;
    auth.gist_id = Some(gist_id);
    auth.last_backup_at = Some(payload.updated_at);
    crate::restore::commit(
        &dir,
        &stored,
        &settings,
        previous
            .as_ref()
            .map(|(meta, prev)| (meta.as_str(), prev.as_slice())),
        || save_auth(&auth),
    )?;
    if enrollment.is_some() {
        state.set(key)?;
    }

    crate::logger::log_info(
        "GITHUB",
        &format!("已从云端恢复 {} 个会话", decrypted.len()),
    );

    Ok(GitHubRestoreResult {
        account: GitHubStatus::from_stored(&auth),
        commands: payload.commands,
        sessions: decrypted,
        custom_groups: settings.custom_groups,
        favorites: settings.favorites,
        favorite_asset_names: settings.favorite_asset_names,
        kept_local_favorites,
        updated_at: payload.updated_at,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    use serde_json::{json, Value};
    use std::cell::RefCell;
    use std::collections::VecDeque;

    tokio::task_local! {
        pub(super) static MOCK: Mock;
    }

    pub(super) struct Mock {
        pub(super) path: PathBuf,
        responses: RefCell<VecDeque<(u16, Value)>>,
    }

    impl Mock {
        pub(super) fn request(
            &self,
            method: &str,
            url: &str,
            token: Option<&str>,
            body: Option<&str>,
        ) -> Result<(u16, Value), String> {
            let (status, json) = self
                .responses
                .borrow_mut()
                .pop_front()
                .expect("unexpected retry");
            if url == TOKEN_URL {
                assert_eq!(method, "POST");
                assert!(token.is_none());
                assert_eq!(
                    serde_json::from_str::<Value>(body.unwrap()).unwrap(),
                    json!({
                        "client_id": CLIENT_ID, "grant_type":"refresh_token", "refresh_token":"ghr_example"
                    })
                );
                assert!(status != 401);
            } else if url == "https://api.github.com/gists?per_page=100&page=1" {
                assert_eq!((method, body), ("GET", None));
                assert!(token.is_some());
            } else {
                assert_eq!(url, "https://api.github.com/gists/abc");
                assert!(matches!(
                    (method, body),
                    ("PATCH", Some("{}")) | ("GET", None)
                ));
                let stored = load_auth().unwrap();
                assert_eq!(
                    token,
                    Some(stored.credentials().unwrap().access_token.as_str())
                );
            }
            Ok((status, json))
        }
    }

    async fn run_gist(
        due: bool,
        responses: Vec<(u16, Value)>,
    ) -> (Result<(u16, Value), String>, StoredGitHubAuth) {
        let mock = Mock {
            path: std::env::temp_dir().join(format!("shellx-{}.json", uuid::Uuid::new_v4())),
            responses: RefCell::new(responses.into()),
        };
        MOCK.scope(mock, async {
            let mut auth = legacy();
            let age = if due { 6 * 3600 + 1 } else { 0 };
            auth.tokens = Some(pair(now_unix_sec() - age));
            save_auth(&auth).unwrap();
            let result = auth
                .gist("PATCH", "https://api.github.com/gists/abc", Some("{}"))
                .await;
            let stored = load_auth().unwrap();
            fs::remove_file(auth_file_path().unwrap()).unwrap();
            MOCK.with(|mock| assert!(mock.responses.borrow().is_empty()));
            assert_eq!(stored.gist_id.as_deref(), Some("abc"));
            (result, stored)
        })
        .await
    }

    fn rotation() -> (u16, Value) {
        (
            200,
            json!({"access_token":"gho_new","refresh_token":"ghr_new","expires_in":28800,"refresh_token_expires_in":15897600}),
        )
    }

    #[tokio::test]
    async fn check_reads_backup_without_advancing_last_sync() {
        let content = json!({"version":1,"updatedAt":74,"sessions":[],"customGroups":["dev"]});
        let mock = Mock {
            path: std::env::temp_dir().join(format!("shellx-{}.json", uuid::Uuid::new_v4())),
            responses: RefCell::new(VecDeque::from([
                (
                    200,
                    json!({"files":{LEGACY_BACKUP_FILE_NAME:{"content":content.to_string()}}}),
                ),
                (404, json!({})),
                (200, json!([])),
                (503, json!({})),
                (
                    200,
                    json!({"files":{BACKUP_FILE_NAME:{"content":"invalid"}}}),
                ),
            ])),
        };
        MOCK.scope(mock, async {
            assert_eq!(github_check_backup().await.err().unwrap(), AUTH_REQUIRED);
            let mut auth = legacy();
            auth.tokens = Some(pair(now_unix_sec()));
            save_auth(&auth).unwrap();
            let (id, backup) = read_backup(&mut auth).await.unwrap().unwrap();
            assert_eq!(id, "abc");
            let backup = backup.open(None, None).unwrap();
            assert_eq!(backup.updated_at, 74);
            assert_eq!(backup.custom_groups, ["dev"]);
            assert!(read_backup(&mut auth).await.unwrap().is_none());
            assert!(read_backup(&mut auth).await.is_err());
            assert!(read_backup(&mut auth).await.is_err());
            assert_eq!(load_auth().unwrap().last_backup_at, Some(42));
            fs::remove_file(auth_file_path().unwrap()).unwrap();
        })
        .await;
    }

    #[tokio::test]
    async fn shared_backup_enrolls_once_and_requires_unlock() {
        use crate::store::{self, MasterKeyMeta};
        use tauri::{
            test::{mock_builder, mock_context, noop_assets},
            Manager,
        };
        let app = mock_builder()
            .manage(MasterKeyState::default())
            .build(mock_context(noop_assets()))
            .unwrap();
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        fs::create_dir(&dir).unwrap();
        let key = [77; 32];
        let meta = MasterKeyMeta::new("eight888", &key).unwrap();
        let backup=Backup::protected(serde_json::from_value(json!({
            "version":1,"updatedAt":83,"sessions":[{"id":"one","group":"test","name":"example",
            "host":"example.test","port":22,"authType":"password","username":"test","password":"remote-credential"}]
        })).unwrap(),key,meta).unwrap();
        let encoded = backup.encode().unwrap();
        assert!(!encoded.contains("remote-credential") && !encoded.contains("eight888"));
        let response = json!({"files":{BACKUP_FILE_NAME:{"content":encoded}}});
        let mock = Mock {
            path: dir.join("github_auth.json"),
            responses: RefCell::new(vec![(200, response); 4].into()),
        };
        crate::settings::TEST_CONFIG
            .scope(
                dir.clone(),
                MOCK.scope(mock, async {
                    let mut auth = legacy();
                    auth.tokens = Some(pair(now_unix_sec()));
                    save_auth(&auth).unwrap();
                    assert!(github_backup_sessions(app.state(), None, vec![])
                        .await
                        .unwrap_err()
                        .contains("主控密码"));
                    let prompt = github_restore_sessions(None, None, app.state())
                        .await
                        .unwrap_err();
                    let revision = prompt.strip_prefix("BACKUP_PASSWORD_REQUIRED:").unwrap();
                    let first = github_restore_sessions(
                        Some("eight888".into()),
                        Some(revision.into()),
                        app.state(),
                    )
                    .await
                    .unwrap();
                    assert!(
                        store::master_password_status(app.state())
                            .unwrap()
                            .backup_ready
                    );
                    assert_eq!(
                        first.sessions,
                        github_restore_sessions(None, None, app.state())
                            .await
                            .unwrap()
                            .sessions
                    );
                    app.state::<MasterKeyState>().set(None).unwrap();
                    assert!(store::list_sessions(app.state()).is_err());
                    assert!(github_backup_sessions(app.state(), None, vec![])
                        .await
                        .is_err());
                    store::unlock_master_password(app.state(), "eight888".into())
                        .await
                        .unwrap();
                    assert_eq!(
                        first.sessions,
                        github_restore_sessions(None, None, app.state())
                            .await
                            .unwrap()
                            .sessions
                    );
                    let recovery = store::create_recovery_key(app.state(), "eight888".into())
                        .await
                        .unwrap();
                    app.state::<MasterKeyState>().set(None).unwrap();
                    store::recover_master_password(
                        app.state(),
                        recovery.clone(),
                        "changed8".into(),
                    )
                    .await
                    .unwrap();
                    assert!(store::recover_master_password(
                        app.state(),
                        recovery,
                        "new-pass".into()
                    )
                    .await
                    .is_err());
                    assert_eq!(first.sessions, store::list_sessions(app.state()).unwrap());
                }),
            )
            .await;
        fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn restore_command_never_installs_unverified_data() {
        use tauri::{
            test::{mock_builder, mock_context, noop_assets},
            Manager,
        };
        let app = mock_builder()
            .manage(MasterKeyState::default())
            .build(mock_context(noop_assets()))
            .unwrap();
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        fs::create_dir(&dir).unwrap();
        let backup = Backup::create(
            serde_json::from_value(json!({
                "version":1, "updatedAt":74, "customGroups":["dev"], "favorites":["session:one"],
                "sessions":[{"id":"one","group":"dev","name":"demo","host":"example.test","port":22,
                    "authType":"password","username":"test","password":"test-credential"}]
            }))
            .unwrap(),
            Some(crate::store::derive_key("source-password", &[1; 16])),
            Some("AQEBAQEBAQEBAQEBAQEBAQ==".to_string()),
        )
        .unwrap();
        let response = json!({"files":{BACKUP_FILE_NAME:{"content":backup.encode().unwrap()}}});
        let mock = Mock {
            path: dir.join("github_auth.json"),
            responses: RefCell::new(vec![(200, response); 5].into()),
        };
        crate::settings::TEST_CONFIG
            .scope(
                dir.clone(),
                MOCK.scope(mock, async {
                    let mut auth = legacy();
                    auth.tokens = Some(pair(now_unix_sec()));
                    save_auth(&auth).unwrap();
                    crate::store::set_master_password(app.state(), None, "local-password".into())
                        .await
                        .unwrap();
                    let path = sessions_file_path().unwrap();
                    let before = fs::read(&path).unwrap();
                    let result = github_restore_sessions(None, None, app.state())
                        .await
                        .unwrap_err();
                    let revision = result
                        .strip_prefix("BACKUP_PASSWORD_REQUIRED:")
                        .unwrap()
                        .to_string();
                    assert!(github_restore_sessions(
                        Some("source-password".into()),
                        Some("different".into()),
                        app.state()
                    )
                    .await
                    .is_err());
                    assert!(github_restore_sessions(
                        Some("wrong".into()),
                        Some(revision.clone()),
                        app.state()
                    )
                    .await
                    .is_err());
                    assert_eq!(fs::read(&path).unwrap(), before);
                    assert!(!dir.join("settings.json").exists());
                    assert!(!dir.join("restore-previous.json").exists());
                    assert_eq!(load_auth().unwrap().last_backup_at, Some(42));
                    let restored = github_restore_sessions(
                        Some("source-password".into()),
                        Some(revision),
                        app.state(),
                    )
                    .await
                    .unwrap();
                    assert_eq!(
                        restored.sessions[0].password.as_deref(),
                        Some("test-credential")
                    );
                    assert_eq!(
                        restored.sessions,
                        crate::store::list_sessions(app.state()).unwrap()
                    );
                    assert!(!fs::read_to_string(&path)
                        .unwrap()
                        .contains("test-credential"));
                    assert!(dir.join("restore-previous.json").exists());
                    assert_eq!(load_settings().custom_groups, ["dev"]);
                    assert_eq!(load_settings().favorites, ["session:one"]);
                    assert!(github_check_backup().await.unwrap().identical);
                }),
            )
            .await;
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn favorites_round_trip_and_legacy_backups_have_no_list() {
        let mut payload: BackupPayload = serde_json::from_value(json!({
            "version": 1, "updatedAt": 10, "sessions": []
        }))
        .unwrap();
        assert!(payload.favorites.is_none());
        let key = r#"asset:["gateway","org","id"]"#;
        payload.favorites = Some(vec!["session:one".into(), key.into()]);
        payload
            .favorite_asset_names
            .insert(key.into(), "server".into());
        let mut value = serde_json::to_value(&payload).unwrap();
        assert_eq!(value["favoriteAssetNames"][key], "server");
        let restored: BackupPayload = serde_json::from_value(value.clone()).unwrap();
        assert_eq!(restored.favorites, payload.favorites);
        assert_eq!(restored.favorite_asset_names, payload.favorite_asset_names);
        value["favorites"] = json!([]);
        let empty: BackupPayload = serde_json::from_value(value).unwrap();
        assert_eq!(empty.favorites, Some(vec![]));
    }

    #[test]
    fn renewal_requires_more_than_six_hours() {
        let tokens = pair(100);
        assert!(!tokens.renewal_due(100 + 6 * 3600 - 1));
        assert!(!tokens.renewal_due(100 + 6 * 3600));
        assert!(tokens.renewal_due(100 + 6 * 3600 + 1));
    }

    #[tokio::test]
    async fn failed_startup_is_throttled_but_401_can_refresh() {
        let mock = Mock {
            path: std::env::temp_dir().join(format!("shellx-{}.json", uuid::Uuid::new_v4())),
            responses: RefCell::new(VecDeque::from([
                (503, json!({})),
                (401, json!({})),
                rotation(),
                (200, json!({})),
            ])),
        };
        MOCK.scope(mock, async {
            let mut auth = legacy();
            auth.tokens = Some(pair(now_unix_sec() - 86400));
            save_auth(&auth).unwrap();
            assert!(renew_on_startup().await.is_err());
            renew_on_startup().await.unwrap();
            let mut stored = load_auth().unwrap();
            assert_eq!(stored.credentials().unwrap().access_token, "gho_example");
            stored
                .gist("PATCH", "https://api.github.com/gists/abc", Some("{}"))
                .await
                .unwrap();
            assert_eq!(stored.credentials().unwrap().access_token, "gho_new");
            fs::remove_file(auth_file_path().unwrap()).unwrap();
        })
        .await;
    }

    #[tokio::test]
    async fn restore_renews_after_six_hours_and_backup_reuses_pair() {
        let mock = Mock {
            path: std::env::temp_dir().join(format!("shellx-{}.json", uuid::Uuid::new_v4())),
            responses: RefCell::new(VecDeque::from([
                rotation(),
                (200, json!({})),
                (200, json!({})),
            ])),
        };
        MOCK.scope(mock, async {
            let mut auth = legacy();
            auth.tokens = Some(pair(now_unix_sec() - 6 * 3600 - 1));
            save_auth(&auth).unwrap();
            let url = "https://api.github.com/gists/abc";
            auth.gist("GET", url, None).await.unwrap();
            let mut stored = load_auth().unwrap();
            assert_eq!(stored.credentials().unwrap().access_token, "gho_new");
            stored.gist("PATCH", url, Some("{}")).await.unwrap();
            renew_on_startup().await.unwrap();
            MOCK.with(|mock| assert!(mock.responses.borrow().is_empty()));
            fs::remove_file(auth_file_path().unwrap()).unwrap();
        })
        .await;
    }

    #[tokio::test]
    async fn monthly_startup_rotates_once_without_using_gists() {
        let mock = Mock {
            path: std::env::temp_dir().join(format!("shellx-{}.json", uuid::Uuid::new_v4())),
            responses: RefCell::new(VecDeque::from([rotation()])),
        };
        MOCK.scope(mock, async {
            renew_on_startup().await.unwrap();
            let mut auth = legacy();
            let old = pair(now_unix_sec() - 30 * 86400);
            let previous_expiry = old.refresh_expires_at;
            auth.tokens = Some(old);
            save_auth(&auth).unwrap();
            let (first, second) = tokio::join!(renew_on_startup(), renew_on_startup());
            first.unwrap();
            second.unwrap();
            let stored = load_auth().unwrap();
            fs::remove_file(auth_file_path().unwrap()).unwrap();
            let tokens = stored.credentials().unwrap();
            assert!(tokens.refresh_expires_at > previous_expiry);
            assert_eq!(tokens.refresh_token, "ghr_new");
            assert_eq!(stored.last_backup_at, Some(42));
        })
        .await;
    }

    #[tokio::test]
    async fn refresh_before_expiry_or_retry_once_after_401() {
        for due in [false, true] {
            let mut replies = vec![rotation(), (200, json!({}))];
            if !due {
                replies.insert(0, (401, json!({})));
            }
            let (result, stored) = run_gist(due, replies).await;
            assert_eq!(result.unwrap().0, 200);
            let tokens = stored.credentials().unwrap();
            assert_eq!(tokens.access_token, "gho_new");
            assert_eq!(tokens.refresh_token, "ghr_new");
        }
    }

    #[tokio::test]
    async fn reauthorize_only_after_definitive_failure() {
        for replies in [
            vec![(401, json!({})), rotation(), (401, json!({}))],
            vec![
                (401, json!({})),
                (200, json!({"error":"bad_refresh_token"})),
            ],
        ] {
            let (result, stored) = run_gist(false, replies).await;
            assert_eq!(result.unwrap_err(), AUTH_REQUIRED);
            assert!(!GitHubStatus::from_stored(&stored).logged_in);
        }
        let (result, stored) = run_gist(true, vec![(503, json!({}))]).await;
        assert_ne!(result.unwrap_err(), AUTH_REQUIRED);
        assert_eq!(stored.credentials().unwrap().refresh_token, "ghr_example");
        let (result, stored) = run_gist(false, vec![(403, json!({}))]).await;
        assert_eq!(result.unwrap().0, 403);
        assert!(stored.credentials().is_ok());
    }

    fn legacy() -> StoredGitHubAuth {
        serde_json::from_str(r#"{"login":"alice","avatarUrl":"","token":"gho_example","gistId":"abc","lastBackupAt":42}"#).unwrap()
    }

    fn pair(now: u64) -> OAuthTokens {
        OAuthTokens::parse(
            &serde_json::json!({
                "access_token":"gho_example", "refresh_token":"ghr_example",
                "expires_in":28800, "refresh_token_expires_in":15897600
            }),
            now,
        )
        .unwrap()
    }

    #[test]
    fn legacy_needs_sign_in_but_keeps_backup() {
        let old = legacy();
        assert!(!GitHubStatus::from_stored(&old).logged_in);
        assert_eq!(old.gist_id.as_deref(), Some("abc"));
        assert_eq!(old.last_backup_at, Some(42));
    }

    #[test]
    fn validate_expirations() {
        let tokens = pair(100);
        assert_eq!(tokens.expires_at, 28900);
        assert_eq!(tokens.refresh_expires_at, 15897700);
        assert!(OAuthTokens::parse(&serde_json::json!({"access_token":"a"}), 0).is_err());
        let mut auth = legacy();
        auth.tokens = Some(tokens);
        assert!(auth.credentials().is_err());
        assert!(!GitHubStatus::from_stored(&auth).logged_in);
    }

    #[cfg(windows)]
    #[test]
    fn protect_both_tokens() {
        let mut auth = legacy();
        auth.tokens = Some(pair(now_unix_sec()));
        let saved = serde_json::to_string(&auth).unwrap();
        assert_eq!(saved.matches("dpapi:").count(), 2);
        let loaded: StoredGitHubAuth = serde_json::from_str(&saved).unwrap();
        let status = serde_json::to_value(GitHubStatus::from_stored(&loaded)).unwrap();
        assert_eq!(status["loggedIn"], true);
        assert_eq!(status["gistId"], "abc");
        let tokens = loaded.credentials().unwrap();
        assert_eq!(tokens.access_token, "gho_example");
        assert_eq!(tokens.refresh_token, "ghr_example");
        for value in ["gho_example", "ghr_example"] {
            assert!(!saved.contains(value));
            assert!(!status.to_string().contains(value));
        }
    }

    #[test]
    fn reject_injected_curl_options() {
        assert!(curl_config(Some("gho_a\"\nurl = bad"), None).is_err());
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn send_authenticated_gist_payload_to_local_mock() {
        use tokio::io::AsyncReadExt;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/gists/abc", listener.local_addr().unwrap());
        let body = serde_json::json!({"content":"多设备\n\"test\" C:\\Users"}).to_string();
        let expected = body.clone();
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut bytes = Vec::new();
            let mut buf = [0; 2048];
            loop {
                let n = stream.read(&mut buf).await.unwrap();
                assert!(n > 0);
                bytes.extend_from_slice(&buf[..n]);
                if let Some(i) = bytes.windows(4).position(|s| s == b"\r\n\r\n") {
                    if bytes.len() >= i + 4 + expected.len() {
                        assert!(String::from_utf8_lossy(&bytes[..i])
                            .contains("Authorization: Bearer gho_mock"));
                        assert_eq!(&bytes[i + 4..], expected.as_bytes());
                        break;
                    }
                }
            }
            stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}")
                .await
                .unwrap();
        });
        let response = curl_json("PATCH", &url, Some("gho_mock"), Some(&body))
            .await
            .unwrap();
        assert_eq!(response.0, 200);
        server.await.unwrap();
    }
}
