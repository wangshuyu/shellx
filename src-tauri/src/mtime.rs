use crate::logger::log_error;
use chrono::{DateTime, NaiveDate, Utc};
use russh_sftp::{client::SftpSession, protocol::FileAttributes};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use suppaftp::{FtpStream, Status};
use tokio::io::AsyncWriteExt;

// Metadata errors must not turn a completed transfer into a failed upload or download.
pub fn set_local(file: &std::fs::File, modified: Option<SystemTime>) {
    if let Some(time) = modified {
        if let Err(err) = file.set_modified(time) {
            log_error("TRANSFER", &format!("无法保留本地文件修改时间: {err}"));
        }
    }
}

pub async fn finish_local(
    mut file: tokio::fs::File,
    modified: Option<SystemTime>,
) -> Result<(), String> {
    file.flush()
        .await
        .map_err(|err| format!("写入本地文件失败: {err}"))?;
    set_local(&file.into_std().await, modified);
    Ok(())
}

fn sftp_time(time: SystemTime) -> Option<u32> {
    time.duration_since(UNIX_EPOCH)
        .ok()?
        .as_secs()
        .try_into()
        .ok()
}

pub async fn finish_sftp(
    sftp: &SftpSession,
    mut file: russh_sftp::client::fs::File,
    path: &str,
    modified: Option<SystemTime>,
) -> Result<(), String> {
    // Close first: outstanding writes or a server-side close can change mtime.
    tokio::time::timeout(Duration::from_secs(10), file.shutdown())
        .await
        .map_err(|_| "关闭远程文件超时".to_string())?
        .map_err(|err| format!("关闭远程文件失败: {err}"))?;
    let Some(time) = modified else { return Ok(()) };
    let Some(mtime) = sftp_time(time) else {
        log_error("SFTP", &format!("修改时间超出协议范围: {path}"));
        return Ok(());
    };
    // SFTP v3 sends access and modification times together. Leave all other attributes unset.
    let atime = sftp.metadata(path).await.ok().and_then(|attrs| attrs.atime);
    let attrs = FileAttributes {
        atime: atime.or_else(|| sftp_time(SystemTime::now())),
        mtime: Some(mtime),
        ..FileAttributes::empty()
    };
    if let Err(err) = sftp.set_metadata(path, attrs).await {
        log_error("SFTP", &format!("无法保留修改时间 ({path}): {err}"));
    }
    Ok(())
}

pub fn read_ftp(stream: &mut FtpStream, path: &str) -> Option<SystemTime> {
    match stream.mdtm(path) {
        // MDTM returns a UTC calendar value. Do not rely on a local time-zone database.
        Ok(time) => {
            NaiveDate::from_ymd_opt(time.year().into(), time.month() as u32, time.day() as u32)
                .and_then(|date| {
                    date.and_hms_opt(
                        time.hour() as u32,
                        time.minute() as u32,
                        time.second() as u32,
                    )
                })
                .map(|stamp| stamp.and_utc().into())
        }
        Err(err) => {
            log_error("FTP", &format!("无法读取修改时间 ({path}): {err}"));
            None
        }
    }
}

