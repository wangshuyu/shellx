use crate::sftp::TransferProgress;
use std::collections::{HashMap, HashSet};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

#[derive(Default)]
struct Queue {
    paused: bool,
    stopped: bool,
    removed: HashSet<String>,
}

static STATES: LazyLock<Mutex<HashMap<String, Queue>>> = LazyLock::new(Default::default);

pub struct Transfer {
    tab: String,
    id: String,
}

impl Transfer {
    pub fn new(tab: String, id: Option<String>) -> Self {
        Self {
            tab,
            id: id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string()),
        }
    }
}

#[tauri::command]
pub fn transfer_control(
    tab_id: String,
    action: String,
    transfer_id: Option<String>,
) -> Result<(), String> {
    let mut states = STATES.lock().unwrap();
    match action.as_str() {
        "pause" => states.entry(tab_id).or_default().paused = true,
        "run" => {
            if let Some(queue) = states.get_mut(&tab_id) {
                queue.paused = false;
            }
        }
        "cancel" => states.entry(tab_id).or_default().stopped = true,
        "remove" => {
            let id = transfer_id.ok_or("缺少传输编号")?;
            states.entry(tab_id).or_default().removed.insert(id);
        }
        "reset" => {
            states.remove(&tab_id);
        }
        _ => return Err("无效操作".into()),
    }
    Ok(())
}

pub fn paused(transfer: &Transfer) -> Result<bool, String> {
    let states = STATES.lock().unwrap();
    let Some(queue) = states.get(&transfer.tab) else {
        return Ok(false);
    };
    if queue.stopped || queue.removed.contains(&transfer.id) {
        return Err("已取消传输".into());
    }
    Ok(queue.paused)
}

pub async fn checkpoint(tab: &Transfer) -> Result<(), String> {
    while paused(tab)? {
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    Ok(())
}

pub struct Progress<'a> {
    app: &'a AppHandle,
    event: TransferProgress,
    last: Instant,
}

impl<'a> Progress<'a> {
    pub fn new(
        app: &'a AppHandle,
        tab: &Transfer,
        direction: &str,
        path: &str,
        total: u64,
    ) -> Self {
        let event = TransferProgress {
            transfer_id: tab.id.clone(),
            tab_id: tab.tab.clone(),
            direction: direction.into(),
            file_name: path.rsplit(['/', '\\']).next().unwrap_or(path).into(),
            transferred: 0,
            total,
            done: false,
            error: None,
        };
        let _ = app.emit("sftp:progress", &event);
        Self {
            app,
            event,
            last: Instant::now(),
        }
    }
    pub fn update(&mut self, bytes: u64) {
        self.event.transferred = bytes;
        if self.last.elapsed() >= Duration::from_millis(100) {
            let _ = self.app.emit("sftp:progress", &self.event);
            self.last = Instant::now();
        }
    }
    pub fn finish(mut self, result: Result<(), String>) -> Result<(), String> {
        self.event.error = result.as_ref().err().cloned();
        self.event.done = true;
        let _ = self.app.emit("sftp:progress", &self.event);
        result
    }
}

pub const PREFIX_ERROR: &str = "续传校验不一致，已停止。请确认文件后选择覆盖。";

pub async fn verify_prefix(
    mut src: impl tokio::io::AsyncRead + Unpin,
    mut dst: impl tokio::io::AsyncRead + Unpin,
    mut len: u64,
    tab: &Transfer,
) -> Result<(), String> {
    use tokio::io::AsyncReadExt;
    let mut a = vec![0; 65536];
    let mut b = vec![0; 65536];
    while len > 0 {
        checkpoint(tab).await?;
        let n = len.min(a.len() as u64) as usize;
        src.read_exact(&mut a[..n])
            .await
            .map_err(|e| e.to_string())?;
        dst.read_exact(&mut b[..n])
            .await
            .map_err(|e| e.to_string())?;
        if a[..n] != b[..n] {
            return Err(PREFIX_ERROR.into());
        }
        len -= n as u64;
    }
    Ok(())
}

#[tokio::test]
async fn resume_rejects_mixed_versions() {
    let t = Transfer::new("test".into(), None);
    assert!(verify_prefix(&b"abcd"[..], &b"abc"[..], 3, &t)
        .await
        .is_ok());
    assert!(verify_prefix(&b"abcd"[..], &b"abd"[..], 3, &t)
        .await
        .is_err());
    assert!(verify_prefix(&b"abc"[..], &b"ab"[..], 3, &t).await.is_err());
}

#[tokio::test]
async fn control_is_scoped_to_each_tab() {
    let a = Transfer::new("pause-test".into(), None);
    let b = Transfer::new(a.tab.clone(), None);
    let control = |action: &str, id| transfer_control(a.tab.clone(), action.into(), id).unwrap();
    control("pause", None);
    assert!(paused(&a).unwrap() && paused(&b).unwrap());
    assert!(!paused(&Transfer::new("other".into(), None)).unwrap());
    control("remove", Some(a.id.clone()));
    assert!(checkpoint(&a).await.is_err());
    assert!(paused(&b).unwrap());
    control("run", None);
    assert!(checkpoint(&a).await.is_err());
    checkpoint(&b).await.unwrap();
    control("cancel", None);
    assert!(checkpoint(&b).await.is_err());
    control("reset", None);
    checkpoint(&a).await.unwrap();
    checkpoint(&b).await.unwrap();
}
