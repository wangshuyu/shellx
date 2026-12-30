//! Remote editor saves. Never open the original for writing.
use super::{read_comparison_stream, ComparisonData};
use crate::mtime;
use ring::digest::{Context, SHA256};
use russh_sftp::{
    client::SftpSession,
    protocol::{FileAttributes, OpenFlags},
};
use std::{path::Path, time::SystemTime};
use suppaftp::FtpStream;
use uuid::Uuid;

type Result<T> = std::result::Result<T, String>;
type Version = (String, u64);

fn digest() -> ComparisonData {
    ComparisonData::Digest(Context::new(&SHA256))
}

pub(super) async fn local(path: &Path) -> Result<Version> {
    let file = tokio::fs::File::open(path)
        .await
        .map_err(|e| e.to_string())?;
    let (hash, size) = read_comparison_stream(file, digest()).await?;
    Ok((hash.finish()?, size))
}

pub(super) trait Remote {
    async fn upload(&mut self, local: &Path, tmp: &str, time: SystemTime) -> Result<()>;
    async fn version(&mut self, path: &str) -> Result<Version>;
    async fn prepare(&mut self, _tmp: &str, _target: &str) -> Result<()> {
        Ok(())
    }
    async fn rename(&mut self, from: &str, to: &str) -> Result<()>;
    async fn remove(&mut self, path: &str) -> Result<()>;
}

pub(super) struct SftpEditor<'a>(pub &'a SftpSession, pub &'a tauri::AppHandle);

impl Remote for SftpEditor<'_> {
    async fn upload(&mut self, local: &Path, tmp: &str, time: SystemTime) -> Result<()> {
        let mut file = tokio::fs::File::open(local)
            .await
            .map_err(|e| e.to_string())?;
        let mut remote = self
            .0
            .open_with_flags_and_attributes(
                tmp,
                OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::EXCLUDE,
                FileAttributes {
                    permissions: Some(0o600),
                    ..FileAttributes::empty()
                },
            )
            .await
            .map_err(|e| e.to_string())?;
        let result = async {
            tokio::io::copy(&mut file, &mut remote)
                .await
                .map_err(|e| e.to_string())?;
            mtime::finish_sftp(self.0, remote, tmp, Some(time)).await
        }
        .await;
        if result.is_err() {
            let _ = self.0.remove_file(tmp).await;
        }
        result
    }

    async fn version(&mut self, path: &str) -> Result<Version> {
        let file = self.0.open(path).await.map_err(|e| e.to_string())?;
        let (hash, size) = read_comparison_stream(file, digest()).await?;
        Ok((hash.finish()?, size))
    }

    async fn prepare(&mut self, tmp: &str, target: &str) -> Result<()> {
        let original = self
            .0
            .symlink_metadata(target)
            .await
            .map_err(|e| e.to_string())?;
        if original.is_symlink() {
            return Err("不能替换符号链接，请编辑链接指向的文件".into());
        }
        let staged = self.0.metadata(tmp).await.map_err(|e| e.to_string())?;
        let change_owner = (original.uid, original.gid) != (staged.uid, staged.gid);
        let mode = original.permissions.ok_or("无法确认远程文件权限")? & 0o7777;
        if change_owner {
            let owner = FileAttributes {
                uid: original.uid,
                gid: original.gid,
                ..FileAttributes::empty()
            };
            if let Err(err) = self.0.set_metadata(tmp, owner).await {
                if mode & 0o7000 != 0 {
                    return Err(format!("含特殊权限的文件无法保留属主或属组: {err}"));
                }
                let message = format!("无法保留 {target} 的属主或属组。继续替换会使用临时文件的属主和属组，可能改变其他用户的访问权限。是否继续？");
                if !confirm(self.1, message, "继续替换").await {
                    return Err("未确认属主或属组变更，原文件未替换".into());
                }
                let latest = self
                    .0
                    .symlink_metadata(target)
                    .await
                    .map_err(|e| e.to_string())?;
                if latest.is_symlink()
                    || (latest.uid, latest.gid, latest.permissions)
                        != (original.uid, original.gid, original.permissions)
                {
                    return Err("确认期间远程文件属性已改变，原文件未替换".into());
                }
            }
        }
        // chown may clear special bits. Apply the original mode last.
        self.0
            .set_metadata(
                tmp,
                FileAttributes {
                    permissions: Some(mode),
                    ..FileAttributes::empty()
                },
            )
            .await
            .map_err(|e| format!("无法保留原文件权限: {e}"))
    }

    async fn rename(&mut self, from: &str, to: &str) -> Result<()> {
        SftpSession::rename(self.0, from, to)
            .await
            .map_err(|e| e.to_string())
    }
    async fn remove(&mut self, path: &str) -> Result<()> {
        self.0.remove_file(path).await.map_err(|e| e.to_string())
    }
}

