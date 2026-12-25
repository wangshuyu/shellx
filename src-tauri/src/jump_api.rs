use reqwest::{Client, Method, RequestBuilder};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    net::{TcpStream, ToSocketAddrs},
    sync::{LazyLock, Mutex},
    time::Duration,
};
use tauri::Webview;

const LOGIN: &str = "/api/v1/authentication/auth/";
const ASSETS: &str = "/api/v1/perms/users/self/assets/";

#[derive(Clone)]
pub(crate) struct Login {
    pub origin: String,
    bearer: String,
    pub cert: Option<Vec<u8>>,
    client: Client,
}

static LOGINS: LazyLock<Mutex<HashMap<String, Login>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

pub(crate) fn current(id: &str, origin: &str) -> Result<Login, String> {
    LOGINS
        .lock()
        .map_err(|_| "登录状态不可用")?
        .get(id)
        .filter(|s| s.origin == origin)
        .cloned()
        .ok_or("登录已失效，请重新登录".into())
}

fn fingerprint(bytes: &[u8]) -> String {
    ring::digest::digest(&ring::digest::SHA256, bytes)
        .as_ref()
        .iter()
        .map(|b| format!("{b:02X}"))
        .collect()
}

// Certificate discovery only. Never exchange HTTP data over this socket.
fn inspect(url: tauri::Url) -> Result<Vec<u8>, String> {
    let host = url.host_str().ok_or("地址无效")?;
    let addr = (host, url.port_or_known_default().unwrap_or(443))
        .to_socket_addrs()
        .map_err(|_| "无法解析堡垒机地址")?
        .next()
        .ok_or("没有可用的服务器地址")?;
    let limit = Duration::from_secs(6);
    let tcp =
        TcpStream::connect_timeout(&addr, limit).map_err(|_| "堡垒机不可达，请检查地址及网络")?;
    tcp.set_read_timeout(Some(limit))
        .map_err(|e| e.to_string())?;
    tcp.set_write_timeout(Some(limit))
        .map_err(|e| e.to_string())?;
    let probe = native_tls::TlsConnector::builder()
        .danger_accept_invalid_certs(true)
        .build()
        .map_err(|_| "无法初始化证书检查")?;
    let socket = probe.connect(host, tcp).map_err(|_| "无法读取服务器证书")?;
    socket
        .peer_certificate()
        .ok()
        .flatten()
        .and_then(|x| x.to_der().ok())
        .ok_or("服务器没有提供证书".into())
}

fn client(cert: Option<&[u8]>) -> Result<Client, String> {
    let mut builder = Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(15))
        .connect_timeout(Duration::from_secs(6));
    if let Some(der) = cert {
        builder = builder
            .tls_certs_only([reqwest::Certificate::from_der(der).map_err(|_| "证书格式错误")?]);
    }
    builder
        .build()
        .map_err(|_| "无法初始化 HTTPS 客户端".into())
}

pub(crate) async fn verified_cert(origin: &str) -> Result<Option<Vec<u8>>, String> {
    let path = crate::settings::app_config_dir()?
        .join(format!("jump-{}.sha256", fingerprint(origin.as_bytes())));
    if !path.exists() {
        return Ok(None);
    }
    prepare(origin, None)
        .await
        .map(|(_, der)| der)
        .map_err(|e| {
            if e.starts_with("CERT:") {
                "证书已变更，请重新核对指纹".into()
            } else {
                e
            }
        })
}

async fn prepare(
    origin: &str,
    approved: Option<&str>,
) -> Result<(Client, Option<Vec<u8>>), String> {
    let url = crate::jumpserver::gateway_url(origin)?;
    let path = crate::settings::app_config_dir()?
        .join(format!("jump-{}.sha256", fingerprint(origin.as_bytes())));
    let saved = std::fs::read_to_string(&path).ok();
    let endpoint = format!("{origin}{LOGIN}");
    if saved.is_none() {
        let trusted = client(None)?;
        if trusted
            .request(Method::OPTIONS, &endpoint)
            .send()
            .await
            .is_ok()
        {
            return Ok((trusted, None));
        }
    }
    let der = tokio::task::spawn_blocking(move || inspect(url))
        .await
        .map_err(|_| "证书读取失败")??;
    let hash = fingerprint(&der);
    if saved.as_deref() != Some(&hash) && approved != Some(&hash) {
        return Err(format!("CERT:{hash}"));
    }
    let trusted = client(Some(&der))?;
    trusted
        .request(Method::OPTIONS, &endpoint)
        .send()
        .await
        .map_err(|_| "证书或站点验证失败，请检查主机名、有效期和网络")?;
    if saved.as_deref() != Some(&hash) {
        std::fs::write(path, hash).map_err(|_| "保存本机证书指纹失败")?;
    }
    Ok((trusted, Some(der)))
}

