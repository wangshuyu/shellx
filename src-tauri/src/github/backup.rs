use super::{BackupPayload, SessionConfig};
use crate::store::MasterKeyMeta;
use crate::store::{decrypt_secret, decrypt_sessions, derive_key, encrypt_secret};
use base64::{engine::general_purpose::STANDARD, Engine};
use ring::{digest, hmac};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Sealed {
    version: u32,
    updated_at: u64,
    salt: String,
    ciphertext: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    master: Option<MasterKeyMeta>,
}

pub(super) enum Backup {
    Legacy(BackupPayload),
    Protected(Sealed),
}

// Separate the backup envelope from the local credential encryption domain.
fn backup_key(key: &[u8; 32], salt: &str) -> [u8; 32] {
    let key = hmac::Key::new(hmac::HMAC_SHA256, key);
    hmac::sign(&key, format!("shellx-gist-v2:{salt}").as_bytes())
        .as_ref()
        .try_into()
        .unwrap()
}

fn check_salt(value: &str) -> Result<[u8; 16], String> {
    STANDARD
        .decode(value)
        .ok()
        .and_then(|bytes| bytes.try_into().ok())
        .ok_or_else(|| "备份盐值无效".to_string())
}

fn validate(data: &BackupPayload) -> Result<(), String> {
    let mut ids = HashSet::new();
    if data.updated_at == 0
        || data.sessions.iter().any(|s| {
            s.id.trim().is_empty()
                || !ids.insert(&s.id)
                || !matches!(s.protocol.as_str(), "ssh" | "ftp" | "jumpserver")
        })
    {
        return Err("备份时间、会话编号或协议无效，已停止恢复".into());
    }
    Ok(())
}

impl Backup {
    pub(super) fn protected(
        mut data: BackupPayload,
        key: [u8; 32],
        mut meta: MasterKeyMeta,
    ) -> Result<Self, String> {
        validate(&data)?;
        if meta.wrapped_key.is_none() {
            return Err("请先在设置中升级主控密码（至少 8 个字符）".into());
        }
        meta.recovery = None;
        data.version = 3;
        let json = serde_json::to_string(&data).map_err(|e| e.to_string())?;
        let context = format!("v3:{}", meta.encode()?);
        Ok(Self::Protected(Sealed {
            version: 3,
            updated_at: data.updated_at,
            salt: meta.salt.clone(),
            ciphertext: encrypt_secret(&backup_key(&key, &context), &json)?,
            master: Some(meta),
        }))
    }

    pub(super) fn is_shared(&self) -> bool {
        matches!(self,Self::Protected(s) if s.version==3)
    }

    pub(super) fn legacy_plain(&self) -> bool {
        matches!(self,Self::Legacy(b) if b.sessions.iter().flat_map(|s|[&s.password,&s.passphrase]).flatten().any(|p| !p.is_empty() && !p.starts_with("enc:")) || b.commands.is_some())
    }

    // A successful first restore adopts the source envelope, never the password itself.
    pub(super) fn enrollment(
        &self,
        password: &str,
    ) -> Result<Option<(MasterKeyMeta, [u8; 32])>, String> {
        let Self::Protected(sealed) = self else {
            return Ok(None);
        };
        if let Some(meta) = &sealed.master {
            let key = meta.open(password)?;
            return Ok(Some((meta.clone(), key)));
        }
        let key = derive_key(password, &check_salt(&sealed.salt)?);
        Ok(Some((MasterKeyMeta::new(password, &key)?, key)))
    }

    #[cfg(test)]
    pub(super) fn create(
        mut data: BackupPayload,
        key: Option<[u8; 32]>,
        salt: Option<String>,
    ) -> Result<Self, String> {
        validate(&data)?;
        match (key, salt) {
            (None, None) => Ok(Self::Legacy(data)),
            (Some(key), Some(salt)) => {
                check_salt(&salt)?;
                data.version = 2;
                let json = serde_json::to_string(&data).map_err(|e| e.to_string())?;
                Ok(Self::Protected(Sealed {
                    version: 2,
                    master: None,
                    updated_at: data.updated_at,
                    ciphertext: encrypt_secret(&backup_key(&key, &salt), &json)?,
                    salt,
                }))
            }
            _ => Err("主控密码状态已变化，请重新解锁".into()),
        }
    }