// The entire FTP operation, including verification and renames, runs on a blocking worker.
impl Remote for FtpStream {
    async fn upload(&mut self, local: &Path, tmp: &str, time: SystemTime) -> Result<()> {
        let mut file = std::fs::File::open(local).map_err(|e| e.to_string())?;
        if let Err(e) = self.put_file(tmp, &mut file) {
            let _ = self.rm(tmp);
            return Err(e.to_string());
        }
        mtime::set_ftp(self, tmp, Some(time));
        Ok(())
    }
    async fn version(&mut self, path: &str) -> Result<Version> {
        let mut hash = digest();
        let size = self
            .retr(path, |reader| {
                let mut buf = [0u8; 32768];
                let mut count = 0;
                loop {
                    let n = std::io::Read::read(reader, &mut buf)
                        .map_err(suppaftp::FtpError::ConnectionError)?;
                    if n == 0 {
                        return Ok(count);
                    }
                    count += n as u64;
                    hash.push(&buf[..n]);
                }
            })
            .map_err(|e| e.to_string())?;
        Ok((hash.finish()?, size))
    }
    async fn rename(&mut self, from: &str, to: &str) -> Result<()> {
        FtpStream::rename(self, from, to).map_err(|e| e.to_string())
    }
    async fn remove(&mut self, path: &str) -> Result<()> {
        self.rm(path).map_err(|e| e.to_string())
    }
}

pub(super) async fn save(
    remote: &mut impl Remote,
    path: &str,
    file: &Path,
    time: SystemTime,
    previous: &Version,
    current: &Version,
) -> Result<Option<String>> {
    let parent = path.rfind('/').map_or("", |i| &path[..=i]);
    let tmp = format!("{parent}.shellx-{}", Uuid::new_v4());
    let old = format!("{tmp}.old");
    remote.upload(file, &tmp, time).await?;
    let result = async {
        if &remote.version(&tmp).await? != current {
            return Err("回传内容校验失败，原文件未替换".into());
        }
        remote.prepare(&tmp, path).await?;
        if &remote.version(path).await? != previous {
            return Err("远程文件已被修改，请先比较本地副本和远程文件".into());
        }
        remote
            .rename(path, &old)
            .await
            .map_err(|e| format!("移动原文件失败: {e}，请检查 {path} 和 {old}"))?;
        if let Err(e) = remote.rename(&tmp, path).await {
            return match remote.rename(&old, path).await {
                Ok(()) => Err(format!("替换失败，已还原原文件: {e}")),
                Err(rollback) => Err(format!(
                    "替换失败: {e}，回滚失败: {rollback}，请检查原文件备份 {old}"
                )),
            };
        }
        // Never repeat a successful replacement just because cleanup failed.
        Ok(remote
            .remove(&old)
            .await
            .err()
            .map(|e| format!("已同步，原文件备份清理失败: {old} ({e})")))
    }
    .await;
    if result.is_err() {
        let _ = remote.remove(&tmp).await;
    }
    result
}