pub fn set_ftp(stream: &mut FtpStream, path: &str, modified: Option<SystemTime>) {
    let Some(time) = modified else { return };
    if path.contains(['\r', '\n']) {
        return;
    }
    let timestamp = DateTime::<Utc>::from(time)
        .format("%Y%m%d%H%M%S")
        .to_string();
    let command = format!("MFMT {timestamp} {path}");
    if let Err(err) = stream.custom_command(
        command,
        &[
            Status::File,
            Status::RequestedFileActionOk,
            Status::CommandOk,
        ],
    ) {
        log_error("FTP", &format!("无法保留修改时间 ({path}): {err}"));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use russh_sftp::protocol::{Attrs, Handle, OpenFlags, Status as Reply, StatusCode};
    use std::io::{BufRead, BufReader, Write};

    #[tokio::test]
    async fn sftp_sets_only_times_after_close() {
        struct Server {
            closed: bool,
            result: tokio::sync::mpsc::Sender<FileAttributes>,
        }
        impl russh_sftp::server::Handler for Server {
            type Error = StatusCode;
            fn unimplemented(&self) -> StatusCode {
                StatusCode::OpUnsupported
            }
            async fn open(
                &mut self,
                id: u32,
                path: String,
                _: OpenFlags,
                _: FileAttributes,
            ) -> Result<Handle, StatusCode> {
                Ok(Handle { id, handle: path })
            }
            async fn close(&mut self, _: u32, _: String) -> Result<Reply, StatusCode> {
                self.closed = true;
                Err(StatusCode::Ok)
            }
            async fn stat(&mut self, id: u32, _: String) -> Result<Attrs, StatusCode> {
                Ok(Attrs {
                    id,
                    attrs: FileAttributes {
                        atime: Some(123),
                        mtime: Some(456),
                        size: Some(0),
                        ..FileAttributes::empty()
                    },
                })
            }
            async fn setstat(
                &mut self,
                _: u32,
                path: String,
                attrs: FileAttributes,
            ) -> Result<Reply, StatusCode> {
                assert!(self.closed);
                assert_eq!(path, "/target");
                self.result.send(attrs).await.unwrap();
                Err(StatusCode::Ok)
            }
        }
        let (client, server) = tokio::io::duplex(4096);
        let (result, mut rx) = tokio::sync::mpsc::channel(1);
        russh_sftp::server::run(
            server,
            Server {
                closed: false,
                result,
            },
        )
        .await;
        let session = SftpSession::new(client).await.unwrap();
        let file = session.create("/target").await.unwrap();
        let time = UNIX_EPOCH + Duration::from_millis(1_700_000_000_123);
        finish_sftp(&session, file, "/target", Some(time))
            .await
            .unwrap();
        let attrs = rx.try_recv().unwrap();
        assert_eq!(attrs.mtime, Some(1_700_000_000));
        assert_eq!(attrs.atime, Some(123));
        assert_eq!(attrs.size, None);
        assert_eq!(attrs.permissions, None);
    }

    #[tokio::test]
    async fn local_mtime_survives_close_after_write_and_resume() {
        let path = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let time = UNIX_EPOCH + Duration::new(1_700_000_000, 123_000_000);
        let mut file = tokio::fs::File::create(&path).await.unwrap();
        file.write_all(b"first").await.unwrap();
        finish_local(file, Some(time)).await.unwrap();
        assert_eq!(std::fs::metadata(&path).unwrap().modified().unwrap(), time);

        let mut file = tokio::fs::OpenOptions::new()
            .append(true)
            .open(&path)
            .await
            .unwrap();
        file.write_all(b" second").await.unwrap();
        finish_local(file, Some(time)).await.unwrap();
        let actual = std::fs::metadata(&path).unwrap().modified().unwrap();
        let bytes = std::fs::read(&path).unwrap();
        std::fs::remove_file(path).unwrap();
        assert_eq!(actual, time);
        assert_eq!(bytes, b"first second");
    }

    #[test]
    fn ftp_times_round_trip_in_utc() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            socket
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut lines = BufReader::new(socket.try_clone().unwrap()).lines();
            socket.write_all(b"220 Test\r\n").unwrap();
            assert_eq!(lines.next().unwrap().unwrap(), "MDTM /a b");
            socket.write_all(b"213 20231114221320\r\n").unwrap();
            assert_eq!(lines.next().unwrap().unwrap(), "MFMT 20231114221320 /a b");
            socket
                .write_all(b"213 Modify=20231114221320; /a b\r\n")
                .unwrap();
        });
        let mut client = FtpStream::connect(addr).unwrap();
        let time = read_ftp(&mut client, "/a b");
        assert_eq!(time, Some(UNIX_EPOCH + Duration::from_secs(1_700_000_000)));
        set_ftp(&mut client, "/a b", time);
        server.join().unwrap();
    }
}
