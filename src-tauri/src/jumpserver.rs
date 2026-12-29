use tauri::{
    webview::NewWindowResponse, Manager, PhysicalPosition, PhysicalSize, Webview, WebviewBuilder,
    WebviewUrl, WebviewWindowBuilder,
};
use tauri_plugin_dialog::DialogExt;

use tauri::{webview::PageLoadEvent, Emitter};

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Gateway {
    origin: String,
    username: String,
    password: Option<String>,
    auto_login: bool,
    profile: String,
    temporary: bool,
    api_id: Option<String>,
}

pub(crate) fn gateway_url(origin: &str) -> Result<tauri::Url, String> {
    let url = tauri::Url::parse(origin).map_err(|e| e.to_string())?;
    if url.scheme() != "https" || url.origin().ascii_serialization() != origin {
        return Err("堡垒机地址必须是 HTTPS 站点".into());
    }
    Ok(url)
}

fn transfer_overlay(origin: &str) -> String {
    let css = serde_json::json!(include_str!("jump_transfer.css"));
    let site = serde_json::json!(origin);
    format!(
        r#"(() => {{
      if (location.origin !== {site} || !location.pathname.startsWith('/luna/')) return;
      const install = () => {{
        const style = document.createElement('style');
        style.textContent = {css};
        document.head.appendChild(style);
      }};
      if (document.head) install();
      else document.addEventListener('DOMContentLoaded', install, {{once:true}});
    }})();"#
    )
}

