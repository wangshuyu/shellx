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

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionConfig {
    pub id: String,
    pub name: String,
    pub group: String,
    /// "ssh" | "ftp"
    #[serde(default = "default_protocol")]
    pub protocol: String,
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

fn sessions_file_path() -> Result<PathBuf, String> {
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

fn decrypt_sessions(mut sessions: Vec<SessionConfig>, key: Option<[u8; 32]>) -> Result<Vec<SessionConfig>, String> {
    let Some(k) = key else {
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
    save_raw_sessions(&plain_sessions)?;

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
        session.group = "默认分组".to_string();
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
    Ok(sessions)
}
