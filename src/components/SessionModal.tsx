import { DEFAULT_GROUP, folderLabel } from "../sessionFolders";
import { useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { X } from "lucide-react";
import { normalizePrivateKeyPath } from "../privateKeyPath";
import type { SessionConfig } from "../types";

interface Props {
  initial?: SessionConfig | null;
  defaultGroup?: string;
  existingGroups: string[];
  onClose: () => void;
  onTest: (session: SessionConfig) => void;
  onSave: (session: SessionConfig, connectNow: boolean, once?: string) => Promise<void>;
}

export function SessionModal({ initial, defaultGroup, existingGroups, onClose, onSave, onTest }: Props) {
  const [name, setName] = useState(initial?.name ?? "");
  const [group, setGroup] = useState(initial?.group.trim() || defaultGroup?.trim() || DEFAULT_GROUP);
  const [protocol, setProtocol] = useState<SessionConfig["protocol"]>(initial?.protocol ?? "ssh");
  const jump = protocol === "jumpserver";
  const [remember, setRemember] = useState(!!initial?.password);
  const [autoLogin, setAutoLogin] = useState(initial?.jump?.autoLogin ?? true);
  const [autoSync, setAutoSync] = useState(initial?.jump?.autoSync ?? true);
  const [sshPort, setSshPort] = useState(String(initial?.jump?.sshPort ?? 2222));
  const [graphical, setGraphical] = useState(initial?.jump?.graphical ?? true);
  const [defaultMode, setDefaultMode] = useState<"shell" | "sftp">(initial?.defaultMode ?? "shell");
  const [host, setHost] = useState(initial?.host ?? "");
  const [port, setPort] = useState(String(initial?.port ?? (initial?.protocol === "ftp" ? 21 : 22)));
  const [username, setUsername] = useState(initial?.username ?? "root");
  const [authType, setAuthType] = useState<"password" | "key">(initial?.authType ?? "password");
  const [password, setPassword] = useState(initial?.password ?? "");
  const [privateKeyPath, setPrivateKeyPath] = useState(initial?.privateKeyPath ?? "");
  const [passphrase, setPassphrase] = useState(initial?.passphrase ?? "");
  const [startDirectory, setStartDirectory] = useState(initial?.startDirectory ?? "");
  const [startDirectoryLocal, setStartDirectoryLocal] = useState(initial?.startDirectoryLocal ?? "");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const pickKeyFile = async () => {
    const selected = await open({
      multiple: false,
      title: "选择 SSH 私钥文件",
    });
    if (typeof selected === "string") {
      setPrivateKeyPath(normalizePrivateKeyPath(selected));
    }
  };

  const pickLocalDir = async () => {
    const selected = await open({
      directory: true,
      multiple: false,
      title: "选择本地初始目录",
    });
    if (typeof selected === "string") {
      setStartDirectoryLocal(selected);
    }
  };

  const handleSubmit = async (connectNow: boolean, test = false) => {
    if (!host.trim()) {
      setError("请填写主机地址");
      return;
    }
    if (!username.trim()) {
      setError("请填写用户名");
      return;
    }
    const parsedPort = Number(port);
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      setError("端口需在 1 ~ 65535 之间");
      return;
    }

    let address = host.trim();
    let servicePort = parsedPort;
    if (jump && /^https?:\/\//i.test(address)) {
      try {
        const url = new URL(address);
        if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) throw Error();
        if (url.protocol === "http:" && url.origin !== "http://192.168.5.176") {
          setError("请填写堡垒机的 HTTPS 登录地址");
          return;
        }
        address = url.hostname;
        servicePort = Number(url.port || 443);
      } catch {
        setError("请填写站点地址，不含账号、路径或查询参数");
        return;
      }
    }
    if (jump && (!/^[a-zA-Z0-9.-]+$/.test(address) || !address.match(/[a-zA-Z0-9]/))) {
      setError("请填写 IP、域名或完整的 HTTPS 站点地址");
      return;
    }
    if (jump) {
      try { new URL("https://" + address + ":" + servicePort); }
      catch { setError("堡垒机地址无效"); return; }
    }
    if (jump && (!/^\d+$/.test(sshPort) || Number(sshPort) < 1 || Number(sshPort) > 65535)) {
      setError("堡垒机 SSH 端口应为 1 到 65535 的整数");
      return;
    }
    setError(null);
    setSaving(true);
    try {
      const payload: SessionConfig = {
        id: initial?.id ?? "",
        name: name.trim() || `${username.trim()}@${address}`,
        group: group.trim() || DEFAULT_GROUP,
        protocol,
        jump: jump ? { autoLogin, autoSync, graphical, sshPort: Number(sshPort) } : undefined,
        defaultMode: protocol === "ftp" ? "sftp" : defaultMode,
        host: address,
        port: servicePort,
        username: username.trim(),
        authType: protocol !== "ssh" ? "password" : authType,
        password: protocol !== "ssh" || authType === "password" ? password : undefined,
        privateKeyPath: protocol === "ssh" && authType === "key" ? privateKeyPath.trim() : undefined,
        passphrase: protocol === "ssh" && authType === "key" && passphrase ? passphrase : undefined,
        startDirectory: !jump && startDirectory.trim() || undefined,
        startDirectoryLocal: !jump && startDirectoryLocal.trim() || undefined,
      };
      if (test) return onTest(payload);
      if (jump && !remember) payload.password = undefined;
      await onSave(payload, connectNow, jump && !remember ? password : undefined);
    } catch (e) {
      setError(String(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="modal-backdrop">
      <div className="modal">
        <div className="modal-header">
          <span>{initial?.id ? "会话属性" : "新建会话"}</span>
          <button className="icon-btn" onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        <div className="modal-body">
          {error && <div className="sftp-error" style={{ borderRadius: 5 }}>{error}</div>}

          <div className="form-row" style={{ gridTemplateColumns: "1fr 1fr" }}>
            <div className="form-field">
              <label>会话名称</label>
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="如：生产 Web-01"
                autoFocus
              />
            </div>
            <div className="form-field" style={{ minWidth: 0 }}>
              <label htmlFor="session-group">文件夹</label>
              <select
                id="session-group"
                value={group}
                onChange={(e) => setGroup(e.target.value)}
              >
                {[...new Set([...existingGroups, group])].map((g) => (
                  <option key={g} value={g}>{folderLabel(g)}</option>
                ))}
              </select>
            </div>
          </div>

          <div className="form-row" style={{ gridTemplateColumns: "1fr 1fr" }}>
            <div className="form-field">
              <label>协议</label>
              <select
                value={protocol}
                disabled={!!initial?.id && initial.protocol === "jumpserver"}
                onChange={(e) => {
                  const next = e.target.value as SessionConfig["protocol"];
                  setProtocol(next);
                  if (next === "jumpserver" || jump) {
                    setPort(next === "jumpserver" ? "443" : next === "ftp" ? "21" : "22");
                    setPassword("");
                    setRemember(false);
                    setAuthType("password");
                    if (next === "jumpserver" && username === "root") setUsername("");
                    if (next === "jumpserver" && group === DEFAULT_GROUP) setGroup("堡垒机");
                  }
                  if (next === "ftp" && port === "22") setPort("21");
                  if (next === "ssh" && port === "21") setPort("22");
                  if (next === "ftp") setDefaultMode("sftp");
                }}
              >
                <option value="ssh">SSH / SFTP</option>
                {(!initial?.id || jump) && <option value="jumpserver">JumpServer（HTTPS）</option>}
                <option value="ftp">FTP（传统）</option>
              </select>
            </div>
            <div className="form-field">
              {jump ? <><label>Windows 默认连接</label>
                <select value={graphical ? "rdp" : "ssh"} onChange={e=>setGraphical(e.target.value==="rdp")}>
                  <option value="rdp">RDP 图形桌面</option><option value="ssh">优先 SSH</option>
                </select></> : <><label>默认打开视图</label>
              <select
                value={protocol === "ftp" ? "sftp" : defaultMode}
                disabled={protocol === "ftp"}
                onChange={(e) => setDefaultMode(e.target.value as "shell" | "sftp")}
              >
                <option value="shell">Shell 终端</option>
                <option value="sftp">SFTP / FTP 文件</option>
              </select></>}
            </div>
          </div>

          <div className="form-row" style={jump ? {gridTemplateColumns:"1fr 90px 90px"} : undefined}>
            <div className="form-field">
              <label>{jump ? "堡垒机地址（IP / 域名 / URL）" : "主机地址 (IP / 域名)"}</label>
              <input
                value={host}
                onChange={(e) => {
                  const value = e.target.value.trim();
                  setHost(e.target.value);
                  if (!jump) return;
                  const same = initial?.host === "192.168.5.176" && initial.port === 443 &&
                    /^http:\/\/192\.168\.5\.176(:80)?\/?$/i.test(value);
                  if (initial?.password && !same) setPassword("");
                  if (/^https?:\/\//i.test(value)) {
                    try { setPort(new URL(value).port || "443"); } catch { /* still typing */ }
                  }
                }}
                placeholder="192.168.1.10"
              />
            </div>
            <div className="form-field">
              <label>{jump ? "HTTPS 端口" : "端口"}</label>
              <input value={port} disabled={jump && /^https?:\/\//i.test(host.trim())} onChange={(e) => { setPort(e.target.value); if (jump && initial?.password) setPassword(""); }} placeholder="22" />
            </div>
            {jump && <div className="form-field">
              <label>SSH 端口</label>
              <input value={sshPort} inputMode="numeric" onChange={e => setSshPort(e.target.value)} />
            </div>}
          </div>

          <div className="form-row" style={{ gridTemplateColumns: "1fr 1fr" }}>
            <div className="form-field">
              <label>用户名</label>
              <input
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder={jump ? "堡垒机账号" : "root"}
              />
            </div>
            <div className="form-field">
              {jump ? <><label>连接方式</label><input disabled value="HTTPS API 登录" /></> : <><label>认证方式</label>
              <select
                value={protocol !== "ssh" ? "password" : authType}
                disabled={protocol === "ftp"}
                onChange={(e) => setAuthType(e.target.value as "password" | "key")}
              >
                <option value="password">密码认证</option>
                <option value="key">私钥文件</option>
              </select></>}
            </div>
          </div>

          {protocol !== "ssh" || authType === "password" ? (
            <div className="form-field">
              <label>密码</label>
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={jump ? "可留空，打开网页后登录" : "输入登录密码"}
              />
            </div>
          ) : (
            <>
              <div className="form-field">
                <label>私钥路径</label>
                <div className="key-picker">
                  <input
                    value={privateKeyPath}
                    onChange={(e) => setPrivateKeyPath(e.target.value)}
                    placeholder="~/.ssh/id_ed25519 或 id_rsa"
                  />
                  <button className="btn" type="button" onClick={pickKeyFile}>
                    浏览
                  </button>
                </div>
              </div>
              <div className="form-field">
                <label>私钥口令（无则留空）</label>
                <input
                  type="password"
                  value={passphrase}
                  onChange={(e) => setPassphrase(e.target.value)}
                  placeholder="可选"
                />
              </div>
            </>
          )}

          {jump ? <>
            {/^http:\/\/192\.168\.5\.176(:80)?\/?$/i.test(host.trim()) &&
              <small>该站点会跳转到 HTTPS，将使用 443 端口连接。</small>}
            <div style={{display:"flex",gap:16,flexWrap:"wrap"}}>
              <label><input type="checkbox" checked={remember} onChange={e=>setRemember(e.target.checked)} /> 记住密码</label>
              <label><input type="checkbox" checked={autoLogin} onChange={e=>setAutoLogin(e.target.checked)} /> 自动登录</label>
              <label><input type="checkbox" checked={autoSync} onChange={e=>setAutoSync(e.target.checked)} /> 自动同步资产</label>
            </div>
            <small>密码仅在本机加密保存。验证码和 MFA 可切换网页登录。{!remember && password && " 当前密码仅供测试和本次连接使用。"}</small>
          </> : <><div className="form-field">
            <label>远程初始目录（可选）</label>
            <input
              value={startDirectory}
              onChange={(e) => setStartDirectory(e.target.value)}
              placeholder="/opt/app"
            />
          </div>

          <div className="form-field">
            <label>本地初始目录（可选）</label>
            <div className="key-picker">
              <input
                value={startDirectoryLocal}
                onChange={(e) => setStartDirectoryLocal(e.target.value)}
                placeholder="E:\Projects"
              />
              <button className="btn" type="button" onClick={pickLocalDir}>
                浏览
              </button>
            </div>
          </div></>}
        </div>

        <div className="modal-footer">
          {jump && <button className="btn" onClick={()=>handleSubmit(true,true)} disabled={saving}>测试连接</button>}
          <button className="btn" onClick={onClose} disabled={saving}>
            取消
          </button>
          <button className="btn" onClick={() => handleSubmit(false)} disabled={saving}>
            保存
          </button>
          <button
            className="btn btn-primary"
            onClick={() => handleSubmit(true)}
            disabled={saving}
          >
            保存并连接
          </button>
        </div>
      </div>
    </div>
  );
}
