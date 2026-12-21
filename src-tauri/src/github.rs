use crate::settings::app_config_dir;
use crate::store::{
    list_sessions, load_raw_sessions, save_raw_sessions, MasterKeyState, SessionConfig,
};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
use std::process::Stdio;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::State;
use tokio::io::AsyncWriteExt;

const BACKUP_FILE_NAME: &str = "shellx-backup.json";
const LEGACY_BACKUP_FILE_NAME: &str = "xdeck-backup.json";
const BACKUP_DESCRIPTION: &str = "ShellX Cloud Backup";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredGitHubAuth {
    #[cfg_attr(windows, serde(with = "protected_token"))]
    token: String,
    login: String,
    name: Option<String>,
    avatar_url: String,
    gist_id: Option<String>,
    last_backup_at: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitHubStatus {
    pub logged_in: bool,
    pub device_token: bool,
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
            device_token: false,
            login: None,
            name: None,
            avatar_url: None,
            gist_id: None,
            last_backup_at: None,
        }
    }

    fn from_stored(auth: &StoredGitHubAuth) -> Self {
        Self {
            logged_in: true,
            device_token: auth.token.starts_with("github_pat_"),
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
    version: u32,
    updated_at: u64,
    #[serde(default)]
    custom_groups: Vec<String>,
    sessions: Vec<SessionConfig>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitHubBackupResult {
    pub account: GitHubStatus,
    pub session_count: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitHubRestoreResult {
    pub sessions: Vec<SessionConfig>,
    pub custom_groups: Vec<String>,
    pub updated_at: u64,
}

#[cfg(windows)]
mod protected_token {
    use base64::{engine::general_purpose::STANDARD, Engine};
    use serde::{Deserialize, Deserializer, Serializer};
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::{Foundation::LocalFree, Security::Cryptography::*};

    fn dpapi(data: &[u8], protect: bool) -> std::io::Result<Vec<u8>> {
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
    fs::write(path, text).map_err(|e| format!("保存 GitHub 凭据失败: {e}"))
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
    if status_code == 401 && token.is_some() && url.starts_with("https://api.github.com/gists") {
        crate::logger::log_error("GITHUB", "GitHub 认证失败 (401)，需要重新登录");
        return Err("GITHUB_AUTH_REQUIRED: GitHub 授权已失效 (401)，请重新登录".into());
    }
    let json = serde_json::from_str(body_part.trim())
        .unwrap_or_else(|_| serde_json::json!({ "message": body_part.trim() }));

    Ok((status_code, json))
}

#[tauri::command]
pub async fn github_login_device_token(token: String) -> Result<GitHubStatus, String> {
    let token = token.trim();
    if !token.starts_with("github_pat_") {
        return Err("请粘贴 GitHub 细粒度个人访问令牌（github_pat_ 开头）".into());
    }
    fetch_and_save_user(token.to_owned()).await
}

async fn fetch_and_save_user(token: String) -> Result<GitHubStatus, String> {
    let (status, json) =
        curl_json("GET", "https://api.github.com/user", Some(&token), None).await?;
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

    let prev = load_auth();
    let (mut gist_id, last_backup_at) =
        previous_backup(prev.as_ref(), &login, token.starts_with("github_pat_"))?;
    if token.starts_with("github_pat_") {
        let found = find_backup_gist_id(&token)
            .await
            .map_err(|e| format!("请检查令牌的 Gists 读写权限。{e}"))?;
        gist_id = gist_id.or(found);
    } else if gist_id.is_none() {
        gist_id = find_backup_gist_id(&token).await.ok().flatten();
    }
    let auth = StoredGitHubAuth {
        token,
        login: login.clone(),
        name,
        avatar_url,
        gist_id,
        last_backup_at,
    };
    save_auth(&auth)?;
    crate::logger::log_info("GITHUB", &format!("已登录 GitHub 账号 @{login}"));
    Ok(GitHubStatus::from_stored(&auth))
}

fn previous_backup(
    previous: Option<&StoredGitHubAuth>,
    login: &str,
    device_token: bool,
) -> Result<(Option<String>, Option<u64>), String> {
    match previous {
        Some(old) if old.login.eq_ignore_ascii_case(login) => {
            Ok((old.gist_id.clone(), old.last_backup_at))
        }
        Some(old) if device_token => Err(format!(
            "请使用原账号 @{} 的令牌。切换账号请先退出登录。",
            old.login
        )),
        _ => Ok((None, None)),
    }
}

async fn find_backup_gist_id(token: &str) -> Result<Option<String>, String> {
    let mut page = 1;
    loop {
        let (status, json) = curl_json(
            "GET",
            &format!("https://api.github.com/gists?per_page=100&page={page}"),
            Some(token),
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

#[tauri::command]
pub fn github_status() -> GitHubStatus {
    match load_auth() {
        Some(auth) => GitHubStatus::from_stored(&auth),
        None => GitHubStatus::logged_out(),
    }
}

#[tauri::command]
pub async fn github_start_device_flow(client_id: String) -> Result<DeviceCodeInfo, String> {
    let cid = client_id.trim();
    if cid.is_empty() {
        return Err("请先填写 GitHub OAuth Client ID".to_string());
    }

    let body = serde_json::json!({
        "client_id": cid,
        "scope": "gist read:user"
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
pub async fn github_poll_device_flow(
    client_id: String,
    device_code: String,
) -> Result<DevicePollResult, String> {
    let body = serde_json::json!({
        "client_id": client_id.trim(),
        "device_code": device_code.trim(),
        "grant_type": "urn:ietf:params:oauth:grant-type:device_code"
    })
    .to_string();

    let (_, json) = curl_json(
        "POST",
        "https://github.com/login/oauth/access_token",
        None,
        Some(&body),
    )
    .await?;

    if let Some(token) = json.get("access_token").and_then(|v| v.as_str()) {
        let account = fetch_and_save_user(token.to_string()).await?;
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
pub fn github_logout() -> Result<(), String> {
    let path = auth_file_path()?;
    if path.exists() {
        fs::remove_file(path).map_err(|e| format!("清除 GitHub 登录状态失败: {e}"))?;
    }
    crate::logger::log_info("GITHUB", "已退出 GitHub 登录");
    Ok(())
}

#[tauri::command]
pub async fn github_backup_sessions(
    custom_groups: Vec<String>,
) -> Result<GitHubBackupResult, String> {
    let mut auth = load_auth().ok_or_else(|| "请先登录 GitHub".to_string())?;
    let sessions = load_raw_sessions()?;
    let session_count = sessions.len();
    let now = now_unix_sec();

    let payload = BackupPayload {
        version: 1,
        updated_at: now,
        custom_groups,
        sessions,
    };
    let content =
        serde_json::to_string_pretty(&payload).map_err(|e| format!("序列化备份数据失败: {e}"))?;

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
        target_id = find_backup_gist_id(&auth.token).await?;
    }

    let (status, json) = if let Some(ref id) = target_id {
        let url = format!("https://api.github.com/gists/{id}");
        let res = curl_json("PATCH", &url, Some(&auth.token), Some(&gist_body)).await?;
        if res.0 == 404 {
            curl_json(
                "POST",
                "https://api.github.com/gists",
                Some(&auth.token),
                Some(&gist_body),
            )
            .await?
        } else {
            res
        }
    } else {
        curl_json(
            "POST",
            "https://api.github.com/gists",
            Some(&auth.token),
            Some(&gist_body),
        )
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
    save_auth(&auth)?;
    crate::logger::log_info(
        "GITHUB",
        &format!("已备份 {session_count} 个会话到私有 Gist"),
    );

    Ok(GitHubBackupResult {
        account: GitHubStatus::from_stored(&auth),
        session_count,
    })
}

#[tauri::command]
pub async fn github_restore_sessions(
    state: State<'_, MasterKeyState>,
) -> Result<GitHubRestoreResult, String> {
    let mut auth = load_auth().ok_or_else(|| "请先登录 GitHub".to_string())?;
    let mut target_id = auth.gist_id.clone();
    if target_id.is_none() {
        target_id = find_backup_gist_id(&auth.token).await?;
    }
    let Some(gist_id) = target_id else {
        return Err("未在 GitHub 找到 ShellX 云备份记录".to_string());
    };

    let url = format!("https://api.github.com/gists/{gist_id}");
    let (status, json) = curl_json("GET", &url, Some(&auth.token), None).await?;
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

    let payload: BackupPayload =
        serde_json::from_str(content).map_err(|e| format!("解析云端备份数据失败: {e}"))?;

    save_raw_sessions(&payload.sessions)?;
    auth.gist_id = Some(gist_id);
    save_auth(&auth)?;

    let decrypted = list_sessions(state)?;
    crate::logger::log_info(
        "GITHUB",
        &format!("已从云端恢复 {} 个会话", decrypted.len()),
    );

    Ok(GitHubRestoreResult {
        sessions: decrypted,
        custom_groups: payload.custom_groups,
        updated_at: payload.updated_at,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn legacy() -> StoredGitHubAuth {
        serde_json::from_str(r#"{"login":"alice","avatarUrl":"","token":"gho_example","gistId":"abc","lastBackupAt":42}"#).unwrap()
    }

    #[test]
    fn switching_to_device_token_preserves_only_same_account_backup() {
        let old = legacy();
        assert_eq!(
            previous_backup(Some(&old), "Alice", true).unwrap(),
            (Some("abc".into()), Some(42))
        );
        assert!(previous_backup(Some(&old), "bob", true).is_err());
        assert_eq!(previous_backup(None, "alice", true).unwrap(), (None, None));
        assert_eq!(
            previous_backup(Some(&old), "bob", false).unwrap(),
            (None, None)
        );
    }

    #[cfg(windows)]
    #[test]
    fn independent_credentials_round_trip_without_exposing_tokens() {
        for token in ["gho_example", "github_pat_home", "github_pat_office"] {
            let mut auth = legacy();
            auth.token = token.to_string();
            let saved = serde_json::to_string(&auth).unwrap();
            assert!(saved.contains("dpapi:"));
            assert!(!saved.contains(token));
            let loaded: StoredGitHubAuth = serde_json::from_str(&saved).unwrap();
            assert_eq!(loaded.token, token);
            let status = serde_json::to_value(GitHubStatus::from_stored(&loaded)).unwrap();
            assert_eq!(status["deviceToken"], token.starts_with("github_pat_"));
            assert_eq!(status["gistId"], "abc");
            assert!(!status.to_string().contains(token));
        }
    }

    #[test]
    fn reject_injected_curl_options() {
        assert!(curl_config(Some("github_pat_a\"\nurl = bad"), None).is_err());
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
                            .contains("Authorization: Bearer github_pat_office"));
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
        let response = curl_json("PATCH", &url, Some("github_pat_office"), Some(&body))
            .await
            .unwrap();
        assert_eq!(response.0, 200);
        server.await.unwrap();
    }
}