#[tauri::command]
pub async fn jumpserver(
    webview: Webview,
    action: String,
    gateway: Gateway,
    session: Option<Session>,
    bounds: Option<(i32, i32, u32, u32)>,
) -> Result<(), String> {
    if webview.label() != "main" {
        return Err("Invalid caller".into());
    }
    let mut target = gateway_url(&gateway.origin)?;
    let root = target.origin();
    let home = session.is_none();
    let mut label = "jumpserver".to_owned();
    if let Some(s) = &session {
        let id = uuid::Uuid::parse_str(&s.id).map_err(|e| e.to_string())?;
        label = format!("jump-{id}");
        target.set_path(&format!("/luna/session/{id}"));
        let mut q = target.query_pairs_mut();
        q.append_pair("protocol", &s.protocol).append_pair(
            "method",
            if s.protocol == "rdp" {
                "web_gui"
            } else {
                "web_cli"
            },
        );
        if !s.org.is_empty() {
            q.append_pair("org", &s.org);
        }
        if !s.account.is_empty() {
            q.append_pair("account", &s.account)
                .append_pair("accountId", &s.account_id);
        }
    }
    let child = webview.get_webview(&label);
    let result = match action.as_str() {
        "close" => child.map_or(Ok(()), |v| v.close()),
        "hide" => child.map_or(Ok(()), |v| v.hide()),
        "show" => {
            let (x, y, w, h) = bounds.ok_or("Missing bounds")?;
            let pos = PhysicalPosition::new(x, y);
            let size = PhysicalSize::new(w, h);
            if let Some(v) = child {
                v.set_bounds(tauri::Rect {
                    position: pos.into(),
                    size: size.into(),
                })
                .and_then(|_| v.show())
            } else {
                let app = webview.app_handle().clone();
                let profile = uuid::Uuid::parse_str(&gateway.profile).map_err(|e| e.to_string())?;
                let identity = format!("{}|{}", gateway.origin, gateway.username);
                let digest = ring::digest::digest(&ring::digest::SHA256, identity.as_bytes());
                let account_dir: String = digest.as_ref()[..12]
                    .iter()
                    .map(|b| format!("{b:02x}"))
                    .collect();
                let directory = app
                    .path()
                    .app_local_data_dir()
                    .map_err(|e| e.to_string())?
                    .join("jumpserver")
                    .join(if gateway.temporary {
                        "temporary".to_string()
                    } else {
                        profile.to_string()
                    })
                    .join(account_dir);
                std::fs::create_dir_all(&directory).map_err(|e| e.to_string())?;
                let api = gateway
                    .api_id
                    .as_deref()
                    .map(|id| crate::jump_api::current(id, &gateway.origin))
                    .transpose()?;
                // Only mint a connection on creation, never on resize, focus or tab switching.
                let mut connector_script = None;
                if let (Some(login), Some(s)) = (&api, &session) {
                    let connector = login
                        .connect(&s.id, &s.account_id, &s.protocol, &s.org)
                        .await?;
                    target = connector.url;
                    connector_script = Some(connector.init);
                }
                let cert = if let Some(login) = api.as_ref() {
                    login.cert.clone()
                } else {
                    crate::jump_api::verified_cert(&gateway.origin).await?
                };
                let temporary = gateway.temporary || api.is_some();
                let directory = if api.is_some() {
                    directory.join("api")
                } else {
                    directory
                };
                let clipboard_origin = session
                    .as_ref()
                    .filter(|s| cfg!(windows) && s.protocol == "rdp")
                    .map(|_| gateway.origin.clone());
                let attach = api.is_some() || cert.is_some() || clipboard_origin.is_some();
                let start = if attach {
                    tauri::Url::parse("about:blank").unwrap()
                } else {
                    target.clone()
                };
                let overlay = transfer_overlay(&gateway.origin);
                let login = std::sync::Mutex::new(home.then_some(gateway));
                let expected = root.clone();
                let api_origin = api.as_ref().map(|s| s.origin.clone());
                let builder = WebviewBuilder::new(&label, WebviewUrl::External(start))
                    // Let JumpServer receive HTML file drops instead of Tauri drag events.
                    .disable_drag_drop_handler()
                    .initialization_script(overlay.clone())
                    .on_navigation(move |url| {
                        api_origin.as_ref().is_none_or(|origin| {
                            url.as_str() == "about:blank"
                                || url.origin().ascii_serialization() == *origin
                        })
                    })
                    .data_directory(directory)
                    .incognito(temporary)
                    .on_page_load(move |view, page| {
                        if !home
                            || !matches!(page.event(), PageLoadEvent::Finished)
                            || page.url().origin() != expected
                        {
                            return;
                        }
                        if page.url().path().trim_end_matches('/') == "/core/auth/login" {
                            if let Some(g) = login.lock().ok().and_then(|mut entry| entry.take()) {
                                let script =
                                    include_str!("jump_login.js").trim_start_matches('\u{feff}');
                                let _ = view.eval(format!(
                                    "{script}({},{},{},{});void 0",
                                    serde_json::json!(g.origin),
                                    serde_json::json!(g.username),
                                    serde_json::json!(g.password),
                                    g.auto_login
                                ));
                            }
                        } else {
                            let _ = view.app_handle().emit_to(
                                "main",
                                "jump-loaded",
                                profile.to_string(),
                            );
                        }
                    })
                    .on_new_window(move |url, features| {
                        let allowed = root.clone();
                        if url.as_str() != "about:blank" && url.origin() != allowed {
                            app.dialog()
                                .message("连接请求指向其他地址，请用 Chrome 打开堡垒机。")
                                .show(|_| {});
                            return NewWindowResponse::Deny;
                        }
                        // WebView2 navigates the blank window and retains the opener relationship.
                        let result = WebviewWindowBuilder::new(
                            &app,
                            format!("jump-{}", uuid::Uuid::new_v4()),
                            WebviewUrl::External("about:blank".parse().unwrap()),
                        )
                        .title("JumpServer")
                        .disable_drag_drop_handler()
                        .inner_size(1280., 800.)
                        .window_features(features)
                        .initialization_script(overlay.clone())
                        .on_navigation(move |u| {
                            u.as_str() == "about:blank" || u.origin() == allowed
                        })
                        .build();
                        match result {
                            Ok(window) => NewWindowResponse::Create { window },
                            Err(err) => {
                                app.dialog()
                                    .message(format!("无法打开 JumpServer 连接窗口：{err}"))
                                    .show(|_| {});
                                NewWindowResponse::Deny
                            }
                        }
                    });
                let builder = if !home {
                    let builder = if let Some(script) = connector_script {
                        builder.initialization_script(script)
                    } else {
                        let observer = include_str!("jump_web_status.js");
                        let site = serde_json::json!(target.origin().ascii_serialization());
                        builder.initialization_script_for_all_frames(format!("{observer}({site});"))
                    };
                    builder
                        .on_document_title_changed(|view, title| {
                            if let Some(state) = title.strip_prefix("shellx-connector-") {
                                if matches!(
                                    state,
                                    "opening"
                                        | "connected"
                                        | "timeout"
                                        | "socket-error"
                                        | "disconnected"
                                        | "empty"
                                        | "loading"
                                ) {
                                    let _ = view.app_handle().emit_to(
                                        "main",
                                        "jump-status",
                                        (view.label(), state),
                                    );
                                }
                            }
                        })
                } else {
                    builder
                };
                let child = webview
                    .window()
                    .add_child(builder, pos, size)
                    .map_err(|e| e.to_string())?;
                if attach {
                    #[cfg(windows)]
                    {
                        let (tx, rx) = tokio::sync::oneshot::channel();
                        child
                            .with_webview(move |platform| {
                                let _ = tx.send(
                                    attach_api(platform, cert, target, clipboard_origin)
                                        .map_err(|e| e.to_string()),
                                );
                            })
                            .map_err(|e| e.to_string())?;
                        if let Err(e) = rx.await.map_err(|_| "初始化会话失败")? {
                            let _ = child.close();
                            return Err(e);
                        }
                    }
                    #[cfg(not(windows))]
                    {
                        let _ = child.close();
                        return Err("此平台请使用网页登录".into());
                    }
                }
                Ok(())
            }
        }
        _ => return Err("Invalid action".into()),
    };
    result.map_err(|e| e.to_string())
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    id: String,
    protocol: String,
    account: String,
    account_id: String,
    org: String,
}

