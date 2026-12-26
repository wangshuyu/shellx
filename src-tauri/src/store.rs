use crate::settings::app_config_dir;
use base64::Engine;
use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM};
use ring::digest;
use ring::pbkdf2;
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use std::fs;
use std::num::NonZeroU32;
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::State;
use uuid::Uuid;

const ENC_PREFIX: &str = "enc:";
const PBKDF2_ITERS: u32 = 100_000;

fn default_protocol() -> String {
    "ssh".to_string()
}

fn default_mode() -> String {
    "shell".to_string()
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionConfig {
    pub id: String,
    pub name: String,
    pub group: String,
    /// "ssh" | "ftp" | "jumpserver"
    #[serde(default = "default_protocol")]
    pub protocol: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub jump: Option<JumpOptions>,
    /// "shell" | "sftp"
    #[serde(default = "default_mode")]
    pub default_mode: String,
    pub host: String,
    pub port: u16,
    pub username: String,
    /// "password" | "key"
    pub auth_type: String,
    pub password: Option<String>,
    pub private_key_path: Option<String>,
    pub passphrase: Option<String>,
    pub start_directory: Option<String>,
    pub start_directory_local: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JumpOptions {
    pub auto_login: bool,
    pub auto_sync: bool,
    pub graphical: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ssh_port: Option<u16>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MasterKeyMeta {
    salt: String,
    verifier: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MasterPasswordStatus {
    pub enabled: bool,
    pub unlocked: bool,
}

#[derive(Default)]
pub struct MasterKeyState {
    pub key: Mutex<Option<[u8; 32]>>,
}

pub(crate) fn sessions_file_path() -> Result<PathBuf, String> {
    Ok(app_config_dir()?.join("sessions.json"))
}

fn master_key_meta_path() -> Result<PathBuf, String> {
    Ok(app_config_dir()?.join("master_key.json"))
}

fn load_master_meta() -> Option<MasterKeyMeta> {
    let path = master_key_meta_path().ok()?;
    let text = fs::read_to_string(path).ok()?;
    serde_json::from_str(&text).ok()
}

fn derive_key(password: &str, salt: &[u8]) -> [u8; 32] {
    let mut key = [0u8; 32];
    pbkdf2::derive(
        pbkdf2::PBKDF2_HMAC_SHA256,
        NonZeroU32::new(PBKDF2_ITERS).unwrap(),
        salt,
        password.as_bytes(),
        &mut key,
    );
    key
}

fn compute_verifier(key: &[u8; 32]) -> String {
    let mut buf = Vec::with_capacity(48);
    buf.extend_from_slice(b"xdeck-master-v1:");
    buf.extend_from_slice(key);
    let hash = digest::digest(&digest::SHA256, &buf);
    base64::engine::general_purpose::STANDARD.encode(hash.as_ref())
}

fn encrypt_secret(key_bytes: &[u8; 32], plaintext: &str) -> Result<String, String> {
    let rng = SystemRandom::new();
    let mut nonce_bytes = [0u8; 12];
    rng.fill(&mut nonce_bytes)
        .map_err(|_| "生成随机 Nonce 失败".to_string())?;
    let unbound = UnboundKey::new(&AES_256_GCM, key_bytes)
        .map_err(|_| "初始化加密密钥失败".to_string())?;
    let key = LessSafeKey::new(unbound);
    let mut in_out = plaintext.as_bytes().to_vec();
    key.seal_in_place_append_tag(
        Nonce::assume_unique_for_key(nonce_bytes),
        Aad::empty(),
        &mut in_out,
    )
    .map_err(|_| "加密敏感字段失败".to_string())?;
    let mut combined = Vec::with_capacity(12 + in_out.len());
    combined.extend_from_slice(&nonce_bytes);
    combined.extend_from_slice(&in_out);
    Ok(format!(
        "{ENC_PREFIX}{}",
        base64::engine::general_purpose::STANDARD.encode(combined)
    ))
}

fn decrypt_secret(key_bytes: &[u8; 32], value: &str) -> Result<String, String> {
    let Some(encoded) = value.strip_prefix(ENC_PREFIX) else {
        return Ok(value.to_string());
    };
    let raw = base64::engine::general_purpose::STANDARD
        .decode(encoded)
        .map_err(|_| "密文格式无效".to_string())?;
    if raw.len() < 12 + 16 {
        return Err("密文长度异常".to_string());
    }
    let nonce_bytes: [u8; 12] = raw[..12].try_into().map_err(|_| "Nonce 无效".to_string())?;
    let mut cipher = raw[12..].to_vec();
    let unbound = UnboundKey::new(&AES_256_GCM, key_bytes)
        .map_err(|_| "初始化解密密钥失败".to_string())?;
    let key = LessSafeKey::new(unbound);
    let plain = key
        .open_in_place(
            Nonce::assume_unique_for_key(nonce_bytes),
            Aad::empty(),
            &mut cipher,
        )
        .map_err(|_| "解密会话密码失败，主控密码可能不匹配".to_string())?;
    String::from_utf8(plain.to_vec()).map_err(|_| "解密结果编码无效".to_string())
}

pub(crate) fn load_raw_sessions() -> Result<Vec<SessionConfig>, String> {
    let path = sessions_file_path()?;
    if !path.exists() {
        return Ok(Vec::new());
    }
    let text = fs::read_to_string(&path).map_err(|e| format!("读取会话配置失败: {e}"))?;
    if text.trim().is_empty() {
        return Ok(Vec::new());
    }
    serde_json::from_str(&text).map_err(|e| format!("解析会话配置失败: {e}"))
}

pub(crate) fn save_raw_sessions(sessions: &[SessionConfig]) -> Result<(), String> {
    let path = sessions_file_path()?;
    let text = serde_json::to_string_pretty(sessions)
        .map_err(|e| format!("序列化会话配置失败: {e}"))?;
    fs::write(&path, text).map_err(|e| format!("写入会话配置失败: {e}"))
}

fn active_key(state: &MasterKeyState) -> Result<Option<[u8; 32]>, String> {
    let enabled = load_master_meta().is_some();
    let guard = state.key.lock().map_err(|_| "密钥锁异常".to_string())?;
    if enabled && guard.is_none() {
        return Err("主控密码未解锁".to_string());
    }
    Ok(*guard)
}

fn local_jump_passwords(sessions: &mut [SessionConfig], protect: bool) -> Result<(), String> {
    for session in sessions.iter_mut().filter(|s| s.protocol == "jumpserver") {
        let Some(password) = session.password.as_mut().filter(|p| !p.is_empty()) else { continue };
        #[cfg(windows)]
        {
            use base64::engine::general_purpose::STANDARD;
            use crate::github::protected_token::dpapi;
            if protect {
                let bytes = dpapi(password.as_bytes(), true).map_err(|e| e.to_string())?;
                *password = format!("dpapi:{}", STANDARD.encode(bytes));
            } else if let Some(encoded) = password.strip_prefix("dpapi:") {
                let bytes = STANDARD.decode(encoded).map_err(|e| e.to_string())?;
                *password = String::from_utf8(dpapi(&bytes, false).map_err(|e| e.to_string())?)
                    .map_err(|e| e.to_string())?;
            }
        }
        #[cfg(not(windows))]
        if protect { return Err("请先开启主控密码再记住堡垒机密码".into()); }
    }
    Ok(())
}

fn decrypt_sessions(mut sessions: Vec<SessionConfig>, key: Option<[u8; 32]>) -> Result<Vec<SessionConfig>, String> {
    let Some(k) = key else {
        local_jump_passwords(&mut sessions, false)?;
        return Ok(sessions);
    };
    for s in &mut sessions {
        if let Some(pw) = s.password.as_deref() {
            s.password = Some(decrypt_secret(&k, pw)?);
        }
        if let Some(pp) = s.passphrase.as_deref() {
            s.passphrase = Some(decrypt_secret(&k, pp)?);
        }
    }
    Ok(sessions)
}

fn encrypt_sessions(mut sessions: Vec<SessionConfig>, key: Option<[u8; 32]>) -> Result<Vec<SessionConfig>, String> {
    let Some(k) = key else {
        local_jump_passwords(&mut sessions, true)?;
        return Ok(sessions);
    };
    for s in &mut sessions {
        if let Some(pw) = s.password.as_deref() {
            if !pw.is_empty() {
                s.password = Some(encrypt_secret(&k, pw)?);
            }
        }
        if let Some(pp) = s.passphrase.as_deref() {
            if !pp.is_empty() {
                s.passphrase = Some(encrypt_secret(&k, pp)?);
            }
        }
    }
    Ok(sessions)
}

#[tauri::command]
pub fn master_password_status(state: State<'_, MasterKeyState>) -> Result<MasterPasswordStatus, String> {
    let enabled = load_master_meta().is_some();
    let unlocked = !enabled || state.key.lock().map_err(|_| "密钥锁异常".to_string())?.is_some();
    Ok(MasterPasswordStatus { enabled, unlocked })
}

#[tauri::command]
pub fn unlock_master_password(
    state: State<'_, MasterKeyState>,
    password: String,
) -> Result<(), String> {
    let Some(meta) = load_master_meta() else {
        return Ok(());
    };
    let salt = base64::engine::general_purpose::STANDARD
        .decode(&meta.salt)
        .map_err(|_| "主控密码配置损坏".to_string())?;
    let derived = derive_key(&password, &salt);
    if compute_verifier(&derived) != meta.verifier {
        return Err("主控密码错误".to_string());
    }
    *state.key.lock().map_err(|_| "密钥锁异常".to_string())? = Some(derived);
    crate::logger::log_info("SECURITY", "主控密码解锁成功");
    Ok(())
}

#[tauri::command]
pub fn set_master_password(
    state: State<'_, MasterKeyState>,
    current_password: Option<String>,
    new_password: String,
) -> Result<(), String> {
    if new_password.trim().len() < 6 {
        return Err("主控密码长度不能少于 6 位".to_string());
    }

    let old_key = if let Some(meta) = load_master_meta() {
        let cur = current_password.unwrap_or_default();
        let salt = base64::engine::general_purpose::STANDARD
            .decode(&meta.salt)
            .map_err(|_| "主控密码配置损坏".to_string())?;
        let derived = derive_key(&cur, &salt);
        if compute_verifier(&derived) != meta.verifier {
            return Err("当前主控密码错误".to_string());
        }
        Some(derived)
    } else {
        None
    };

    let plain_sessions = decrypt_sessions(load_raw_sessions()?, old_key)?;

    let rng = SystemRandom::new();
    let mut new_salt = [0u8; 16];
    rng.fill(&mut new_salt)
        .map_err(|_| "生成随机盐失败".to_string())?;
    let new_key = derive_key(&new_password, &new_salt);
    let new_meta = MasterKeyMeta {
        salt: base64::engine::general_purpose::STANDARD.encode(new_salt),
        verifier: compute_verifier(&new_key),
    };

    let encrypted_sessions = encrypt_sessions(plain_sessions, Some(new_key))?;
    save_raw_sessions(&encrypted_sessions)?;

    let meta_path = master_key_meta_path()?;
    let meta_text = serde_json::to_string_pretty(&new_meta)
        .map_err(|e| format!("序列化主控密码信息失败: {e}"))?;
    fs::write(meta_path, meta_text).map_err(|e| format!("写入主控密码信息失败: {e}"))?;

    *state.key.lock().map_err(|_| "密钥锁异常".to_string())? = Some(new_key);
    crate::logger::log_info("SECURITY", "已更新主控密码并加密会话数据");
    Ok(())
}

#[tauri::command]
pub fn remove_master_password(
    state: State<'_, MasterKeyState>,
    current_password: String,
) -> Result<(), String> {
    let Some(meta) = load_master_meta() else {
        return Ok(());
    };
    let salt = base64::engine::general_purpose::STANDARD
        .decode(&meta.salt)
        .map_err(|_| "主控密码配置损坏".to_string())?;
    let derived = derive_key(&current_password, &salt);
    if compute_verifier(&derived) != meta.verifier {
        return Err("当前主控密码错误".to_string());
    }

    let plain_sessions = decrypt_sessions(load_raw_sessions()?, Some(derived))?;
    save_raw_sessions(&encrypt_sessions(plain_sessions, None)?)?;

    let meta_path = master_key_meta_path()?;
    if meta_path.exists() {
        let _ = fs::remove_file(meta_path);
    }
    *state.key.lock().map_err(|_| "密钥锁异常".to_string())? = None;
    crate::logger::log_info("SECURITY", "已取消主控密码保护");
    Ok(())
}

#[tauri::command]
pub fn list_sessions(state: State<'_, MasterKeyState>) -> Result<Vec<SessionConfig>, String> {
    let key = active_key(&state)?;
    decrypt_sessions(load_raw_sessions()?, key)
}

#[tauri::command]
pub fn import_sessions(
    state: State<'_, MasterKeyState>,
    incoming: Vec<SessionConfig>,
) -> Result<Vec<SessionConfig>, String> {
    let key = active_key(&state)?;
    let mut sessions = decrypt_sessions(load_raw_sessions()?, key)?;
    for mut item in incoming {
        item.id = Uuid::new_v4().to_string();
        item.password = None;
        item.passphrase = None;
        item.private_key_path = None;
        sessions.push(item);
    }
    save_raw_sessions(&encrypt_sessions(sessions.clone(), key)?)?;
    Ok(sessions)
}

#[tauri::command]
pub fn upsert_session(
    state: State<'_, MasterKeyState>,
    mut session: SessionConfig,
) -> Result<Vec<SessionConfig>, String> {
    let key = active_key(&state)?;
    let mut sessions = decrypt_sessions(load_raw_sessions()?, key)?;
    if session.id.trim().is_empty() {
        session.id = Uuid::new_v4().to_string();
    }
    if session.group.trim().is_empty() {
        session.group = DEFAULT_GROUP.to_string();
    }
    if let Some(existing) = sessions.iter_mut().find(|s| s.id == session.id) {
        *existing = session;
    } else {
        sessions.push(session);
    }
    let to_save = encrypt_sessions(sessions.clone(), key)?;
    save_raw_sessions(&to_save)?;
    Ok(sessions)
}

#[tauri::command]
pub fn delete_session(
    state: State<'_, MasterKeyState>,
    id: String,
) -> Result<Vec<SessionConfig>, String> {
    let key = active_key(&state)?;
    let mut sessions = decrypt_sessions(load_raw_sessions()?, key)?;
    sessions.retain(|s| s.id != id);
    let to_save = encrypt_sessions(sessions.clone(), key)?;
    save_raw_sessions(&to_save)?;
    if let Ok(path) = crate::jump_api::cache_path(&id) {
        let _ = std::fs::remove_file(path);
    }
    Ok(sessions)
}

const DEFAULT_GROUP: &str = "默认分组";

fn place_session(
    sessions: &mut Vec<SessionConfig>,
    id: &str,
    group: &str,
    anchor_id: Option<&str>,
    after: bool,
) -> Result<(), String> {
    let source = sessions.iter().position(|s| s.id == id).ok_or("会话不存在")?;
    let in_group = |s: &SessionConfig| {
        let name = s.group.trim();
        name == group || (name.is_empty() && group == DEFAULT_GROUP)
    };
    let index = match anchor_id {
        Some(anchor) => {
            let pos = sessions
                .iter()
                .position(|s| s.id == anchor && s.id != id && in_group(s))
                .ok_or("目标会话已变更，请刷新后重试")?;
            pos + usize::from(after)
        }
        None => sessions.iter().rposition(in_group).map_or(sessions.len(), |i| i + 1),
    };
    let mut session = sessions.remove(source);
    session.group = group.to_owned();
    sessions.insert(index - usize::from(source < index), session);
    Ok(())
}

#[tauri::command]
pub fn move_session(
    state: State<'_, MasterKeyState>,
    id: String,
    group: String,
    anchor_id: Option<String>,
    after: bool,
) -> Result<Vec<SessionConfig>, String> {
    let key = active_key(&state)?;
    let mut sessions = load_raw_sessions()?;
    let group = group.trim();
    if group.is_empty() {
        return Err("请选择目标文件夹".into());
    }
    place_session(&mut sessions, &id, group, anchor_id.as_deref(), after)?;
    let updated = decrypt_sessions(sessions.clone(), key)?;
    save_raw_sessions(&sessions)?;
    Ok(updated)
}

fn edit_group(
    groups: &mut Vec<String>,
    sessions: &mut [SessionConfig],
    old: Option<&str>,
    new: Option<&str>,
) -> Result<bool, String> {
    let exists = |name: &str| {
        name == DEFAULT_GROUP
            || groups.iter().any(|g| g.trim() == name)
            || sessions.iter().any(|s| s.group.trim() == name)
    };
    if let Some(name) = old {
        if name.is_empty() || name == DEFAULT_GROUP || !exists(name) {
            return Err("无法修改默认文件夹或不存在的文件夹".into());
        }
    }
    if let Some(name) = new {
        if name.is_empty() || name == "默认文件夹" || exists(name) {
            return Err("文件夹名称为空或已存在".into());
        }
    } else if old.is_none() {
        return Err("请指定文件夹".into());
    }

    let mut moved = false;
    if let Some(name) = old {
        groups.retain(|g| g.trim() != name);
        for session in sessions.iter_mut().filter(|s| s.group.trim() == name) {
            session.group = new.unwrap_or(DEFAULT_GROUP).to_owned();
            moved = true;
        }
    }
    if let Some(name) = new {
        groups.push(name.to_owned());
    }
    Ok(moved)
}

#[tauri::command]
pub fn change_group(
    state: State<'_, MasterKeyState>,
    old_name: Option<String>,
    new_name: Option<String>,
) -> Result<Vec<String>, String> {
    active_key(&state)?;
    let mut settings = crate::settings::load_settings();
    // Only group metadata changes. Keep stored secrets in their original form.
    let original = load_raw_sessions()?;
    let mut sessions = original.clone();
    let moved = edit_group(
        &mut settings.custom_groups,
        &mut sessions,
        old_name.as_deref().map(str::trim),
        new_name.as_deref().map(str::trim),
    )?;
    settings.backup_dirty = true;
    settings.groups_updated_at = chrono::Utc::now().timestamp() as u64;
    if moved {
        save_raw_sessions(&sessions)?;
    }
    if let Err(error) = crate::settings::save_settings_to_disk(&settings) {
        if moved {
            save_raw_sessions(&original)
                .map_err(|e| format!("{error}，回滚会话失败: {e}"))?;
        }
        return Err(error);
    }
    Ok(settings.custom_groups)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct XshellFileEntry {
    pub relative_path: String,
    pub data_base64: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct XshellScanResult {
    pub roots: Vec<String>,
    pub files: Vec<XshellFileEntry>,
}

fn collect_xshell_roots(base: &std::path::Path, out: &mut Vec<PathBuf>) {
    for app in ["Xshell", "Xftp"] {
        let legacy = base.join("NetSarang").join(app).join("Sessions");
        if legacy.is_dir() {
            out.push(legacy);
        }
    }
    let ns_computer = base.join("NetSarang Computer");
    if let Ok(entries) = fs::read_dir(ns_computer) {
        for entry in entries.flatten() {
            let child = entry.path();
            if !child.is_dir() {
                continue;
            }
            for candidate in [
                child.join("Xshell").join("Sessions"),
                child.join("Xftp").join("Sessions"),
                child.join("Sessions"),
            ] {
                if candidate.is_dir() {
                    out.push(candidate);
                }
            }
        }
    }
}

fn scan_xshell_dir(root: &std::path::Path, files: &mut Vec<XshellFileEntry>) {
    const MAX_FILES: usize = 2000;
    const MAX_BYTES: u64 = 2 * 1024 * 1024;
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        if files.len() >= MAX_FILES {
            break;
        }
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            if files.len() >= MAX_FILES {
                break;
            }
            let path = entry.path();
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            if meta.is_dir() {
                stack.push(path);
                continue;
            }
            if !meta.is_file() || meta.len() > MAX_BYTES {
                continue;
            }
            let is_session = path
                .extension()
                .and_then(|e| e.to_str())
                .map(|e| e.eq_ignore_ascii_case("xsh") || e.eq_ignore_ascii_case("xfp"))
                .unwrap_or(false);
            if !is_session {
                continue;
            }
            let Ok(bytes) = fs::read(&path) else {
                continue;
            };
            let rel = path
                .strip_prefix(root)
                .unwrap_or(&path)
                .to_string_lossy()
                .replace('\\', "/");
            files.push(XshellFileEntry {
                relative_path: rel,
                data_base64: base64::engine::general_purpose::STANDARD.encode(bytes),
            });
        }
    }
}

#[tauri::command]
pub fn scan_xshell_files() -> Result<XshellScanResult, String> {
    let mut bases = Vec::new();
    if let Some(doc) = dirs::document_dir() {
        bases.push(doc);
    }
    if let Some(data) = dirs::data_dir() {
        bases.push(data);
    }
    if let Some(home) = dirs::home_dir() {
        bases.push(home.join("Documents"));
        bases.push(home.join("OneDrive").join("Documents"));
        bases.push(home.join("OneDrive").join("文档"));
    }

    let mut candidates = Vec::new();
    for base in bases {
        collect_xshell_roots(&base, &mut candidates);
    }

    let mut seen = std::collections::HashSet::new();
    let mut roots = Vec::new();
    let mut files = Vec::new();
    for root in candidates {
        let key = fs::canonicalize(&root).unwrap_or_else(|_| root.clone());
        if !seen.insert(key) {
            continue;
        }
        roots.push(root.to_string_lossy().into_owned());
        scan_xshell_dir(&root, &mut files);
    }

    Ok(XshellScanResult { roots, files })
}

#[cfg(test)]
mod group_tests {
    use super::*;

    fn session(group: &str) -> SessionConfig {
        serde_json::from_value(serde_json::json!({
            "id": "1", "name": "test", "group": group, "host": "localhost",
            "port": 22, "username": "test", "authType": "password", "password": "enc:test"
        }))
        .unwrap()
    }

    #[test]
    #[cfg(windows)]
    fn jump_password_roundtrip() {
        let mut item = session("jump");
        item.protocol = "jumpserver".into();
        item.password = Some("sample-test-only".into());
        for key in [None, Some([7u8; 32])] {
            let stored = encrypt_sessions(vec![item.clone()], key).unwrap();
            assert!(!serde_json::to_string(&stored).unwrap().contains("sample-test-only"));
            assert_eq!(decrypt_sessions(stored, key).unwrap(), vec![item.clone()]);
        }
    }

    #[test]
    fn reorder_sessions_across_and_within_folders() {
        let mut sessions = vec![session("A"), session("B"), session("A"), session("A")];
        for (i, s) in sessions.iter_mut().enumerate() {
            s.id = i.to_string();
        }
        let ids = |list: &[SessionConfig]| list.iter().map(|s| s.id.clone()).collect::<Vec<_>>();
        place_session(&mut sessions, "0", "A", Some("3"), true).unwrap();
        assert_eq!(ids(&sessions), ["1", "2", "3", "0"]);
        place_session(&mut sessions, "0", "A", Some("2"), false).unwrap();
        assert_eq!(ids(&sessions), ["1", "0", "2", "3"]);
        place_session(&mut sessions, "1", "A", Some("2"), false).unwrap();
        assert_eq!(ids(&sessions), ["0", "1", "2", "3"]);
        assert_eq!(sessions[1].group, "A");
        assert_eq!(sessions[1].password.as_deref(), Some("enc:test"));
        place_session(&mut sessions, "1", "B", None, true).unwrap();
        assert_eq!(ids(&sessions), ["0", "2", "3", "1"]);
        assert!(place_session(&mut sessions, "2", "A", Some("1"), true).is_err());
        assert!(place_session(&mut sessions, "2", "A", Some("2"), true).is_err());
        assert_eq!(ids(&sessions), ["0", "2", "3", "1"]);
    }

    #[test]
    fn manage_empty_and_populated_groups() {
        let mut groups = vec![];
        let mut sessions = [session(" A "), session("A"), session("B")];
        assert!(!edit_group(&mut groups, &mut sessions, None, Some("C")).unwrap());
        assert!(!edit_group(&mut groups, &mut sessions, Some("C"), None).unwrap());
        assert!(edit_group(&mut groups, &mut sessions, Some("A"), Some("D")).unwrap());
        assert_eq!(groups, ["D"]);
        assert_eq!(sessions[0].group, "D");
        assert!(edit_group(&mut groups, &mut sessions, Some("D"), None).unwrap());
        assert!(groups.is_empty());
        assert_eq!(sessions[0].group, DEFAULT_GROUP);
        assert_eq!(sessions[1].group, DEFAULT_GROUP);
        assert_eq!(sessions[2].group, "B");
        assert_eq!(sessions[0].password.as_deref(), Some("enc:test"));
    }

    #[test]
    fn reject_invalid_changes_before_mutation() {
        let mut groups = vec!["A".to_owned()];
        let mut sessions = [session("B")];
        for (old, new) in [
            (None, Some("")),
            (Some(DEFAULT_GROUP), None),
            (Some("A"), Some("B")),
            (Some("B"), Some("A")),
            (None, Some(DEFAULT_GROUP)),
            (None, Some("默认文件夹")),
        ] {
            assert!(edit_group(&mut groups, &mut sessions, old, new).is_err());
        }
        assert_eq!(groups, ["A"]);
        assert_eq!(sessions[0].group, "B");
    }
}
