//! Keep the previous on-disk representation (including encrypted credentials).
use crate::settings::{app_config_dir, AppSettings};
use crate::store::SessionConfig;
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::Write,
    path::Path,
    sync::{Mutex, MutexGuard},
};

const PENDING: &str = "restore-pending.json";
const PREVIOUS: &str = "restore-previous.json";
static WRITES: Mutex<()> = Mutex::new(());

pub fn lock() -> Result<MutexGuard<'static, ()>, String> {
    let guard = WRITES.lock().map_err(|_| "配置锁异常")?;
    if app_config_dir()?
        .join(PENDING)
        .try_exists()
        .map_err(|e| e.to_string())?
    {
        return Err("上次恢复未完成，请重启 ShellX 以回滚".into());
    }
    Ok(guard)
}

fn remove(path: &Path) -> Result<(), String> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("删除恢复文件失败: {e}")),
    }
}

// A snapshot made before enabling/changing the master password must not outlive that key.
pub fn forget_snapshot() -> Result<(), String> {
    remove(&app_config_dir()?.join(PREVIOUS))
}

pub(crate) fn replace(path: &Path, data: &[u8]) -> Result<(), String> {
    let temp = path.with_extension(uuid::Uuid::new_v4().to_string());
    let mut file = fs::File::create_new(&temp).map_err(|e| e.to_string())?;
    let result = file.write_all(data).and_then(|_| file.sync_all());
    drop(file);
    result.and_then(|_| fs::rename(&temp, path)).map_err(|e| {
        let _ = fs::remove_file(temp);
        format!("写入 {} 失败: {e}", path.display())
    })
}

fn read(path: &Path) -> Result<Option<String>, String> {
    match fs::read_to_string(path) {
        Ok(text) => Ok(Some(text)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("读取 {} 失败: {e}", path.display())),
    }
}

#[derive(Serialize, Deserialize)]
struct Snapshot {
    #[serde(default)]
    master: Option<String>,
    #[serde(default)]
    changing_key: bool,
    sessions: Option<String>,
    settings: Option<String>,
}

pub fn recover(dir: &Path) -> Result<(), String> {
    let pending = dir.join(PENDING);
    let Some(text) = read(&pending)? else {
        return Ok(());
    };
    let snapshot: Snapshot =
        serde_json::from_str(&text).map_err(|e| format!("恢复快照损坏: {e}"))?;
    for (name, content) in [
        ("sessions.json", snapshot.sessions),
        ("settings.json", snapshot.settings),
    ] {
        let path = dir.join(name);
        match content {
            Some(text) => replace(&path, text.as_bytes())?,
            None => remove(&path)?,
        }
    }
    if snapshot.changing_key {
        write_optional(&dir.join("master_key.json"), snapshot.master.as_deref())?;
    }
    remove(&pending)
}

fn write_optional(path: &Path, text: Option<&str>) -> Result<(), String> {
    match text {
        Some(value) => replace(path, value.as_bytes()),
        None => remove(path),
    }
}

pub fn write_json<T: serde::de::DeserializeOwned>(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(old) = read(path)? {
        serde_json::from_str::<T>(&old)
            .map_err(|_| format!("配置损坏，已停止覆盖 {}", path.display()))?;
        if bytes == old.as_bytes() {
            return Ok(());
        }
        replace(&path.with_extension("json.bak"), old.as_bytes())?;
    }
    replace(path, bytes)
}

fn repair<T: serde::de::DeserializeOwned>(path: &Path) -> Result<(), String> {
    if read(path)?.is_some_and(|s| serde_json::from_str::<T>(&s).is_ok()) {
        return Ok(());
    }
    if let Some(old) = read(&path.with_extension("json.bak"))? {
        serde_json::from_str::<T>(&old).map_err(|_| format!("配置备份损坏: {}", path.display()))?;
        if let Some(broken) = read(path)? {
            replace(&path.with_extension("json.damaged"), broken.as_bytes())?;
        }
        replace(path, old.as_bytes())?;
    }
    Ok(())
}

pub fn startup(dir: &Path) -> Result<(), String> {
    recover(dir)?;
    repair::<Vec<SessionConfig>>(&dir.join("sessions.json"))?;
    repair::<AppSettings>(&dir.join("settings.json"))
}

