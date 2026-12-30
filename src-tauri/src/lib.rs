mod ftp;
mod github;
mod jump_api;
mod jumpserver;
mod logger;
mod mtime;
mod restore;
mod security;
mod settings;
mod sftp;
mod ssh;
mod store;
mod transfer;
mod updater;

use ftp::FtpState;
use ssh::AppState;
use store::MasterKeyState;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Emitter, Manager, WindowEvent};

fn show_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    logger::set_enabled(settings::load_settings().log_enabled);
    logger::install_panic_hook();
    fn handlers() -> impl Fn(tauri::ipc::Invoke<tauri::Wry>) -> bool {
        tauri::generate_handler![
            jumpserver::jumpserver,
            jumpserver::jump_assets,
            jump_api::jump_login,
            jump_api::jump_logout,
            jump_api::jump_cache,
            jump_api::jump_directory,
            store::list_sessions,
            store::upsert_session,
            store::import_sessions,
            store::scan_xshell_files,
            store::change_group,
            store::move_session,
            store::delete_session,
            security::lock_workspace,
            security::quit_workspace,
            store::create_recovery_key,
            store::recover_master_password,
            store::master_password_status,
            store::unlock_master_password,
            store::set_master_password,
            store::remove_master_password,
            settings::get_app_settings,
            settings::save_app_settings,
            settings::patch_app_settings,
            settings::check_for_updates,
            updater::install_update,
            settings::open_external_url,
            settings::open_app_dir,
            github::github_status,
            github::github_start_device_flow,
            github::github_poll_device_flow,
            github::github_logout,
            github::github_check_backup,
            github::github_backup_sessions,
            github::github_restore_sessions,
            logger::diagnostic_event,
            logger::get_log_info,
            logger::clear_logs,
            logger::open_log_dir,
            ssh::ssh_connect,
            ssh::latency::ssh_latency,
            ssh::ssh_answer,
            ssh::ssh_write,
            ssh::ssh_consumed,
            ssh::ssh_resize,
            ssh::ssh_disconnect,
            transfer::transfer_control,
            sftp::remote_chmod,
            sftp::sftp_list,
            sftp::transfer_stat,
            sftp::read_comparison_file,
            sftp::sftp_mkdir,
            sftp::sftp_rename,
            sftp::sftp_delete,
            sftp::sftp_upload,
            sftp::sftp_download,
            sftp::sftp_copy,
            sftp::open_in_editor,
            ftp::ftp_connect,
            ftp::ftp_disconnect,
            ftp::ftp_list,
            ftp::ftp_mkdir,
            ftp::ftp_rename,
            ftp::ftp_delete,
            ftp::ftp_upload,
            ftp::ftp_download,
            sftp::local_list,
            sftp::local_mkdir,
            sftp::local_rename,
            sftp::local_delete,
            sftp::local_copy,
            sftp::open_in_explorer,
        ]
    }
    let handlers = handlers();
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            show_main_window(app);
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(AppState::default())
        .manage(FtpState::default())
        .manage(MasterKeyState::default())
        .setup(|app| {
            restore::startup(&settings::app_config_dir()?)?;
            app.state::<MasterKeyState>().locked.store(
                !matches!(store::load_master_meta(), Ok(None)),
                std::sync::atomic::Ordering::Release,
            );
            #[cfg(windows)]
            if let Err(e) = security::watch_session(app.handle()) {
                logger::log_error("SECURITY", &e);
            }
            let app_settings = settings::load_settings();
            logger::set_enabled(app_settings.log_enabled);
            logger::cleanup_old_logs(app_settings.log_retention_days);
            logger::log_info(
                "APP",
                &format!(
                    "ShellX v{} 启动 os={} arch={} debug={}",
                    env!("CARGO_PKG_VERSION"),
                    std::env::consts::OS,
                    std::env::consts::ARCH,
                    cfg!(debug_assertions)
                ),
            );
            let show_item = MenuItem::with_id(app, "show", "显示主窗口", true, None::<&str>)?;
            let settings_item = MenuItem::with_id(app, "settings", "系统设置", true, None::<&str>)?;
            let lock_item = MenuItem::with_id(app, "lock", "锁定 ShellX", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "退出 ShellX", true, None::<&str>)?;
            let menu =
                Menu::with_items(app, &[&show_item, &settings_item, &lock_item, &quit_item])?;

            let mut builder = TrayIconBuilder::with_id("shellx-tray")
                .menu(&menu)
                .tooltip("ShellX — SSH & SFTP")
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => show_main_window(app),
                    "settings" => {
                        show_main_window(app);
                        let _ = app.emit("app:open-settings", ());
                    }
                    "lock" => {
                        let _ = security::lock(app);
                    }
                    "quit" if transfer::active() => {
                        show_main_window(app);
                        let _ = app.emit_to("main", "app:confirm-quit", ());
                    }
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        show_main_window(tray.app_handle());
                    }
                });

            if let Some(icon) = app.default_window_icon() {
                builder = builder.icon(icon.clone());
            }

            builder.build(app)?;
            github::on_startup(app.handle());
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() != "main" {
                return;
            }
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                if settings::load_settings().lock_on_hide {
                    let _ = security::lock(window.app_handle());
                }
                let _ = window.hide();
            }
        })
        .invoke_handler(move |invoke| {
            if security::blocked(&invoke) {
                invoke
                    .resolver
                    .reject("工作区已锁定或仍有活动传输，请解锁或等待任务完成");
                true
            } else {
                handlers(invoke)
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running ShellX");
    logger::log_info("APP", "ShellX 退出");
}