async fn response(req: RequestBuilder, login: bool) -> Result<Value, String> {
    let res = req
        .send()
        .await
        .map_err(|_| "HTTPS 请求失败，请检查网络或证书")?;
    let status = res.status();
    let bytes = res.bytes().await.map_err(|_| "读取响应失败")?;
    let data: Value = serde_json::from_slice(&bytes)
        .map_err(|_| format!("接口未返回 JSON（{status}），请使用网页登录"))?;
    if !status.is_success() {
        if !login && status.as_u16() == 401 {
            return Err("登录已过期，请重新登录".into());
        }
        return Err(if login {
            format!("API 登录未通过（{status}）。请检查账号密码，若需 MFA 或验证码请使用网页登录。")
        } else {
            format!("读取授权资产失败（{status}）")
        });
    }
    Ok(data)
}

#[tauri::command]
pub async fn jump_login(
    webview: Webview,
    origin: String,
    username: String,
    password: String,
    approved: Option<String>,
) -> Result<String, String> {
    if webview.label() != "main" || password.is_empty() {
        return Err("请填写登录密码".into());
    }
    let (client, cert) = prepare(&origin, approved.as_deref()).await?;
    let data = response(
        client
            .post(format!("{origin}{LOGIN}"))
            .header("Content-Type", "application/json")
            .body(json!({"username":username,"password":password}).to_string()),
        true,
    )
    .await?;
    let token = data["token"]
        .as_str()
        .filter(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_graphic()))
        .ok_or("登录需要额外验证，请使用网页登录")?;
    let id = uuid::Uuid::new_v4().to_string();
    LOGINS.lock().map_err(|_| "登录状态不可用")?.insert(
        id.clone(),
        Login {
            origin,
            client,
            cert,
            bearer: format!("Bearer {token}"),
        },
    );
    Ok(id)
}

#[tauri::command]
pub fn jump_logout(webview: Webview, api_id: String) {
    if webview.label() == "main" {
        if let Ok(mut state) = LOGINS.lock() {
            state.remove(&api_id);
        }
    }
}

fn connection_body(asset: &str, account: &str, protocol: &str) -> Result<Value, String> {
    let method = match protocol {
        "rdp" => "web_gui",
        "ssh" => "web_cli",
        _ => return Err("不支持的连接协议".into()),
    };
    if account.is_empty() || account == "@INPUT" {
        return Err("此资产需要手动输入账号。请关闭资产标签后切换到网页登录。".into());
    }
    let options = if protocol == "rdp" {
        json!({"resolution":"auto"})
    } else {
        json!({})
    };
    Ok(
        json!({"asset":asset,"account":account,"protocol":protocol,"connect_method":method,"connect_options":options}),
    )
}

fn connector_url(origin: &str, protocol: &str, data: &Value) -> Result<tauri::Url, String> {
    if data["is_active"] == false || data["account_preparation_required"] == true {
        return Err("连接尚未就绪，可能需要审批或补充凭据，请使用网页登录。".into());
    }
    let id = data["id"]
        .as_str()
        .and_then(|s| uuid::Uuid::parse_str(s).ok())
        .ok_or("未获得连接令牌，请检查资产授权或使用网页登录完成审批")?;
    let mut url = crate::jumpserver::gateway_url(origin)?;
    url.set_path(match protocol {
        "rdp" => "/luna/lion/connect",
        "ssh" => "/luna/koko/connect",
        _ => return Err("不支持的连接协议".into()),
    });
    url.query_pairs_mut().append_pair("token", &id.to_string());
    if protocol == "ssh" {
        url.query_pairs_mut().append_pair("protocol", "ssh");
    }
    Ok(url)
}

pub(crate) struct Connector {
    pub url: tauri::Url,
    pub init: String,
}

fn connector_script(origin: &str, id: &str, ticket: &str, protocol: &str) -> String {
    let script =
        include_str!("jump_connector.js").trim_start_matches(char::from_u32(0xfeff).unwrap());
    let args = json!({"origin":origin,"id":id,"ticket":ticket,"protocol":protocol});
    format!("{script}({args});")
}

