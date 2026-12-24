use semver::Version;
use std::time::Duration;
use tauri::ipc::Channel;
use tauri_plugin_updater::{Update, UpdaterExt};

static INSTALL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn validate_package(version: &str, announced: &str, url: &str) -> Result<(), String> {
    let parsed = Version::parse(version).map_err(|_| "无效的更新版本")?;
    if version != announced || !parsed.pre.is_empty() || !parsed.build.is_empty() {
        return Err("发布版本已变化，请重新检查更新".into());
    }
    let prefix = format!(
        "https://github.com/wangshuyu/shellx/releases/download/v{version}/ShellX_{version}_x64"
    );
    if url != format!("{prefix}-setup.exe") && url != format!("{prefix}_en-US.msi") {
        return Err("安装包地址与官方发布版本不匹配".into());
    }
    Ok(())
}

async fn download(update: &Update, progress: &Channel<String>) -> Result<Vec<u8>, String> {
    let mut received = 0_u64;
    let mut last = String::new();
    update
        .download(
            |chunk, total| {
                received += chunk as u64;
                let label = match total {
                    Some(size) if size > 0 => format!("正在下载 {}%", received * 100 / size),
                    _ => format!("正在下载 {:.1} MB", received as f64 / 1048576.0),
                };
                if label != last {
                    let _ = progress.send(label.clone());
                    last = label;
                }
            },
            || {
                let _ = progress.send("正在验证签名".into());
            },
        )
        .await
        .map_err(|err| {
            use tauri_plugin_updater::Error;
            match err {
                Error::Network(_) | Error::Reqwest(_) => "下载失败，请检查网络后重试",
                _ => "安装包校验失败，已停止更新",
            }
            .to_string()
        })
}

#[tauri::command]
pub async fn install_update(
    app: tauri::AppHandle,
    version: String,
    progress: Channel<String>,
) -> Result<(), String> {
    let _guard = INSTALL.try_lock().map_err(|_| "正在更新，请勿重复操作")?;
    let mut update = app
        .updater_builder()
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|_| "无法初始化更新服务")?
        .check()
        .await
        .map_err(|_| "无法读取官方更新信息，请重试或手动下载")?
        .ok_or("没有可安装的新版本，请重新检查")?;
    validate_package(&version, &update.version, update.download_url.as_str())?;
    update.timeout = Some(Duration::from_secs(300));
    let bytes = download(&update, &progress).await?;
    let _ = progress.send("正在安装，即将重启".into());
    // On Windows the plugin launches the installer with restart enabled and exits.
    update
        .install(bytes)
        .map_err(|_| "无法启动安装程序，请重试或手动下载".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tauri::test::{mock_builder, mock_context, noop_assets};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    // Disposable fixture key. Never use the production private key in tests.
    const TEST_KEY: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IEEyM0UzQzAwRDAyMEVBOEYKUldTUDZpRFFBRHcrb25HOGsvemx2ME5jbThZcU5na3lLaDFWQUxBTFhVSFhZSjNrb2xZbk5kN20K";
    const TEST_SIG: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVTUDZpRFFBRHcrb25DWWV0ZkxhMTJqenBEOGRhOE9FMytWUnZoeEpVY2F6NmoycDdqNWM4SHlheE9kS2cwRk53NVphZi9Xd1hGakUzNkpBTFc2OThuMDVnVlk3MHBSU0FNPQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzk4MTE1OTU3CWZpbGU6U2hlbGxYXzAuMS4xX3g2NF9lbi1VUy5tc2kJdmVyc2lvbjowLjEuMQpzTXZLNlRaUllLUjZDZWVIZkx2bUV6akw3WXRVTzdwSkRvWE1haUhyaExjS2FOdXdaZStLZ1IyTHdZK2djOHZOdG5IR3ZFeHVTOWxWUUpjK3pDaWFDUT09Cg==";

    fn test_app() -> tauri::App<tauri::test::MockRuntime> {
        let mut ctx = mock_context(noop_assets());
        let mut config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        // Only the mock app uses a loopback HTTP server.
        config["plugins"]["updater"]["dangerousInsecureTransportProtocol"] = true.into();
        ctx.config_mut()
            .plugins
            .0
            .insert("updater".into(), config["plugins"]["updater"].clone());
        mock_builder()
            .plugin(tauri_plugin_updater::Builder::new().build())
            .build(ctx)
            .unwrap()
    }

    async fn serve_once(bytes: Vec<u8>) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/installer", listener.local_addr().unwrap());
        tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut request = [0; 4096];
            stream.read(&mut request).await.unwrap();
            let header = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                bytes.len()
            );
            stream.write_all(header.as_bytes()).await.unwrap();
            stream.write_all(&bytes).await.unwrap();
        });
        url
    }

    #[tokio::test]
    async fn signed_download_rejects_tampering_version_mismatch_and_network_failure() {
        let app = test_app();
        let bytes = b"test-only-msi-payload\r\n".to_vec();
        let manifest = serde_json::json!({"version":"0.1.1", "signature": TEST_SIG, "url":serve_once(bytes.clone()).await});
        let endpoint = serve_once(serde_json::to_vec(&manifest).unwrap()).await;
        let updater = app
            .updater_builder()
            .no_proxy()
            .pubkey(TEST_KEY)
            .timeout(Duration::from_secs(3))
            .endpoints(vec![endpoint.parse().unwrap()])
            .unwrap()
            .build()
            .unwrap();
        let mut update = updater.check().await.unwrap().unwrap();
        let progress = Channel::new(|_| Ok(()));
        assert_eq!(download(&update, &progress).await.unwrap(), bytes);
        assert!(download(&update, &progress)
            .await
            .unwrap_err()
            .contains("下载失败"));
        update.download_url = serve_once(b"tampered".to_vec()).await.parse().unwrap();
        assert!(download(&update, &progress)
            .await
            .unwrap_err()
            .contains("校验失败"));
        update.version = "0.1.2".into();
        assert!(update.verify(&bytes).is_err());
        assert!(updater.check().await.is_err());
    }

    #[tokio::test]
    #[ignore = "requires signed installers in SHELLX_INSTALLERS"]
    async fn verify_release_assets() {
        let dir = std::path::PathBuf::from(std::env::var_os("SHELLX_INSTALLERS").unwrap());
        let manifest: serde_json::Value =
            serde_json::from_slice(&std::fs::read(dir.join("latest.json")).unwrap()).unwrap();
        let app = test_app();
        for target in ["windows-x86_64-msi", "windows-x86_64-nsis"] {
            let updater = app.updater_builder().target(target).build().unwrap();
            let update = updater.restore_update(manifest.clone()).unwrap().unwrap();
            validate_package(
                env!("CARGO_PKG_VERSION"),
                &update.version,
                update.download_url.as_str(),
            )
            .unwrap();
            let filename = update
                .download_url
                .path_segments()
                .unwrap()
                .next_back()
                .unwrap();
            let bytes = std::fs::read(dir.join(filename)).unwrap();
            update.verify(&bytes).unwrap();
        }
    }

    #[test]
    fn only_accept_matching_official_packages() {
        let base = "https://github.com/wangshuyu/shellx/releases/download/v1.0.0/ShellX_1.0.0_x64";
        for suffix in ["-setup.exe", "_en-US.msi"] {
            let url = format!("{base}{suffix}");
            assert!(validate_package("1.0.0", "1.0.0", &url).is_ok());
            assert!(validate_package("1.0.0", "1.1.0", &url).is_err());
            assert!(
                validate_package("1.0.0", "1.0.0", &url.replace("github.com", "example.org"))
                    .is_err()
            );
        }
    }
}
