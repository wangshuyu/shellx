use crate::{settings::load_settings, store::MasterKeyState, transfer};
use std::sync::atomic::Ordering;
use tauri::{
    ipc::{Invoke, InvokeBody},
    AppHandle, Emitter, Manager,
};
use zeroize::Zeroize;

pub fn lock(app: &AppHandle) -> Result<(), String> {
    let _guard = crate::restore::lock()?;
    let state = app.state::<MasterKeyState>();
    let mut key = state.key.lock().map_err(|_| "密钥锁异常")?;
    if key.is_none() {
        return Ok(());
    }
    state.locked.store(true, Ordering::Release);
    key.zeroize();
    drop(key);
    drop(_guard);
    for (label, view) in app.webviews() {
        if label == "jumpserver" || label.starts_with("jump-") {
            let _ = view.hide();
        }
    }
    for (label, window) in app.webview_windows() {
        if label.starts_with("jump-") {
            let _ = window.close();
        }
    }
    app.emit_to("main", "app:locked", ())
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn lock_workspace(app: AppHandle) -> Result<(), String> {
    lock(&app)
}

#[tauri::command]
pub fn quit_workspace(app: AppHandle) -> Result<(), String> {
    if transfer::active() {
        return Err("仍有文件正在传输".into());
    }
    app.exit(0);
    Ok(())
}

pub fn blocked(invoke: &Invoke<tauri::Wry>) -> bool {
    let msg = &invoke.message;
    let view = msg.webview_ref();
    if view.label() != "main" {
        return true;
    }
    let cmd = msg.command();
    if cmd == "install_update" && transfer::active() {
        return true;
    }
    let state = view.state::<MasterKeyState>();
    let pending = state.lock_pending.load(Ordering::Acquire);
    if pending && matches!(cmd, "unlock_master_password" | "recover_master_password") {
        return true;
    }
    if !pending && !state.locked.load(Ordering::Acquire) {
        return false;
    }
    let args = match msg.payload() {
        InvokeBody::Json(v) => Some(v),
        _ => None,
    };
    let arg = |name: &str| args.and_then(|v| v.get(name)).and_then(|v| v.as_str());
    match cmd {
        "master_password_status"
        | "unlock_master_password"
        | "recover_master_password"
        | "lock_workspace"
        | "get_app_settings"
        | "diagnostic_event"
        | "ssh_consumed"
        | "ssh_disconnect"
        | "ftp_disconnect"
        | "quit_workspace" => false,
        "jumpserver" => !matches!(arg("action"), Some("hide" | "close")),
        "sftp_upload"
        | "sftp_download"
        | "sftp_copy"
        | "ftp_upload"
        | "ftp_download"
        | "local_copy"
        | "transfer_stat"
        | "sftp_list"
        | "ftp_list"
        | "local_list"
        | "read_comparison_file"
        | "remote_chmod"
        | "sftp_rename"
        | "ftp_rename"
        | "local_rename"
        | "local_mkdir"
        | "ftp_mkdir"
        | "sftp_mkdir"
        | "local_delete"
        | "sftp_delete"
        | "ftp_delete"
        | "transfer_control" => {
            if cmd == "transfer_control"
                && arg("action") == Some("run")
                && arg("transferId") != arg("batch")
            {
                return true;
            }
            !arg("batch").is_some_and(|b| transfer::authorized(arg("tabId"), b))
        }
        _ => true,
    }
}

#[cfg(windows)]
pub fn watch_session(app: &AppHandle) -> Result<(), String> {
    use windows_sys::Win32::{
        Foundation::HWND,
        System::RemoteDesktop::{WTSRegisterSessionNotification, WTSUnRegisterSessionNotification},
        UI::{
            Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
            WindowsAndMessaging::{WM_NCDESTROY, WM_WTSSESSION_CHANGE, WTS_SESSION_LOCK},
        },
    };
    static APP: std::sync::OnceLock<AppHandle> = std::sync::OnceLock::new();
    unsafe extern "system" fn hook(
        hwnd: HWND,
        msg: u32,
        w: usize,
        l: isize,
        id: usize,
        _: usize,
    ) -> isize {
        if msg == WM_WTSSESSION_CHANGE && w == WTS_SESSION_LOCK as usize {
            if let Some(app) = APP.get() {
                if load_settings().lock_on_windows {
                    // Block new file commands immediately while a key write finishes.
                    let pending = app.state::<MasterKeyState>().lock_pending.clone();
                    if !pending.swap(true, Ordering::AcqRel) {
                        tauri::async_runtime::spawn_blocking(move || {
                            if let Err(err) = lock(app) {
                                eprintln!("工作区锁定失败: {err}");
                            }
                            pending.store(false, Ordering::Release);
                        });
                    }
                }
            }
        }
        if msg == WM_NCDESTROY {
            WTSUnRegisterSessionNotification(hwnd);
            RemoveWindowSubclass(hwnd, Some(hook), id);
        }
        DefSubclassProc(hwnd, msg, w, l)
    }
    let hwnd = app
        .get_webview_window("main")
        .ok_or("主窗口未创建")?
        .hwnd()
        .map_err(|e| e.to_string())?
        .0;
    let _ = APP.set(app.clone());
    // Installed on the main window's owning thread. The callback lives until WM_NCDESTROY.
    unsafe {
        if SetWindowSubclass(hwnd, Some(hook), 1, 0) == 0
            || WTSRegisterSessionNotification(hwnd, 0) == 0
        {
            return Err(format!(
                "注册 Windows 锁屏通知失败: {}",
                std::io::Error::last_os_error()
            ));
        }
    }
    Ok(())
}