    pub(super) fn encode(&self) -> Result<String, String> {
        match self {
            Self::Legacy(data) => serde_json::to_string_pretty(data),
            Self::Protected(sealed) => serde_json::to_string_pretty(sealed),
        }
        .map_err(|e| format!("序列化备份数据失败: {e}"))
    }

    pub(super) fn parse(content: &str) -> Result<Self, String> {
        #[derive(Deserialize)]
        struct Header {
            version: u32,
        }
        let invalid = |e| format!("解析云端备份数据失败: {e}");
        match serde_json::from_str::<Header>(content)
            .map_err(invalid)?
            .version
        {
            1 => {
                let data: BackupPayload = serde_json::from_str(content).map_err(invalid)?;
                validate(&data)?;
                Ok(Self::Legacy(data))
            }
            2 | 3 => {
                let sealed: Sealed = serde_json::from_str(content).map_err(invalid)?;
                check_salt(&sealed.salt)?;
                match (&sealed.master, sealed.version) {
                    (Some(meta), 3)
                        if meta.salt == sealed.salt
                            && meta.wrapped_key.is_some()
                            && meta.recovery.is_none() => {}
                    (None, 2) => {}
                    _ => return Err("密钥元数据与备份版本不符".into()),
                }
                if !sealed.ciphertext.starts_with("enc:") || sealed.updated_at == 0 {
                    return Err("加密备份格式无效".into());
                }
                Ok(Self::Protected(sealed))
            }
            _ => Err("不支持此备份版本，请先更新 ShellX".into()),
        }
    }

    pub(super) fn revision(&self) -> Result<String, String> {
        Ok(STANDARD.encode(digest::digest(&digest::SHA256, self.encode()?.as_bytes())))
    }

    pub(super) fn time(&self) -> u64 {
        match self {
            Self::Legacy(data) => data.updated_at,
            Self::Protected(s) => s.updated_at,
        }
    }

    // Local ciphertext changes on re-encryption. Remember the exact pair, never a plaintext password hash.
    pub(super) fn fingerprint(
        &self,
        sessions: &[SessionConfig],
        groups: &[String],
        settings: &crate::settings::AppSettings,
    ) -> Result<Option<String>, String> {
        let Self::Protected(sealed) = self else {
            return Ok(None);
        };
        let bytes = serde_json::to_vec(&(
            sealed,
            sessions,
            groups,
            &settings.favorites,
            &settings.favorite_asset_names,
        ))
        .map_err(|e| e.to_string())?;
        Ok(Some(
            STANDARD.encode(digest::digest(&digest::SHA256, &bytes)),
        ))
    }

    pub(super) fn open(
        &self,
        local: Option<[u8; 32]>,
        password: Option<&str>,
    ) -> Result<BackupPayload, String> {
        match self {
            Self::Legacy(original) => {
                let mut data = original.clone();
                // V1 stored raw local fields, without the source device's salt.
                strip_jump(&mut data.sessions);
                let protected = data
                    .sessions
                    .iter()
                    .flat_map(|s| [&s.password, &s.passphrase])
                    .flatten()
                    .any(|v| v.starts_with("enc:"));
                if protected {
                    let msg =
                        "旧版加密备份缺少跨设备恢复所需的盐值，请在原设备升级 ShellX 并重新备份";
                    let key = local.ok_or(msg)?;
                    data.sessions = decrypt_sessions(data.sessions, Some(key)).map_err(|_| msg)?;
                }
                Ok(data)
            }
            Self::Protected(sealed) => {
                let key = match password {
                    Some(pw) => match &sealed.master {
                        Some(meta) => meta.open(pw)?,
                        None => derive_key(pw, &check_salt(&sealed.salt)?),
                    },
                    None => local.ok_or("BACKUP_PASSWORD_REQUIRED")?,
                };
                let context = match &sealed.master {
                    Some(meta) => format!("v3:{}", meta.encode()?),
                    None => sealed.salt.clone(),
                };
                let json = decrypt_secret(&backup_key(&key, &context), &sealed.ciphertext)
                    .map_err(|_| {
                        if password.is_none() {
                            "BACKUP_PASSWORD_REQUIRED"
                        } else {
                            "备份主控密码不正确或备份已损坏，本机数据未更改"
                        }
                    })?;
                let mut data: BackupPayload =
                    serde_json::from_str(&json).map_err(|_| "备份内容无效")?;
                if data.version != sealed.version || data.updated_at != sealed.updated_at {
                    return Err("备份版本或时间校验失败".into());
                }
                validate(&data)?;
                strip_jump(&mut data.sessions);
                Ok(data)
            }
        }
    }
}

