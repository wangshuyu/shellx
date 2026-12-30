use crate::settings::app_config_dir;
use base64::{engine::general_purpose::STANDARD, Engine};
use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM};
use ring::digest;
use ring::pbkdf2;
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use std::fs;
use std::num::NonZeroU32;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tauri::State;
use uuid::Uuid;
use zeroize::{Zeroize, Zeroizing};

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
pub(crate) struct MasterKeyMeta {
    pub salt: String,
    verifier: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wrapped_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) recovery: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MasterPasswordStatus {
    pub enabled: bool,
    pub unlocked: bool,
    pub backup_ready: bool,
}

#[derive(Clone, Default)]
pub struct MasterKeyState {
    pub locked: Arc<std::sync::atomic::AtomicBool>,
    pub lock_pending: Arc<std::sync::atomic::AtomicBool>,
    pub key: Arc<Mutex<Option<[u8; 32]>>>,
}

pub(crate) fn sessions_file_path() -> Result<PathBuf, String> {
    Ok(app_config_dir()?.join("sessions.json"))
}

fn master_key_meta_path() -> Result<PathBuf, String> {
    Ok(app_config_dir()?.join("master_key.json"))
}

pub(crate) fn load_master_meta() -> Result<Option<MasterKeyMeta>, String> {
    match fs::read(master_key_meta_path()?) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map(Some)
            .map_err(|_| "主控密码配置损坏".into()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("读取主控密码配置失败: {e}")),
    }
}

fn random<const N: usize>() -> Result<[u8; N], String> {
    let mut bytes = [0; N];
    SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| "生成随机数据失败")?;
    Ok(bytes)
}

fn strong(password: &str) -> Result<(), String> {
    if password.trim().chars().count() < 8 {
        return Err("新主控密码至少需要 8 个字符".into());
    }
    Ok(())
}

// The v3 envelope fixes the parameters, so an untrusted backup cannot choose resource limits.
fn wrapping_key(password: &str, salt: &[u8]) -> Result<Zeroizing<[u8; 32]>, String> {
    let mut key = Zeroizing::new([0; 32]);
    let params = argon2::Params::new(32768, 3, 1, Some(32)).map_err(|e| e.to_string())?;
    argon2::Argon2::new(argon2::Algorithm::Argon2id, argon2::Version::V0x13, params)
        .hash_password_into(password.as_bytes(), salt, key.as_mut())
        .map_err(|e| e.to_string())?;
    Ok(key)
}

fn unwrap_key(wrapping: &[u8; 32], value: &str) -> Result<[u8; 32], String> {
    if !value.starts_with(ENC_PREFIX) {
        return Err("密钥格式无效".into());
    }
    let encoded =
        Zeroizing::new(decrypt_secret(wrapping, value).map_err(|_| "密码错误或密钥损坏")?);
    STANDARD
        .decode(encoded.as_bytes())
        .ok()
        .and_then(|v| v.try_into().ok())
        .ok_or_else(|| "密钥格式无效".into())
}

impl MasterKeyMeta {
    pub fn new(password: &str, key: &[u8; 32]) -> Result<Self, String> {
        strong(password)?;
        let salt = random::<16>()?;
        let wrapping = wrapping_key(password, &salt)?;
        Ok(Self {
            salt: STANDARD.encode(salt),
            verifier: compute_verifier(key),
            wrapped_key: Some(encrypt_secret(
                &wrapping,
                &Zeroizing::new(STANDARD.encode(key)),
            )?),
            recovery: None,
        })
    }
    pub fn open(&self, password: &str) -> Result<[u8; 32], String> {
        let salt: [u8; 16] = STANDARD
            .decode(&self.salt)
            .ok()
            .and_then(|v| v.try_into().ok())
            .ok_or("主控密码配置损坏")?;
        let key = match &self.wrapped_key {
            Some(encrypted) => unwrap_key(&*wrapping_key(password, &salt)?, encrypted)?,
            None => derive_key(password, &salt),
        };
        if compute_verifier(&key) != self.verifier {
            return Err("主控密码错误".into());
        }
        Ok(key)
    }
    pub fn encode(&self) -> Result<String, String> {
        serde_json::to_string_pretty(self).map_err(|e| e.to_string())
    }
}