impl Login {
    pub(crate) async fn connect(
        &self,
        asset: &str,
        account: &str,
        protocol: &str,
        org: &str,
    ) -> Result<Connector, String> {
        let body = connection_body(asset, account, protocol)?;
        let mut req = self
            .client
            .post(format!(
                "{}/api/v1/authentication/connection-token/",
                self.origin
            ))
            .header("Authorization", &self.bearer)
            .header("Content-Type", "application/json");
        if !org.is_empty() {
            req = req.header("X-JMS-ORG", org);
        }
        let res = req
            .body(body.to_string())
            .send()
            .await
            .map_err(|_| "申请连接令牌失败，请检查网络")?;
        let status = res.status();
        if status.as_u16() == 401 {
            return Err("登录已过期，请重新登录堡垒机".into());
        }
        if !status.is_success() {
            return Err(format!("申请连接令牌失败（{status}）。请检查账号与协议权限。如需审批或额外验证，请切换到网页登录。"));
        }
        let bytes = res.bytes().await.map_err(|_| "读取连接响应失败")?;
        let data: Value = serde_json::from_slice(&bytes).map_err(|_| "连接接口未返回 JSON")?;
        let url = connector_url(&self.origin, protocol, &data)?;
        let id = data["id"].as_str().ok_or("未获取连接 ID")?;
        let org = data["org_id"]
            .as_str()
            .filter(|v| !v.is_empty())
            .unwrap_or(org);
        let ticket_response = self
            .client
            .post(format!("{}/koko/api/connect-ticket/", self.origin))
            .header("Authorization", &self.bearer)
            .header("X-JMS-ORG", org)
            .header("Referer", &self.origin)
            .header("Accept", "application/json")
            .header("Content-Type", "application/json")
            .body(json!({"token_id":id,"org_id":org}).to_string())
            .send()
            .await
            .map_err(|_| "申请 Koko 连接票据失败，请检查网络")?;
        if !ticket_response.status().is_success() {
            return Err(format!(
                "Koko 未签发连接票据（{}）。请检查堡垒机是否支持桌面连接，或切换到网页登录。",
                ticket_response.status()
            ));
        }
        let raw = ticket_response
            .bytes()
            .await
            .map_err(|_| "连接票据读取失败")?;
        let payload: Value =
            serde_json::from_slice(&raw).map_err(|_| "Koko 票据接口返回格式异常")?;
        let ticket = payload["ticket"]
            .as_str()
            .filter(|v| !v.is_empty())
            .ok_or("Koko 未返回有效票据")?;
        let init = connector_script(&self.origin, id, ticket, protocol);
        Ok(Connector { url, init })
    }
}

fn protocols(row: &Value) -> Vec<&str> {
    row.get("permed_protocols")
        .filter(|p| p.is_array())
        .unwrap_or(&row["protocols"])
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|p| p["name"].as_str().or_else(|| p.as_str()))
        .collect()
}
fn detail(row: &Value) -> Value {
    let accounts: Vec<_> = row["permed_accounts"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|a| json!({"id":a["id"],"username":a["username"],"alias":a["alias"],"name":a["name"]}))
        .collect();
    json!({"accounts":accounts,"protocols":protocols(row)})
}
fn asset(a: &Value) -> Value {
    let windows = protocols(a).contains(&"rdp")
        || ["platform", "type", "platform_type"]
            .iter()
            .any(|k| a[*k].to_string().to_lowercase().contains("windows"));
    json!({"id":a["id"],"name":a["name"],"address":a["address"],"org":a["org_id"],"windows":windows})
}

pub(crate) fn cache_path(profile: &str) -> Result<std::path::PathBuf, String> {
    let id = uuid::Uuid::parse_str(profile).map_err(|_| "Invalid profile")?;
    Ok(crate::settings::app_config_dir()?.join(format!("jump-assets-{id}.bin")))
}

#[tauri::command]
pub fn jump_cache(
    webview: Webview,
    profile: String,
    origin: String,
    username: String,
    snapshot: Option<Value>,
) -> Result<Value, String> {
    if webview.label() != "main" {
        return Err("Invalid caller".into());
    }
    #[cfg(windows)]
    {
        use crate::github::protected_token::dpapi;
        let path = cache_path(&profile)?;
        let scope = json!([1, profile, origin, username]);
        if let Some(data) = snapshot {
            let bytes = serde_json::to_vec(&json!({"scope":scope,"data":data}))
                .map_err(|e| e.to_string())?;
            let encrypted = dpapi(&bytes, true).map_err(|e| e.to_string())?;
            std::fs::write(path, encrypted).map_err(|e| e.to_string())?;
        } else if let Ok(bytes) = std::fs::read(path) {
            let plain = dpapi(&bytes, false).map_err(|e| e.to_string())?;
            let mut saved: Value = serde_json::from_slice(&plain).map_err(|e| e.to_string())?;
            if saved["scope"] == scope {
                return Ok(saved["data"].take());
            }
        }
    }
    Ok(Value::Null)
}