pub(super) fn strip_jump(sessions: &mut [SessionConfig]) {
    for session in sessions.iter_mut().filter(|s| s.protocol == "jumpserver") {
        session.password = None;
        session.passphrase = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::encrypt_sessions;
    use serde_json::json;

    fn sample() -> BackupPayload {
        serde_json::from_value(json!({
            "version":1,"updatedAt":42, "customGroups":["prod"],
            "sessions":[{"id":"one", "name":"server", "group":"prod","host":"example.test",
              "username":"alice","authType":"password","port":22,"password":"mock-secret","passphrase":"mock-phrase"}],
            "commands":[{"name":"check","group":"","scope":"all","text":"mock-command"}]
        })).unwrap()
    }

    #[test]
    fn sealed_restore_between_different_machines() {
        let source = derive_key("source-password", &[1; 16]);
        let local = derive_key("local-password", &[2; 16]);
        let encoded = Backup::create(sample(), Some(source), Some(STANDARD.encode([1; 16])))
            .unwrap()
            .encode()
            .unwrap();
        for private in [
            "mock-secret",
            "mock-phrase",
            "mock-command",
            "source-password",
            "example.test",
        ] {
            assert!(!encoded.contains(private));
        }
        let backup = Backup::parse(&encoded).unwrap();
        assert!(backup.open(None, None).is_err());
        assert_eq!(
            backup.open(Some(local), None).unwrap_err(),
            "BACKUP_PASSWORD_REQUIRED"
        );
        assert!(backup.open(Some(local), Some("wrong")).is_err());
        assert_eq!(
            backup.open(Some(source), None).unwrap().sessions,
            sample().sessions
        );
        let result = backup.open(Some(local), Some("source-password")).unwrap();
        let stored = encrypt_sessions(result.sessions, Some(local)).unwrap();
        assert!(decrypt_sessions(stored.clone(), Some(source)).is_err());
        assert_eq!(
            decrypt_sessions(stored.clone(), Some(local)).unwrap(),
            sample().sessions
        );
        let settings = crate::settings::AppSettings::default();
        let tag = backup
            .fingerprint(&stored, &result.custom_groups, &settings)
            .unwrap();
        assert!(tag.is_some());
        assert_ne!(tag, backup.fingerprint(&stored, &[], &settings).unwrap());
        let changed = encoded.replace("\"updatedAt\": 42", "\"updatedAt\": 43");
        assert!(Backup::parse(&changed)
            .unwrap()
            .open(Some(source), None)
            .is_err());
    }

    #[test]
    fn legacy_encrypted_requires_original_key_and_legacy_plain_remains_readable() {
        let mut data = sample();
        let key = [1; 32];
        data.sessions = encrypt_sessions(data.sessions, Some(key)).unwrap();
        let old = Backup::parse(&serde_json::to_string(&data).unwrap()).unwrap();
        assert!(old.open(None, None).is_err());
        assert!(old.open(Some([2; 32]), None).is_err());
        assert_eq!(
            old.open(Some(key), None).unwrap().sessions,
            sample().sessions
        );
        let plain = Backup::create(sample(), None, None).unwrap();
        assert_eq!(plain.open(None, None).unwrap().sessions, sample().sessions);
        assert_eq!(
            plain.open(Some(key), None).unwrap().sessions,
            sample().sessions
        );
    }

    #[test]
    fn invalid_backups_are_rejected() {
        let mut data = sample();
        data.sessions.push(data.sessions[0].clone());
        assert!(Backup::parse(&serde_json::to_string(&data).unwrap()).is_err());
        assert!(Backup::parse(r#"{"version":3,"updatedAt":42,"sessions":[]}"#).is_err());
        assert!(Backup::parse(r#"{"version":2,"updatedAt":42,"sessions":[]}"#).is_err());
        assert!(Backup::parse(
            r#"{"version":2,"updatedAt":42,"salt":"bad","ciphertext":"enc:bad"}"#
        )
        .is_err());
    }
}