pub(super) async fn retry(app: &tauri::AppHandle, path: &Path, reason: String) -> bool {
    confirm(
        app,
        format!("回传失败：{reason}。本地副本位于 {}", path.display()),
        "重试回传",
    )
    .await
}

async fn confirm(app: &tauri::AppHandle, message: String, action: &str) -> bool {
    use tauri::{Emitter, Listener};
    let event = format!("editor:reply-{}", Uuid::new_v4());
    let (tx, rx) = tokio::sync::oneshot::channel();
    let listener = app.once(event.clone(), move |response| {
        let _ = tx.send(response.payload() == "true");
    });
    let prompt = serde_json::json!({"event":event,"message":message,"action":action});
    let retry = app.emit("editor:retry", prompt).is_ok()
        && matches!(
            tokio::time::timeout(std::time::Duration::from_secs(300), rx).await,
            Ok(Ok(true))
        );
    app.unlisten(listener);
    retry
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    #[derive(Default)]
    struct Mock {
        files: HashMap<String, Version>,
        fail: &'static str,
    }

    impl Remote for Mock {
        async fn upload(&mut self, _: &Path, path: &str, _: SystemTime) -> Result<()> {
            assert!(path.starts_with("/etc/.shellx-"));
            if self.fail == "upload" {
                return Err("interrupted".into());
            }
            let data = if self.fail == "short" {
                ("new".into(), 1)
            } else {
                ("new".into(), 3)
            };
            self.files.insert(path.into(), data);
            Ok(())
        }
        async fn version(&mut self, path: &str) -> Result<Version> {
            self.files.get(path).cloned().ok_or("missing".into())
        }
        async fn prepare(&mut self, _: &str, _: &str) -> Result<()> {
            if self.fail == "metadata" {
                return Err("permission denied".into());
            }
            Ok(())
        }
        async fn rename(&mut self, from: &str, to: &str) -> Result<()> {
            if (self.fail == "rollback" && to == "/etc/app")
                || (self.fail == "replace" && to == "/etc/app" && !from.ends_with(".old"))
            {
                return Err("rename".into());
            }
            assert!(!self.files.contains_key(to));
            let file = self.files.remove(from).unwrap();
            self.files.insert(to.into(), file);
            Ok(())
        }
        async fn remove(&mut self, path: &str) -> Result<()> {
            if self.fail == "cleanup" && path.ends_with(".old") {
                return Err("cleanup".into());
            }
            self.files.remove(path).unwrap();
            Ok(())
        }
    }

    #[tokio::test]
    async fn staged_save_checks_both_contents_and_rolls_back() {
        for fail in [
            "upload", "short", "metadata", "conflict", "replace", "rollback", "cleanup", "",
        ] {
            let path = "/etc/app";
            let mut mock = Mock {
                fail,
                ..Mock::default()
            };
            let old = ("old".to_string(), 3);
            let new = ("new".to_string(), 3);
            let existing = if fail == "conflict" {
                ("alt".into(), 3)
            } else {
                old.clone()
            };
            mock.files.insert(path.into(), existing.clone());
            let result = save(
                &mut mock,
                path,
                Path::new("mock"),
                SystemTime::now(),
                &old,
                &new,
            )
            .await;
            match fail {
                "rollback" => {
                    let (backup, value) = mock.files.iter().next().unwrap();
                    assert!(backup.ends_with(".old") && result.unwrap_err().contains(backup));
                    assert_eq!(value, &old);
                }
                "cleanup" => {
                    assert!(result.unwrap().unwrap().contains(".old"));
                    assert_eq!(mock.files[path], new);
                    continue;
                }
                "" => {
                    assert_eq!(result.unwrap(), None);
                    assert_eq!(mock.files[path], new);
                }
                _ => {
                    assert!(result.is_err());
                    assert_eq!(mock.files[path], existing);
                }
            }
            assert_eq!(mock.files.len(), 1);
        }
    }
}