#[tauri::command]
pub async fn jump_directory(
    webview: Webview,
    origin: String,
    api_id: String,
    tree: Option<String>,
    id: Option<String>,
    org: Option<String>,
) -> Result<Value, String> {
    if webview.label() != "main" {
        return Err("Invalid caller".into());
    }
    let login = current(&api_id, &origin)?;
    if let Some(query) = tree {
        let mut url = crate::jumpserver::gateway_url(&origin)?;
        url.set_path("/api/v1/perms/users/self/nodes/children-with-assets/tree/");
        url.set_query(Some(&query));
        let page = response(
            login.client.get(url).header("Authorization", &login.bearer),
            false,
        )
        .await?;
        let rows = page
            .as_array()
            .or_else(|| page["results"].as_array())
            .ok_or("授权树返回格式异常")?;
        let entries:Vec<_>=rows.iter().map(|r|{
            let data=&r["meta"]["data"];
            json!({"id":r["id"],"key":r["key"],"pId":r["pId"],"name":r["name"],"title":r["title"],
                "isParent":r["isParent"],"meta":{"type":r["meta"]["type"],"data":{"id":data["id"]}}})
        }).collect();
        return Ok(
            json!({"results":entries,"node_pagination":page["node_pagination"],"asset_pagination":page["asset_pagination"]}),
        );
    }
    let get = |suffix: String| {
        let mut r = login
            .client
            .get(format!("{origin}{ASSETS}{suffix}"))
            .header("Authorization", &login.bearer);
        if let Some(o) = org.as_ref().filter(|s| !s.is_empty()) {
            r = r.header("X-JMS-ORG", o);
        }
        response(r, false)
    };
    if let Some(id) = id {
        let uuid = uuid::Uuid::parse_str(&id).map_err(|_| "资产 ID 无效")?;
        return Ok(detail(&get(format!("{uuid}/")).await?));
    }
    let mut assets = Vec::new();
    loop {
        let page = get(format!("?limit=100&offset={}", assets.len())).await?;
        let rows = page
            .as_array()
            .or_else(|| page["results"].as_array())
            .ok_or("资产目录格式异常")?;
        assets.extend(rows.iter().map(asset));
        if rows.is_empty()
            || page["next"].is_null()
            || page["count"]
                .as_u64()
                .is_some_and(|n| n <= assets.len() as u64)
        {
            break;
        }
        if assets.len() >= 100000 {
            return Err("资产目录分页异常".into());
        }
    }
    Ok(json!({"assets":assets}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn standalone_connectors_use_only_the_connection_id() {
        let id = "12345678-1234-4234-8234-123456789012";
        let origin = "https://jump.example:8443";
        let token = json!({"id":id,"value":"must-not-leak","is_active":true});
        for (protocol, method, path) in [("ssh", "web_cli", "koko"), ("rdp", "web_gui", "lion")] {
            let body = connection_body("asset", "account-id", protocol).unwrap();
            assert_eq!(body["account"], "account-id");
            assert_eq!(body["connect_method"], method);
            let url = connector_url(origin, protocol, &token).unwrap();
            let extra = if protocol == "ssh" {
                "&protocol=ssh"
            } else {
                ""
            };
            assert_eq!(
                url.as_str(),
                format!("{origin}/luna/{path}/connect?token={id}{extra}")
            );
        }
        assert!(connection_body("asset", "@INPUT", "rdp").is_err());
        assert!(connector_url(origin, "rdp", &json!({"id":id,"is_active":false})).is_err());
        assert!(connector_url(origin, "rdp", &json!({"value":"no-id"})).is_err());
    }

    #[test]
    fn api_maps_only_authorized_fields() {
        let a = json!({"name":"windows","permed_protocols":[{"name":"rdp"},"winrm"],"permed_accounts":[{"username":"test","secret":"private"}]});
        assert_eq!(asset(&a)["windows"], true);
        assert_eq!(detail(&a)["protocols"], json!(["rdp", "winrm"]));
        assert!(!detail(&a).to_string().contains("private"));
        assert!(!asset(&a).to_string().contains("test"));
    }

    #[tokio::test]
    #[ignore = "local, credential-free TLS handshake and OPTIONS only"]
    async fn verify_jump_endpoint() {
        let origin = std::env::var("JUMP_TEST_ORIGIN").unwrap();
        let der = inspect(crate::jumpserver::gateway_url(&origin).unwrap()).unwrap();
        assert_eq!(
            fingerprint(&der),
            std::env::var("JUMP_TEST_FINGERPRINT").unwrap()
        );
        let r = client(Some(&der))
            .unwrap()
            .request(Method::OPTIONS, format!("{origin}{LOGIN}"))
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 200);
        let schema: Value = serde_json::from_slice(&r.bytes().await.unwrap()).unwrap();
        assert!(schema["actions"]["POST"]["token"].is_object());
    }
}