// Keep authentication in the signed-in WebView. Only return directory fields.
#[tauri::command]
pub async fn jump_assets(
    webview: Webview,
    origin: String,
    tree: Option<String>,
    id: Option<String>,
    org: Option<String>,
) -> Result<serde_json::Value, String> {
    if webview.label() != "main" {
        return Err("Invalid caller".into());
    }
    let view = webview.get_webview("jumpserver").ok_or("请先打开堡垒机")?;
    if view.url().map_err(|e| e.to_string())?.origin() != gateway_url(&origin)?.origin() {
        return Err("请先登录堡垒机".into());
    }
    if let Some(ref value) = id {
        uuid::Uuid::parse_str(value).map_err(|e| e.to_string())?;
    }
    let key = format!("shellx_{}", uuid::Uuid::new_v4().simple());
    let script = include_str!("jump_assets.js").trim_start_matches('\u{feff}');
    let (ready_tx, mut ready_rx) = tokio::sync::mpsc::channel(1);
    view.eval_with_callback(
        format!("location.origin === {} && !location.pathname.startsWith('/core/auth/') && document.readyState !== 'loading'",serde_json::json!(origin)),
        move |value| { let _ = ready_tx.try_send(value); }
    ).map_err(|_| "工作台未就绪")?;
    let ready = tokio::time::timeout(std::time::Duration::from_secs(2), ready_rx.recv()).await;
    if !matches!(ready,Ok(Some(ref value)) if value == "true") {
        return Err("工作台未就绪".into());
    }
    view.eval(format!(
        "{script}('{key}',{},{},{},{});void 0",
        serde_json::json!(origin),
        serde_json::json!(id),
        serde_json::json!(org),
        serde_json::json!(tree)
    ))
    .map_err(|e| e.to_string())?;
    for _ in 0..60 {
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        let (tx, mut rx) = tokio::sync::mpsc::channel(1);
        view.eval_with_callback(
            format!("(()=>{{const v=window.{key};delete window.{key};return v??null}})()"),
            move |value| {
                let _ = tx.try_send(value);
            },
        )
        .map_err(|e| e.to_string())?;
        let result = tokio::time::timeout(std::time::Duration::from_secs(2), rx.recv())
            .await
            .map_err(|_| "目录请求超时")?
            .ok_or("目录请求中断")?;
        let data: serde_json::Value = serde_json::from_str(&result).map_err(|_| "目录格式异常")?;
        if !data.is_null() {
            return Ok(data);
        }
    }
    Err("请登录后刷新目录".into())
}

