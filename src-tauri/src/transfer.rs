use crate::sftp::TransferProgress;
use std::collections::{HashMap, HashSet};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

#[derive(Default)]
struct Queue {
    batch: Option<String>,
    paused: bool,
    stopped: bool,
    removed: HashSet<String>,
}

static FTP_CHANGED: std::sync::Condvar = std::sync::Condvar::new();
static CONTROL_CHANGED: tokio::sync::Notify = tokio::sync::Notify::const_new();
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
            let queue = states.entry(tab_id).or_default();
            if queue.batch.is_some() && transfer_id.is_some() && queue.batch != transfer_id {
                return Err("传输批次不匹配".into());
            }
            queue.paused = false;
            if queue.batch.is_none() {
                queue.batch = transfer_id;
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
    drop(states);
    CONTROL_CHANGED.notify_waiters();
    FTP_CHANGED.notify_all();
    Ok(())
}

pub fn active() -> bool {
    STATES
        .lock()
        .is_ok_and(|states| states.values().any(|q| q.batch.is_some()))
}

pub fn authorized(tab: Option<&str>, batch: &str) -> bool {
    let Some(tab) = tab else { return false };
    STATES
        .lock()
        .is_ok_and(|states| states.get(tab).and_then(|q| q.batch.as_deref()) == Some(batch))
}

fn check_control(states: &HashMap<String, Queue>, transfer: &Transfer) -> Result<bool, String> {
    let Some(queue) = states.get(&transfer.tab) else {
        return Ok(false);
    };
    if queue.stopped || queue.removed.contains(&transfer.id) {
        return Err("已取消传输".into());
    }
    Ok(queue.paused)
}

pub fn paused(transfer: &Transfer) -> Result<bool, String> {
    check_control(&STATES.lock().unwrap(), transfer)
}

pub fn blocking_checkpoint(tab: &Transfer) -> Result<(), String> {
    let mut states = STATES.lock().unwrap();
    while check_control(&states, tab)? {
        states = FTP_CHANGED.wait(states).unwrap();
    }
    Ok(())
}

pub async fn timed<T>(
    tab: &Transfer,
    op: impl std::future::Future<Output = std::io::Result<T>>,
) -> Result<T, String> {
    let operation = tokio::time::timeout(Duration::from_secs(60), op);
    tokio::pin!(operation);
    loop {
        let changed = CONTROL_CHANGED.notified();
        // Finish the current chunk on pause. A cancelled job can abandon blocked I/O.
        paused(tab)?;
        tokio::select! {
            result = &mut operation => return result
                .map_err(|_| "传输 60 秒无响应，请检查连接后重试")?.map_err(|e|e.to_string()),
            _ = changed => {}
        }
    }
}

pub async fn checkpoint(tab: &Transfer) -> Result<(), String> {
    loop {
        let changed = CONTROL_CHANGED.notified();
        if !paused(tab)? {
            return Ok(());
        }
        changed.await;
    }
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
        if !tab.id.starts_with("job-") {
            let _ = app.emit("sftp:progress", &event);
        }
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
        if self.event.transfer_id.starts_with("job-") {
            return result;
        }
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
        tokio::try_join!(
            timed(tab, src.read_exact(&mut a[..n])),
            timed(tab, dst.read_exact(&mut b[..n]))
        )?;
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

#[test]
fn locked_workspace_only_continues_registered_batches() {
    let tab = "test-batch";
    transfer_control(tab.into(), "run".into(), Some("active".into())).unwrap();
    assert!(!authorized(None, "active"));
    assert!(transfer_control(tab.into(), "run".into(), Some("other".into())).is_err());
    assert!(authorized(Some(tab), "active"));
    assert!(!authorized(Some("other"), "active"));
    assert!(!authorized(Some(tab), "another"));
    transfer_control(tab.into(), "reset".into(), None).unwrap();
    assert!(!authorized(Some(tab), "active"));
}

#[tokio::test]
async fn cancel_interrupts_stalled_read_and_pause_resumes_without_polling() {
    let tab = Transfer::new("pending-read".into(), None);
    let control = |action: &str| transfer_control(tab.tab.clone(), action.into(), None).unwrap();
    control("pause");
    let resumed = checkpoint(&tab);
    tokio::pin!(resumed);
    assert!(
        tokio::time::timeout(Duration::from_millis(10), &mut resumed)
            .await
            .is_err()
    );
    control("run");
    tokio::time::timeout(Duration::from_secs(1), resumed)
        .await
        .unwrap()
        .unwrap();
    let stalled = timed::<()>(&tab, std::future::pending());
    tokio::pin!(stalled);
    assert!(
        tokio::time::timeout(Duration::from_millis(10), &mut stalled)
            .await
            .is_err()
    );
    control("cancel");
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(1), stalled)
            .await
            .unwrap()
            .unwrap_err(),
        "已取消传输"
    );
    control("reset");
}