impl MasterKeyState {
    pub fn set(&self, next: Option<[u8; 32]>) -> Result<(), String> {
        let mut key = self.key.lock().map_err(|_| "密钥锁异常")?;
        key.zeroize();
        *key = next;
        self.locked
            .store(false, std::sync::atomic::Ordering::Release);
        Ok(())
    }
    pub fn unlocked(&self) -> bool {
        self.key.lock().is_ok_and(|k| k.is_some())
    }
}

pub(crate) fn derive_key(password: &str, salt: &[u8]) -> [u8; 32] {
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

pub(crate) fn encrypt_secret(key_bytes: &[u8; 32], plaintext: &str) -> Result<String, String> {
    let rng = SystemRandom::new();
    let mut nonce_bytes = [0u8; 12];
    rng.fill(&mut nonce_bytes)
        .map_err(|_| "生成随机 Nonce 失败".to_string())?;
    let unbound =
        UnboundKey::new(&AES_256_GCM, key_bytes).map_err(|_| "初始化加密密钥失败".to_string())?;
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

pub(crate) fn decrypt_secret(key_bytes: &[u8; 32], value: &str) -> Result<String, String> {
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
    let unbound =
        UnboundKey::new(&AES_256_GCM, key_bytes).map_err(|_| "初始化解密密钥失败".to_string())?;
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
        return Err("会话文件内容为空，已停止覆盖，请检查本机备份".into());
    }
    serde_json::from_str(&text).map_err(|e| format!("解析会话配置失败: {e}"))
}

pub(crate) fn save_raw_sessions(sessions: &[SessionConfig]) -> Result<(), String> {
    let path = sessions_file_path()?;
    let text =
        serde_json::to_string_pretty(sessions).map_err(|e| format!("序列化会话配置失败: {e}"))?;
    crate::restore::write_json::<Vec<SessionConfig>>(&path, text.as_bytes())
}

pub(crate) fn active_key(state: &MasterKeyState) -> Result<Option<[u8; 32]>, String> {
    let meta = load_master_meta()?;
    let guard = state.key.lock().map_err(|_| "密钥锁异常".to_string())?;
    match (meta, *guard) {
        (Some(_), None) => Err("主控密码未解锁".into()),
        (Some(meta), Some(k)) if compute_verifier(&k) == meta.verifier => Ok(Some(k)),
        (None, None) => Ok(None),
        _ => Err("主控密码配置已变化，请重启并重新解锁".into()),
    }
}

fn local_jump_passwords(sessions: &mut [SessionConfig], protect: bool) -> Result<(), String> {
    for session in sessions.iter_mut().filter(|s| s.protocol == "jumpserver") {
        let Some(password) = session.password.as_mut().filter(|p| !p.is_empty()) else {
            continue;
        };
        #[cfg(windows)]
        {
            use crate::github::protected_token::dpapi;
            use base64::engine::general_purpose::STANDARD;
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
        if protect {
            return Err("请先开启主控密码再记住堡垒机密码".into());
        }
    }
    Ok(())
}

pub(crate) fn decrypt_sessions(
    mut sessions: Vec<SessionConfig>,
    key: Option<[u8; 32]>,
) -> Result<Vec<SessionConfig>, String> {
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

pub(crate) fn encrypt_sessions(
    mut sessions: Vec<SessionConfig>,
    key: Option<[u8; 32]>,
) -> Result<Vec<SessionConfig>, String> {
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
pub fn master_password_status(
    state: State<'_, MasterKeyState>,
) -> Result<MasterPasswordStatus, String> {
    let meta = load_master_meta()?;
    let enabled = meta.is_some();
    Ok(MasterPasswordStatus {
        enabled,
        unlocked: !enabled || state.unlocked(),
        backup_ready: meta.is_some_and(|m| m.wrapped_key.is_some()),
    })
}

async fn key_operation<T: Send + 'static>(
    operation: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    // Blocking workers do not inherit the test task's isolated config directory.
    #[cfg(test)]
    let dir = crate::settings::TEST_CONFIG.with(Clone::clone);
    #[cfg(test)]
    let operation = move || crate::settings::TEST_CONFIG.sync_scope(dir, operation);
    tokio::task::spawn_blocking(operation)
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn unlock_master_password(
    state: State<'_, MasterKeyState>,
    password: String,
) -> Result<(), String> {
    let state = state.inner().clone();
    key_operation(move || {
        let _guard = crate::restore::lock()?;
        let Some(meta) = load_master_meta()? else {
            return Ok(());
        };
        let password = Zeroizing::new(password);
        let key = meta.open(&password)?;
        if meta.wrapped_key.is_none() && strong(&password).is_ok() {
            // Preserve the original data key so existing encrypted sessions and v1 backups remain readable.
            let updated = MasterKeyMeta::new(&password, &key)?;
            crate::restore::replace(&master_key_meta_path()?, updated.encode()?.as_bytes())?;
        }
        state.set(Some(key))
    })
    .await
}

#[tauri::command]
pub async fn set_master_password(
    state: State<'_, MasterKeyState>,
    current_password: Option<String>,
    new_password: String,
) -> Result<(), String> {
    let state = state.inner().clone();
    key_operation(move || {
        let _guard = crate::restore::lock()?;
        let new_password = Zeroizing::new(new_password);
        strong(&new_password)?;
        let old_key = load_master_meta()?
            .map(|m| m.open(&Zeroizing::new(current_password.unwrap_or_default())))
            .transpose()?;
        let plain = decrypt_sessions(load_raw_sessions()?, old_key)?;
        let key = random::<32>()?;
        let meta = MasterKeyMeta::new(&new_password, &key)?;
        let stored = encrypt_sessions(plain, Some(key))?;
        crate::restore::change_key(&app_config_dir()?, &stored, Some(&meta.encode()?))?;
        state.set(Some(key))
    })
    .await
}

#[tauri::command]
pub async fn remove_master_password(
    state: State<'_, MasterKeyState>,
    current_password: String,
) -> Result<(), String> {
    let state = state.inner().clone();
    key_operation(move || {
        let _guard = crate::restore::lock()?;
        let Some(meta) = load_master_meta()? else {
            return Ok(());
        };
        let key = meta.open(&Zeroizing::new(current_password))?;
        let plain = decrypt_sessions(load_raw_sessions()?, Some(key))?;
        crate::restore::change_key(&app_config_dir()?, &encrypt_sessions(plain, None)?, None)?;
        state.set(None)
    })
    .await
}

#[tauri::command]
pub async fn create_recovery_key(
    state: State<'_, MasterKeyState>,
    password: String,
) -> Result<String, String> {
    let state = state.inner().clone();
    key_operation(move || {
        let _guard = crate::restore::lock()?;
        let mut meta = load_master_meta()?.ok_or("请先设置主控密码")?;
        let key = active_key(&state)?.ok_or("请先解锁")?;
        meta.open(&Zeroizing::new(password))?;
        let recovery = Zeroizing::new(random::<32>()?);
        meta.recovery = Some(encrypt_secret(
            &recovery,
            &Zeroizing::new(STANDARD.encode(key)),
        )?);
        crate::restore::replace(&master_key_meta_path()?, meta.encode()?.as_bytes())?;
        Ok(STANDARD.encode(*recovery))
    })
    .await
}

#[tauri::command]
pub async fn recover_master_password(
    state: State<'_, MasterKeyState>,
    recovery: String,
    new_password: String,
) -> Result<(), String> {
    let state = state.inner().clone();
    key_operation(move || {
        let _guard = crate::restore::lock()?;
        let meta = load_master_meta()?.ok_or("本机尚未设置主控密码")?;
        let recovery = Zeroizing::new(recovery);
        let bytes: [u8; 32] = STANDARD
            .decode(recovery.trim())
            .ok()
            .and_then(|v| v.try_into().ok())
            .ok_or("恢复密钥无效")?;
        let key = unwrap_key(
            &Zeroizing::new(bytes),
            meta.recovery.as_deref().ok_or("本机未设置恢复密钥")?,
        )?;
        if compute_verifier(&key) != meta.verifier {
            return Err("恢复密钥无效".into());
        }
        let new_key = random::<32>()?;
        let next = MasterKeyMeta::new(&Zeroizing::new(new_password), &new_key)?;
        let plain = decrypt_sessions(load_raw_sessions()?, Some(key))?;
        let stored = encrypt_sessions(plain, Some(new_key))?;
        crate::restore::change_key(&app_config_dir()?, &stored, Some(&next.encode()?))?;
        state.set(Some(new_key))
    })
    .await
}

#[tauri::command]
pub fn list_sessions(state: State<'_, MasterKeyState>) -> Result<Vec<SessionConfig>, String> {
    let _guard = crate::restore::lock()?;
    let key = active_key(&state)?;
    decrypt_sessions(load_raw_sessions()?, key)
}

#[tauri::command]
pub fn import_sessions(
    state: State<'_, MasterKeyState>,
    incoming: Vec<SessionConfig>,
) -> Result<Vec<SessionConfig>, String> {
    let _guard = crate::restore::lock()?;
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
    let _guard = crate::restore::lock()?;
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
    let _guard = crate::restore::lock()?;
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
    let source = sessions
        .iter()
        .position(|s| s.id == id)
        .ok_or("会话不存在")?;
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
        None => sessions
            .iter()
            .rposition(in_group)
            .map_or(sessions.len(), |i| i + 1),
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
    let _guard = crate::restore::lock()?;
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
    let _guard = crate::restore::lock()?;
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
            save_raw_sessions(&original).map_err(|e| format!("{error}，回滚会话失败: {e}"))?;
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
            assert!(!serde_json::to_string(&stored)
                .unwrap()
                .contains("sample-test-only"));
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

#[cfg(test)]
mod password_tests {
    use super::*;
    #[test]
    fn count_characters_not_bytes() {
        assert!(strong("1234567").is_err());
        assert!(strong("12345678").is_ok());
        assert!(strong(" 密码只有七个字 ").is_err());
        assert!(strong("中文密码共八个字").is_ok());
    }

    #[tokio::test]
    async fn legacy_password_upgrades_without_reencrypting_sessions() {
        use tauri::{
            test::{mock_builder, mock_context, noop_assets},
            Manager,
        };
        let app = mock_builder()
            .manage(MasterKeyState::default())
            .build(mock_context(noop_assets()))
            .unwrap();
        let dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
        fs::create_dir(&dir).unwrap();
        crate::settings::TEST_CONFIG.scope(dir.clone(),async{
            for pw in ["short6","longtest"]{
                let key=derive_key(pw,&[1;16]);
                let meta=serde_json::json!({"salt":STANDARD.encode([1;16]),"verifier":compute_verifier(&key)});
                fs::write(master_key_meta_path().unwrap(),meta.to_string()).unwrap();
                unlock_master_password(app.state(),pw.into()).await.unwrap();
                assert_eq!(active_key(&app.state()).unwrap(),Some(key));
                assert_eq!(master_password_status(app.state()).unwrap().backup_ready,pw.len()>=8);
            }
        }).await;
        fs::remove_dir_all(dir).unwrap();
    }
}