// Install the handlers before navigating. Never put the API token in a URL or page script.
#[cfg(any(windows, test))]
fn matches_clipboard_origin(origin: &str, uri: &str) -> bool {
    tauri::Url::parse(uri)
        .is_ok_and(|url| url.scheme() == "https" && url.origin().ascii_serialization() == origin)
}

#[test]
fn clipboard_only_for_gateway_origin() {
    let origin = "https://gateway.example:8443";
    assert!(matches_clipboard_origin(
        origin,
        "https://gateway.example:8443/luna/"
    ));
    for uri in [
        "https://gateway.example/",
        "http://gateway.example:8443/",
        "https://gateway.example.evil.test:8443/",
        "https://gateway.example:8443@evil.test/",
        "about:blank",
    ] {
        assert!(!matches_clipboard_origin(origin, uri));
    }
}

#[cfg(windows)]
fn attach_api(
    platform: tauri::webview::PlatformWebview,
    cert: Option<Vec<u8>>,
    target: tauri::Url,
    clipboard_origin: Option<String>,
) -> windows_core::Result<()> {
    use webview2_com::{
        take_pwstr, Microsoft::Web::WebView2::Win32::*, PermissionRequestedEventHandler,
        ServerCertificateErrorDetectedEventHandler,
    };
    use windows_core::{Interface, HSTRING, PWSTR};
    unsafe {
        let core = platform.controller().CoreWebView2()?;
        let mut registration = 0;
        if let Some(origin) = clipboard_origin {
            core.add_PermissionRequested(
                &PermissionRequestedEventHandler::create(Box::new(move |_, event| {
                    let Some(event) = event else { return Ok(()) };
                    let mut kind = COREWEBVIEW2_PERMISSION_KIND::default();
                    event.PermissionKind(&mut kind)?;
                    if kind != COREWEBVIEW2_PERMISSION_KIND_CLIPBOARD_READ {
                        return Ok(());
                    }
                    let mut uri = PWSTR::null();
                    event.Uri(&mut uri)?;
                    if matches_clipboard_origin(&origin, &take_pwstr(uri)) {
                        // Keep this grant local to the RDP view, even with a shared profile.
                        if let Ok(args) = event.cast::<ICoreWebView2PermissionRequestedEventArgs3>()
                        {
                            args.SetSavesInProfile(false)?;
                            event.SetState(COREWEBVIEW2_PERMISSION_STATE_ALLOW)?;
                        }
                    }
                    Ok(())
                })),
                &mut registration,
            )?;
        }
        if let Some(der) = cert {
            let origin = target.origin().ascii_serialization();
            let controller: ICoreWebView2_14 = core.cast()?;
            controller.add_ServerCertificateErrorDetected(
                &ServerCertificateErrorDetectedEventHandler::create(Box::new(move |_, event| {
                    let Some(event) = event else { return Ok(()) };
                    let mut uri = PWSTR::null();
                    event.RequestUri(&mut uri)?;
                    let address = take_pwstr(uri);
                    if !address.starts_with(&format!("{origin}/")) {
                        return Ok(());
                    }
                    let mut status = COREWEBVIEW2_WEB_ERROR_STATUS::default();
                    event.ErrorStatus(&mut status)?;
                    if status != COREWEBVIEW2_WEB_ERROR_STATUS_CERTIFICATE_IS_INVALID {
                        return Ok(());
                    }
                    let cert = event.ServerCertificate()?;
                    let mut pem = PWSTR::null();
                    cert.ToPemEncoding(&mut pem)?;
                    let pem = take_pwstr(pem);
                    let actual =
                        native_tls::Certificate::from_pem(pem.as_bytes()).and_then(|v| v.to_der());
                    if actual.as_ref().ok() == Some(&der) {
                        event
                            .SetAction(COREWEBVIEW2_SERVER_CERTIFICATE_ERROR_ACTION_ALWAYS_ALLOW)?;
                    }
                    Ok(())
                })),
                &mut registration,
            )?;
        }
        core.Navigate(&HSTRING::from(target.as_str()))
    }
}