// The journal also covers master password changes. Never retain old plaintext
// copies after enabling protection or changing the key.
pub fn change_key(
    dir: &Path,
    sessions: &[SessionConfig],
    master: Option<&str>,
) -> Result<(), String> {
    let snapshot = Snapshot {
        changing_key: true,
        master: read(&dir.join("master_key.json"))?,
        sessions: read(&dir.join("sessions.json"))?,
        settings: read(&dir.join("settings.json"))?,
    };
    forget_snapshot()?;
    remove(&dir.join("sessions.json.bak"))?;
    remove(&dir.join("sessions.json.damaged"))?;
    let pending = dir.join(PENDING);
    replace(
        &pending,
        &serde_json::to_vec(&snapshot).map_err(|e| e.to_string())?,
    )?;
    let result = (|| {
        let bytes = serde_json::to_vec_pretty(sessions).map_err(|e| e.to_string())?;
        replace(&dir.join("sessions.json"), &bytes)?;
        write_optional(&dir.join("master_key.json"), master)?;
        remove(&pending)
    })();
    if let Err(error) = result {
        recover(dir)?;
        return Err(error);
    }
    Ok(())
}

pub fn settings(dir: &Path) -> Result<AppSettings, String> {
    match read(&dir.join("settings.json"))? {
        Some(text) => {
            serde_json::from_str(&text).map_err(|e| format!("本机设置损坏，已停止恢复: {e}"))
        }
        None => Ok(AppSettings::default()),
    }
}

// Called with the write lock held, after all decryption and validation have succeeded.
pub fn commit(
    dir: &Path,
    sessions: &[SessionConfig],
    settings: &AppSettings,
    enroll: Option<(&str, &[SessionConfig])>,
    save_account: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    let session_path = dir.join("sessions.json");
    let settings_path = dir.join("settings.json");
    let mut snapshot = Snapshot {
        changing_key: enroll.is_some(),
        master: read(&dir.join("master_key.json"))?,
        sessions: read(&session_path)?,
        settings: read(&settings_path)?,
    };
    let session_json = serde_json::to_vec_pretty(sessions).map_err(|e| e.to_string())?;
    let settings_json = serde_json::to_vec_pretty(settings).map_err(|e| e.to_string())?;
    let pending = dir.join(PENDING);
    replace(
        &pending,
        &serde_json::to_vec(&snapshot).map_err(|e| e.to_string())?,
    )?;
    let result = (|| {
        if let Some((meta, previous)) = enroll {
            remove(&dir.join("sessions.json.bak"))?;
            remove(&dir.join("sessions.json.damaged"))?;
            replace(&dir.join("master_key.json"), meta.as_bytes())?;
            snapshot.sessions = Some(serde_json::to_string(previous).map_err(|e| e.to_string())?);
            snapshot.changing_key = false;
            snapshot.master = None;
        }
        replace(&session_path, &session_json)?;
        replace(&settings_path, &settings_json)?;
        replace(
            &dir.join(PREVIOUS),
            &serde_json::to_vec(&snapshot).map_err(|e| e.to_string())?,
        )?;
        save_account()?;
        remove(&pending)
    })();
    if let Err(error) = result {
        recover(dir).map_err(|e| {
            format!(
                "{error}，回滚失败: {e}，请保留 {} 并重启",
                pending.display()
            )
        })?;
        return Err(format!("{error}，已回滚本机会话和设置"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rollback_and_restart_restore_exact_originals() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        fs::create_dir(&dir).unwrap();
        fs::write(dir.join("sessions.json"), " [ ] ").unwrap();
        let result = commit(&dir, &[], &AppSettings::default(), None, || {
            Err("account".into())
        });
        assert!(result.unwrap_err().contains("已回滚"));
        assert_eq!(read(&dir.join("sessions.json")).unwrap().unwrap(), " [ ] ");
        assert!(!dir.join("settings.json").exists());
        commit(&dir, &[], &AppSettings::default(), None, || Ok(())).unwrap();
        assert!(dir.join(PREVIOUS).exists());
        fs::rename(dir.join(PREVIOUS), dir.join(PENDING)).unwrap();
        recover(&dir).unwrap();
        recover(&dir).unwrap();
        assert_eq!(read(&dir.join("sessions.json")).unwrap().unwrap(), " [ ] ");
        assert!(!dir.join("settings.json").exists());
        fs::remove_dir_all(dir).unwrap();
    }
}

#[cfg(test)]
#[test]
fn damaged_json_recovers_from_valid_backup() {
    let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
    fs::create_dir(&dir).unwrap();
    let path = dir.join("sessions.json");
    write_json::<Vec<SessionConfig>>(&path, b"[]").unwrap();
    write_json::<Vec<SessionConfig>>(&path, b"[ ]").unwrap();
    fs::write(&path, "broken").unwrap();
    assert!(write_json::<Vec<SessionConfig>>(&path, b"[]").is_err());
    startup(&dir).unwrap();
    assert_eq!(fs::read_to_string(&path).unwrap(), "[]");
    assert_eq!(
        fs::read_to_string(path.with_extension("json.damaged")).unwrap(),
        "broken"
    );
    fs::remove_dir_all(dir).unwrap();
}
